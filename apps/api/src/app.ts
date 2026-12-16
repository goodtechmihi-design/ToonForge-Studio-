import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import { config } from './config.js';
import type { Db } from './db.js';
import { errorHandler } from './lib/problem.js';
import type { Storage } from './lib/storage.js';
import type { JobEventBus } from './lib/events.js';
import { authRoutes } from './routes/auth.js';
import { meRoutes } from './routes/me.js';
import { uploadRoutes } from './routes/uploads.js';
import { characterRoutes } from './routes/characters.js';
import { projectRoutes } from './routes/projects.js';
import { jobRoutes } from './routes/jobs.js';
import { billingRoutes } from './routes/billing.js';
import { assetRoutes } from './routes/assets.js';
import { voiceRoutes } from './routes/voice.js';
import { libraryRoutes } from './routes/library.js';
import { previewRoutes } from './routes/preview.js';
import { localFileRoutes } from './routes/localFiles.js';
import type { LocalStorage } from './lib/storage.js';

export interface AppDeps {
  db: Db;
  storage: Storage;
  events: JobEventBus;
}

declare module 'fastify' {
  interface FastifyInstance {
    deps: AppDeps;
  }
}

export async function buildApp(deps: AppDeps, opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ?? false });
  app.decorate('deps', deps);
  app.setErrorHandler(errorHandler);
  await app.register(cookie, { secret: config.sessionSecret });
  await app.register(cors, { origin: config.webOrigin, credentials: true });

  app.get('/healthz', async () => {
    await deps.db.query('SELECT 1');
    return { ok: true };
  });

  await app.register(
    async (v1) => {
      await v1.register(authRoutes);
      await v1.register(meRoutes);
      await v1.register(uploadRoutes);
      await v1.register(characterRoutes);
      await v1.register(projectRoutes);
      await v1.register(jobRoutes);
      await v1.register(billingRoutes);
      await v1.register(assetRoutes);
      await v1.register(voiceRoutes);
      await v1.register(libraryRoutes);
      await v1.register(previewRoutes);
      if ('verify' in deps.storage) await v1.register(localFileRoutes, { storage: deps.storage as LocalStorage });
    },
    { prefix: '/v1' },
  );
  return app;
}
