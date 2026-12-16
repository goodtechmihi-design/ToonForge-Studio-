import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { withTx } from '../db.js';
import { requireAuth } from '../lib/auth.js';
import { assertCanAddCharacter, getEntitlements } from '../lib/entitlements.js';
import { enqueueJob } from '../lib/jobs.js';
import { ProblemError, notFound } from '../lib/problem.js';
import { enforcePromptScreen } from '../lib/safety.js';

const bio = z.object({
  personality: z.string().max(1000).optional(),
  catchphrases: z.array(z.string().max(200)).max(20).optional(),
  relationships: z.array(z.object({ character_id: z.string().uuid(), label: z.string().max(60) })).max(30).optional(),
});
const bodyTypeEnum = z.enum(['man', 'woman', 'young_man', 'young_woman', 'teen_boy', 'teen_girl', 'boy', 'girl']);
const createBody = z.object({ name: z.string().min(1).max(80), bio: bio.optional(), body_type: bodyTypeEnum.default('man') });
const patchBody = z.object({
  name: z.string().min(1).max(80).optional(),
  bio: bio.optional(),
  body_type: bodyTypeEnum.optional(),
  default_voice: z.record(z.unknown()).nullable().optional(),
});
const designBody = z
  .object({
    mode: z.enum(['describe', 'draw']),
    prompt: z.string().min(3).max(2000).optional(),
    sketch_asset_id: z.string().uuid().optional(),
    parent_design_id: z.string().uuid().optional(),
  })
  .refine((b) => (b.mode === 'describe' ? Boolean(b.prompt) : Boolean(b.sketch_asset_id)), {
    message: 'describe needs a prompt; draw needs sketch_asset_id',
  });

const COLS = 'id, name, status, body_type, bio, current_rig_id, default_voice, thumbnail_asset_id, created_at, updated_at';

export const characterRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app.deps;

  const load = async (workspaceId: string, id: string) => {
    const { rows } = await db.query(`SELECT ${COLS} FROM characters WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [id, workspaceId]);
    if (!rows[0]) throw notFound('Character');
    return rows[0];
  };

  app.get('/characters', async (req) => {
    const auth = await requireAuth(db, req);
    const { rows } = await db.query(
      `SELECT ${COLS} FROM characters WHERE workspace_id = $1 AND deleted_at IS NULL ORDER BY updated_at DESC`,
      [auth.workspaceId],
    );
    return { items: rows };
  });

  app.post('/characters', async (req, reply) => {
    const auth = await requireAuth(db, req);
    const body = createBody.parse(req.body);
    const character = await withTx(db, async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [auth.workspaceId]);
      assertCanAddCharacter(await getEntitlements(tx, auth.workspaceId));
      const { rows } = await tx.query(
        `INSERT INTO characters (workspace_id, name, bio, body_type) VALUES ($1, $2, $3, $4) RETURNING ${COLS}`,
        [auth.workspaceId, body.name, body.bio ?? {}, body.body_type],
      );
      return rows[0];
    });
    return reply.status(201).send({ character });
  });

  app.get<{ Params: { id: string } }>('/characters/:id', async (req) => {
    const auth = await requireAuth(db, req);
    return { character: await load(auth.workspaceId, req.params.id) };
  });

  app.patch<{ Params: { id: string } }>('/characters/:id', async (req) => {
    const auth = await requireAuth(db, req);
    const body = patchBody.parse(req.body);
    await load(auth.workspaceId, req.params.id);
    const { rows } = await db.query(
      `UPDATE characters SET name = COALESCE($2, name), bio = COALESCE($3, bio),
              default_voice = CASE WHEN $4 THEN $5::jsonb ELSE default_voice END,
              body_type = COALESCE($6, body_type), updated_at = now()
        WHERE id = $1 RETURNING ${COLS}`,
      [req.params.id, body.name ?? null, body.bio ?? null, body.default_voice !== undefined, body.default_voice ?? null, body.body_type ?? null],
    );
    return { character: rows[0] };
  });

  app.delete<{ Params: { id: string } }>('/characters/:id', async (req, reply) => {
    const auth = await requireAuth(db, req);
    await load(auth.workspaceId, req.params.id);
    const used = await db.query(
      `SELECT 1 FROM project_cast pc JOIN projects p ON p.id = pc.project_id
        WHERE pc.character_id = $1 AND p.deleted_at IS NULL LIMIT 1`,
      [req.params.id],
    );
    if (used.rowCount) throw new ProblemError(409, 'validation_failed', 'Remove this character from its projects first');
    await db.query('UPDATE characters SET deleted_at = now() WHERE id = $1', [req.params.id]);
    return reply.status(204).send();
  });

  // Describe or draw generation: 4 options, produced by a char_generate job.
  app.post<{ Params: { id: string } }>('/characters/:id/designs', async (req, reply) => {
    const auth = await requireAuth(db, req);
    const body = designBody.parse(req.body);
    await load(auth.workspaceId, req.params.id);
    if (body.prompt) await enforcePromptScreen(db, auth.workspaceId, body.prompt, { type: 'prompt', id: req.params.id });
    if (body.sketch_asset_id) {
      const ok = await db.query('SELECT 1 FROM assets WHERE id = $1 AND workspace_id = $2 AND uploaded', [body.sketch_asset_id, auth.workspaceId]);
      if (!ok.rowCount) throw notFound('Sketch');
    }
    const result = await withTx(db, async (tx) => {
      const { rows } = await tx.query<{ id: string; status: string }>(
        `INSERT INTO character_designs (character_id, mode, prompt, sketch_asset_id, parent_design_id, status)
         VALUES ($1, $2, $3, $4, $5, 'queued') RETURNING id, status`,
        [req.params.id, body.mode, body.prompt ?? null, body.sketch_asset_id ?? null, body.parent_design_id ?? null],
      );
      const design = rows[0]!;
      const job = await enqueueJob(tx, auth.workspaceId, 'char_generate', { design_id: design.id, character_id: req.params.id, options: 4 });
      return { design, job };
    });
    return reply.status(202).send(result);
  });

  app.get<{ Params: { id: string; designId: string } }>('/characters/:id/designs/:designId', async (req) => {
    const auth = await requireAuth(db, req);
    await load(auth.workspaceId, req.params.id);
    const { rows } = await db.query(
      `SELECT d.id, d.mode, d.prompt, d.status, d.parent_design_id,
              COALESCE(json_agg(json_build_object('idx', o.idx, 'asset_id', o.asset_id, 'selected', o.selected) ORDER BY o.idx)
                       FILTER (WHERE o.id IS NOT NULL), '[]') AS options
         FROM character_designs d LEFT JOIN design_options o ON o.design_id = d.id
        WHERE d.id = $1 AND d.character_id = $2 GROUP BY d.id`,
      [req.params.designId, req.params.id],
    );
    if (!rows[0]) throw notFound('Design');
    return { design: rows[0] };
  });

  app.post<{ Params: { id: string; designId: string; idx: string } }>('/characters/:id/designs/:designId/options/:idx/select', async (req) => {
    const auth = await requireAuth(db, req);
    await load(auth.workspaceId, req.params.id);
    const idx = Number(req.params.idx);
    return withTx(db, async (tx) => {
      const { rows } = await tx.query<{ id: string }>(
        `SELECT o.id FROM design_options o JOIN character_designs d ON d.id = o.design_id
          WHERE o.design_id = $1 AND o.idx = $2 AND d.character_id = $3`,
        [req.params.designId, idx, req.params.id],
      );
      if (!rows[0]) throw notFound('Option');
      await tx.query('UPDATE design_options SET selected = (idx = $2) WHERE design_id = $1', [req.params.designId, idx]);
      return { selected: { design_id: req.params.designId, idx, option_id: rows[0].id } };
    });
  });

  app.post<{ Params: { id: string } }>('/characters/:id/rig', async (req, reply) => {
    const auth = await requireAuth(db, req);
    await load(auth.workspaceId, req.params.id);
    const { rows } = await db.query<{ id: string }>(
      `SELECT o.id FROM design_options o JOIN character_designs d ON d.id = o.design_id
        WHERE d.character_id = $1 AND o.selected ORDER BY d.created_at DESC LIMIT 1`,
      [req.params.id],
    );
    if (!rows[0]) throw new ProblemError(409, 'validation_failed', 'Pick a design option before building the rig');
    const job = await withTx(db, async (tx) => {
      await tx.query(`UPDATE characters SET status = 'rigging', updated_at = now() WHERE id = $1`, [req.params.id]);
      return enqueueJob(tx, auth.workspaceId, 'char_rig', { character_id: req.params.id, option_id: rows[0]!.id });
    });
    return reply.status(202).send({ job });
  });

  app.get<{ Params: { id: string } }>('/characters/:id/rigs', async (req) => {
    const auth = await requireAuth(db, req);
    await load(auth.workspaceId, req.params.id);
    const { rows } = await db.query(
      'SELECT id, version, template, rig_asset_id, approved_at FROM character_rigs WHERE character_id = $1 ORDER BY version DESC',
      [req.params.id],
    );
    return { items: rows };
  });

  app.get<{ Params: { id: string; rigId: string } }>('/characters/:id/rigs/:rigId', async (req) => {
    const auth = await requireAuth(db, req);
    await load(auth.workspaceId, req.params.id);
    const { rows } = await db.query(
      `SELECT r.id, r.version, r.template, r.views, r.visemes, r.approved_at, r.rig_asset_id, r.anchors,
              COALESCE(json_agg(json_build_object('kind', s.kind, 'asset_id', s.asset_id)) FILTER (WHERE s.id IS NOT NULL), '[]') AS sheets
         FROM character_rigs r LEFT JOIN character_sheets s ON s.rig_id = r.id
        WHERE r.id = $1 AND r.character_id = $2 GROUP BY r.id`,
      [req.params.rigId, req.params.id],
    );
    if (!rows[0]) throw notFound('Rig');
    return { rig: rows[0] };
  });

  // Approving locks this rig version as the character's look (consistency lock).
  app.post<{ Params: { id: string; rigId: string } }>('/characters/:id/rigs/:rigId/approve', async (req) => {
    const auth = await requireAuth(db, req);
    await load(auth.workspaceId, req.params.id);
    return withTx(db, async (tx) => {
      const { rows } = await tx.query(
        `UPDATE character_rigs SET approved_at = COALESCE(approved_at, now()) WHERE id = $1 AND character_id = $2 RETURNING id, version, approved_at`,
        [req.params.rigId, req.params.id],
      );
      if (!rows[0]) throw notFound('Rig');
      await tx.query(`UPDATE characters SET current_rig_id = $2, status = 'ready', updated_at = now() WHERE id = $1`, [req.params.id, req.params.rigId]);
      return { rig: rows[0] };
    });
  });
};
