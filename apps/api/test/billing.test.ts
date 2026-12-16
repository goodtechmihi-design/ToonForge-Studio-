import Stripe from 'stripe';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { usagePeriodStart } from '../src/lib/entitlements.js';
import { setup, signup } from './helpers.js';

let app: FastifyInstance;
let db: pg.Pool;
beforeAll(async () => { ({ app, db } = await setup()); });
afterAll(async () => { await app.close(); await db.end(); });

const stripe = new Stripe('sk_test_dummy_for_tests');
let seq = 0;

function subscription(ws: string, opts: { id?: string; price: string; status?: string; cancel?: boolean; start?: number }) {
  const start = opts.start ?? Math.floor(Date.now() / 1000) - 60;
  return {
    id: opts.id ?? 'sub_1', object: 'subscription', customer: 'cus_1', status: opts.status ?? 'active',
    cancel_at_period_end: opts.cancel ?? false, start_date: start, metadata: { workspace_id: ws },
    items: { data: [{ price: { id: opts.price }, current_period_start: start, current_period_end: start + 30 * 86400 }] },
  };
}

async function deliver(type: string, object: unknown, created = Math.floor(Date.now() / 1000), id = `evt_${++seq}_${Math.random().toString(36).slice(2)}`) {
  const payload = JSON.stringify({ id, object: 'event', type, created, data: { object } });
  const header = stripe.webhooks.generateTestHeaderString({ payload, secret: 'whsec_test_secret' });
  return app.inject({ method: 'POST', url: '/v1/webhooks/stripe', payload, headers: { 'content-type': 'application/json', 'stripe-signature': header } });
}

describe('stripe webhook', () => {
  it('rejects a bad signature', async () => {
    const res = await app.inject({ method: 'POST', url: '/v1/webhooks/stripe', payload: '{}', headers: { 'content-type': 'application/json', 'stripe-signature': 't=1,v1=bad' } });
    expect(res.statusCode).toBe(400);
  });

  it('upgrades a trial to Starter, then Creator, then ends the plan', async () => {
    const u = await signup(app);
    expect((await u.call('GET', '/v1/me/entitlements')).json()).toMatchObject({ plan: 'trial', watermark: true, max_resolution: 720 });

    const t0 = Math.floor(Date.now() / 1000);
    const created = await deliver('customer.subscription.created', subscription(u.workspaceId, { id: 'sub_up', price: 'price_starter_month' }), t0);
    expect(created.statusCode).toBe(200);
    expect((await u.call('GET', '/v1/me/entitlements')).json()).toMatchObject({ plan: 'starter', status: 'active', watermark: false, max_resolution: 1080, export_seconds_limit: 1800 });

    await deliver('customer.subscription.updated', subscription(u.workspaceId, { id: 'sub_up', price: 'price_creator_month' }), t0 + 10);
    expect((await u.call('GET', '/v1/me/entitlements')).json()).toMatchObject({ plan: 'creator', max_resolution: 2160, max_characters: null });

    // An older event arriving late doesn't undo the upgrade.
    await deliver('customer.subscription.updated', subscription(u.workspaceId, { id: 'sub_up', price: 'price_starter_month' }), t0 + 5);
    expect((await u.call('GET', '/v1/me/entitlements')).json().plan).toBe('creator');

    await deliver('customer.subscription.deleted', subscription(u.workspaceId, { id: 'sub_up', price: 'price_creator_month', status: 'canceled' }), t0 + 20);
    expect((await u.call('GET', '/v1/me/entitlements')).json().status).toBe('canceled');
    const p = (await u.call('POST', '/v1/projects', { title: 'After', form: 'short' })).json().project;
    const res = await u.call('POST', `/v1/projects/${p.id}/exports`, { preset: 'shorts_tiktok_reels', height: 720 });
    expect(res.statusCode).toBe(402);
    expect(res.json().code).toBe('plan_limit_reached');
  });

  it('applies each event once', async () => {
    const u = await signup(app);
    const sub = subscription(u.workspaceId, { id: 'sub_dupe', price: 'price_starter_year' });
    const first = await deliver('customer.subscription.created', sub, undefined, 'evt_same');
    const again = await deliver('customer.subscription.created', sub, undefined, 'evt_same');
    expect(first.json()).toEqual({ received: true });
    expect(again.json()).toEqual({ received: true, duplicate: true });
    const rows = await db.query('SELECT interval FROM subscriptions WHERE provider_subscription_id = $1', ['sub_dupe']);
    expect(rows.rows).toEqual([{ interval: 'year' }]);
  });

  it('sends a paying customer to the billing portal instead of a second checkout', async () => {
    const u = await signup(app);
    await deliver('customer.subscription.created', subscription(u.workspaceId, { id: 'sub_once', price: 'price_starter_month' }));
    const res = await u.call('POST', '/v1/billing/checkout', { plan: 'creator', interval: 'month' });
    expect(res.statusCode).toBe(409);
  });
});

describe('billing page data', () => {
  it('shows the trial, then the paid plan', async () => {
    const u = await signup(app);
    const before = (await u.call('GET', '/v1/billing/subscription')).json();
    expect(before).toMatchObject({ billing_enabled: true, subscription: { plan: 'trial', paid: false } });
    expect(before.available).toEqual(['starter_month', 'starter_year', 'creator_month', 'creator_year']);
    await deliver('customer.subscription.created', subscription(u.workspaceId, { id: 'sub_page', price: 'price_creator_year', cancel: true }));
    expect((await u.call('GET', '/v1/billing/subscription')).json().subscription).toMatchObject({ plan: 'creator', interval: 'year', paid: true, cancel_at_period_end: true });
  });
});

describe('export minutes on yearly plans', () => {
  it('count in monthly windows from the subscription start', () => {
    const sub = { interval: 'year', current_period_start: new Date('2026-01-31T10:00:00Z') };
    expect(usagePeriodStart(sub, new Date('2026-02-15T00:00:00Z')).toISOString()).toBe('2026-01-31T10:00:00.000Z');
    expect(usagePeriodStart(sub, new Date('2026-03-01T00:00:00Z')).toISOString()).toBe('2026-02-28T10:00:00.000Z');
    expect(usagePeriodStart(sub, new Date('2026-12-20T00:00:00Z')).toISOString()).toBe('2026-11-30T10:00:00.000Z');
    expect(usagePeriodStart({ interval: 'month', current_period_start: sub.current_period_start }).toISOString()).toBe('2026-01-31T10:00:00.000Z');
  });
});
