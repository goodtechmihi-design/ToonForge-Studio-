import { loadImage } from '@napi-rs/canvas';
import type { DrawableImage, PerformanceDoc, RigForScene, SpriteMeta } from '@toonforge/shared';
import { rm } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import type { ExportMedia, SnapshotDoc } from '../src/media.js';
import { CanceledError, renderExport } from '../src/render.js';
import { backgroundPng, figurePng, probe, sampleFrame, toneWav } from './helpers.js';

const meta = (id: string, w: number, h: number): SpriteMeta => ({ asset_id: id, w, h, bbox: { x: 0.3, y: 0.1, w: 0.4, h: 0.85 } });

async function media(): Promise<ExportMedia> {
  const images = new Map<string, DrawableImage>();
  const add = async (id: string, png: Buffer) => images.set(id, { bitmap: await loadImage(png), pixels: null });
  await add('bg', backgroundPng(640, 360));
  await add('A-front', figurePng(200, 400, '#c0392b'));
  await add('A-rest', figurePng(60, 60, '#222222'));
  await add('A-AI', figurePng(60, 60, '#000000'));
  const rig: RigForScene = {
    character_id: 'A', height_scale: 1,
    views: { front: meta('A-front', 200, 400) }, expressions: {},
    visemes: { rest: meta('A-rest', 60, 60), AI: meta('A-AI', 60, 60) },
    anchors: { body_mouth: { x: 0.5, y: 0.2, w: 0.08 }, portrait_mouth: { x: 0.5, y: 0.6, w: 0.2 } },
  };
  const perf: PerformanceDoc = { duration_ms: 1000, emotion: 'neutral', visemes: [{ t0: 0, t1: 1000, v: 'AI' }], expressions: [], gestures: [], head: [] };
  return {
    rigs: { A: rig }, performances: { p1: perf }, performanceAudio: { p1: 'voice' },
    backgrounds: { b1: { sprite: { asset_id: 'bg', w: 640, h: 360, bbox: { x: 0, y: 0, w: 1, h: 1 } }, floor_y: 0.8 } },
    sounds: { s1: 'boing' }, images, keys: {},
  };
}

const doc: SnapshotDoc = {
  fps: 12,
  cast: [{ character_id: 'A', rig_id: 'r1' }],
  scenes: [
    {
      id: 's1', duration_ms: 1500, lighting: 'day', background_id: 'b1',
      tracks: [
        { id: 'cam', kind: 'camera', character_id: null, muted: false, clips: [{ id: 'c', kind: 'camera', start_ms: 0, duration_ms: 1500, ref_id: null, params: { shot: 'wide' } }] },
        { id: 'd', kind: 'dialogue', character_id: null, muted: false, clips: [{ id: 'd1', kind: 'performance', start_ms: 200, duration_ms: 1000, ref_id: 'p1', params: { character_id: 'A' } }] },
        { id: 'a', kind: 'character', character_id: 'A', muted: false, clips: [] },
      ],
    },
    {
      id: 's2', duration_ms: 1000, lighting: 'night', background_id: null,
      tracks: [{ id: 'x', kind: 'sfx', character_id: null, muted: false, clips: [{ id: 'x1', kind: 'sfx', start_ms: 100, duration_ms: 3000, ref_id: 's1', params: { gain_db: -6 } }] }],
    },
  ],
};

const audio: Record<string, Buffer> = { voice: toneWav(1, 220), boing: toneWav(3, 660) };

describe('renderExport', () => {
  it('draws every scene, mixes the audio and writes an H.264/AAC MP4', async () => {
    const seen: number[] = [];
    const res = await renderExport(doc, await media(), {
      aspect: '16:9', height: 360, watermark: true,
      readAsset: async (id) => audio[id]!,
      onProgress: (p) => { seen.push(p); return true; },
    });
    try {
      const p = probe(res.file);
      expect(p.streams.map((s) => s.codec_name).sort()).toEqual(['aac', 'h264']);
      const v = p.streams.find((s) => s.codec_type === 'video')!;
      expect([v.width, v.height]).toEqual([640, 360]);
      // The sfx clip runs past the end of the project; the export stops at 2.5 s anyway.
      expect(Number(p.format.duration)).toBeGreaterThan(2.4);
      expect(Number(p.format.duration)).toBeLessThan(2.7);
      // Scene 1 sky is the background's blue; scene 2 has no background and night lighting, so it's darker.
      const sky = sampleFrame(res.file, 0.5, [0.02, 0.05, 0.15, 0.2]);
      expect(sky[2]).toBeGreaterThan(sky[0] + 40);
      const night = sampleFrame(res.file, 2.0, [0.02, 0.05, 0.15, 0.2]);
      expect(night[0] + night[1] + night[2]).toBeLessThan(sky[0] + sky[1] + sky[2] + 200);
      // The character stands on the floor in the wide shot (a red figure near the left-centre).
      const fig = sampleFrame(res.file, 0.5, [0.45, 0.45, 0.1, 0.2]);
      expect(fig[0]).toBeGreaterThan(fig[2] + 40);
      expect(seen.length).toBeGreaterThan(0);
    } finally {
      if (process.env.KEEP_RENDER) await (await import("node:fs/promises")).copyFile(res.file, process.env.KEEP_RENDER);
      await rm(res.dir, { recursive: true, force: true });
    }
  });

  it('stops when the job is canceled', async () => {
    await expect(renderExport(doc, await media(), {
      aspect: '9:16', height: 360, watermark: false,
      readAsset: async (id) => audio[id]!,
      onProgress: () => false,
    })).rejects.toBeInstanceOf(CanceledError);
  });
});
