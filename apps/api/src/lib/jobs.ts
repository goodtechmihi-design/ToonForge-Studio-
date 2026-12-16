import type { JobType } from '@toonforge/shared';
import type { Db, Tx } from '../db.js';

export interface JobRow {
  id: string;
  type: JobType;
  status: string;
  progress: number;
  output: unknown;
  error: string | null;
}

/** Inserts a job; the jobs_notify trigger publishes it on the job_events channel. */
export async function enqueueJob(q: Db | Tx, workspaceId: string, type: JobType, input: Record<string, unknown>, priority = 5): Promise<JobRow> {
  const { rows } = await q.query<JobRow>(
    `INSERT INTO jobs (workspace_id, type, input, priority) VALUES ($1, $2, $3, $4)
     RETURNING id, type, status, progress, output, error`,
    [workspaceId, type, input, priority],
  );
  return rows[0]!;
}
