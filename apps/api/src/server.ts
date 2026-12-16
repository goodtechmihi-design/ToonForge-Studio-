import { buildApp } from './app.js';
import { config } from './config.js';
import { createPool } from './db.js';
import { JobEventBus } from './lib/events.js';
import { createS3Storage } from './lib/storage.js';

const db = createPool();
const events = new JobEventBus();
await events.start(config.databaseUrl);
const app = await buildApp({ db, storage: createS3Storage(), events }, { logger: true });
await app.listen({ port: config.port, host: '0.0.0.0' });

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    await app.close();
    await events.stop();
    await db.end();
    process.exit(0);
  });
}
