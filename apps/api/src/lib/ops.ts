import { z } from 'zod';
import type { TimelineOp } from '@toonforge/shared';
import type { Tx } from '../db.js';
import { ProblemError } from './problem.js';

const uuid = z.string().uuid();
const ms = z.number().int().min(0).max(4 * 3600 * 1000);
const trackKind = z.enum(['camera', 'character', 'dialogue', 'sfx', 'bed', 'music', 'caption']);
const clipKind = z.enum(['performance', 'action', 'placement', 'keyframes', 'sfx', 'bed', 'music', 'camera', 'caption']);
const lighting = z.enum(['day', 'night', 'sunset', 'rain', 'flashback']);
const params = z.record(z.unknown());

export const opSchema: z.ZodType<TimelineOp> = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('clip.add'),
    track_id: uuid,
    client_id: z.string().max(64).optional(),
    clip: z.object({ kind: clipKind, start_ms: ms, duration_ms: ms.min(1), ref_id: uuid.nullish(), params: params.optional() }),
  }),
  z.object({ op: z.literal('clip.move'), clip_id: uuid, start_ms: ms, track_id: uuid.optional() }),
  z.object({ op: z.literal('clip.trim'), clip_id: uuid, start_ms: ms.optional(), duration_ms: ms.min(1) }),
  z.object({ op: z.literal('clip.update'), clip_id: uuid, params }),
  z.object({ op: z.literal('clip.remove'), clip_id: uuid }),
  z.object({ op: z.literal('track.add'), scene_id: uuid, kind: trackKind, character_id: uuid.nullish() }),
  z.object({ op: z.literal('track.update'), track_id: uuid, muted: z.boolean().optional(), locked: z.boolean().optional(), gain_db: z.number().min(-60).max(12).optional() }),
  z.object({ op: z.literal('scene.add'), name: z.string().min(1).max(120), background_id: uuid.nullish(), duration_ms: ms.min(1).optional() }),
  z.object({ op: z.literal('scene.update'), scene_id: uuid, name: z.string().min(1).max(120).optional(), background_id: uuid.nullish(), lighting: lighting.optional(), duration_ms: ms.min(1).optional() }),
  z.object({ op: z.literal('scene.reorder'), scene_ids: z.array(uuid).min(1) }),
  z.object({ op: z.literal('scene.remove'), scene_id: uuid }),
]) as z.ZodType<TimelineOp>;

export const opsBodySchema = z.object({ ops: z.array(opSchema).min(1).max(200) });

const gone = (what: string) => new ProblemError(404, 'not_found', `${what} not found in this project`);

export interface OpsContext {
  workspaceId: string;
  plan: string;
  soundTier: 'limited' | 'core' | 'full';
}

const TIER_RANK = { limited: 0, core: 1, full: 2 } as const;
const PLAN_RANK: Record<string, number> = { trial: 0, starter: 1, creator: 2, studio: 3 };

/** Applies ops in order inside the caller's transaction. Returns ids created by add ops, keyed by op index. */
export async function applyOps(tx: Tx, projectId: string, ops: TimelineOp[], ctx: OpsContext): Promise<Record<number, string>> {
  const created: Record<number, string> = {};

  // Anything a clip, track or scene points at must be this workspace's, or library content the plan includes.
  const assertRef = async (kind: string, refId: string | null | undefined) => {
    if (!refId) return;
    if (kind === 'sfx' || kind === 'bed' || kind === 'music') {
      const { rows } = await tx.query<{ tier: keyof typeof TIER_RANK; workspace_id: string | null }>(
        'SELECT tier, workspace_id FROM sound_items WHERE id = $1',
        [refId],
      );
      const s = rows[0];
      if (!s || (s.workspace_id && s.workspace_id !== ctx.workspaceId)) throw gone('Sound');
      if (!s.workspace_id && TIER_RANK[s.tier] > TIER_RANK[ctx.soundTier]) {
        throw new ProblemError(402, 'feature_not_in_plan', 'That sound is in a bigger plan’s library', { feature: 'sound_library', upgrade_to: s.tier === 'full' ? 'creator' : 'starter' });
      }
    } else if (kind === 'performance') {
      const { rowCount } = await tx.query(
        'SELECT 1 FROM performances p JOIN recordings r ON r.id = p.recording_id WHERE p.id = $1 AND r.workspace_id = $2',
        [refId, ctx.workspaceId],
      );
      if (rowCount !== 1) throw gone('Performance');
    } else {
      throw new ProblemError(400, 'validation_failed', `A ${kind} clip doesn't take ref_id`);
    }
  };
  const assertBackground = async (bgId: string | null | undefined) => {
    if (!bgId) return;
    const { rows } = await tx.query<{ workspace_id: string | null; min_plan: string | null; status: string }>(
      'SELECT workspace_id, min_plan, status FROM backgrounds WHERE id = $1',
      [bgId],
    );
    const b = rows[0];
    if (!b || (b.workspace_id && b.workspace_id !== ctx.workspaceId) || b.status !== 'ready') throw gone('Background');
    if (!b.workspace_id && b.min_plan && (PLAN_RANK[b.min_plan] ?? 99) > (PLAN_RANK[ctx.plan] ?? 0)) {
      throw new ProblemError(402, 'feature_not_in_plan', 'That background is in a bigger plan', { feature: 'background_pack', upgrade_to: b.min_plan });
    }
  };

  // Every id an op names must belong to this project.
  const sceneOk = async (id: string) =>
    (await tx.query('SELECT 1 FROM scenes WHERE id = $1 AND project_id = $2', [id, projectId])).rowCount === 1;
  const trackOk = async (id: string) =>
    (await tx.query('SELECT 1 FROM tracks t JOIN scenes s ON s.id = t.scene_id WHERE t.id = $1 AND s.project_id = $2', [id, projectId])).rowCount === 1;
  const clipOk = async (id: string) =>
    (await tx.query(
      'SELECT 1 FROM clips c JOIN tracks t ON t.id = c.track_id JOIN scenes s ON s.id = t.scene_id WHERE c.id = $1 AND s.project_id = $2',
      [id, projectId],
    )).rowCount === 1;
  const trackLocked = async (trackId: string) =>
    (await tx.query<{ locked: boolean }>('SELECT locked FROM tracks WHERE id = $1', [trackId])).rows[0]?.locked === true;
  const clipTrack = async (clipId: string) =>
    (await tx.query<{ track_id: string }>('SELECT track_id FROM clips WHERE id = $1', [clipId])).rows[0]!.track_id;
  const assertUnlocked = async (trackId: string) => {
    if (await trackLocked(trackId)) throw new ProblemError(409, 'validation_failed', 'That track is locked');
  };

  for (const [i, op] of ops.entries()) {
    switch (op.op) {
      case 'clip.add': {
        if (!(await trackOk(op.track_id))) throw gone('Track');
        await assertUnlocked(op.track_id);
        await assertRef(op.clip.kind, op.clip.ref_id);
        const { rows } = await tx.query<{ id: string }>(
          `INSERT INTO clips (track_id, start_ms, duration_ms, kind, ref_id, params) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
          [op.track_id, op.clip.start_ms, op.clip.duration_ms, op.clip.kind, op.clip.ref_id ?? null, op.clip.params ?? {}],
        );
        created[i] = rows[0]!.id;
        break;
      }
      case 'clip.move': {
        if (!(await clipOk(op.clip_id))) throw gone('Clip');
        await assertUnlocked(await clipTrack(op.clip_id));
        if (op.track_id) {
          if (!(await trackOk(op.track_id))) throw gone('Track');
          await assertUnlocked(op.track_id);
        }
        await tx.query('UPDATE clips SET start_ms = $2, track_id = COALESCE($3, track_id) WHERE id = $1', [op.clip_id, op.start_ms, op.track_id ?? null]);
        break;
      }
      case 'clip.trim': {
        if (!(await clipOk(op.clip_id))) throw gone('Clip');
        await assertUnlocked(await clipTrack(op.clip_id));
        await tx.query('UPDATE clips SET start_ms = COALESCE($2, start_ms), duration_ms = $3 WHERE id = $1', [op.clip_id, op.start_ms ?? null, op.duration_ms]);
        break;
      }
      case 'clip.update': {
        if (!(await clipOk(op.clip_id))) throw gone('Clip');
        await assertUnlocked(await clipTrack(op.clip_id));
        await tx.query('UPDATE clips SET params = params || $2::jsonb WHERE id = $1', [op.clip_id, op.params]);
        break;
      }
      case 'clip.remove': {
        if (!(await clipOk(op.clip_id))) throw gone('Clip');
        await assertUnlocked(await clipTrack(op.clip_id));
        await tx.query('DELETE FROM clips WHERE id = $1', [op.clip_id]);
        break;
      }
      case 'track.add': {
        if (!(await sceneOk(op.scene_id))) throw gone('Scene');
        if (op.kind === 'character' && !op.character_id) throw new ProblemError(400, 'validation_failed', 'A character track needs character_id');
        if (op.character_id) {
          const { rowCount } = await tx.query('SELECT 1 FROM characters WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL', [op.character_id, ctx.workspaceId]);
          if (rowCount !== 1) throw gone('Character');
        }
        const { rows } = await tx.query<{ id: string }>(
          `INSERT INTO tracks (scene_id, kind, character_id, position)
           VALUES ($1, $2, $3, (SELECT COALESCE(max(position), -1) + 1 FROM tracks WHERE scene_id = $1)) RETURNING id`,
          [op.scene_id, op.kind, op.character_id ?? null],
        );
        created[i] = rows[0]!.id;
        break;
      }
      case 'track.update': {
        if (!(await trackOk(op.track_id))) throw gone('Track');
        await tx.query(
          'UPDATE tracks SET muted = COALESCE($2, muted), locked = COALESCE($3, locked), gain_db = COALESCE($4, gain_db) WHERE id = $1',
          [op.track_id, op.muted ?? null, op.locked ?? null, op.gain_db ?? null],
        );
        break;
      }
      case 'scene.add': {
        await assertBackground(op.background_id);
        const { rows } = await tx.query<{ id: string }>(
          `INSERT INTO scenes (project_id, position, name, background_id, duration_ms)
           VALUES ($1, (SELECT COALESCE(max(position), -1) + 1 FROM scenes WHERE project_id = $1), $2, $3, COALESCE($4, 5000)) RETURNING id`,
          [projectId, op.name, op.background_id ?? null, op.duration_ms ?? null],
        );
        await createDefaultTracks(tx, rows[0]!.id);
        created[i] = rows[0]!.id;
        break;
      }
      case 'scene.update': {
        if (!(await sceneOk(op.scene_id))) throw gone('Scene');
        await assertBackground(op.background_id);
        await tx.query(
          `UPDATE scenes SET name = COALESCE($2, name), lighting = COALESCE($3, lighting), duration_ms = COALESCE($4, duration_ms),
                  background_id = CASE WHEN $5 THEN $6::uuid ELSE background_id END
            WHERE id = $1`,
          [op.scene_id, op.name ?? null, op.lighting ?? null, op.duration_ms ?? null, op.background_id !== undefined, op.background_id ?? null],
        );
        break;
      }
      case 'scene.reorder': {
        const { rows } = await tx.query<{ id: string }>('SELECT id FROM scenes WHERE project_id = $1', [projectId]);
        const existing = new Set(rows.map((r) => r.id));
        if (op.scene_ids.length !== existing.size || !op.scene_ids.every((id) => existing.has(id))) {
          throw new ProblemError(400, 'validation_failed', 'scene_ids must list every scene in the project exactly once');
        }
        for (const [pos, id] of op.scene_ids.entries()) await tx.query('UPDATE scenes SET position = $2 WHERE id = $1', [id, pos]);
        break;
      }
      case 'scene.remove': {
        if (!(await sceneOk(op.scene_id))) throw gone('Scene');
        await tx.query('DELETE FROM scenes WHERE id = $1', [op.scene_id]);
        break;
      }
    }
  }
  return created;
}

/** Every new scene starts with camera, dialogue, SFX, ambience bed and music tracks. */
export async function createDefaultTracks(tx: Tx, sceneId: string): Promise<void> {
  const kinds = ['camera', 'dialogue', 'sfx', 'bed', 'music'];
  for (const [pos, kind] of kinds.entries()) {
    await tx.query('INSERT INTO tracks (scene_id, kind, position) VALUES ($1, $2, $3)', [sceneId, kind, pos]);
  }
}
