import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../lib/auth.js';
import { getEntitlements } from '../lib/entitlements.js';

const patchBody = z.object({
  display_name: z.string().min(1).max(80).optional(),
  experience: z.enum(['beginner', 'intermediate', 'pro']).optional(),
  pro_mode: z.boolean().optional(),
  theme: z.enum(['light', 'dark', 'system']).optional(),
  onboarding_done: z.boolean().optional(),
});

const ME_COLUMNS = 'id, email, display_name, experience, pro_mode, theme, onboarding_done';

export const meRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app.deps;

  app.get('/me', async (req) => {
    const auth = await requireAuth(db, req);
    const { rows } = await db.query(`SELECT ${ME_COLUMNS} FROM users WHERE id = $1`, [auth.userId]);
    return { user: rows[0], workspace_id: auth.workspaceId };
  });

  app.patch('/me', async (req) => {
    const auth = await requireAuth(db, req);
    const body = patchBody.parse(req.body);
    const keys = Object.keys(body) as (keyof typeof body)[];
    if (keys.length === 0) {
      const { rows } = await db.query(`SELECT ${ME_COLUMNS} FROM users WHERE id = $1`, [auth.userId]);
      return { user: rows[0] };
    }
    const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
    const { rows } = await db.query(
      `UPDATE users SET ${sets}, updated_at = now() WHERE id = $1 RETURNING ${ME_COLUMNS}`,
      [auth.userId, ...keys.map((k) => body[k])],
    );
    return { user: rows[0] };
  });

  app.get('/me/entitlements', async (req) => {
    const auth = await requireAuth(db, req);
    return getEntitlements(db, auth.workspaceId);
  });

  app.get('/plans', async () => {
    const { rows } = await db.query(
      `SELECT id, name, price_month_cents, price_year_cents, max_resolution, max_characters,
              export_minutes_month, watermark, sound_tier, features
         FROM plans ORDER BY price_month_cents`,
    );
    return { items: rows };
  });
};
