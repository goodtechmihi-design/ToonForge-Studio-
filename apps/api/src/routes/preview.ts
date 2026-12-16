import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../lib/auth.js';
import { notFound } from '../lib/problem.js';

const anchor = z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), w: z.number().min(0.01).max(0.6) });

export const previewRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app.deps;

  /** Everything the editor preview needs to draw and play a project, as asset ids it can sign. */
  app.get<{ Params: { id: string } }>('/projects/:id/media', async (req) => {
    const auth = await requireAuth(db, req);
    const own = await db.query('SELECT 1 FROM projects WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL', [req.params.id, auth.workspaceId]);
    if (!own.rowCount) throw notFound('Project');
    const [cast, perfs, bgs, sounds] = await Promise.all([
      db.query(
        `SELECT pc.character_id, c.name, c.body_type, r.id AS rig_id, r.rig_asset_id, r.anchors
           FROM project_cast pc JOIN characters c ON c.id = pc.character_id JOIN character_rigs r ON r.id = pc.rig_id
          WHERE pc.project_id = $1`,
        [req.params.id],
      ),
      db.query(
        `SELECT p.id, p.track_data_asset_id, p.analysis, r.clean_asset_id, l.character_id
           FROM performances p JOIN recordings r ON r.id = p.recording_id JOIN lines l ON l.id = r.line_id
          WHERE l.project_id = $1 AND p.status = 'ready'`,
        [req.params.id],
      ),
      db.query(
        `SELECT DISTINCT b.id, b.image_asset_id, b.floor_line, b.name FROM scenes s JOIN backgrounds b ON b.id = s.background_id
          WHERE s.project_id = $1 AND b.status = 'ready'`,
        [req.params.id],
      ),
      db.query(
        `SELECT DISTINCT si.id, si.asset_id, si.name, si.loopable FROM clips c JOIN tracks t ON t.id = c.track_id JOIN scenes s ON s.id = t.scene_id
           JOIN sound_items si ON si.id = c.ref_id WHERE s.project_id = $1 AND c.kind IN ('sfx','bed','music')`,
        [req.params.id],
      ),
    ]);
    const byId = <T extends { id: string }>(rows: T[]) => Object.fromEntries(rows.map((r) => [r.id, r]));
    return {
      cast: cast.rows,
      performances: byId(perfs.rows),
      backgrounds: byId(bgs.rows),
      sounds: byId(sounds.rows),
    };
  });

  /** Lip-sync mouth positions for a rig (set by tapping the mouth in Rig Review). */
  app.patch<{ Params: { id: string; rigId: string } }>('/characters/:id/rigs/:rigId/anchors', async (req) => {
    const auth = await requireAuth(db, req);
    const b = z.object({ body_mouth: anchor.optional(), portrait_mouth: anchor.optional() }).parse(req.body);
    const { rows } = await db.query(
      `UPDATE character_rigs r SET anchors = COALESCE(r.anchors, '{}'::jsonb) || $3::jsonb
         FROM characters c WHERE r.id = $2 AND r.character_id = $1 AND c.id = r.character_id AND c.workspace_id = $4
       RETURNING r.id, r.anchors`,
      [req.params.id, req.params.rigId, JSON.stringify(b), auth.workspaceId],
    );
    if (!rows[0]) throw notFound('Rig');
    return { rig: rows[0] };
  });
};
