import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { setup, signup } from './helpers.js';
import { screenPrompt } from '../src/lib/safety.js';

let app: FastifyInstance;
let db: pg.Pool;

beforeAll(async () => {
  ({ app, db } = await setup());
});
afterAll(async () => {
  await app.close();
  await db.end();
});

describe('auth', () => {
  it('signs up onto a 7-day trial and reads entitlements', async () => {
    const u = await signup(app);
    const ent = (await u.call('GET', '/v1/me/entitlements')).json();
    expect(ent.plan).toBe('trial');
    expect(ent.status).toBe('trialing');
    expect(ent.max_resolution).toBe(720);
    expect(ent.max_characters).toBe(2);
    expect(ent.watermark).toBe(true);
  });

  it('rejects a wrong password and unauthenticated calls', async () => {
    const email = 'login@example.com';
    await signup(app, email);
    const bad = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password: 'wrong password' } });
    expect(bad.statusCode).toBe(401);
    const good = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password: 'correct horse battery' } });
    expect(good.statusCode).toBe(200);
    const anon = await app.inject({ method: 'GET', url: '/v1/projects' });
    expect(anon.statusCode).toBe(401);
    expect(anon.json().code).toBe('unauthenticated');
  });

  it('refuses a duplicate email', async () => {
    await signup(app, 'dup@example.com');
    await expect(signup(app, 'dup@example.com')).rejects.toThrow(/already exists/);
  });
});

describe('plans', () => {
  it('lists the three Phase 1 plans with annual = 10 x monthly', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/plans' });
    const plans = res.json().items as { id: string; price_month_cents: number; price_year_cents: number | null }[];
    expect(plans.map((p) => p.id)).toEqual(['trial', 'starter', 'creator']);
    for (const p of plans.filter((p) => p.price_year_cents)) expect(p.price_year_cents).toBe(p.price_month_cents * 10);
  });
});

describe('originality gate', () => {
  it('blocks prompts naming existing characters, and passes originals', () => {
    expect(screenPrompt('A yellow dad like Homer Simpson').verdict).toBe('block');
    expect(screenPrompt('make him look like Peter Griffin').verdict).toBe('block');
    expect(screenPrompt('A tall, lazy dad in his 40s with a round belly and a green polo shirt').verdict).toBe('pass');
  });

  it('blocks real-person voice imitation', () => {
    expect(screenPrompt('a voice that sounds like Morgan Freeman').reason).toBe('imitates_real_person');
    expect(screenPrompt('read it in the voice of Morgan Freeman').verdict).toBe('block');
    expect(screenPrompt('do your best Morgan Freeman impression').verdict).toBe('block');
    expect(screenPrompt('Gravelly voice, tired and grumpy').verdict).toBe('pass');
  });

  it('returns content_blocked without echoing the matched name, and logs it', async () => {
    const u = await signup(app);
    const c = (await u.call('POST', '/v1/characters', { name: 'Dad' })).json().character;
    const res = await u.call('POST', `/v1/characters/${c.id}/designs`, { mode: 'describe', prompt: 'Basically Bart Simpson but older' });
    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('content_blocked');
    expect(res.body.toLowerCase()).not.toContain('bart');
    const log = await db.query(`SELECT verdict FROM moderation_checks WHERE workspace_id = $1`, [u.workspaceId]);
    expect(log.rows[0].verdict).toBe('block');
  });
});

describe('characters', () => {
  it('queues a describe generation job and enforces the trial character limit', async () => {
    const u = await signup(app);
    const a = (await u.call('POST', '/v1/characters', { name: 'Gus' })).json().character;
    const gen = await u.call('POST', `/v1/characters/${a.id}/designs`, { mode: 'describe', prompt: 'A tall lazy dad with a goofy grin' });
    expect(gen.statusCode).toBe(202);
    expect(gen.json().job.type).toBe('char_generate');
    expect((await u.call('POST', '/v1/characters', { name: 'Two' })).statusCode).toBe(201);
    const third = await u.call('POST', '/v1/characters', { name: 'Three' });
    expect(third.statusCode).toBe(402);
    expect(third.json()).toMatchObject({ code: 'plan_limit_reached', limit: 'max_characters', upgrade_to: 'starter' });
  });

  it('cannot read another workspace\'s character', async () => {
    const a = await signup(app);
    const b = await signup(app);
    const c = (await a.call('POST', '/v1/characters', { name: 'Mine' })).json().character;
    expect((await b.call('GET', `/v1/characters/${c.id}`)).statusCode).toBe(404);
  });
});

describe('projects and timeline ops', () => {
  it('creates a skit with template scenes and default tracks', async () => {
    const u = await signup(app);
    const p = (await u.call('POST', '/v1/projects', { title: 'Sandwich', form: 'short', template: 'skit' })).json().project;
    expect(p.aspect).toBe('9:16');
    expect(p.scenes.map((s: { name: string }) => s.name)).toEqual(['Hook', 'Setup', 'Payoff']);
    expect(p.scenes[0].tracks.map((t: { kind: string }) => t.kind)).toEqual(['camera', 'dialogue', 'sfx', 'bed', 'music']);
  });

  it('applies ops with If-Match and rejects stale revisions', async () => {
    const u = await signup(app);
    const p = (await u.call('POST', '/v1/projects', { title: 'Ep 1', form: 'long', template: 'episode_acts' })).json().project;
    const sfx = p.scenes[0].tracks.find((t: { kind: string }) => t.kind === 'sfx');
    const ok = await u.call('POST', `/v1/projects/${p.id}/ops`, {
      ops: [
        { op: 'clip.add', track_id: sfx.id, clip: { kind: 'sfx', start_ms: 12040, duration_ms: 620, params: { volume_db: -3 } } },
        { op: 'scene.update', scene_id: p.scenes[0].id, lighting: 'night' },
      ],
    }, { 'if-match': '0' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().revision).toBe(1);
    const clipId = ok.json().created['0'];

    const stale = await u.call('POST', `/v1/projects/${p.id}/ops`, { ops: [{ op: 'clip.move', clip_id: clipId, start_ms: 9800 }] }, { 'if-match': '0' });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ code: 'revision_conflict', revision: 1 });

    const moved = await u.call('POST', `/v1/projects/${p.id}/ops`, { ops: [{ op: 'clip.move', clip_id: clipId, start_ms: 9800 }] }, { 'if-match': '1' });
    expect(moved.statusCode).toBe(200);
    const doc = (await u.call('GET', `/v1/projects/${p.id}`)).json().project;
    expect(doc.scenes[0].lighting).toBe('night');
    expect(doc.scenes[0].tracks.find((t: { kind: string }) => t.kind === 'sfx').clips[0].start_ms).toBe(9800);
  });

  it('rejects ops that touch another project', async () => {
    const u = await signup(app);
    const p1 = (await u.call('POST', '/v1/projects', { title: 'A', form: 'short' })).json().project;
    const p2 = (await u.call('POST', '/v1/projects', { title: 'B', form: 'short' })).json().project;
    const foreignTrack = p2.scenes[0].tracks[0].id;
    const res = await u.call('POST', `/v1/projects/${p1.id}/ops`, {
      ops: [{ op: 'clip.add', track_id: foreignTrack, clip: { kind: 'sfx', start_ms: 0, duration_ms: 100 } }],
    }, { 'if-match': '0' });
    expect(res.statusCode).toBe(404);
  });
});

describe('exports', () => {
  it('debits export seconds, watermarks on trial, and caps resolution', async () => {
    const u = await signup(app);
    const p = (await u.call('POST', '/v1/projects', { title: 'Clip', form: 'short' })).json().project;
    const tooBig = await u.call('POST', `/v1/projects/${p.id}/exports`, { preset: 'shorts_tiktok_reels', height: 1080 });
    expect(tooBig.statusCode).toBe(402);
    expect(tooBig.json().code).toBe('feature_not_in_plan');

    const wrongAspect = await u.call('POST', `/v1/projects/${p.id}/exports`, { preset: 'youtube_16x9', height: 720 });
    expect(wrongAspect.statusCode).toBe(400);

    const ok = await u.call('POST', `/v1/projects/${p.id}/exports`, { preset: 'shorts_tiktok_reels', height: 720 });
    expect(ok.statusCode).toBe(202);
    expect(ok.json().export).toMatchObject({ watermark: true, seconds_charged: 5, status: 'queued' });
    const ent = (await u.call('GET', '/v1/me/entitlements')).json();
    expect(ent.export_seconds_used).toBe(5);
  });

  it('lists exports with progress and refunds a canceled queued export', async () => {
    const u = await signup(app);
    const p = (await u.call('POST', '/v1/projects', { title: 'Cancel me', form: 'short' })).json().project;
    const ok = (await u.call('POST', `/v1/projects/${p.id}/exports`, { preset: 'shorts_tiktok_reels', height: 720 })).json();
    const list = (await u.call('GET', `/v1/exports?project_id=${p.id}`)).json().items;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: ok.export.id, status: 'queued', progress: 0, job_id: ok.job.id });
    expect((await u.call('GET', '/v1/me/entitlements')).json().export_seconds_used).toBe(5);

    const other = await signup(app);
    expect((await other.call('POST', `/v1/exports/${ok.export.id}/cancel`)).statusCode).toBe(404);
    const c = await u.call('POST', `/v1/exports/${ok.export.id}/cancel`);
    expect(c.json().export.status).toBe('canceled');
    expect((await u.call('GET', '/v1/me/entitlements')).json().export_seconds_used).toBe(0);
    expect((await u.call('POST', `/v1/exports/${ok.export.id}/cancel`)).statusCode).toBe(409);
    expect((await u.call('GET', `/v1/exports/${ok.export.id}/download`)).statusCode).toBe(409);
  });

  it('asks for a scene before exporting an empty project', async () => {
    const u = await signup(app);
    const p = (await u.call('POST', '/v1/projects', { title: 'Empty', form: 'short' })).json().project;
    await u.call('POST', `/v1/projects/${p.id}/ops`, { ops: [{ op: 'scene.remove', scene_id: p.scenes[0].id }] }, { 'if-match': '0' });
    expect((await u.call('POST', `/v1/projects/${p.id}/exports`, { preset: 'shorts_tiktok_reels', height: 720 })).statusCode).toBe(400);
  });

  it('refuses an export larger than the remaining quota', async () => {
    const u = await signup(app);
    const p = (await u.call('POST', '/v1/projects', { title: 'Long', form: 'short' })).json().project;
    // Trial has 10 minutes; make the scene 11 minutes long.
    await u.call('POST', `/v1/projects/${p.id}/ops`, { ops: [{ op: 'scene.update', scene_id: p.scenes[0].id, duration_ms: 660000 }] }, { 'if-match': '0' });
    const res = await u.call('POST', `/v1/projects/${p.id}/exports`, { preset: 'shorts_tiktok_reels', height: 720 });
    expect(res.statusCode).toBe(402);
    expect(res.json()).toMatchObject({ code: 'quota_exhausted', remaining: 600, needed: 660 });
  });
});

describe('assets', () => {
  it('signs URLs only for the owner workspace', async () => {
    const a = await signup(app);
    const b = await signup(app);
    const asset = await db.query<{ id: string }>(
      `INSERT INTO assets (workspace_id, kind, storage_key, mime, origin, license_id, uploaded)
       VALUES ($1, 'image', 'ws/x/a.png', 'image/png', 'ai_generated', 'user_owned', true) RETURNING id`,
      [a.workspaceId],
    );
    const id = asset.rows[0]!.id;
    const ok = await a.call('GET', `/v1/assets/${id}/url`);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().url).toContain('ws/x/a.png');
    expect((await b.call('GET', `/v1/assets/${id}/url`)).statusCode).toBe(404);
  });
});

describe('rigs', () => {
  it('lists rig versions and approving one makes the character ready', async () => {
    const u = await signup(app);
    const c = (await u.call('POST', '/v1/characters', { name: 'Rigged' })).json().character;
    const asset = await db.query<{ id: string }>(
      `INSERT INTO assets (workspace_id, kind, storage_key, mime, origin, license_id, uploaded)
       VALUES ($1, 'rig_json', 'k', 'application/json', 'ai_generated', 'user_owned', true) RETURNING id`,
      [u.workspaceId],
    );
    const rig = await db.query<{ id: string }>(
      `INSERT INTO character_rigs (character_id, version, template, rig_asset_id, views, visemes)
       VALUES ($1, 1, 'sitcom_biped_v1', $2, '{front}', '{rest}') RETURNING id`,
      [c.id, asset.rows[0]!.id],
    );
    const list = (await u.call('GET', `/v1/characters/${c.id}/rigs`)).json().items;
    expect(list).toHaveLength(1);
    const ok = await u.call('POST', `/v1/characters/${c.id}/rigs/${rig.rows[0]!.id}/approve`);
    expect(ok.statusCode).toBe(200);
    const after = (await u.call('GET', `/v1/characters/${c.id}`)).json().character;
    expect(after).toMatchObject({ status: 'ready', current_rig_id: rig.rows[0]!.id });
  });

  it('refuses to build a rig before an option is picked', async () => {
    const u = await signup(app);
    const c = (await u.call('POST', '/v1/characters', { name: 'NoPick' })).json().character;
    const res = await u.call('POST', `/v1/characters/${c.id}/rig`);
    expect(res.statusCode).toBe(409);
  });
});

describe('body types', () => {
  it('creates characters of each body type and rejects unknown ones', async () => {
    const u = await signup(app);
    const girl = await u.call('POST', '/v1/characters', { name: 'Pip', body_type: 'girl' });
    expect(girl.json().character.body_type).toBe('girl');
    const bad = await u.call('POST', '/v1/characters', { name: 'X', body_type: 'dragon' });
    expect(bad.statusCode).toBe(400);
    const patched = await u.call('PATCH', `/v1/characters/${girl.json().character.id}`, { body_type: 'teen_girl' });
    expect(patched.json().character.body_type).toBe('teen_girl');
  });
});

describe('voice and acting', () => {
  async function riggedCharacter(u: Awaited<ReturnType<typeof signup>>, name: string, approve = true) {
    const c = (await u.call('POST', '/v1/characters', { name })).json().character;
    if (!approve) return c.id as string;
    const asset = await db.query<{ id: string }>(
      `INSERT INTO assets (workspace_id, kind, storage_key, mime, origin, license_id, uploaded)
       VALUES ($1, 'rig_json', 'k', 'application/json', 'ai_generated', 'user_owned', true) RETURNING id`,
      [u.workspaceId],
    );
    const rig = await db.query<{ id: string }>(
      `INSERT INTO character_rigs (character_id, version, template, rig_asset_id, views, visemes)
       VALUES ($1, 1, 'tf_adult_v1', $2, '{front}', '{rest}') RETURNING id`,
      [c.id, asset.rows[0]!.id],
    );
    await u.call('POST', `/v1/characters/${c.id}/rigs/${rig.rows[0]!.id}/approve`);
    return c.id as string;
  }

  async function uploadedAudio(u: Awaited<ReturnType<typeof signup>>) {
    const id = (await u.call('POST', '/v1/uploads', { mime: 'audio/webm', bytes: 1000 })).json().upload.id as string;
    await u.call('POST', `/v1/uploads/${id}/complete`);
    return id;
  }

  it('writes lines, adds takes with a voice preset, and queues the clean-up job', async () => {
    const u = await signup(app);
    const gus = await riggedCharacter(u, 'Gus');
    const p = (await u.call('POST', '/v1/projects', { title: 'Lunch', form: 'short', template: 'skit' })).json().project;
    const scene = (await u.call('GET', `/v1/projects/${p.id}`)).json().project.scenes[0].id;

    const created = await u.call('POST', `/v1/projects/${p.id}/lines`, { text: 'Who ate my sandwich?', character_id: gus, scene_id: scene, direction: 'angry' });
    expect(created.statusCode).toBe(201);
    const line = created.json().line;
    expect(line.position).toBe(0);
    const doc = (await u.call('GET', `/v1/projects/${p.id}`)).json().project;
    expect(doc.cast.map((c: { character_id: string }) => c.character_id)).toContain(gus);
    expect(doc.lines).toHaveLength(1);

    const asset = await uploadedAudio(u);
    const take = await u.call('POST', `/v1/lines/${line.id}/recordings`, { asset_id: asset, voice_effect: { preset: 'squeaky', pitch: 2 } });
    expect(take.statusCode).toBe(202);
    expect(take.json().recording).toMatchObject({ take_number: 1, status: 'uploaded', voice_effect: { preset: 'squeaky', pitch: 2 } });
    expect(take.json().job.type).toBe('audio_clean');
    const take2 = (await u.call('POST', `/v1/lines/${line.id}/recordings`, { asset_id: await uploadedAudio(u) })).json();
    expect(take2.recording.take_number).toBe(2);
    expect((await u.call('GET', `/v1/lines/${line.id}/recordings`)).json().items).toHaveLength(2);

    const sel = await u.call('POST', `/v1/lines/${line.id}/select`, { recording_id: take2.recording.id });
    expect(sel.statusCode).toBe(200);

    // Acting needs a processed take.
    const early = await u.call('POST', `/v1/recordings/${take2.recording.id}/performances`, { intensity: 'extreme' });
    expect(early.statusCode).toBe(409);
    await db.query("UPDATE recordings SET status = 'ready' WHERE id = $1", [take2.recording.id]);
    const perf = await u.call('POST', `/v1/recordings/${take2.recording.id}/performances`, { intensity: 'extreme' });
    expect(perf.statusCode).toBe(202);
    expect(perf.json().job.type).toBe('perform');

    const react = await u.call('POST', `/v1/scenes/${scene}/reactions`);
    expect(react.statusCode).toBe(202);
    expect(react.json().job.type).toBe('reactions');

    const del = await u.call('DELETE', `/v1/lines/${line.id}`);
    expect(del.statusCode).toBe(204);
  });

  it('refuses lines for characters without an approved rig, unknown presets, and impression directions', async () => {
    const u = await signup(app);
    const draft = await riggedCharacter(u, 'Sketchy', false);
    const ok = await riggedCharacter(u, 'Ready');
    const p = (await u.call('POST', '/v1/projects', { title: 'X', form: 'short' })).json().project;
    expect((await u.call('POST', `/v1/projects/${p.id}/lines`, { text: 'Hi', character_id: draft })).statusCode).toBe(409);
    const blocked = await u.call('POST', `/v1/projects/${p.id}/lines`, { text: 'Hi', character_id: ok, direction: 'do it in the voice of Morgan Freeman' });
    expect(blocked.statusCode).toBe(422);
    expect(blocked.json().code).toBe('content_blocked');
    const line = (await u.call('POST', `/v1/projects/${p.id}/lines`, { text: 'Hi', character_id: ok })).json().line;
    const bad = await u.call('POST', `/v1/lines/${line.id}/recordings`, { asset_id: await uploadedAudio(u), voice_effect: { preset: 'celebrity' } });
    expect(bad.statusCode).toBe(400);
  });

  it('keeps lines and takes private to the workspace', async () => {
    const a = await signup(app);
    const b = await signup(app);
    const ch = await riggedCharacter(a, 'Mine');
    const p = (await a.call('POST', '/v1/projects', { title: 'Mine', form: 'short' })).json().project;
    const line = (await a.call('POST', `/v1/projects/${p.id}/lines`, { text: 'Hello', character_id: ch })).json().line;
    expect((await b.call('GET', `/v1/projects/${p.id}/lines`)).statusCode).toBe(404);
    expect((await b.call('POST', `/v1/lines/${line.id}/recordings`, { asset_id: await uploadedAudio(b) })).statusCode).toBe(404);
    // b's character can't be cast into a's project via a's own line either
    const theirs = await riggedCharacter(b, 'Theirs');
    expect((await a.call('PATCH', `/v1/lines/${line.id}`, { character_id: theirs })).statusCode).toBe(404);
  });
});

describe('scenes, backgrounds and sounds', () => {
  async function libraryAsset(kind: 'audio' | 'image') {
    return (
      await db.query<{ id: string }>(
        `INSERT INTO assets (workspace_id, kind, storage_key, mime, origin, license_id, moderation, uploaded)
         VALUES (NULL, $1, 'library/x', $2, 'library', 'tf_library_commercial', 'approved', true) RETURNING id`,
        [kind, kind === 'audio' ? 'audio/wav' : 'image/png'],
      )
    ).rows[0]!.id;
  }
  async function sound(key: string, tier: string, type = 'sfx') {
    return (
      await db.query<{ id: string }>(
        `INSERT INTO sound_items (key, type, category, name, tags, asset_id, duration_ms, tier, pack_id)
         VALUES ($1, $2, 'comedy', $1, '{punchline}', $3, 1000, $4, 'test') ON CONFLICT (key) DO UPDATE SET tier = EXCLUDED.tier RETURNING id`,
        [key, type, await libraryAsset('audio'), tier],
      )
    ).rows[0]!.id;
  }

  it('searches the sound library and locks sounds above the plan tier', async () => {
    const u = await signup(app);
    await sound('test_rimshot', 'limited');
    await sound('test_gong', 'full');
    const res = (await u.call('GET', '/v1/sounds?q=punchline')).json();
    expect(res.tier).toBe('limited');
    const byKey = Object.fromEntries(res.items.map((s: { key: string; locked: boolean }) => [s.key, s.locked]));
    expect(byKey).toMatchObject({ test_rimshot: false, test_gong: true });
  });

  it('only lets clips use sounds in the plan and refs from the same workspace', async () => {
    const u = await signup(app);
    const ok = await sound('test_boing', 'limited');
    const big = await sound('test_choir', 'full');
    const p = (await u.call('POST', '/v1/projects', { title: 'S', form: 'short' })).json().project;
    const sfx = p.scenes[0].tracks.find((t: { kind: string }) => t.kind === 'sfx').id;
    const add = (ref: string, rev: number, kind = 'sfx') =>
      u.call('POST', `/v1/projects/${p.id}/ops`, { ops: [{ op: 'clip.add', track_id: sfx, clip: { kind, start_ms: 0, duration_ms: 500, ref_id: ref } }] }, { 'if-match': String(rev) });
    expect((await add(ok, p.revision)).statusCode).toBe(200);
    const locked = await add(big, Number(p.revision) + 1);
    expect(locked.statusCode).toBe(402);
    expect(locked.json().code).toBe('feature_not_in_plan');
    expect((await add('00000000-0000-0000-0000-000000000000', Number(p.revision) + 1, 'performance')).statusCode).toBe(404);
    const other = await signup(app);
    const theirChar = (await other.call('POST', '/v1/characters', { name: 'Not yours' })).json().character.id;
    const track = await u.call('POST', `/v1/projects/${p.id}/ops`, { ops: [{ op: 'track.add', scene_id: p.scenes[0].id, kind: 'character', character_id: theirChar }] }, { 'if-match': String(Number(p.revision) + 1) });
    expect(track.statusCode).toBe(404);
  });

  it('queues text-to-background, screens the prompt, and gates preset packs by plan', async () => {
    const u = await signup(app);
    const queued = await u.call('POST', '/v1/backgrounds', { prompt: 'a messy science lab with bubbling beakers', aspect: '9:16' });
    expect(queued.statusCode).toBe(202);
    expect(queued.json().job.type).toBe('bg_generate');
    const blocked = await u.call('POST', '/v1/backgrounds', { prompt: 'the Simpsons living room', aspect: '16:9' });
    expect(blocked.statusCode).toBe(422);

    const img = await libraryAsset('image');
    const preset = (
      await db.query<{ id: string }>(
        `INSERT INTO backgrounds (key, name, source, aspect, image_asset_id, tags, min_plan, status)
         VALUES ('test_beach', 'Beach', 'preset', '16:9', $1, '{beach}', 'starter', 'ready') RETURNING id`,
        [img],
      )
    ).rows[0]!.id;
    const list = (await u.call('GET', '/v1/backgrounds?aspect=16:9')).json().items;
    expect(list.find((b: { id: string }) => b.id === preset)).toMatchObject({ preset: true, locked: true });
    const p = (await u.call('POST', '/v1/projects', { title: 'B', form: 'long' })).json().project;
    const set = await u.call('POST', `/v1/projects/${p.id}/ops`, { ops: [{ op: 'scene.update', scene_id: p.scenes[0].id, background_id: preset }] }, { 'if-match': String(p.revision) });
    expect(set.statusCode).toBe(402);
    const pending = queued.json().background.id;
    const notReady = await u.call('POST', `/v1/projects/${p.id}/ops`, { ops: [{ op: 'scene.update', scene_id: p.scenes[0].id, background_id: pending }] }, { 'if-match': String(p.revision) });
    expect(notReady.statusCode).toBe(404);

    const sug = await u.call('POST', `/v1/scenes/${p.scenes[0].id}/sfx-suggest`);
    expect(sug.statusCode).toBe(202);
  });
});

describe('editor media and dev storage', () => {
  it('returns preview media for the project and saves rig mouth anchors', async () => {
    const u = await signup(app);
    const c = (await u.call('POST', '/v1/characters', { name: 'Anchor' })).json().character;
    const asset = await db.query<{ id: string }>(
      `INSERT INTO assets (workspace_id, kind, storage_key, mime, origin, license_id, uploaded) VALUES ($1, 'rig_json', 'k', 'application/json', 'ai_generated', 'user_owned', true) RETURNING id`,
      [u.workspaceId],
    );
    const rig = (await db.query<{ id: string }>(
      `INSERT INTO character_rigs (character_id, version, template, rig_asset_id, views, visemes) VALUES ($1, 1, 'tf_adult_v1', $2, '{front}', '{rest}') RETURNING id`,
      [c.id, asset.rows[0]!.id],
    )).rows[0]!.id;
    await u.call('POST', `/v1/characters/${c.id}/rigs/${rig}/approve`);
    const p = (await u.call('POST', '/v1/projects', { title: 'M', form: 'short' })).json().project;
    await u.call('POST', `/v1/projects/${p.id}/lines`, { text: 'Hi', character_id: c.id });
    const media = (await u.call('GET', `/v1/projects/${p.id}/media`)).json();
    expect(media.cast).toHaveLength(1);
    expect(media.cast[0]).toMatchObject({ character_id: c.id, rig_id: rig, body_type: 'man' });
    const saved = await u.call('PATCH', `/v1/characters/${c.id}/rigs/${rig}/anchors`, { body_mouth: { x: 0.5, y: 0.2, w: 0.08 } });
    expect(saved.json().rig.anchors.body_mouth).toEqual({ x: 0.5, y: 0.2, w: 0.08 });
    const other = await signup(app);
    expect((await other.call('PATCH', `/v1/characters/${c.id}/rigs/${rig}/anchors`, { body_mouth: { x: 0.5, y: 0.2, w: 0.08 } })).statusCode).toBe(404);
    expect((await other.call('GET', `/v1/projects/${p.id}/media`)).statusCode).toBe(404);
  });

  it('signs local dev storage URLs and rejects tampered ones', async () => {
    const { createLocalStorage } = await import('../src/lib/storage.js');
    const s = createLocalStorage('/tmp/x', 'http://localhost:4000', 'secret');
    const url = new URL(await s.presignGet('ws/a/b.png'));
    expect(url.pathname).toBe('/v1/local-files/ws/a/b.png');
    const q = Object.fromEntries(url.searchParams);
    expect(s.verify('ws/a/b.png', 'GET', q.exp!, q.sig!)).toBe(true);
    expect(s.verify('ws/a/c.png', 'GET', q.exp!, q.sig!)).toBe(false);
    expect(s.verify('ws/a/b.png', 'PUT', q.exp!, q.sig!)).toBe(false);
    expect(s.verify('ws/a/b.png', 'GET', '1', q.sig!)).toBe(false);
  });
});
