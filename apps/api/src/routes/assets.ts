import type { FastifyPluginAsync } from 'fastify';
import { requireAuth } from '../lib/auth.js';
import { ProblemError, notFound } from '../lib/problem.js';

export const assetRoutes: FastifyPluginAsync = async (app) => {
  const { db, storage } = app.deps;

  // Short-lived signed URL for an asset the workspace owns, or a library asset.
  app.get<{ Params: { id: string } }>('/assets/:id/url', async (req) => {
    const auth = await requireAuth(db, req);
    const { rows } = await db.query<{ storage_key: string; mime: string; moderation: string; uploaded: boolean }>(
      `SELECT storage_key, mime, moderation, uploaded FROM assets
        WHERE id = $1 AND (workspace_id = $2 OR workspace_id IS NULL)`,
      [req.params.id, auth.workspaceId],
    );
    const a = rows[0];
    if (!a || !a.uploaded) throw notFound('Asset');
    if (a.moderation === 'blocked') throw new ProblemError(403, 'content_blocked', 'This file was blocked by moderation');
    return { url: await storage.presignGet(a.storage_key, 900), mime: a.mime, expires_in: 900 };
  });
};
