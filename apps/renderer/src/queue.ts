import type pg from 'pg';

export interface Job { id: string; workspace_id: string; type: string; input: Record<string, unknown>; attempts: number }
export const MAX_ATTEMPTS = 3;

export async function claim(db: pg.Pool | pg.PoolClient, types: string[]): Promise<Job | null> {
  const { rows } = await db.query<Job>(
    `UPDATE jobs SET status = 'running', started_at = now(), attempts = attempts + 1
      WHERE id = (SELECT id FROM jobs WHERE status = 'queued' AND type = ANY($1) ORDER BY priority, created_at FOR UPDATE SKIP LOCKED LIMIT 1)
      RETURNING id, workspace_id, type, input, attempts`,
    [types],
  );
  return rows[0] ?? null;
}

export async function progress(db: pg.Pool, job: Job, value: number) {
  await db.query(`UPDATE jobs SET progress = $2 WHERE id = $1 AND status = 'running'`, [job.id, Math.max(0, Math.min(1, value))]);
}

export async function isCanceled(db: pg.Pool, job: Job) {
  const { rows } = await db.query<{ status: string }>('SELECT status FROM jobs WHERE id = $1', [job.id]);
  return rows[0]?.status === 'canceled';
}

export async function succeed(db: pg.Pool, job: Job, output: unknown) {
  await db.query(`UPDATE jobs SET status = 'succeeded', output = $2, progress = 1, finished_at = now(), error = NULL WHERE id = $1 AND status = 'running'`, [job.id, output]);
}

/** Retries up to MAX_ATTEMPTS unless permanent; on the final failure the export is marked failed and its minutes refunded. */
export async function fail(db: pg.Pool, job: Job, message: string, permanent: boolean) {
  const retry = !permanent && job.attempts < MAX_ATTEMPTS;
  await db.query(
    `UPDATE jobs SET status = $2, error = $3, finished_at = CASE WHEN $2 = 'failed' THEN now() ELSE NULL END WHERE id = $1 AND status = 'running'`,
    [job.id, retry ? 'queued' : 'failed', message.slice(0, 1000)],
  );
  if (retry) return;
  await failExport(db, job.id);
}

/** Marks a job's export failed (or canceled) and refunds the export minutes it was charged, once. */
export async function failExport(db: pg.Pool, jobId: string, status: 'failed' | 'canceled' = 'failed') {
  const { rows } = await db.query<{ id: string; seconds_charged: number }>(
    `UPDATE exports SET status = $2 WHERE job_id = $1 AND status IN ('queued','rendering') RETURNING id, seconds_charged`,
    [jobId, status],
  );
  if (rows[0]) {
    await db.query(
      `INSERT INTO usage_ledger (workspace_id, meter, delta, reason, ref_id, period_start)
       SELECT workspace_id, 'export_seconds', $1, 'refund_failed_render', ref_id, period_start
         FROM usage_ledger WHERE ref_id = $2 AND reason = 'export' LIMIT 1
       ON CONFLICT (ref_id) WHERE reason = 'refund_failed_render' DO NOTHING`,
      [rows[0].seconds_charged, rows[0].id],
    );
  }
}
