import { describe, expect, it } from 'vitest';
import { audioEvents, autoCamera, frameAt, layout, type RigForScene, type SceneLike, type SpriteMeta } from '@toonforge/shared';

const sprite = (id: string, w = 200, h = 400): SpriteMeta => ({ asset_id: id, w, h, bbox: { x: 0.25, y: 0.05, w: 0.5, h: 0.9 } });
const rig = (c: string): RigForScene => ({
  character_id: c,
  height_scale: 1,
  views: { front: sprite(`${c}-front`), three_quarter: sprite(`${c}-tq`) },
  expressions: { angry: sprite(`${c}-angry`, 300, 300) },
  visemes: { rest: sprite(`${c}-rest`, 100, 100), AI: sprite(`${c}-AI`, 100, 100) },
  anchors: { body_mouth: { x: 0.5, y: 0.22, w: 0.08 }, portrait_mouth: { x: 0.5, y: 0.6, w: 0.2 } },
});

function scene(shot?: 'wide' | 'close'): SceneLike {
  return {
    id: 's', duration_ms: 6000, lighting: 'night',
    tracks: [
      { id: 'cam', kind: 'camera', character_id: null, muted: false, clips: shot ? [{ id: 'c1', kind: 'camera', start_ms: 0, duration_ms: 6000, ref_id: null, params: { shot, target_character_id: 'A' } }] : [] },
      { id: 'dlg', kind: 'dialogue', character_id: null, muted: false, clips: [{ id: 'd1', kind: 'performance', start_ms: 1000, duration_ms: 2000, ref_id: 'p1', params: { character_id: 'A' } }] },
      { id: 'ta', kind: 'character', character_id: 'A', muted: false, clips: [] },
      { id: 'tb', kind: 'character', character_id: 'B', muted: false, clips: [{ id: 'r1', kind: 'action', start_ms: 1000, duration_ms: 2000, ref_id: null, params: { name: 'look_at', target_character_id: 'A' } }] },
      { id: 'sfx', kind: 'sfx', character_id: null, muted: false, clips: [{ id: 'x1', kind: 'sfx', start_ms: 3100, duration_ms: 1400, ref_id: 'snd', params: { gain_db: -3 } }] },
    ],
  };
}
const perf = { duration_ms: 2000, emotion: 'angry', visemes: [{ t0: 0, t1: 2000, v: 'AI' }], expressions: [{ t0: 0, t1: 2000, name: 'angry', weight: 0.9 }], gestures: [], head: [] };
const inputs = { width: 1920, height: 1080, background: null, rigs: { A: rig('A'), B: rig('B') }, performances: { p1: perf } };

describe('scene evaluator', () => {
  it('spreads characters and stages the speaker and listener', () => {
    expect(layout(scene(), 0).map((p) => p.x)).toEqual([0.25, 0.75]);
    const f = frameAt(scene(), inputs, 1500);
    expect(f.speaking).toBe('A');
    const images = f.ops.filter((o) => o.op === 'image') as Extract<(typeof f.ops)[number], { op: 'image' }>[];
    expect(images.map((i) => i.asset_id)).toEqual(['A-front', 'A-AI', 'B-tq']);
    expect(images[2]!.flip).toBe(true); // B is right of A, so faces left
    expect(f.ops.some((o) => o.op === 'ellipse')).toBe(true); // drawn mouth covered
    expect(f.ops.at(-1)).toMatchObject({ op: 'tint' }); // night lighting
  });

  it('rests the mouth outside the line and cuts to the portrait on a close shot', () => {
    const quiet = frameAt(scene(), inputs, 500).ops.filter((o) => o.op === 'image').map((o) => (o as { asset_id: string }).asset_id);
    expect(quiet).toEqual(['A-front', 'B-front']);
    const close = frameAt(scene('close'), inputs, 1500);
    expect(close.ops.map((o) => (o as { asset_id?: string }).asset_id).filter(Boolean)).toEqual(['A-angry', 'A-AI']);
  });

  it('plans auto camera shots and audio events', () => {
    const shots = autoCamera(scene(), { p1: { emotion: 'angry' } });
    expect(shots.map((s) => [s.shot, s.start_ms, s.duration_ms])).toEqual([['wide', 0, 1200], ['close', 1200, 1800], ['wide', 3000, 3000]]);
    const ev = audioEvents(scene(), (c) => (c.kind === 'performance' ? 'voice' : c.ref_id === 'snd' ? 'boing' : null));
    expect(ev.map((e) => [e.asset_id, e.at_ms, e.gain_db])).toEqual([['voice', 1000, 0], ['boing', 3100, -3]]);
  });
});
