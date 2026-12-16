import { buildApp } from './app.js';
import { config } from './config.js';
import { createPool } from './db.js';
import { JobEventBus } from './lib/events.js';
import { createLocalStorage, createS3Storage } from './lib/storage.js';

const db = createPool();
const events = new JobEventBus();
await events.start(config.databaseUrl);
if (process.env.STORAGE === 'local' && process.env.NODE_ENV === 'production') throw new Error('STORAGE=local is for development only');
const storage =
  process.env.STORAGE === 'local'
    ? createLocalStorage(process.env.LOCAL_STORAGE_DIR ?? './.storage', process.env.API_PUBLIC_URL ?? `http://localhost:${config.port}`, config.sessionSecret)
    : createS3Storage();
const app = await buildApp({ db, storage, events }, { logger: true });
await app.listen({ port: config.port, host: '0.0.0.0' });

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    await app.close();
    await events.stop();
    await db.end();
    process.exit(0);
  });
}
