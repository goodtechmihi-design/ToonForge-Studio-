/**
 * Scene evaluator: what to draw at time t. Pure, so the browser preview and the
 * export renderer draw exactly the same frames.
 *
 * Replacement-rig staging rules (auto-rig v1):
 * - Wide and medium shots draw full-body view sprites on the background. The
 *   speaker cheats to camera (front view) with lip-sync mouths at the rig's body
 *   mouth anchor; listeners turn three-quarter toward whoever they look at.
 * - Body acting is drawn as motion: breathing, talk bob, laugh bounce, angry
 *   shake, scared shrink, surprised hop, head tilt from pitch.
 * - Close shots of a character with a strong emotion use that expression's
 *   portrait sprite, with lip-sync at the portrait mouth anchor.
 */

export type Shot = 'wide' | 'medium' | 'close';
export type ViewName = 'front' | 'three_quarter' | 'profile' | 'back';

export interface SpriteMeta {
  asset_id: string;
  w: number;
  h: number;
  /** Tight bounds of the non-background pixels, normalised 0..1. */
  bbox: { x: number; y: number; w: number; h: number };
}

export interface MouthAnchor {
  /** Centre of the mouth, normalised to the sprite's bbox. */
  x: number;
  y: number;
  /** Mouth width as a fraction of the bbox height. */
  w: number;
}

export interface RigForScene {
  character_id: string;
  /** 1 for adults; children are drawn shorter. */
  height_scale: number;
  views: Partial<Record<ViewName, SpriteMeta>>;
  expressions: Record<string, SpriteMeta>;
  visemes: Record<string, SpriteMeta>;
  anchors: { body_mouth: MouthAnchor; portrait_mouth: MouthAnchor };
}

export interface PerformanceDoc {
  duration_ms: number;
  emotion: string;
  visemes: { t0: number; t1: number; v: string }[];
  expressions: { t0: number; t1: number; name: string; weight: number }[];
  gestures: { t: number; name: string; ms: number }[];
  head: { t: number; tilt: number; nod: number }[];
}

export interface ClipLike {
  id: string;
  kind: string;
  start_ms: number;
  duration_ms: number;
  ref_id: string | null;
  params: Record<string, unknown>;
}

export interface TrackLike {
  id: string;
  kind: string;
  character_id: string | null;
  muted: boolean;
  clips: ClipLike[];
}

export interface SceneLike {
  id: string;
  duration_ms: number;
  lighting: string;
  tracks: TrackLike[];
}

export interface SceneInputs {
  width: number;
  height: number;
  background: { sprite: SpriteMeta; floor_y: number } | null;
  rigs: Record<string, RigForScene>;
  performances: Record<string, PerformanceDoc>;
  /** Which character speaks each performance clip (dialogue clips carry it in params). */
}

export type DrawOp =
  | { op: 'fill'; color: string }
  | { op: 'image'; asset_id: string; sx: number; sy: number; sw: number; sh: number; x: number; y: number; w: number; h: number; flip: boolean; rotate: number; alpha: number }
  | { op: 'ellipse'; x: number; y: number; rx: number; ry: number; sample_from: { asset_id: string; u: number; v: number } }
  | { op: 'tint'; color: string; alpha: number; blend: 'multiply' | 'screen' | 'source-over' }
  | { op: 'blur_background'; px: number };

export interface Frame {
  camera: { shot: Shot; scale: number; cx: number; cy: number; target: string | null };
  ops: DrawOp[];
  speaking: string | null;
}

const REACTION_EMOTION: Record<string, string> = {
  laugh: 'laughing', smile: 'happy', flinch: 'scared', eye_roll: 'smug', sympathetic: 'sad', worried: 'scared', surprised: 'shocked', think: 'confused',
};
const LIGHTING: Record<string, { color: string; alpha: number; blend: 'multiply' | 'screen' | 'source-over' } | null> = {
  day: null,
  night: { color: '#1b2a55', alpha: 0.45, blend: 'multiply' },
  sunset: { color: '#ff9a5a', alpha: 0.28, blend: 'multiply' },
  rain: { color: '#5d6f80', alpha: 0.35, blend: 'multiply' },
  flashback: { color: '#d9c08a', alpha: 0.35, blend: 'source-over' },
};

const active = (clips: ClipLike[], t: number) => clips.filter((c) => t >= c.start_ms && t < c.start_ms + c.duration_ms);
const lerp = (a: number, b: number, k: number) => a + (b - a) * k;

export const DEFAULT_ANCHORS = {
  body_mouth: (headRatio: number): MouthAnchor => ({ x: 0.5, y: headRatio * 0.74, w: headRatio * 0.28 }),
  portrait_mouth: { x: 0.5, y: 0.6, w: 0.2 } as MouthAnchor,
};

function headAt(p: PerformanceDoc, t: number) {
  let last = { tilt: 0, nod: 0 };
  for (const h of p.head) {
    if (h.t > t) break;
    last = { tilt: h.tilt, nod: Math.max(0, h.nod - (t - h.t) / 300) };
  }
  return last;
}

/** Where each character stands (x as a fraction of frame width), from placement clips or spread evenly. */
export function layout(scene: SceneLike, t: number): { character_id: string; x: number; facing: 'left' | 'right' | null; view: ViewName | null; scale: number }[] {
  const chars = scene.tracks.filter((tr) => tr.kind === 'character' && tr.character_id);
  return chars.map((tr, i) => {
    const place = active(tr.clips.filter((c) => c.kind === 'placement'), t)[0] ?? tr.clips.filter((c) => c.kind === 'placement' && c.start_ms <= t).at(-1);
    const p = (place?.params ?? {}) as { x?: number; facing?: 'left' | 'right'; view?: ViewName; scale?: number };
    const spread = chars.length === 1 ? 0.5 : lerp(0.25, 0.75, i / (chars.length - 1));
    return { character_id: tr.character_id!, x: p.x ?? spread, facing: p.facing ?? null, view: p.view ?? null, scale: p.scale ?? 1 };
  });
}

export function cameraAt(scene: SceneLike, t: number): { shot: Shot; target: string | null } {
  const cam = scene.tracks.find((tr) => tr.kind === 'camera');
  const clip = cam ? active(cam.clips, t)[0] : undefined;
  const p = (clip?.params ?? {}) as { shot?: Shot; target_character_id?: string };
  return { shot: p.shot ?? 'wide', target: p.target_character_id ?? null };
}

export function frameAt(scene: SceneLike, inp: SceneInputs, t: number): Frame {
  const { width: W, height: H } = inp;
  const ops: DrawOp[] = [{ op: 'fill', color: '#f3ead8' }];
  const people = layout(scene, t);

  // Who's talking: the active dialogue clip's performance.
  let speaking: string | null = null;
  let perf: PerformanceDoc | undefined;
  let perfT = 0;
  for (const tr of scene.tracks.filter((x) => x.kind === 'dialogue' && !x.muted)) {
    const c = active(tr.clips.filter((k) => k.kind === 'performance'), t)[0];
    if (c) {
      speaking = (c.params.character_id as string) ?? null;
      perf = c.ref_id ? inp.performances[c.ref_id] : undefined;
      perfT = t - c.start_ms;
    }
  }
  const viseme = perf ? perf.visemes.find((v) => perfT >= v.t0 && perfT < v.t1)?.v ?? 'rest' : 'rest';

  // Reactions active now, per character.
  const reaction: Record<string, { name: string; target: string | null; k: number }> = {};
  for (const tr of scene.tracks.filter((x) => x.kind === 'character' && x.character_id)) {
    for (const c of active(tr.clips.filter((k) => k.kind === 'action'), t)) {
      const name = c.params.name as string;
      const prev = reaction[tr.character_id!];
      if (!prev || prev.name === 'look_at') reaction[tr.character_id!] = { name, target: (c.params.target_character_id as string) ?? null, k: (t - c.start_ms) / c.duration_ms };
      if (name === 'look_at' && prev) prev.target = prev.target ?? ((c.params.target_character_id as string) ?? null);
    }
  }

  const cam = cameraAt(scene, t);
  const target = cam.target ?? speaking;
  const targetX = people.find((p) => p.character_id === target)?.x ?? 0.5;
  const scale = cam.shot === 'wide' ? 1 : cam.shot === 'medium' ? 1.8 : 2.6;

  const portraitEmotion = (() => {
    if (cam.shot !== 'close' || !target) return null;
    if (target === speaking && perf) {
      const e = perf.expressions.find((x) => perfT >= x.t0 && perfT < x.t1 && x.weight >= 0.4);
      return e?.name ?? null;
    }
    const r = reaction[target];
    return r ? REACTION_EMOTION[r.name] ?? null : null;
  })();

  // Background
  if (inp.background) {
    const b = inp.background.sprite;
    ops.push({ op: 'image', asset_id: b.asset_id, sx: 0, sy: 0, sw: b.w, sh: b.h, x: 0, y: 0, w: W, h: H, flip: false, rotate: 0, alpha: 1 });
  }
  const floor = (inp.background?.floor_y ?? 0.82) * H;
  const light = LIGHTING[scene.lighting] ?? null;

  if (portraitEmotion && target && inp.rigs[target]?.expressions[portraitEmotion]) {
    // Close-up on an expression portrait over a softened background.
    const rig = inp.rigs[target]!;
    const s = rig.expressions[portraitEmotion]!;
    ops.push({ op: 'blur_background', px: 6 });
    if (light) ops.push({ op: 'tint', ...light });
    const h = H * 0.92;
    const w = (h * s.w) / s.h;
    const x = W / 2 - w / 2;
    const y = H - h;
    const bob = target === speaking ? Math.sin(t / 90) * H * 0.004 : 0;
    ops.push({ op: 'image', asset_id: s.asset_id, sx: 0, sy: 0, sw: s.w, sh: s.h, x, y: y + bob, w, h, flip: false, rotate: 0, alpha: 1 });
    if (target === speaking) mouthOps(ops, rig, rig.anchors.portrait_mouth, s, { x, y: y + bob, w, h }, viseme);
    return { camera: { shot: cam.shot, scale: 1, cx: 0.5, cy: 0.5, target }, ops, speaking };
  }

  for (const p of [...people].sort((a, b) => a.scale - b.scale)) {
    const rig = inp.rigs[p.character_id];
    if (!rig) continue;
    const r = reaction[p.character_id];
    const talking = p.character_id === speaking;
    const lookAt = talking
      ? people.filter((o) => o.character_id !== p.character_id).sort((a, b) => Math.abs(a.x - p.x) - Math.abs(b.x - p.x))[0]?.character_id ?? null
      : r?.target ?? speaking;
    const lookX = people.find((o) => o.character_id === lookAt)?.x;
    let view: ViewName = p.view ?? (talking || lookX === undefined ? 'front' : 'three_quarter');
    if (!rig.views[view]) view = 'front';
    const sprite = rig.views[view];
    if (!sprite) continue;
    // three-quarter and profile sprites face right; flip to face left.
    const facesLeft = p.facing ? p.facing === 'left' : lookX !== undefined && lookX < p.x;
    const flip = view !== 'front' && view !== 'back' && facesLeft;

    const figureH = H * 0.62 * rig.height_scale * p.scale;
    const pxPerBbox = figureH / (sprite.bbox.h * sprite.h);
    const drawH = sprite.h * pxPerBbox;
    const drawW = sprite.w * pxPerBbox;
    // Motion acting
    let dy = Math.sin((t / 3600) * 2 * Math.PI) * figureH * 0.004; // breathing
    let dx = 0;
    let squash = 1;
    let rotate = 0;
    if (talking && perf) {
      dy += Math.abs(Math.sin(t / 110)) * figureH * 0.006;
      const head = headAt(perf, perfT);
      rotate = (head.tilt * Math.PI) / 180 * 0.35;
      dy += head.nod * figureH * 0.01;
      const g = perf.gestures.find((x) => perfT >= x.t && perfT < x.t + x.ms);
      if (g?.name === 'point' || perf.emotion === 'angry') dx += Math.sin(t / 35) * figureH * 0.004;
      if (g?.name === 'hands_up') dy -= Math.sin(((perfT - g.t) / g.ms) * Math.PI) * figureH * 0.04;
      if (g?.name === 'belly_laugh') squash = 1 - Math.abs(Math.sin(t / 70)) * 0.03;
      if (g?.name === 'slump') squash = 0.97;
    }
    if (r) {
      const wave = Math.sin(r.k * Math.PI);
      if (r.name === 'laugh') { dy -= Math.abs(Math.sin(t / 80)) * figureH * 0.015; squash = 1 - Math.abs(Math.sin(t / 80)) * 0.025; }
      if (r.name === 'nod') dy += Math.max(0, Math.sin(r.k * Math.PI * 4)) * figureH * 0.008;
      if (r.name === 'flinch' || r.name === 'worried') { dx += (facesLeft ? 1 : -1) * wave * figureH * 0.03; squash = 1 - wave * 0.04; }
      if (r.name === 'surprised') dy -= wave * figureH * 0.05;
      if (r.name === 'eye_roll') rotate = wave * 0.05 * (facesLeft ? 1 : -1);
      if (r.name === 'sympathetic') rotate = wave * 0.04 * (facesLeft ? -1 : 1);
      if (r.name === 'think') rotate = wave * -0.04;
    }
    const centreX = p.x * W + dx;
    const feetY = floor + dy;
    const bboxBottom = (sprite.bbox.y + sprite.bbox.h) * sprite.h * pxPerBbox;
    const bboxCx = (sprite.bbox.x + sprite.bbox.w / 2) * sprite.w * pxPerBbox;
    const h = drawH * squash;
    const x = centreX - (flip ? drawW - bboxCx : bboxCx);
    const y = feetY - bboxBottom * squash;
    ops.push({ op: 'image', asset_id: sprite.asset_id, sx: 0, sy: 0, sw: sprite.w, sh: sprite.h, x, y, w: drawW, h, flip, rotate, alpha: 1 });
    if (talking && view === 'front') mouthOps(ops, rig, rig.anchors.body_mouth, sprite, { x, y, w: drawW, h }, viseme);
  }
  if (light) ops.push({ op: 'tint', ...light });
  const camX = Math.min(1 - 0.5 / scale, Math.max(0.5 / scale, targetX));
  const camY = cam.shot === 'wide' ? 0.5 : Math.max(0.5 / scale, floor / H - 0.62 * 0.78);
  return { camera: { shot: cam.shot, scale, cx: camX, cy: Math.min(1 - 0.5 / scale, camY), target }, ops, speaking };
}

function mouthOps(ops: DrawOp[], rig: RigForScene, a: MouthAnchor, s: SpriteMeta, box: { x: number; y: number; w: number; h: number }, viseme: string) {
  const m = rig.visemes[viseme] ?? rig.visemes.rest;
  if (!m) return;
  const bx = box.x + s.bbox.x * box.w;
  const by = box.y + s.bbox.y * box.h;
  const bw = s.bbox.w * box.w;
  const bh = s.bbox.h * box.h;
  const cx = bx + a.x * bw;
  const cy = by + a.y * bh;
  const mw = a.w * bh;
  const mh = (mw * (m.bbox.h * m.h)) / (m.bbox.w * m.w);
  // Cover the drawn mouth with the skin colour just above it, then draw the lip-sync mouth.
  ops.push({ op: 'ellipse', x: cx, y: cy, rx: mw * 0.9, ry: Math.max(mh * 0.9, mw * 0.42), sample_from: { asset_id: s.asset_id, u: s.bbox.x + a.x * s.bbox.w, v: s.bbox.y + (a.y - a.w * 0.6) * s.bbox.h } });
  const sw = m.bbox.w * m.w;
  const sh = m.bbox.h * m.h;
  ops.push({ op: 'image', asset_id: m.asset_id, sx: m.bbox.x * m.w, sy: m.bbox.y * m.h, sw, sh, x: cx - mw / 2, y: cy - mh / 2, w: mw, h: mh, flip: false, rotate: 0, alpha: 1 });
}

/** Audio events for a scene: what to play, when, how loud. Used by preview and export mixing. */
export interface AudioEvent {
  at_ms: number;
  offset_ms: number;
  duration_ms: number;
  asset_id: string;
  gain_db: number;
  loop: boolean;
  track_kind: string;
}

export function audioEvents(scene: SceneLike, resolve: (clip: ClipLike) => string | null): AudioEvent[] {
  const out: AudioEvent[] = [];
  for (const tr of scene.tracks) {
    if (tr.muted || !['dialogue', 'sfx', 'bed', 'music'].includes(tr.kind)) continue;
    const trackGain = (tr as TrackLike & { gain_db?: number }).gain_db ?? 0;
    for (const c of tr.clips) {
      const asset = resolve(c);
      if (!asset) continue;
      out.push({
        at_ms: c.start_ms,
        offset_ms: Number(c.params.offset_ms ?? 0),
        duration_ms: c.duration_ms,
        asset_id: asset,
        gain_db: trackGain + Number(c.params.gain_db ?? 0),
        loop: Boolean(c.params.loop),
        track_kind: tr.kind,
      });
    }
  }
  return out.sort((a, b) => a.at_ms - b.at_ms);
}

/** Auto camera: wide to open, the speaker in medium shots, close-ups on strong emotions, wide for group laughs. */
export function autoCamera(scene: SceneLike, emotions: Record<string, { emotion: string } | undefined>): { start_ms: number; duration_ms: number; shot: Shot; target_character_id: string | null }[] {
  const dlg = scene.tracks.filter((t) => t.kind === 'dialogue').flatMap((t) => t.clips.filter((c) => c.kind === 'performance')).sort((a, b) => a.start_ms - b.start_ms);
  const shots: { start_ms: number; duration_ms: number; shot: Shot; target_character_id: string | null }[] = [];
  let cursor = 0;
  const push = (start: number, end: number, shot: Shot, target: string | null) => {
    if (end - start < 300) return;
    const prev = shots.at(-1);
    if (prev && prev.shot === shot && prev.target_character_id === target && prev.start_ms + prev.duration_ms === start) prev.duration_ms += end - start;
    else shots.push({ start_ms: start, duration_ms: end - start, shot, target_character_id: target });
  };
  // Always open on a wide establishing shot of at least 1.2 s.
  const opening = Math.min(1200, scene.duration_ms);
  push(0, opening, 'wide', null);
  cursor = opening;
  dlg.forEach((c) => {
    const who = (c.params.character_id as string) ?? null;
    const emo = c.ref_id ? emotions[c.ref_id]?.emotion ?? 'neutral' : 'neutral';
    const end = c.start_ms + c.duration_ms;
    if (c.start_ms > cursor) push(cursor, c.start_ms, 'wide', null);
    const strong = ['angry', 'shocked', 'crying', 'laughing', 'scared'].includes(emo);
    push(Math.max(cursor, c.start_ms), end, strong ? 'close' : 'medium', who);
    cursor = Math.max(cursor, end);
  });
  push(cursor, scene.duration_ms, 'wide', null);
  return shots;
}
