import type { Frame } from './scene.js';

/** The parts of a 2D canvas context the frame drawer uses (browser canvas or @napi-rs/canvas). */
export interface Ctx2D {
  canvas: unknown;
  save(): void;
  restore(): void;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  translate(x: number, y: number): void;
  scale(x: number, y: number): void;
  rotate(a: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  beginPath(): void;
  ellipse(x: number, y: number, rx: number, ry: number, rot: number, a0: number, a1: number): void;
  fill(): void;
  drawImage(img: unknown, ...args: number[]): void;
  fillStyle: unknown;
  globalAlpha: number;
  globalCompositeOperation: string;
  filter: string;
}

export interface DrawableImage {
  bitmap: unknown;
  /** RGBA pixels after background knock-out, for sampling skin colour. */
  pixels: { width: number; height: number; data: Uint8ClampedArray } | null;
}

/** Draws one evaluated frame. Missing images are skipped. */
export function drawFrame(ctx: Ctx2D, frame: Frame, images: Map<string, DrawableImage>, W: number, H: number): void {
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  const { scale, cx, cy } = frame.camera;
  if (scale !== 1) {
    ctx.translate(W / 2, H / 2);
    ctx.scale(scale, scale);
    ctx.translate(-cx * W, -cy * H);
  }
  for (const op of frame.ops) {
    switch (op.op) {
      case 'fill':
        ctx.fillStyle = op.color;
        ctx.fillRect(0, 0, W, H);
        break;
      case 'image': {
        const img = images.get(op.asset_id);
        if (!img) break;
        ctx.save();
        ctx.globalAlpha = op.alpha;
        ctx.translate(op.x + op.w / 2, op.y + op.h);
        if (op.rotate) ctx.rotate(op.rotate);
        if (op.flip) ctx.scale(-1, 1);
        ctx.drawImage(img.bitmap, op.sx, op.sy, op.sw, op.sh, -op.w / 2, -op.h, op.w, op.h);
        ctx.restore();
        break;
      }
      case 'ellipse': {
        const src = images.get(op.sample_from.asset_id)?.pixels;
        if (!src) break;
        const px = Math.min(src.width - 1, Math.max(0, Math.round(op.sample_from.u * src.width)));
        const py = Math.min(src.height - 1, Math.max(0, Math.round(op.sample_from.v * src.height)));
        const i = (py * src.width + px) * 4;
        if (src.data[i + 3]! < 128) break;
        ctx.fillStyle = `rgb(${src.data[i]},${src.data[i + 1]},${src.data[i + 2]})`;
        ctx.beginPath();
        ctx.ellipse(op.x, op.y, op.rx, op.ry, 0, 0, Math.PI * 2);
        ctx.fill();
        break;
      }
      case 'blur_background':
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.filter = `blur(${op.px}px)`;
        ctx.drawImage(ctx.canvas, 0, 0);
        ctx.filter = 'none';
        ctx.restore();
        break;
      case 'tint':
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalCompositeOperation = op.blend;
        ctx.globalAlpha = op.alpha;
        ctx.fillStyle = op.color;
        ctx.fillRect(0, 0, W, H);
        ctx.restore();
        break;
    }
  }
  ctx.restore();
}

/** Total length and where each scene starts, for laying scenes end to end. */
export function sceneOffsets(scenes: { duration_ms: number }[]): { starts: number[]; total_ms: number } {
  const starts: number[] = [];
  let t = 0;
  for (const s of scenes) {
    starts.push(t);
    t += s.duration_ms;
  }
  return { starts, total_ms: t };
}

/** Output pixel size for an export. */
export function exportSize(aspect: '9:16' | '16:9', height: number): { width: number; height: number } {
  // `height` is the short side for 16:9 (1080p = 1920x1080) and for 9:16 the width (1080 x 1920).
  const short = height;
  const long = Math.round((short * 16) / 9 / 2) * 2;
  return aspect === '16:9' ? { width: long, height: short } : { width: short, height: long };
}
