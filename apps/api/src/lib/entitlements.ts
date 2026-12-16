import type { Entitlements, PlanId } from '@toonforge/shared';
import type { Db, Tx } from '../db.js';
import { ProblemError } from './problem.js';

type Querier = Db | Tx;

interface PlanRow {
  id: PlanId;
  max_resolution: number;
  max_characters: number | null;
  export_minutes_month: number | null;
  watermark: boolean;
  sound_tier: Entitlements['sound_tier'];
  features: Record<string, boolean | number>;
}

interface SubRow {
  plan_id: PlanId;
  interval: 'month' | 'year' | 'trial';
  status: Entitlements['status'];
  current_period_start: Date;
  current_period_end: Date;
}

const UPGRADE: Record<PlanId, PlanId | null> = { trial: 'starter', starter: 'creator', creator: 'studio', studio: null };

/** The workspace's current subscription, treating a lapsed trial as expired. */
async function currentSubscription(q: Querier, workspaceId: string): Promise<SubRow> {
  const { rows } = await q.query<SubRow>(
    // A live paid subscription wins over the trial row and over older, ended subscriptions.
    `SELECT plan_id, status, interval, current_period_start, current_period_end
       FROM subscriptions WHERE workspace_id = $1
      ORDER BY (provider_subscription_id IS NOT NULL AND status IN ('active','trialing','past_due')) DESC, created_at DESC
      LIMIT 1`,
    [workspaceId],
  );
  const sub = rows[0];
  if (!sub) throw new ProblemError(402, 'feature_not_in_plan', 'No active plan', { upgrade_to: 'starter' });
  if (sub.status === 'trialing' && sub.current_period_end < new Date()) sub.status = 'expired';
  return sub;
}

const addMonths = (d: Date, n: number) => {
  const r = new Date(d);
  const day = r.getUTCDate();
  r.setUTCDate(1);
  r.setUTCMonth(r.getUTCMonth() + n);
  const last = new Date(Date.UTC(r.getUTCFullYear(), r.getUTCMonth() + 1, 0)).getUTCDate();
  r.setUTCDate(Math.min(day, last));
  return r;
};

/**
 * Start of the window export minutes are counted in. Minutes are monthly on every plan,
 * so a yearly subscription counts them in monthly windows from its period start.
 */
export function usagePeriodStart(sub: { interval: string; current_period_start: Date }, now = new Date()): Date {
  if (sub.interval !== 'year') return sub.current_period_start;
  let m = 0;
  while (m < 12 && addMonths(sub.current_period_start, m + 1) <= now) m++;
  return addMonths(sub.current_period_start, m);
}

export async function currentUsagePeriod(q: Querier, workspaceId: string): Promise<Date> {
  return usagePeriodStart(await currentSubscription(q, workspaceId));
}

export async function getEntitlements(q: Querier, workspaceId: string): Promise<Entitlements> {
  const sub = await currentSubscription(q, workspaceId);
  const plan = (await q.query<PlanRow>('SELECT * FROM plans WHERE id = $1', [sub.plan_id])).rows[0]!;
  const [{ used_chars }] = (
    await q.query<{ used_chars: number }>(
      `SELECT count(*)::int AS used_chars FROM characters
        WHERE workspace_id = $1 AND deleted_at IS NULL AND status <> 'blocked'`,
      [workspaceId],
    )
  ).rows as [{ used_chars: number }];
  const [{ used_secs }] = (
    await q.query<{ used_secs: number }>(
      `SELECT COALESCE(-sum(delta), 0)::int AS used_secs FROM usage_ledger
        WHERE workspace_id = $1 AND meter = 'export_seconds' AND period_start = $2`,
      [workspaceId, usagePeriodStart(sub)],
    )
  ).rows as [{ used_secs: number }];
  return {
    plan: plan.id,
    status: sub.status,
    period_end: sub.current_period_end.toISOString(),
    max_resolution: plan.max_resolution,
    max_characters: plan.max_characters,
    characters_used: used_chars,
    export_seconds_limit: plan.export_minutes_month === null ? null : plan.export_minutes_month * 60,
    export_seconds_used: used_secs,
    watermark: plan.watermark,
    sound_tier: plan.sound_tier,
    features: plan.features,
  };
}

function assertActive(e: Entitlements) {
  if (e.status === 'expired' || e.status === 'canceled') {
    throw new ProblemError(402, 'plan_limit_reached', 'Your plan has ended. Choose a plan to keep creating.', {
      limit: 'plan_active',
      upgrade_to: 'starter',
    });
  }
}

export function assertCanAddCharacter(e: Entitlements) {
  assertActive(e);
  if (e.max_characters !== null && e.characters_used >= e.max_characters) {
    throw new ProblemError(402, 'plan_limit_reached', `Your plan includes ${e.max_characters} characters.`, {
      limit: 'max_characters',
      max: e.max_characters,
      upgrade_to: UPGRADE[e.plan],
    });
  }
}

export function assertFeature(e: Entitlements, feature: string) {
  assertActive(e);
  if (!e.features[feature]) {
    throw new ProblemError(402, 'feature_not_in_plan', 'This feature is not in your plan.', { feature, upgrade_to: UPGRADE[e.plan] });
  }
}

/** Checks an export against resolution and minutes; returns whether it gets a watermark. */
export function assertCanExport(e: Entitlements, height: number, seconds: number): { watermark: boolean } {
  assertActive(e);
  if (height > e.max_resolution) {
    throw new ProblemError(402, 'feature_not_in_plan', `Your plan exports up to ${e.max_resolution}p.`, {
      feature: 'resolution',
      max: e.max_resolution,
      upgrade_to: UPGRADE[e.plan],
    });
  }
  if (e.export_seconds_limit !== null) {
    const remaining = e.export_seconds_limit - e.export_seconds_used;
    if (seconds > remaining) {
      throw new ProblemError(402, 'quota_exhausted', 'Not enough export minutes left this month.', {
        meter: 'export_seconds',
        remaining,
        needed: seconds,
        upgrade_to: UPGRADE[e.plan],
      });
    }
  }
  return { watermark: e.watermark };
}
