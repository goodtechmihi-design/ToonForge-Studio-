import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { EXPORT_PRESETS, type ExportPreset } from '@toonforge/shared';
import { withTx, type Tx } from '../db.js';
import { requireAuth } from '../lib/auth.js';
import { assertCanExport, currentUsagePeriod, getEntitlements } from '../lib/entitlements.js';
import { enqueueJob } from '../lib/jobs.js';
import { applyOps, createDefaultTracks, opsBodySchema } from '../lib/ops.js';
import { ProblemError, notFound } from '../lib/problem.js';

const TEMPLATES: Record<string, string[]> = {
  blank: ['Scene 1'],
  skit: ['Hook', 'Setup', 'Payoff'],
  pov: ['POV'],
  storytime: ['Hook', 'Story', 'Loop ending'],
  reaction: ['Reaction'],
  episode_acts: ['Cold open', 'Act 1', 'Act 2', 'Act 3', 'Tag'],
};

const createBody = z.object({
  title: z.string().min(1).max(120),
  form: z.enum(['short', 'long']),
  aspect: z.enum(['9:16', '16:9']).optional(),
  template: z.enum(Object.keys(TEMPLATES) as [string, ...string[]]).default('blank'),
});
const patchBody = z.object({ title: z.string().min(1).max(120).optional(), aspect: z.enum(['9:16', '16:9']).optional() });
const exportBody = z.object({
  preset: z.enum(Object.keys(EXPORT_PRESETS) as [ExportPreset, ...ExportPreset[]]),
  height: z.union([z.literal(720), z.literal(1080), z.literal(2160)]),
});

const COLS = 'id, title, form, aspect, fps, template, revision, thumbnail_asset_id, created_at, updated_at';

/** Full project document: the shape the editor loads and snapshots store. */
export async function loadProjectDoc(q: Tx | import('../db.js').Db, projectId: string) {
  const project = (await q.query(`SELECT ${COLS} FROM projects WHERE id = $1`, [projectId])).rows[0];
  const scenes = (
    await q.query(
      `SELECT s.id, s.position, s.name, s.background_id, s.lighting, s.duration_ms, s.act,
              COALESCE((SELECT json_agg(json_build_object(
                  'id', t.id, 'kind', t.kind, 'character_id', t.character_id, 'position', t.position,
                  'muted', t.muted, 'locked', t.locked, 'gain_db', t.gain_db,
                  'clips', COALESCE((SELECT json_agg(json_build_object(
                      'id', c.id, 'kind', c.kind, 'start_ms', c.start_ms, 'duration_ms', c.duration_ms,
                      'ref_id', c.ref_id, 'params', c.params, 'auto_source', c.auto_source) ORDER BY c.start_ms)
                    FROM clips c WHERE c.track_id = t.id), '[]'::json)) ORDER BY t.position)
                FROM tracks t WHERE t.scene_id = s.id), '[]'::json) AS tracks
         FROM scenes s WHERE s.project_id = $1 ORDER BY s.position`,
      [projectId],
    )
  ).rows;
  const cast = (await q.query('SELECT character_id, rig_id, voice FROM project_cast WHERE project_id = $1', [projectId])).rows;
  const lines = (
    await q.query(
      'SELECT id, scene_id, character_id, position, text, direction, selected_recording_id FROM lines WHERE project_id = $1 ORDER BY position',
      [projectId],
    )
  ).rows;
  return { ...project, scenes, cast, lines };
}

export const projectRoutes: FastifyPluginAsync = async (app) => {
  const { db, storage } = app.deps;

  const owned = async (workspaceId: string, id: string) => {
    const { rows } = await db.query(`SELECT ${COLS} FROM projects WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [id, workspaceId]);
    if (!rows[0]) throw notFound('Project');
    return rows[0] as { id: string; revision: string; aspect: '9:16' | '16:9'; title: string };
  };

  app.get<{ Querystring: { limit?: string; cursor?: string } }>('/projects', async (req) => {
    const auth = await requireAuth(db, req);
    const limit = Math.min(Number(req.query.limit ?? 50) || 50, 100);
    const cursor = req.query.cursor ? new Date(req.query.cursor) : null;
    const { rows } = await db.query(
      `SELECT ${COLS} FROM projects
        WHERE workspace_id = $1 AND deleted_at IS NULL AND ($2::timestamptz IS NULL OR updated_at < $2)
        ORDER BY updated_at DESC LIMIT $3`,
      [auth.workspaceId, cursor, limit + 1],
    );
    const items = rows.slice(0, limit);
    return { items, next_cursor: rows.length > limit ? (items.at(-1)!.updated_at as Date).toISOString() : null };
  });

  app.post('/projects', async (req, reply) => {
    const auth = await requireAuth(db, req);
    const body = createBody.parse(req.body);
    const aspect = body.aspect ?? (body.form === 'short' ? '9:16' : '16:9');
    const id = await withTx(db, async (tx) => {
      const { rows } = await tx.query<{ id: string }>(
        'INSERT INTO projects (workspace_id, title, form, aspect, template) VALUES ($1, $2, $3, $4, $5) RETURNING id',
        [auth.workspaceId, body.title, body.form, aspect, body.template],
      );
      const projectId = rows[0]!.id;
      for (const [pos, name] of TEMPLATES[body.template]!.entries()) {
        const scene = await tx.query<{ id: string }>(
          'INSERT INTO scenes (project_id, position, name, act) VALUES ($1, $2, $3, $4) RETURNING id',
          [projectId, pos, name, body.template === 'blank' ? null : name.toLowerCase().replace(/\s+/g, '_')],
        );
        await createDefaultTracks(tx, scene.rows[0]!.id);
      }
      return projectId;
    });
    return reply.status(201).send({ project: await loadProjectDoc(db, id) });
  });

  app.get<{ Params: { id: string } }>('/projects/:id', async (req) => {
    const auth = await requireAuth(db, req);
    await owned(auth.workspaceId, req.params.id);
    return { project: await loadProjectDoc(db, req.params.id) };
  });

  app.patch<{ Params: { id: string } }>('/projects/:id', async (req) => {
    const auth = await requireAuth(db, req);
    const body = patchBody.parse(req.body);
    await owned(auth.workspaceId, req.params.id);
    const { rows } = await db.query(
      `UPDATE projects SET title = COALESCE($2, title), aspect = COALESCE($3, aspect), updated_at = now() WHERE id = $1 RETURNING ${COLS}`,
      [req.params.id, body.title ?? null, body.aspect ?? null],
    );
    return { project: rows[0] };
  });

  app.delete<{ Params: { id: string } }>('/projects/:id', async (req, reply) => {
    const auth = await requireAuth(db, req);
    await owned(auth.workspaceId, req.params.id);
    await db.query('UPDATE projects SET deleted_at = now() WHERE id = $1', [req.params.id]);
    return reply.status(204).send();
  });

  // Batched timeline edits with optimistic concurrency (If-Match: <revision>).
  app.post<{ Params: { id: string } }>('/projects/:id/ops', async (req) => {
    const auth = await requireAuth(db, req);
    const ifMatch = req.headers['if-match'];
    if (!ifMatch) throw new ProblemError(428, 'validation_failed', 'If-Match header with the project revision is required');
    const { ops } = opsBodySchema.parse(req.body);
    await owned(auth.workspaceId, req.params.id);
    return withTx(db, async (tx) => {
      const { rows } = await tx.query<{ revision: string }>('SELECT revision FROM projects WHERE id = $1 FOR UPDATE', [req.params.id]);
      const current = rows[0]!.revision;
      if (String(ifMatch).replace(/"/g, '') !== String(current)) {
        throw new ProblemError(409, 'revision_conflict', 'The project changed since you loaded it', { revision: Number(current) });
      }
      const ent = await getEntitlements(tx, auth.workspaceId);
      const created = await applyOps(tx, req.params.id, ops, { workspaceId: auth.workspaceId, plan: ent.plan, soundTier: ent.sound_tier });
      const next = await tx.query<{ revision: string }>(
        'UPDATE projects SET revision = revision + 1, updated_at = now() WHERE id = $1 RETURNING revision',
        [req.params.id],
      );
      return { revision: Number(next.rows[0]!.revision), created };
    });
  });

  app.get<{ Params: { id: string } }>('/projects/:id/snapshots', async (req) => {
    const auth = await requireAuth(db, req);
    await owned(auth.workspaceId, req.params.id);
    const { rows } = await db.query(
      'SELECT id, revision, label, created_at FROM project_snapshots WHERE project_id = $1 ORDER BY created_at DESC LIMIT 100',
      [req.params.id],
    );
    return { items: rows };
  });

  app.post<{ Params: { id: string } }>('/projects/:id/snapshots', async (req, reply) => {
    const auth = await requireAuth(db, req);
    const label = z.object({ label: z.string().max(80).nullish() }).parse(req.body ?? {}).label ?? null;
    await owned(auth.workspaceId, req.params.id);
    const doc = await loadProjectDoc(db, req.params.id);
    const { rows } = await db.query(
      'INSERT INTO project_snapshots (project_id, revision, label, doc, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id, revision, label, created_at',
      [req.params.id, doc.revision, label, doc, auth.userId],
    );
    return reply.status(201).send({ snapshot: rows[0] });
  });

  // Export: freeze a snapshot, check plan and quota, debit seconds, queue the render.
  app.post<{ Params: { id: string } }>('/projects/:id/exports', async (req, reply) => {
    const auth = await requireAuth(db, req);
    const body = exportBody.parse(req.body);
    const project = await owned(auth.workspaceId, req.params.id);
    const preset = EXPORT_PRESETS[body.preset];
    if (preset.aspect !== project.aspect) {
      throw new ProblemError(400, 'validation_failed', `This project is ${project.aspect}; pick a ${project.aspect} preset`);
    }
    const doc = await loadProjectDoc(db, req.params.id);
    const durationMs = (doc.scenes as { duration_ms: number }[]).reduce((sum, s) => sum + s.duration_ms, 0);
    const seconds = Math.ceil(durationMs / 1000);
    if (seconds === 0) throw new ProblemError(400, 'validation_failed', 'Add a scene before exporting');
    const result = await withTx(db, async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [auth.workspaceId]);
      const ent = await getEntitlements(tx, auth.workspaceId);
      const { watermark } = assertCanExport(ent, body.height, seconds);
      const snap = await tx.query<{ id: string }>(
        `INSERT INTO project_snapshots (project_id, revision, label, doc, created_by) VALUES ($1, $2, 'export', $3, $4) RETURNING id`,
        [req.params.id, doc.revision, doc, auth.userId],
      );
      const job = await enqueueJob(tx, auth.workspaceId, 'render', {
        project_id: req.params.id,
        snapshot_id: snap.rows[0]!.id,
        aspect: project.aspect,
        height: body.height,
        watermark,
      }, ent.plan === 'trial' ? 7 : 5);
      const exp = await tx.query(
        `INSERT INTO exports (project_id, snapshot_id, preset, aspect, height, watermark, duration_ms, seconds_charged, job_id, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'queued')
         RETURNING id, preset, aspect, height, watermark, duration_ms, seconds_charged, status`,
        [req.params.id, snap.rows[0]!.id, body.preset, project.aspect, body.height, watermark, durationMs, seconds, job.id],
      );
      await tx.query(
        `INSERT INTO usage_ledger (workspace_id, meter, delta, reason, ref_id, period_start) VALUES ($1, 'export_seconds', $2, 'export', $3, $4)`,
        [auth.workspaceId, -seconds, exp.rows[0].id, await currentUsagePeriod(tx, auth.workspaceId)],
      );
      return { export: exp.rows[0], job };
    });
    return reply.status(202).send(result);
  });

  app.get<{ Querystring: { project_id?: string } }>('/exports', async (req) => {
    const auth = await requireAuth(db, req);
    const projectId = req.query.project_id && /^[0-9a-f-]{36}$/i.test(req.query.project_id) ? req.query.project_id : null;
    const { rows } = await db.query(
      `SELECT e.id, e.project_id, p.title, e.preset, e.aspect, e.height, e.watermark, e.duration_ms, e.seconds_charged, e.status,
              e.job_id, COALESCE(j.progress, 0) AS progress, e.created_at
         FROM exports e JOIN projects p ON p.id = e.project_id LEFT JOIN jobs j ON j.id = e.job_id
        WHERE p.workspace_id = $1 AND ($2::uuid IS NULL OR e.project_id = $2)
        ORDER BY e.created_at DESC LIMIT 100`,
      [auth.workspaceId, projectId],
    );
    return { items: rows };
  });

  /** Stops an export. A queued one is refunded here; a rendering one is refunded by the renderer when it stops. */
  app.post<{ Params: { id: string } }>('/exports/:id/cancel', async (req) => {
    const auth = await requireAuth(db, req);
    return withTx(db, async (tx) => {
      const { rows } = await tx.query<{ id: string; job_id: string; status: string; seconds_charged: number }>(
        `SELECT e.id, e.job_id, e.status, e.seconds_charged FROM exports e JOIN projects p ON p.id = e.project_id
          WHERE e.id = $1 AND p.workspace_id = $2 FOR UPDATE OF e`,
        [req.params.id, auth.workspaceId],
      );
      const exp = rows[0];
      if (!exp) throw notFound('Export');
      if (exp.status !== 'queued' && exp.status !== 'rendering') throw new ProblemError(409, 'validation_failed', 'This export has already finished');
      const job = await tx.query<{ was: string }>(
        `UPDATE jobs SET status = 'canceled', finished_at = now() FROM (SELECT status AS was FROM jobs WHERE id = $1 FOR UPDATE) old
          WHERE id = $1 AND status IN ('queued','running') RETURNING old.was`,
        [exp.job_id],
      );
      if (job.rows[0]?.was !== 'running') {
        await tx.query(`UPDATE exports SET status = 'canceled' WHERE id = $1`, [exp.id]);
        await tx.query(
          `INSERT INTO usage_ledger (workspace_id, meter, delta, reason, ref_id, period_start)
           SELECT workspace_id, 'export_seconds', $1, 'refund_failed_render', ref_id, period_start
             FROM usage_ledger WHERE ref_id = $2 AND reason = 'export' LIMIT 1
           ON CONFLICT (ref_id) WHERE reason = 'refund_failed_render' DO NOTHING`,
          [exp.seconds_charged, exp.id],
        );
        return { export: { id: exp.id, status: 'canceled' } };
      }
      return { export: { id: exp.id, status: 'canceling' } };
    });
  });

  app.get<{ Params: { id: string } }>('/exports/:id/download', async (req) => {
    const auth = await requireAuth(db, req);
    const { rows } = await db.query<{ status: string; storage_key: string | null }>(
      `SELECT e.status, a.storage_key FROM exports e JOIN projects p ON p.id = e.project_id
         LEFT JOIN assets a ON a.id = e.output_asset_id
        WHERE e.id = $1 AND p.workspace_id = $2`,
      [req.params.id, auth.workspaceId],
    );
    const row = rows[0];
    if (!row) throw notFound('Export');
    if (row.status !== 'ready' || !row.storage_key) throw new ProblemError(409, 'validation_failed', 'This export is not ready yet');
    return { url: await storage.presignGet(row.storage_key, 3600), expires_in: 3600 };
  });
};
