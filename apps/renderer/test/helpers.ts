import { createCanvas } from '@napi-rs/canvas';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** A flat-colour PNG with a coloured figure on white, like a rig sheet cell. */
export function figurePng(w: number, h: number, color: string): Buffer {
  const c = createCanvas(w, h);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = color;
  ctx.fillRect(w * 0.3, h * 0.1, w * 0.4, h * 0.85);
  return c.toBuffer('image/png');
}

export function backgroundPng(w: number, h: number): Buffer {
  const c = createCanvas(w, h);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#7fb3e6';
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = '#6b8f3a';
  ctx.fillRect(0, h * 0.8, w, h * 0.2);
  return c.toBuffer('image/png');
}

/** A short sine-tone WAV made by FFmpeg. */
export function toneWav(seconds: number, hz = 440): Buffer {
  const dir = mkdtempSync(path.join(tmpdir(), 'tf-tone-'));
  const out = path.join(dir, 't.wav');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=${hz}:duration=${seconds}`, '-ac', '1', '-ar', '44100', out]);
  return readFileSync(out);
}

export interface Probe { streams: { codec_type: string; codec_name: string; width?: number; height?: number }[]; format: { duration: string } }
export function probe(file: string): Probe {
  return JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]).toString()) as Probe;
}

/** Mean RGB of one decoded frame at `sec`, from a small region (x, y, w, h in 0..1). */
export function sampleFrame(file: string, sec: number, region: [number, number, number, number]): [number, number, number] {
  const raw = execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-ss', String(sec), '-i', file, '-frames:v', '1', '-vf', 'scale=160:90:flags=area', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  const [rx, ry, rw, rh] = region;
  let r = 0, g = 0, b = 0, n = 0;
  for (let y = Math.floor(ry * 90); y < Math.floor((ry + rh) * 90); y++) {
    for (let x = Math.floor(rx * 160); x < Math.floor((rx + rw) * 160); x++) {
      const i = (y * 160 + x) * 3;
      r += raw[i]!; g += raw[i + 1]!; b += raw[i + 2]!; n++;
    }
  }
  return [r / n, g / n, b / n];
}
