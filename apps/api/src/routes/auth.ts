import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { withTx } from '../db.js';
import { config } from '../config.js';
import { createSession, destroySession, hashPassword, verifyPassword } from '../lib/auth.js';
import { ProblemError } from '../lib/problem.js';

const signupBody = z.object({
  email: z.string().email().max(254),
  password: z.string().min(10).max(200),
  display_name: z.string().min(1).max(80),
});
const loginBody = z.object({ email: z.string().email(), password: z.string().min(1).max(200) });

export const authRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app.deps;

  app.post('/auth/signup', async (req, reply) => {
    const body = signupBody.parse(req.body);
    const hash = await hashPassword(body.password);
    const userId = await withTx(db, async (tx) => {
      const exists = await tx.query('SELECT 1 FROM users WHERE email = $1', [body.email]);
      if (exists.rowCount) throw new ProblemError(409, 'validation_failed', 'An account with this email already exists');
      const user = await tx.query<{ id: string }>(
        'INSERT INTO users (email, password_hash, display_name) VALUES ($1, $2, $3) RETURNING id',
        [body.email, hash, body.display_name],
      );
      const id = user.rows[0]!.id;
      const ws = await tx.query<{ id: string }>('INSERT INTO workspaces (name, owner_id) VALUES ($1, $2) RETURNING id', [
        `${body.display_name}'s studio`,
        id,
      ]);
      const wsId = ws.rows[0]!.id;
      await tx.query(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`, [wsId, id]);
      // Every new account starts on the 7-day free trial.
      await tx.query(
        `INSERT INTO subscriptions (workspace_id, plan_id, status, interval, current_period_start, current_period_end)
         VALUES ($1, 'trial', 'trialing', 'trial', now(), now() + make_interval(days => $2))`,
        [wsId, config.trialDays],
      );
      return id;
    });
    await createSession(db, userId, reply);
    return reply.status(201).send({ user: { id: userId, email: body.email, display_name: body.display_name } });
  });

  app.post('/auth/login', async (req, reply) => {
    const body = loginBody.parse(req.body);
    const { rows } = await db.query<{ id: string; password_hash: string | null; display_name: string }>(
      'SELECT id, password_hash, display_name FROM users WHERE email = $1',
      [body.email],
    );
    const user = rows[0];
    if (!user?.password_hash || !(await verifyPassword(body.password, user.password_hash))) {
      throw new ProblemError(401, 'unauthenticated', 'Email or password is incorrect');
    }
    await createSession(db, user.id, reply);
    return { user: { id: user.id, email: body.email, display_name: user.display_name } };
  });

  app.post('/auth/logout', async (req, reply) => {
    await destroySession(db, req, reply);
    return reply.status(204).send();
  });
};
