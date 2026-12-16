import { createCanvas, type SKRSContext2D } from '@napi-rs/canvas';
import { audioEvents, drawFrame, exportSize, frameAt, sceneOffsets, type Ctx2D, type SceneInputs } from '@toonforge/shared';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ExportMedia, SnapshotDoc } from './media.js';
import { mixArgs, type MixEvent } from './mix.js';

export class CanceledError extends Error {}

export interface RenderOptions {
  aspect: '9:16' | '16:9';
  height: number;
  watermark: boolean;
  /** Called every few frames with 0..1; return false to stop (job canceled). */
  onProgress?: (p: number) => Promise<boolean> | boolean;
  /** Where audio assets are read from. */
  readAsset: (assetId: string) => Promise<Buffer>;
  ffmpeg?: string;
}

function run(bin: string, args: string[], stdin?: (w: NodeJS.WritableStream) => Promise<void>): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { stdio: [stdin ? 'pipe' : 'ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr!.on('data', (d) => { err = (err + d.toString()).slice(-4000); });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}: ${err.trim()}`))));
    if (stdin) {
      stdin(p.stdin!).then(() => p.stdin!.end(), (e) => { p.kill('SIGKILL'); reject(e); });
    }
  });
}

const write = (w: NodeJS.WritableStream, buf: Buffer) =>
  new Promise<void>((resolve, reject) => {
    if (w.write(buf, (e) => e && reject(e))) resolve();
    else w.once('drain', resolve);
  });

function drawWatermark(ctx: SKRSContext2D, W: number, H: number) {
  const size = Math.round(Math.min(W, H) * 0.035);
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.font = `bold ${size}px "DejaVu Sans", "Liberation Sans", sans-serif`;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'bottom';
  ctx.globalAlpha = 0.75;
  ctx.lineWidth = Math.max(2, size / 8);
  ctx.strokeStyle = 'rgba(0,0,0,0.6)';
  ctx.fillStyle = '#ffffff';
  const x = W - size * 0.8;
  const y = H - size * 0.8;
  ctx.strokeText('Made with ToonForge', x, y);
  ctx.fillText('Made with ToonForge', x, y);
  ctx.restore();
}

/** Renders the snapshot to an H.264/AAC MP4 file and returns its path and duration. */
export async function renderExport(doc: SnapshotDoc, media: ExportMedia, opts: RenderOptions): Promise<{ file: string; dir: string; duration_ms: number; width: number; height: number }> {
  const bin = opts.ffmpeg ?? process.env.FFMPEG_PATH ?? 'ffmpeg';
  const fps = doc.fps && doc.fps > 0 ? doc.fps : 24;
  const { width: W, height: H } = exportSize(opts.aspect, opts.height);
  const { starts, total_ms } = sceneOffsets(doc.scenes);
  const dir = await mkdtemp(path.join(tmpdir(), 'toonforge-render-'));
  try {
    // ---- audio: every event, offset by its scene's start, mixed by FFmpeg
    const files = new Map<string, string>();
    const events: MixEvent[] = [];
    for (const [i, scene] of doc.scenes.entries()) {
      const evs = audioEvents(scene, (c) => {
        if (!c.ref_id) return null;
        return c.kind === 'performance' ? media.performanceAudio[c.ref_id] ?? null : media.sounds[c.ref_id] ?? null;
      });
      for (const e of evs) {
        if (e.at_ms >= scene.duration_ms) continue;
        let file = files.get(e.asset_id);
        if (!file) {
          file = path.join(dir, `a${files.size}`);
          await writeFile(file, await opts.readAsset(e.asset_id));
          files.set(e.asset_id, file);
        }
        events.push({
          file,
          at_ms: starts[i]! + e.at_ms,
          offset_ms: e.offset_ms,
          // A clip never plays past the end of its scene.
          duration_ms: Math.min(e.duration_ms, scene.duration_ms - e.at_ms),
          gain_db: e.gain_db,
          loop: e.loop,
          track_kind: e.track_kind,
        });
      }
    }
    const mix = path.join(dir, 'mix.wav');
    await run(bin, mixArgs(events, total_ms, mix));

    // ---- video: draw every frame with the shared scene code, pipe raw RGBA into FFmpeg
    const out = path.join(dir, 'out.mp4');
    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext('2d');
    const totalFrames = Math.max(1, Math.round((total_ms * fps) / 1000));
    const args = [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${W}x${H}`, '-r', String(fps), '-i', '-',
      '-i', mix,
      '-map', '0:v', '-map', '1:a',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '192k',
      '-t', (total_ms / 1000).toFixed(3),
      '-movflags', '+faststart',
      out,
    ];
    await run(bin, args, async (stdin) => {
      let sceneIdx = 0;
      let inputs: SceneInputs | null = null;
      for (let f = 0; f < totalFrames; f++) {
        const t = (f * 1000) / fps;
        while (sceneIdx < doc.scenes.length - 1 && t >= starts[sceneIdx]! + doc.scenes[sceneIdx]!.duration_ms) { sceneIdx++; inputs = null; }
        const scene = doc.scenes[sceneIdx]!;
        inputs ??= {
          width: W, height: H,
          background: scene.background_id ? media.backgrounds[scene.background_id] ?? null : null,
          rigs: media.rigs,
          performances: media.performances,
        };
        const local = Math.min(t - starts[sceneIdx]!, Math.max(0, scene.duration_ms - 1));
        drawFrame(ctx as unknown as Ctx2D, frameAt(scene, inputs, local), media.images, W, H);
        if (opts.watermark) drawWatermark(ctx, W, H);
        await write(stdin, Buffer.from(ctx.getImageData(0, 0, W, H).data.buffer));
        if (opts.onProgress && f % Math.max(1, fps) === 0) {
          if ((await opts.onProgress(0.05 + 0.9 * (f / totalFrames))) === false) throw new CanceledError('canceled');
        }
      }
    });
    return { file: out, dir, duration_ms: total_ms, width: W, height: H };
  } catch (e) {
    await rm(dir, { recursive: true, force: true });
    throw e;
  }
}

export const readOutput = (file: string) => readFile(file);
