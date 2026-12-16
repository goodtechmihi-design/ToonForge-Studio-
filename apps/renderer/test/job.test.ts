import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runOnce } from '../src/main.js';
import { localStorage } from '../src/storage.js';
import { backgroundPng, probe, toneWav } from './helpers.js';

const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgres://toonforge:toonforge@localhost:5432/toonforge_test';
const dbDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../db');

/** Applies any migrations the API tests haven't already applied, then the idempotent seeds. */
async function migrate(db: pg.Pool) {
  await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  const done = new Set((await db.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
  for (const f of readdirSync(path.join(dbDir, 'migrations')).filter((x) => x.endsWith('.sql')).sort()) {
    if (done.has(f)) continue;
    await db.query(readFileSync(path.join(dbDir, 'migrations', f), 'utf8'));
    await db.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
  }
  for (const f of readdirSync(path.join(dbDir, 'seed')).filter((x) => x.endsWith('.sql')).sort()) {
    await db.query(readFileSync(path.join(dbDir, 'seed', f), 'utf8'));
  }
}

let db: pg.Pool;
const root = mkdtempSync(path.join(tmpdir(), 'tf-store-'));
const storage = localStorage(root);

async function workspace() {
  const u = await db.query<{ id: string }>(`INSERT INTO users (email, display_name) VALUES ($1, 'R') RETURNING id`, [`${Math.random().toString(36).slice(2)}@example.com`]);
  const w = await db.query<{ id: string }>(`INSERT INTO workspaces (name, owner_id) VALUES ('R', $1) RETURNING id`, [u.rows[0]!.id]);
  await db.query(
    `INSERT INTO subscriptions (workspace_id, plan_id, status, interval, current_period_start, current_period_end)
     VALUES ($1, 'trial', 'trialing', 'trial', now(), now() + interval '7 days')`, [w.rows[0]!.id]);
  return w.rows[0]!.id;
}

async function asset(ws: string, kind: string, key: string, mime: string, data: Buffer) {
  await storage.put(key, data, mime);
  const r = await db.query<{ id: string }>(
    `INSERT INTO assets (workspace_id, kind, storage_key, mime, bytes, origin, license_id, uploaded) VALUES ($1, $2, $3, $4, $5, 'user_upload', 'user_owned', true) RETURNING id`,
    [ws, kind, key, mime, data.length]);
  return r.rows[0]!.id;
}

/** Queues an export the way the API does: snapshot, render job, export row, charged minutes. */
async function queueExport(ws: string, doc: unknown, snapshotOverride?: string) {
  const p = await db.query<{ id: string }>(`INSERT INTO projects (workspace_id, title, form, aspect) VALUES ($1, 'R', 'short', '16:9') RETURNING id`, [ws]);
  const s = await db.query<{ id: string }>(`INSERT INTO project_snapshots (project_id, revision, doc) VALUES ($1, 0, $2) RETURNING id`, [p.rows[0]!.id, doc]);
  const snapshotId = snapshotOverride ?? s.rows[0]!.id;
  const j = await db.query<{ id: string }>(
    `INSERT INTO jobs (workspace_id, type, input, priority) VALUES ($1, 'render', $2, 0) RETURNING id`,
    [ws, { project_id: p.rows[0]!.id, snapshot_id: snapshotId, aspect: '16:9', height: 360, watermark: true }]);
  const e = await db.query<{ id: string }>(
    `INSERT INTO exports (project_id, snapshot_id, preset, aspect, height, watermark, duration_ms, seconds_charged, job_id, status)
     VALUES ($1, $2, 'youtube_169', '16:9', 360, true, 2000, 2, $3, 'queued') RETURNING id`, [p.rows[0]!.id, s.rows[0]!.id, j.rows[0]!.id]);
  await db.query(
    `INSERT INTO usage_ledger (workspace_id, meter, delta, reason, ref_id, period_start)
     SELECT $1, 'export_seconds', -2, 'export', $2, current_period_start FROM subscriptions WHERE workspace_id = $1`, [ws, e.rows[0]!.id]);
  return { job: j.rows[0]!.id, exp: e.rows[0]!.id };
}

beforeAll(async () => {
  db = new pg.Pool({ connectionString: TEST_DB, max: 3 });
  await migrate(db);
  // Leave nothing queued from other suites for this one to pick up by mistake.
  await db.query(`UPDATE jobs SET status = 'canceled' WHERE status IN ('queued','running')`);
});
afterAll(async () => { await db.end(); });

describe('render jobs', () => {
  it('renders a queued export and stores the MP4', async () => {
    const ws = await workspace();
    const img = await asset(ws, 'image', `ws/${ws}/bg.png`, 'image/png', backgroundPng(640, 360));
    const bg = await db.query<{ id: string }>(
      `INSERT INTO backgrounds (workspace_id, name, source, aspect, image_asset_id, floor_line) VALUES ($1, 'Park', 'upload', '16:9', $2, '{"y":0.8}') RETURNING id`, [ws, img]);
    const snd = await asset(ws, 'audio', `ws/${ws}/s.wav`, 'audio/wav', toneWav(1));
    const item = await db.query<{ id: string }>(
      `INSERT INTO sound_items (workspace_id, type, category, name, asset_id, duration_ms, tier) VALUES ($1, 'sfx', 'test', 'Beep', $2, 1000, 'limited') RETURNING id`, [ws, snd]);
    const doc = {
      fps: 12, cast: [],
      scenes: [{
        id: 's1', duration_ms: 2000, lighting: 'day', background_id: bg.rows[0]!.id,
        tracks: [{ id: 't', kind: 'sfx', character_id: null, muted: false, gain_db: 0, clips: [{ id: 'c', kind: 'sfx', start_ms: 500, duration_ms: 1000, ref_id: item.rows[0]!.id, params: {} }] }],
      }],
    };
    const { job, exp } = await queueExport(ws, doc);
    expect(await runOnce(db, storage)).toBe(true);

    const j = (await db.query('SELECT status, progress, error FROM jobs WHERE id = $1', [job])).rows[0];
    expect(j).toMatchObject({ status: 'succeeded', progress: 1, error: null });
    const e = (await db.query(
      `SELECT e.status, a.kind, a.mime, a.storage_key, a.width, a.height, a.duration_ms FROM exports e JOIN assets a ON a.id = e.output_asset_id WHERE e.id = $1`, [exp])).rows[0];
    expect(e).toMatchObject({ status: 'ready', kind: 'video', mime: 'video/mp4', storage_key: `ws/${ws}/exports/${exp}.mp4`, width: 640, height: 360, duration_ms: 2000 });
    const file = path.join(root, e.storage_key);
    expect(existsSync(file)).toBe(true);
    expect(probe(file).streams.map((s) => s.codec_name).sort()).toEqual(['aac', 'h264']);
  });

  it('fails for good and refunds the minutes when the snapshot is gone', async () => {
    const ws = await workspace();
    const { job, exp } = await queueExport(ws, { scenes: [], cast: [] }, '00000000-0000-0000-0000-000000000000');
    expect(await runOnce(db, storage)).toBe(true);
    expect((await db.query('SELECT status FROM jobs WHERE id = $1', [job])).rows[0].status).toBe('failed');
    expect((await db.query('SELECT status FROM exports WHERE id = $1', [exp])).rows[0].status).toBe('failed');
    const net = (await db.query(`SELECT sum(delta)::int AS n FROM usage_ledger WHERE workspace_id = $1 AND meter = 'export_seconds'`, [ws])).rows[0].n;
    expect(net).toBe(0);
  });

  it('stops and refunds when the export is canceled mid-render', async () => {
    const ws = await workspace();
    const doc = { fps: 24, cast: [], scenes: [{ id: 's', duration_ms: 120000, lighting: 'night', background_id: null, tracks: [] }] };
    const { job, exp } = await queueExport(ws, doc);
    const running = runOnce(db, storage);
    for (let i = 0; i < 500; i++) {
      const r = (await db.query<{ progress: number }>('SELECT progress FROM jobs WHERE id = $1', [job])).rows[0]!;
      if (r.progress > 0.05) break;
      await new Promise((ok) => setTimeout(ok, 20));
    }
    await db.query(`UPDATE jobs SET status = 'canceled' WHERE id = $1`, [job]);
    await running;
    expect((await db.query('SELECT status FROM jobs WHERE id = $1', [job])).rows[0].status).toBe('canceled');
    expect((await db.query('SELECT status FROM exports WHERE id = $1', [exp])).rows[0].status).toBe('canceled');
    const net = (await db.query(`SELECT sum(delta)::int AS n FROM usage_ledger WHERE workspace_id = $1 AND meter = 'export_seconds'`, [ws])).rows[0].n;
    expect(net).toBe(0);
  });
});
