import type { FastifyPluginAsync } from 'fastify';
import { requireAuth } from '../lib/auth.js';
import { notFound } from '../lib/problem.js';

export const jobRoutes: FastifyPluginAsync = async (app) => {
  const { db, events } = app.deps;

  app.get<{ Params: { id: string } }>('/jobs/:id', async (req) => {
    const auth = await requireAuth(db, req);
    const { rows } = await db.query(
      'SELECT id, type, status, progress, output, error, created_at, finished_at FROM jobs WHERE id = $1 AND workspace_id = $2',
      [req.params.id, auth.workspaceId],
    );
    if (!rows[0]) throw notFound('Job');
    return { job: rows[0] };
  });

  app.post<{ Params: { id: string } }>('/jobs/:id/cancel', async (req) => {
    const auth = await requireAuth(db, req);
    const { rows } = await db.query(
      `UPDATE jobs SET status = 'canceled', finished_at = now()
        WHERE id = $1 AND workspace_id = $2 AND status IN ('queued','running') RETURNING id, status`,
      [req.params.id, auth.workspaceId],
    );
    if (!rows[0]) throw notFound('Active job');
    return { job: rows[0] };
  });

  // Server-Sent Events: job progress for the caller's workspace.
  app.get('/events', async (req, reply) => {
    const auth = await requireAuth(db, req);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': req.headers.origin ?? '',
      'Access-Control-Allow-Credentials': 'true',
    });
    res.write(': connected\n\n');
    const unsubscribe = events.subscribe(auth.workspaceId, (e) => {
      const name = e.status === 'succeeded' ? 'job.succeeded' : e.status === 'failed' ? 'job.failed' : 'job.progress';
      res.write(`event: ${name}\ndata: ${JSON.stringify(e)}\n\n`);
    });
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.raw.on('close', () => {
      clearInterval(ping);
      unsubscribe();
    });
  });
};
