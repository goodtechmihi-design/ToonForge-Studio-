import type { FastifyPluginAsync } from 'fastify';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { LocalStorage } from '../lib/storage.js';

const MIME: Record<string, string> = { '.png': 'image/png', '.wav': 'audio/wav', '.json': 'application/json', '.mp4': 'video/mp4' };

/** Serves STORAGE=local files behind signed URLs (development only). */
export const localFileRoutes: FastifyPluginAsync<{ storage: LocalStorage }> = async (app, { storage }) => {
  app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 200 * 1024 * 1024 }, (_req, body, done) => done(null, body));
  const resolve = (key: string) => {
    const full = path.resolve(storage.root, key);
    if (!full.startsWith(path.resolve(storage.root) + path.sep)) throw Object.assign(new Error('bad key'), { statusCode: 400 });
    return full;
  };
  const check = (key: string, method: 'GET' | 'PUT', q: { m?: string; exp?: string; sig?: string }) => {
    if (q.m !== method || !storage.verify(key, method, q.exp ?? '', q.sig ?? '')) throw Object.assign(new Error('Link expired or invalid'), { statusCode: 403 });
  };

  app.get<{ Params: { '*': string }; Querystring: Record<string, string> }>('/local-files/*', async (req, reply) => {
    const key = req.params['*'];
    check(key, 'GET', req.query);
    try {
      const data = await readFile(resolve(key));
      return reply.type(MIME[path.extname(key)] ?? 'application/octet-stream').header('Cache-Control', 'private, max-age=3600').send(data);
    } catch {
      return reply.status(404).send();
    }
  });

  app.put<{ Params: { '*': string }; Querystring: Record<string, string>; Body: Buffer }>('/local-files/*', async (req, reply) => {
    const key = req.params['*'];
    check(key, 'PUT', req.query);
    const full = resolve(key);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, req.body);
    return reply.status(200).send();
  });
};
