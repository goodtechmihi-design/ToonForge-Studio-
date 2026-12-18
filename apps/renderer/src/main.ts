import { rm } from 'node:fs/promises';
import pg from 'pg';
import { loadMedia, type SnapshotDoc } from './media.js';
import { claim, fail, failExport, isCanceled, progress, succeed, type Job } from './queue.js';
import { CanceledError, readOutput, renderExport } from './render.js';
import { storageFromEnv, type Storage } from './storage.js';

/** Errors that will fail the same way on every retry. */
export class PermanentError extends Error {}

export async function handleRender(db: pg.Pool, storage: Storage, job: Job): Promise<unknown> {
  const input = job.input as { snapshot_id: string; aspect: '9:16' | '16:9'; height: number; watermark: boolean };
  const snap = await db.query<{ doc: SnapshotDoc }>(
    `SELECT s.doc FROM project_snapshots s JOIN projects p ON p.id = s.project_id WHERE s.id = $1 AND p.workspace_id = $2`,
    [input.snapshot_id, job.workspace_id],
  );
  if (!snap.rows[0]) throw new PermanentError('snapshot not found');
  const doc = snap.rows[0].doc;
  if (!doc.scenes?.length) throw new PermanentError('the project has no scenes');
  await db.query(`UPDATE exports SET status = 'rendering' WHERE job_id = $1`, [job.id]);
  await progress(db, job, 0.02);

  const media = await loadMedia(db, storage, job.workspace_id, doc);
  const res = await renderExport(doc, media, {
    aspect: input.aspect,
    height: input.height,
    watermark: input.watermark,
    readAsset: async (id) => {
      const key = media.keys[id];
      if (!key) throw new Error(`asset ${id} has no stored file`);
      return storage.get(key);
    },
    onProgress: async (p) => {
      if (await isCanceled(db, job)) return false;
      await progress(db, job, p);
      return true;
    },
  });
  try {
    const data = await readOutput(res.file);
    const exp = await db.query<{ id: string }>('SELECT id FROM exports WHERE job_id = $1', [job.id]);
    const exportId = exp.rows[0]?.id ?? job.id;
    const key = `ws/${job.workspace_id}/exports/${exportId}.mp4`;
    await storage.put(key, data, 'video/mp4');
    const asset = await db.query<{ id: string }>(
      `INSERT INTO assets (workspace_id, kind, storage_key, mime, bytes, width, height, duration_ms, origin, license_id, moderation, uploaded)
       VALUES ($1, 'video', $2, 'video/mp4', $3, $4, $5, $6, 'system', 'user_owned', 'approved', true) RETURNING id`,
      [job.workspace_id, key, data.length, res.width, res.height, res.duration_ms],
    );
    await db.query(`UPDATE exports SET status = 'ready', output_asset_id = $2 WHERE job_id = $1`, [job.id, asset.rows[0]!.id]);
    return { export_id: exportId, asset_id: asset.rows[0]!.id, bytes: data.length };
  } finally {
    await rm(res.dir, { recursive: true, force: true });
  }
}

export async function runOnce(db: pg.Pool, storage: Storage): Promise<boolean> {
  const job = await claim(db, ['render']);
  if (!job) return false;
  try {
    const output = await handleRender(db, storage, job);
    await succeed(db, job, output);
  } catch (e) {
    if (e instanceof CanceledError) {
      await failExport(db, job.id, 'canceled');
    } else {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`render ${job.id} failed (attempt ${job.attempts}): ${msg}`);
      await fail(db, job, msg, e instanceof PermanentError);
    }
  }
  return true;
}

async function main() {
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
  const storage = storageFromEnv();
  let stopping = false;
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { stopping = true; });
  console.log('renderer: waiting for render jobs');
  while (!stopping) {
    let did = false;
    try { did = await runOnce(db, storage); } catch (e) { console.error('renderer loop error', e); }
    if (!did) await new Promise((r) => setTimeout(r, 1000));
  }
  await db.end();
}

if (import.meta.url === `file://${process.argv[1]}`) void main();
