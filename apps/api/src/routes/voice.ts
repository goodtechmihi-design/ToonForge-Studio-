import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { ACTING_INTENSITIES, VOICE_PRESETS, type VoicePresetId } from '@toonforge/shared';
import { withTx, type Db, type Tx } from '../db.js';
import { requireAuth } from '../lib/auth.js';
import { enqueueJob } from '../lib/jobs.js';
import { ProblemError, notFound } from '../lib/problem.js';
import { enforcePromptScreen } from '../lib/safety.js';

const uuid = z.string().uuid();
const presetIds = VOICE_PRESETS.map((p) => p.id) as [VoicePresetId, ...VoicePresetId[]];
const voiceEffect = z.object({
  preset: z.enum(presetIds).default('natural'),
  pitch: z.number().min(-12).max(12).optional(),
  age: z.number().min(-1).max(1).optional(),
});

const lineBody = z.object({
  text: z.string().trim().min(1).max(1000),
  character_id: uuid,
  scene_id: uuid.nullish(),
  direction: z.string().trim().max(200).nullish(),
  position: z.number().int().min(0).optional(),
});
const linePatch = lineBody.partial().extend({ text: z.string().trim().min(1).max(1000).optional() });
const takeBody = z.object({
  asset_id: uuid,
  source: z.enum(['mic', 'upload']).default('mic'),
  voice_effect: voiceEffect.nullish(),
});
const performBody = z.object({ intensity: z.enum(ACTING_INTENSITIES).default('normal') });

const LINE_COLS = 'id, scene_id, character_id, position, text, direction, selected_recording_id';
const REC_COLS = `r.id, r.line_id, r.take_number, r.source, r.raw_asset_id, r.clean_asset_id, r.voice_effect, r.duration_ms,
  r.transcript, r.words, r.status, r.created_at,
  COALESCE((SELECT json_agg(json_build_object('id', p.id, 'rig_id', p.rig_id, 'intensity', p.intensity, 'status', p.status,
      'analysis', p.analysis, 'track_data_asset_id', p.track_data_asset_id) ORDER BY p.created_at)
    FROM performances p WHERE p.recording_id = r.id), '[]'::json) AS performances`;

async function ownProject(q: Db | Tx, workspaceId: string, projectId: string, lock = false) {
  const { rows } = await q.query(
    `SELECT id FROM projects WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL${lock ? ' FOR UPDATE' : ''}`,
    [projectId, workspaceId],
  );
  if (!rows[0]) throw notFound('Project');
}

async function ownLine(q: Db | Tx, workspaceId: string, lineId: string, lock = false) {
  const { rows } = await q.query<{ id: string; project_id: string; character_id: string | null }>(
    `SELECT l.id, l.project_id, l.character_id FROM lines l JOIN projects p ON p.id = l.project_id
      WHERE l.id = $1 AND p.workspace_id = $2 AND p.deleted_at IS NULL${lock ? ' FOR UPDATE OF l' : ''}`,
    [lineId, workspaceId],
  );
  if (!rows[0]) throw notFound('Line');
  return rows[0];
}

async function ownRecording(q: Db | Tx, workspaceId: string, recordingId: string) {
  const { rows } = await q.query(`SELECT ${REC_COLS} FROM recordings r WHERE r.id = $1 AND r.workspace_id = $2`, [recordingId, workspaceId]);
  if (!rows[0]) throw notFound('Recording');
  return rows[0];
}

/** Puts the character in the project's cast with its approved rig. Refuses characters without one. */
async function ensureCast(tx: Tx, workspaceId: string, projectId: string, characterId: string) {
  const { rows } = await tx.query<{ current_rig_id: string | null }>(
    'SELECT current_rig_id FROM characters WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL',
    [characterId, workspaceId],
  );
  if (!rows[0]) throw notFound('Character');
  if (!rows[0].current_rig_id) {
    throw new ProblemError(409, 'validation_failed', 'Approve this character’s rig before giving them lines', { character_id: characterId });
  }
  await tx.query(
    'INSERT INTO project_cast (project_id, character_id, rig_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
    [projectId, characterId, rows[0].current_rig_id],
  );
}

async function checkScene(tx: Tx, projectId: string, sceneId: string | null | undefined) {
  if (!sceneId) return;
  const { rows } = await tx.query('SELECT 1 FROM scenes WHERE id = $1 AND project_id = $2', [sceneId, projectId]);
  if (!rows[0]) throw notFound('Scene');
}

const bump = (tx: Tx, projectId: string) => tx.query('UPDATE projects SET revision = revision + 1, updated_at = now() WHERE id = $1', [projectId]);

export const voiceRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app.deps;

  app.get('/voice-presets', async () => ({ items: VOICE_PRESETS, intensities: ACTING_INTENSITIES }));

  // ---- lines (the script)
  app.get<{ Params: { id: string } }>('/projects/:id/lines', async (req) => {
    const auth = await requireAuth(db, req);
    await ownProject(db, auth.workspaceId, req.params.id);
    const { rows } = await db.query(
      `SELECT ${LINE_COLS.split(', ').map((c) => `l.${c}`).join(', ')},
              (SELECT count(*)::int FROM recordings r WHERE r.line_id = l.id) AS takes,
              (SELECT r.status FROM recordings r WHERE r.id = l.selected_recording_id) AS selected_status
         FROM lines l WHERE l.project_id = $1 ORDER BY l.position, l.id`,
      [req.params.id],
    );
    return { items: rows };
  });

  app.post<{ Params: { id: string } }>('/projects/:id/lines', async (req, reply) => {
    const auth = await requireAuth(db, req);
    const b = lineBody.parse(req.body);
    const line = await withTx(db, async (tx) => {
      await ownProject(tx, auth.workspaceId, req.params.id, true);
      // Dialogue itself isn't screened (characters may mention anything); acting directions are,
      // so a line can't be directed as an impression of a real person or existing character.
      if (b.direction) await enforcePromptScreen(tx, auth.workspaceId, b.direction, { type: 'line_direction' });
      await ensureCast(tx, auth.workspaceId, req.params.id, b.character_id);
      await checkScene(tx, req.params.id, b.scene_id);
      const pos =
        b.position ?? (await tx.query<{ n: number }>('SELECT COALESCE(max(position) + 1, 0)::int AS n FROM lines WHERE project_id = $1', [req.params.id])).rows[0]!.n;
      const { rows } = await tx.query(
        `INSERT INTO lines (project_id, scene_id, character_id, position, text, direction) VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${LINE_COLS}`,
        [req.params.id, b.scene_id ?? null, b.character_id, pos, b.text, b.direction ?? null],
      );
      await bump(tx, req.params.id);
      return rows[0];
    });
    return reply.status(201).send({ line });
  });

  app.patch<{ Params: { lineId: string } }>('/lines/:lineId', async (req) => {
    const auth = await requireAuth(db, req);
    const b = linePatch.parse(req.body);
    return withTx(db, async (tx) => {
      const line = await ownLine(tx, auth.workspaceId, req.params.lineId, true);
      if (b.direction) await enforcePromptScreen(tx, auth.workspaceId, b.direction, { type: 'line_direction', id: line.id });
      if (b.character_id) await ensureCast(tx, auth.workspaceId, line.project_id, b.character_id);
      await checkScene(tx, line.project_id, b.scene_id);
      const { rows } = await tx.query(
        `UPDATE lines SET text = COALESCE($2, text), direction = CASE WHEN $3::boolean THEN $4 ELSE direction END,
                character_id = COALESCE($5, character_id), position = COALESCE($6, position),
                scene_id = CASE WHEN $7::boolean THEN $8::uuid ELSE scene_id END
          WHERE id = $1 RETURNING ${LINE_COLS}`,
        [line.id, b.text ?? null, b.direction !== undefined, b.direction ?? null, b.character_id ?? null, b.position ?? null,
          b.scene_id !== undefined, b.scene_id ?? null],
      );
      await bump(tx, line.project_id);
      return { line: rows[0] };
    });
  });

  app.delete<{ Params: { lineId: string } }>('/lines/:lineId', async (req, reply) => {
    const auth = await requireAuth(db, req);
    await withTx(db, async (tx) => {
      const line = await ownLine(tx, auth.workspaceId, req.params.lineId, true);
      await tx.query("DELETE FROM clips WHERE kind = 'performance' AND params->>'line_id' = $1", [line.id]);
      await tx.query('UPDATE lines SET selected_recording_id = NULL WHERE id = $1', [line.id]);
      await tx.query('DELETE FROM lines WHERE id = $1', [line.id]);
      await bump(tx, line.project_id);
    });
    return reply.status(204).send();
  });

  // ---- takes
  app.get<{ Params: { lineId: string } }>('/lines/:lineId/recordings', async (req) => {
    const auth = await requireAuth(db, req);
    await ownLine(db, auth.workspaceId, req.params.lineId);
    const { rows } = await db.query(`SELECT ${REC_COLS} FROM recordings r WHERE r.line_id = $1 ORDER BY r.take_number DESC`, [req.params.lineId]);
    return { items: rows };
  });

  app.post<{ Params: { lineId: string } }>('/lines/:lineId/recordings', async (req, reply) => {
    const auth = await requireAuth(db, req);
    const b = takeBody.parse(req.body);
    const result = await withTx(db, async (tx) => {
      const line = await ownLine(tx, auth.workspaceId, req.params.lineId, true);
      const { rows: assets } = await tx.query<{ kind: string; uploaded: boolean; moderation: string }>(
        'SELECT kind, uploaded, moderation FROM assets WHERE id = $1 AND workspace_id = $2',
        [b.asset_id, auth.workspaceId],
      );
      const asset = assets[0];
      if (!asset) throw notFound('Upload');
      if (asset.kind !== 'audio') throw new ProblemError(400, 'validation_failed', 'That file is not audio');
      if (!asset.uploaded) throw new ProblemError(409, 'validation_failed', 'Finish the upload before adding the take');
      if (asset.moderation === 'blocked') throw new ProblemError(403, 'content_blocked', 'This recording can’t be used');
      const { rows } = await tx.query<{ id: string }>(
        `INSERT INTO recordings (line_id, workspace_id, take_number, source, raw_asset_id, voice_effect, created_by)
         VALUES ($1, $2, (SELECT COALESCE(max(take_number), 0) + 1 FROM recordings WHERE line_id = $1), $3, $4, $5, $6) RETURNING id`,
        [line.id, auth.workspaceId, b.source, b.asset_id, b.voice_effect ?? null, auth.userId],
      );
      const job = await enqueueJob(tx, auth.workspaceId, 'audio_clean', { recording_id: rows[0]!.id }, 3);
      return { id: rows[0]!.id, job };
    });
    const recording = await ownRecording(db, auth.workspaceId, result.id);
    return reply.status(202).send({ recording, job: result.job });
  });

  app.get<{ Params: { rid: string } }>('/recordings/:rid', async (req) => {
    const auth = await requireAuth(db, req);
    return { recording: await ownRecording(db, auth.workspaceId, req.params.rid) };
  });

  // Re-process a take with a different voice preset (the raw take is kept).
  app.post<{ Params: { rid: string } }>('/recordings/:rid/reprocess', async (req, reply) => {
    const auth = await requireAuth(db, req);
    const b = z.object({ voice_effect: voiceEffect.nullish() }).parse(req.body ?? {});
    await ownRecording(db, auth.workspaceId, req.params.rid);
    const job = await withTx(db, async (tx) => {
      await tx.query("UPDATE recordings SET voice_effect = $2, status = 'uploaded' WHERE id = $1", [req.params.rid, b.voice_effect ?? null]);
      return enqueueJob(tx, auth.workspaceId, 'audio_clean', { recording_id: req.params.rid }, 3);
    });
    return reply.status(202).send({ job });
  });

  app.post<{ Params: { lineId: string } }>('/lines/:lineId/select', async (req) => {
    const auth = await requireAuth(db, req);
    const b = z.object({ recording_id: uuid }).parse(req.body);
    return withTx(db, async (tx) => {
      const line = await ownLine(tx, auth.workspaceId, req.params.lineId, true);
      const { rows } = await tx.query('SELECT 1 FROM recordings WHERE id = $1 AND line_id = $2', [b.recording_id, line.id]);
      if (!rows[0]) throw notFound('Recording');
      await tx.query('UPDATE lines SET selected_recording_id = $2 WHERE id = $1', [line.id, b.recording_id]);
      await bump(tx, line.project_id);
      return { line_id: line.id, selected_recording_id: b.recording_id };
    });
  });

  // ---- acting
  app.post<{ Params: { rid: string } }>('/recordings/:rid/performances', async (req, reply) => {
    const auth = await requireAuth(db, req);
    const b = performBody.parse(req.body ?? {});
    const rec = await ownRecording(db, auth.workspaceId, req.params.rid);
    if (rec.status !== 'ready') throw new ProblemError(409, 'validation_failed', 'This take is still being processed');
    const result = await withTx(db, async (tx) => {
      const line = await ownLine(tx, auth.workspaceId, rec.line_id);
      const { rows: rig } = await tx.query<{ rig_id: string }>(
        'SELECT rig_id FROM project_cast WHERE project_id = $1 AND character_id = $2',
        [line.project_id, line.character_id],
      );
      if (!rig[0]) throw new ProblemError(409, 'validation_failed', 'This line has no character with an approved rig');
      const { rows } = await tx.query<{ id: string }>(
        `INSERT INTO performances (recording_id, rig_id, intensity) VALUES ($1, $2, $3)
         ON CONFLICT (recording_id, rig_id, intensity) DO UPDATE SET status = 'queued' RETURNING id`,
        [rec.id, rig[0].rig_id, b.intensity],
      );
      const job = await enqueueJob(tx, auth.workspaceId, 'perform', { performance_id: rows[0]!.id }, 3);
      return { performance_id: rows[0]!.id, job };
    });
    return reply.status(202).send(result);
  });

  app.get<{ Params: { pid: string } }>('/performances/:pid', async (req) => {
    const auth = await requireAuth(db, req);
    const { rows } = await db.query(
      `SELECT p.id, p.recording_id, p.rig_id, p.intensity, p.status, p.analysis, p.track_data_asset_id
         FROM performances p JOIN recordings r ON r.id = p.recording_id WHERE p.id = $1 AND r.workspace_id = $2`,
      [req.params.pid, auth.workspaceId],
    );
    if (!rows[0]) throw notFound('Performance');
    return { performance: rows[0] };
  });

  app.post<{ Params: { sid: string } }>('/scenes/:sid/reactions', async (req, reply) => {
    const auth = await requireAuth(db, req);
    const { rows } = await db.query(
      'SELECT s.id FROM scenes s JOIN projects p ON p.id = s.project_id WHERE s.id = $1 AND p.workspace_id = $2 AND p.deleted_at IS NULL',
      [req.params.sid, auth.workspaceId],
    );
    if (!rows[0]) throw notFound('Scene');
    const job = await enqueueJob(db, auth.workspaceId, 'reactions', { scene_id: req.params.sid }, 4);
    return reply.status(202).send({ job });
  });
};
