import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from '../db.js';
import { config } from '../config.js';
import { ProblemError } from './problem.js';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;
export const SESSION_COOKIE = 'tf_session';
const SESSION_DAYS = 30;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, saltB64, keyB64] = stored.split('$');
  if (scheme !== 'scrypt' || !saltB64 || !keyB64) return false;
  const expected = Buffer.from(keyB64, 'base64');
  const actual = await scrypt(password, Buffer.from(saltB64, 'base64'), expected.length);
  return timingSafeEqual(expected, actual);
}

const tokenId = (token: string) => createHash('sha256').update(token).digest('hex');

export async function createSession(db: Db, userId: string, reply: FastifyReply): Promise<void> {
  const token = randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + SESSION_DAYS * 864e5);
  await db.query('INSERT INTO sessions (id, user_id, expires_at) VALUES ($1, $2, $3)', [tokenId(token), userId, expires]);
  reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: config.secureCookies,
    sameSite: 'lax',
    path: '/',
    expires,
    signed: true,
  });
}

export async function destroySession(db: Db, req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const token = readToken(req);
  if (token) await db.query('DELETE FROM sessions WHERE id = $1', [tokenId(token)]);
  reply.clearCookie(SESSION_COOKIE, { path: '/' });
}

function readToken(req: FastifyRequest): string | null {
  const raw = req.cookies[SESSION_COOKIE];
  if (raw) {
    const un = req.unsignCookie(raw);
    if (un.valid && un.value) return un.value;
  }
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) return header.slice(7);
  return null;
}

export interface AuthContext {
  userId: string;
  workspaceId: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthContext;
  }
}

/** Resolves the caller's user and workspace, or throws 401. */
export async function requireAuth(db: Db, req: FastifyRequest): Promise<AuthContext> {
  if (req.auth) return req.auth;
  const token = readToken(req);
  if (!token) throw new ProblemError(401, 'unauthenticated', 'Sign in to continue');
  const { rows } = await db.query<{ user_id: string; workspace_id: string }>(
    `SELECT s.user_id, wm.workspace_id
       FROM sessions s
       JOIN workspace_members wm ON wm.user_id = s.user_id AND wm.role = 'owner'
      WHERE s.id = $1 AND s.expires_at > now()
      LIMIT 1`,
    [tokenId(token)],
  );
  const row = rows[0];
  if (!row) throw new ProblemError(401, 'unauthenticated', 'Sign in to continue');
  req.auth = { userId: row.user_id, workspaceId: row.workspace_id };
  return req.auth;
}
