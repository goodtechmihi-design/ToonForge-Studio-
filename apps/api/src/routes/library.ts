import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { withTx } from '../db.js';
import { requireAuth } from '../lib/auth.js';
import { getEntitlements } from '../lib/entitlements.js';
import { enqueueJob } from '../lib/jobs.js';
import { ProblemError, notFound } from '../lib/problem.js';
import { enforcePromptScreen } from '../lib/safety.js';

const TIERS = { limited: 0, core: 1, full: 2 } as const;
const PLANS: Record<string, number> = { trial: 0, starter: 1, creator: 2, studio: 3 };
const aspect = z.enum(['16:9', '9:16']);

const soundQuery = z.object({
  q: z.string().trim().max(100).optional(),
  type: z.enum(['sfx', 'bed', 'music']).optional(),
  category: z.string().max(40).optional(),
});
const bgQuery = z.object({ aspect: aspect.optional() });
const bgGenerate = z.object({ prompt: z.string().trim().min(3).max(500), name: z.string().trim().min(1).max(80).optional(), aspect });
const bgUpload = z.object({ asset_id: z.string().uuid(), name: z.string().trim().min(1).max(80), aspect, tags: z.array(z.string().max(30)).max(10).default([]) });

export const libraryRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app.deps;

  // ---- sounds: the whole library is searchable; sounds outside the plan come back locked (for upgrade prompts).
  app.get('/sounds', async (req) => {
    const auth = await requireAuth(db, req);
    const q = soundQuery.parse(req.query);
    const ent = await getEntitlements(db, auth.workspaceId);
    const { rows } = await db.query<{ tier: keyof typeof TIERS }>(
      `SELECT id, key, type, category, name, tags, asset_id, duration_ms, loopable, sync_event, tier
         FROM sound_items
        WHERE (workspace_id IS NULL OR workspace_id = $1)
          AND ($2::text IS NULL OR search_tsv @@ plainto_tsquery('english', $2) OR name ILIKE '%' || $2 || '%')
          AND ($3::text IS NULL OR type = $3) AND ($4::text IS NULL OR category = $4)
        ORDER BY type, category, name LIMIT 200`,
      [auth.workspaceId, q.q || null, q.type ?? null, q.category ?? null],
    );
    return {
      items: rows.map((r) => ({ ...r, locked: TIERS[r.tier] > TIERS[ent.sound_tier] })),
      tier: ent.sound_tier,
    };
  });

  // ---- backgrounds
  app.get('/backgrounds', async (req) => {
    const auth = await requireAuth(db, req);
    const q = bgQuery.parse(req.query);
    const ent = await getEntitlements(db, auth.workspaceId);
    const { rows } = await db.query<{ workspace_id: string | null; min_plan: string | null }>(
      `SELECT id, key, workspace_id, name, source, prompt, aspect, image_asset_id, floor_line, tags, min_plan, status, created_at
         FROM backgrounds
        WHERE (workspace_id IS NULL AND status = 'ready' OR workspace_id = $1) AND ($2::text IS NULL OR aspect = $2)
        ORDER BY workspace_id NULLS LAST, created_at DESC LIMIT 200`,
      [auth.workspaceId, q.aspect ?? null],
    );
    return {
      items: rows.map((b) => ({
        ...b,
        preset: b.workspace_id === null,
        locked: b.workspace_id === null && !!b.min_plan && (PLANS[b.min_plan] ?? 99) > (PLANS[ent.plan] ?? 0),
      })),
    };
  });

  app.get<{ Params: { id: string } }>('/backgrounds/:id', async (req) => {
    const auth = await requireAuth(db, req);
    const { rows } = await db.query(
      `SELECT id, name, source, prompt, aspect, image_asset_id, floor_line, tags, status FROM backgrounds
        WHERE id = $1 AND (workspace_id = $2 OR workspace_id IS NULL)`,
      [req.params.id, auth.workspaceId],
    );
    if (!rows[0]) throw notFound('Background');
    return { background: rows[0] };
  });

  // Text-to-background: screened prompt, then the worker generates and runs the lookalike check.
  app.post('/backgrounds', async (req, reply) => {
    const auth = await requireAuth(db, req);
    const b = bgGenerate.parse(req.body);
    const ent = await getEntitlements(db, auth.workspaceId);
    if (ent.status === 'expired' || ent.status === 'canceled') {
      throw new ProblemError(402, 'plan_limit_reached', 'Your plan has ended. Choose a plan to keep creating.', { limit: 'plan_active', upgrade_to: 'starter' });
    }
    const result = await withTx(db, async (tx) => {
      await enforcePromptScreen(tx, auth.workspaceId, b.prompt, { type: 'background_prompt' });
      const name = b.name ?? b.prompt.slice(0, 60);
      const { rows } = await tx.query<{ id: string }>(
        `INSERT INTO backgrounds (workspace_id, name, source, prompt, aspect, tags, status)
         VALUES ($1, $2, 'ai_generated', $3, $4, '{}', 'queued') RETURNING id`,
        [auth.workspaceId, name, b.prompt, b.aspect],
      );
      const job = await enqueueJob(tx, auth.workspaceId, 'bg_generate', { background_id: rows[0]!.id }, ent.plan === 'trial' ? 6 : 4);
      return { id: rows[0]!.id, job };
    });
    return reply.status(202).send({ background: { id: result.id, status: 'queued' }, job: result.job });
  });

  // Upload your own background image (moderated like any upload).
  app.post('/backgrounds/upload', async (req, reply) => {
    const auth = await requireAuth(db, req);
    const b = bgUpload.parse(req.body);
    const { rows: a } = await db.query<{ kind: string; uploaded: boolean; moderation: string }>(
      'SELECT kind, uploaded, moderation FROM assets WHERE id = $1 AND workspace_id = $2',
      [b.asset_id, auth.workspaceId],
    );
    if (!a[0]) throw notFound('Upload');
    if (a[0].kind !== 'image' || !a[0].uploaded) throw new ProblemError(400, 'validation_failed', 'Upload a finished PNG, JPEG or WebP image');
    if (a[0].moderation === 'blocked') throw new ProblemError(403, 'content_blocked', 'This image can’t be used');
    const { rows } = await db.query(
      `INSERT INTO backgrounds (workspace_id, name, source, aspect, image_asset_id, floor_line, tags, status)
       VALUES ($1, $2, 'upload', $3, $4, '{"y":0.8}', $5, 'ready') RETURNING id, name, source, aspect, image_asset_id, floor_line, tags, status`,
      [auth.workspaceId, b.name, b.aspect, b.asset_id, b.tags],
    );
    return reply.status(201).send({ background: rows[0] });
  });

  app.patch<{ Params: { id: string } }>('/backgrounds/:id', async (req) => {
    const auth = await requireAuth(db, req);
    const b = z.object({ name: z.string().trim().min(1).max(80).optional(), floor_y: z.number().min(0.3).max(1).optional() }).parse(req.body);
    const { rows } = await db.query(
      `UPDATE backgrounds SET name = COALESCE($3, name),
              floor_line = CASE WHEN $4::real IS NULL THEN floor_line ELSE jsonb_build_object('y', $4::real) END
        WHERE id = $1 AND workspace_id = $2 RETURNING id, name, floor_line`,
      [req.params.id, auth.workspaceId, b.name ?? null, b.floor_y ?? null],
    );
    if (!rows[0]) throw notFound('Background');
    return { background: rows[0] };
  });

  app.delete<{ Params: { id: string } }>('/backgrounds/:id', async (req, reply) => {
    const auth = await requireAuth(db, req);
    const used = await db.query('SELECT 1 FROM scenes WHERE background_id = $1 LIMIT 1', [req.params.id]);
    if (used.rowCount) throw new ProblemError(409, 'validation_failed', 'This background is used in a scene');
    const { rowCount } = await db.query('DELETE FROM backgrounds WHERE id = $1 AND workspace_id = $2', [req.params.id, auth.workspaceId]);
    if (!rowCount) throw notFound('Background');
    return reply.status(204).send();
  });

  // ---- auto sound effects for a scene
  app.post<{ Params: { sid: string } }>('/scenes/:sid/sfx-suggest', async (req, reply) => {
    const auth = await requireAuth(db, req);
    const { rows } = await db.query(
      'SELECT s.id FROM scenes s JOIN projects p ON p.id = s.project_id WHERE s.id = $1 AND p.workspace_id = $2 AND p.deleted_at IS NULL',
      [req.params.sid, auth.workspaceId],
    );
    if (!rows[0]) throw notFound('Scene');
    const ent = await getEntitlements(db, auth.workspaceId);
    const job = await enqueueJob(db, auth.workspaceId, 'sfx_suggest', { scene_id: req.params.sid, sound_tier: ent.sound_tier }, 4);
    return reply.status(202).send({ job });
  });
};
