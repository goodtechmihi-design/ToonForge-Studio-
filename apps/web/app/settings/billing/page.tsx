'use client';
import { Suspense, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import type { Entitlements } from '@toonforge/shared';
import { api, ApiError } from '@/lib/api';

interface Sub { plan: string; status: string; interval: string; current_period_end: string; cancel_at_period_end: boolean; paid: boolean }
interface BillingInfo { subscription: Sub | null; billing_enabled: boolean; available: string[] }

const PLANS = [
  { id: 'starter', name: 'Starter', month: 9.99, year: 99.9, points: ['Up to 1080p, no watermark', '10 characters', '30 export minutes / month', 'Core SFX library'] },
  { id: 'creator', name: 'Creator', month: 24.99, year: 249.9, points: ['Up to 4K, no watermark', 'Unlimited characters', '120 export minutes / month', 'Full SFX and music library, licensed AI voices'] },
] as const;
const NAMES: Record<string, string> = { trial: 'Free Trial', starter: 'Starter', creator: 'Creator', studio: 'Studio' };

function Billing() {
  const router = useRouter();
  const params = useSearchParams();
  const [info, setInfo] = useState<BillingInfo | null>(null);
  const [ent, setEnt] = useState<Entitlements | null>(null);
  const [period, setPeriod] = useState<'month' | 'year'>('month');
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [b, e] = await Promise.all([api<BillingInfo>('/billing/subscription'), api<Entitlements>('/me/entitlements')]);
      setInfo(b);
      setEnt(e);
    } catch (err) {
      if (err instanceof ApiError && err.problem.code === 'unauthenticated') router.push('/login');
      else setMessage('Could not load billing.');
    }
  }, [router]);
  useEffect(() => { void load(); }, [load]);

  // Stripe sends the webhook a moment after checkout; check a few times so the new plan shows up.
  useEffect(() => {
    if (params.get('checkout') !== 'success') return;
    let n = 0;
    const timer = window.setInterval(() => {
      n++;
      void load();
      if (n >= 10) window.clearInterval(timer);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [params, load]);

  async function go(path: string, json?: unknown) {
    setBusy(path);
    setMessage(null);
    try {
      const { url } = await api<{ url: string }>(path, { method: 'POST', json });
      window.location.assign(url);
    } catch (err) {
      setMessage(err instanceof ApiError ? err.message : 'Could not open billing.');
      setBusy(null);
    }
  }

  const sub = info?.subscription;
  const paid = Boolean(sub?.paid && ['active', 'trialing', 'past_due'].includes(sub.status));
  const ended = ent?.status === 'expired' || ent?.status === 'canceled';
  return (
    <main className="wrap">
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <h1 style={{ margin: 0 }}>Plan and billing</h1>
        <Link className="btn secondary" href="/home">Back to studio</Link>
      </header>
      {params.get('checkout') === 'success' && <p className="banner" role="status">Thanks! Your plan updates as soon as Stripe confirms the payment.</p>}
      {message && <p className="error" role="alert">{message}</p>}

      {sub && ent && (
        <section className="card" style={{ marginTop: 20 }} aria-label="Current plan">
          <h2 style={{ marginTop: 0 }}>{NAMES[sub.plan] ?? sub.plan}{sub.interval === 'year' ? ' (yearly)' : sub.interval === 'month' ? ' (monthly)' : ''}</h2>
          <p>
            {ended && 'Your plan has ended. Choose a plan to keep creating; your characters and projects are safe.'}
            {!ended && sub.status === 'trialing' && !sub.paid && `Free trial ends ${new Date(sub.current_period_end).toLocaleDateString()}.`}
            {paid && !sub.cancel_at_period_end && `Renews ${new Date(sub.current_period_end).toLocaleDateString()}.`}
            {paid && sub.cancel_at_period_end && `Canceled. Your plan stays on until ${new Date(sub.current_period_end).toLocaleDateString()}.`}
            {sub.status === 'past_due' && ' Your last payment failed. Update your card in Manage billing to keep your plan.'}
          </p>
          <p className="muted">
            Export time used this month: {Math.ceil(ent.export_seconds_used / 60)}{ent.export_seconds_limit !== null ? ` of ${ent.export_seconds_limit / 60}` : ''} minutes.
          </p>
          {paid && <button className="btn" disabled={busy !== null} onClick={() => go('/billing/portal')}>Manage billing (change plan, card, cancel)</button>}
        </section>
      )}

      {!paid && (
        <>
          <h2>Choose a plan</h2>
          {info && !info.billing_enabled && <p className="banner">Payments are not switched on for this server yet.</p>}
          <div role="radiogroup" aria-label="Billing period" style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
            {(['month', 'year'] as const).map((i) => (
              <button key={i} role="radio" aria-checked={period === i} className={`btn ${period === i ? '' : 'secondary'}`} onClick={() => setPeriod(i)}>
                {i === 'month' ? 'Monthly' : 'Yearly (2 months free)'}
              </button>
            ))}
          </div>
          <div className="grid">
            {PLANS.map((p) => {
              const can = Boolean(info?.billing_enabled && info.available.includes(`${p.id}_${period}`));
              return (
                <section key={p.id} className="card" aria-labelledby={`buy-${p.id}`} style={{ outline: params.get('plan') === p.id ? '3px solid var(--accent)' : undefined }}>
                  <h3 id={`buy-${p.id}`} style={{ marginTop: 0 }}>{p.name}</h3>
                  <p style={{ fontSize: 26, fontWeight: 800, margin: '8px 0' }}>{period === 'month' ? `$${p.month}/mo` : `$${p.year}/yr`}</p>
                  <ul className="muted" style={{ paddingLeft: 18, lineHeight: 1.7 }}>{p.points.map((x) => <li key={x}>{x}</li>)}</ul>
                  <button className="btn" disabled={!can || busy !== null} onClick={() => go('/billing/checkout', { plan: p.id, interval: period })}>
                    {busy === '/billing/checkout' ? 'Opening checkout…' : `Choose ${p.name}`}
                  </button>
                </section>
              );
            })}
          </div>
          <p className="muted" style={{ marginTop: 16 }}>Payments are handled by Stripe. You can change or cancel your plan any time.</p>
        </>
      )}
    </main>
  );
}

export default function BillingPage() {
  return <Suspense fallback={<main className="wrap"><p className="muted">Loading…</p></main>}><Billing /></Suspense>;
}
