import pg from 'pg';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../src/app.js';
import { createPool } from '../src/db.js';
import { JobEventBus } from '../src/lib/events.js';
import { createFakeStorage } from '../src/lib/storage.js';
import { migrate } from '../src/migrate.js';

export const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgres://toonforge:toonforge@localhost:5432/toonforge_test';

export async function resetDb(): Promise<void> {
  const c = new pg.Client({ connectionString: TEST_DB });
  await c.connect();
  await c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await c.end();
  await migrate(TEST_DB, () => {});
}

export async function setup(): Promise<{ app: FastifyInstance; db: pg.Pool; events: JobEventBus }> {
  await resetDb();
  const db = createPool(TEST_DB);
  const events = new JobEventBus();
  const app = await buildApp({ db, storage: createFakeStorage(), events });
  return { app, db, events };
}

/** Signs up a fresh user and returns a cookie-carrying request helper. */
export async function signup(app: FastifyInstance, email = `u${Math.random().toString(36).slice(2)}@example.com`) {
  const res = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email, password: 'correct horse battery', display_name: 'Test' } });
  if (res.statusCode !== 201) throw new Error(`signup failed: ${res.body}`);
  const cookie = res.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT', url: string, payload?: unknown, headers: Record<string, string> = {}): Promise<LightMyRequestResponse> =>
    app.inject({ method, url, payload: payload as never, headers: { cookie, ...headers } });
  const me = (await call('GET', '/v1/me')).json() as { user: { id: string }; workspace_id: string };
  return { call, cookie, userId: me.user.id, workspaceId: me.workspace_id };
}
