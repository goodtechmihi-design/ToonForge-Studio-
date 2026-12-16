import type { FastifyPluginAsync } from 'fastify';
import Stripe from 'stripe';
import { z } from 'zod';
import { config } from '../config.js';
import type { Db } from '../db.js';
import { requireAuth } from '../lib/auth.js';
import { ProblemError } from '../lib/problem.js';

const checkoutBody = z.object({ plan: z.enum(['starter', 'creator']), interval: z.enum(['month', 'year']) });

function stripeClient(): Stripe {
  if (!config.stripe.secretKey) throw new ProblemError(503, 'feature_not_in_plan', 'Billing is not configured on this server');
  return new Stripe(config.stripe.secretKey);
}

/** Maps a Stripe price id back to our plan and interval. */
function planForPrice(priceId: string): { plan: 'starter' | 'creator'; interval: 'month' | 'year' } | null {
  for (const [key, id] of Object.entries(config.stripe.prices)) {
    if (id && id === priceId) {
      const [plan, interval] = key.split('_') as ['starter' | 'creator', 'month' | 'year'];
      return { plan, interval };
    }
  }
  return null;
}

const STATUS: Record<string, string> = {
  trialing: 'trialing', active: 'active', past_due: 'past_due', unpaid: 'past_due',
  canceled: 'canceled', incomplete: 'past_due', incomplete_expired: 'expired', paused: 'past_due',
};

export async function upsertFromStripe(db: Db, sub: Stripe.Subscription): Promise<void> {
  const workspaceId = sub.metadata.workspace_id;
  const item = sub.items.data[0];
  const mapped = item ? planForPrice(item.price.id) : null;
  if (!workspaceId || !mapped || !item) return;
  // Stripe moved period fields onto items in newer API versions; read either.
  const anySub = sub as unknown as { current_period_start?: number; current_period_end?: number };
  const anyItem = item as unknown as { current_period_start?: number; current_period_end?: number };
  const start = new Date(1000 * (anyItem.current_period_start ?? anySub.current_period_start ?? sub.start_date));
  const end = new Date(1000 * (anyItem.current_period_end ?? anySub.current_period_end ?? sub.start_date));
  await db.query(
    `INSERT INTO subscriptions (workspace_id, plan_id, status, interval, provider, provider_customer_id, provider_subscription_id,
                                current_period_start, current_period_end, cancel_at_period_end)
     VALUES ($1, $2, $3, $4, 'stripe', $5, $6, $7, $8, $9)
     ON CONFLICT (provider_subscription_id) DO UPDATE SET
       plan_id = EXCLUDED.plan_id, status = EXCLUDED.status, interval = EXCLUDED.interval,
       current_period_start = EXCLUDED.current_period_start, current_period_end = EXCLUDED.current_period_end,
       cancel_at_period_end = EXCLUDED.cancel_at_period_end`,
    [workspaceId, mapped.plan, STATUS[sub.status] ?? 'past_due', mapped.interval, String(sub.customer), sub.id, start, end, sub.cancel_at_period_end],
  );
}

export const billingRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app.deps;

  app.post('/billing/checkout', async (req) => {
    const auth = await requireAuth(db, req);
    const body = checkoutBody.parse(req.body);
    const price = config.stripe.prices[`${body.plan}_${body.interval}`];
    const stripe = stripeClient();
    if (!price) throw new ProblemError(503, 'feature_not_in_plan', 'This plan is not available yet');
    const { rows } = await db.query<{ email: string; customer: string | null }>(
      `SELECT u.email, (SELECT provider_customer_id FROM subscriptions WHERE workspace_id = $2 AND provider_customer_id IS NOT NULL LIMIT 1) AS customer
         FROM users u WHERE u.id = $1`,
      [auth.userId, auth.workspaceId],
    );
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      line_items: [{ price, quantity: 1 }],
      customer: rows[0]?.customer ?? undefined,
      customer_email: rows[0]?.customer ? undefined : rows[0]?.email,
      subscription_data: { metadata: { workspace_id: auth.workspaceId } },
      success_url: `${config.webOrigin}/settings/billing?checkout=success`,
      cancel_url: `${config.webOrigin}/pricing?checkout=canceled`,
    });
    return { url: session.url };
  });

  app.post('/billing/portal', async (req) => {
    const auth = await requireAuth(db, req);
    const stripe = stripeClient();
    const { rows } = await db.query<{ provider_customer_id: string }>(
      'SELECT provider_customer_id FROM subscriptions WHERE workspace_id = $1 AND provider_customer_id IS NOT NULL ORDER BY created_at DESC LIMIT 1',
      [auth.workspaceId],
    );
    if (!rows[0]) throw new ProblemError(409, 'feature_not_in_plan', 'You do not have a paid plan yet');
    const session = await stripe.billingPortal.sessions.create({
      customer: rows[0].provider_customer_id,
      return_url: `${config.webOrigin}/settings/billing`,
    });
    return { url: session.url };
  });

  // Stripe webhook needs the raw body for signature verification.
  await app.register(async (hook) => {
    hook.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    hook.post('/webhooks/stripe', async (req, reply) => {
      const stripe = stripeClient();
      const sig = req.headers['stripe-signature'];
      let event: Stripe.Event;
      try {
        event = stripe.webhooks.constructEvent(req.body as Buffer, String(sig), config.stripe.webhookSecret);
      } catch {
        throw new ProblemError(400, 'validation_failed', 'Invalid Stripe signature');
      }
      const fresh = await db.query(
        'INSERT INTO billing_events (provider_event_id, type, payload) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING provider_event_id',
        [event.id, event.type, event],
      );
      if (!fresh.rowCount) return reply.send({ received: true, duplicate: true });
      if (event.type.startsWith('customer.subscription.')) {
        await upsertFromStripe(db, event.data.object as Stripe.Subscription);
      }
      await db.query('UPDATE billing_events SET processed_at = now() WHERE provider_event_id = $1', [event.id]);
      return reply.send({ received: true });
    });
  });
};
