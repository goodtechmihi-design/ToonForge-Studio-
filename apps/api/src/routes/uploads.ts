import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../lib/auth.js';
import { notFound } from '../lib/problem.js';
import { enqueueJob } from '../lib/jobs.js';

const ALLOWED: Record<string, 'image' | 'audio' | 'svg'> = {
  'image/png': 'image',
  'image/jpeg': 'image',
  'image/webp': 'image',
  'image/svg+xml': 'svg',
  'audio/wav': 'audio',
  'audio/x-wav': 'audio',
  'audio/mpeg': 'audio',
  'audio/mp4': 'audio',
  'audio/webm': 'audio',
  'audio/ogg': 'audio',
};

const body = z.object({
  mime: z.string().refine((m) => m in ALLOWED, 'Unsupported file type'),
  bytes: z.number().int().positive().max(200 * 1024 * 1024),
  origin: z.enum(['user_upload', 'user_drawn']).default('user_upload'),
});

export const uploadRoutes: FastifyPluginAsync = async (app) => {
  const { db, storage } = app.deps;

  app.post('/uploads', async (req, reply) => {
    const auth = await requireAuth(db, req);
    const b = body.parse(req.body);
    const kind = ALLOWED[b.mime]!;
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO assets (workspace_id, kind, storage_key, mime, bytes, origin, license_id, created_by)
       VALUES ($1, $2, '', $3, $4, $5, 'user_owned', $6) RETURNING id`,
      [auth.workspaceId, kind, b.mime, b.bytes, b.origin, auth.userId],
    );
    const id = rows[0]!.id;
    const key = `ws/${auth.workspaceId}/uploads/${id}`;
    await db.query('UPDATE assets SET storage_key = $2 WHERE id = $1', [id, key]);
    return reply.status(201).send({ upload: { id, put_url: await storage.presignPut(key, b.mime), headers: { 'Content-Type': b.mime } } });
  });

  app.post<{ Params: { id: string } }>('/uploads/:id/complete', async (req) => {
    const auth = await requireAuth(db, req);
    const { rows } = await db.query<{ id: string; kind: string }>(
      `UPDATE assets SET uploaded = true WHERE id = $1 AND workspace_id = $2 AND NOT uploaded RETURNING id, kind`,
      [req.params.id, auth.workspaceId],
    );
    if (!rows[0]) throw notFound('Upload');
    // Content moderation runs on every upload before it can be used in an export.
    await enqueueJob(db, auth.workspaceId, 'moderate', { asset_id: rows[0].id });
    return { asset: { id: rows[0].id, kind: rows[0].kind, moderation: 'pending' } };
  });
};
