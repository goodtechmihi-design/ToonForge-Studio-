import type { Frame } from '@toonforge/shared';
import type { LoadedImage } from './media';

/** Draws one evaluated frame. Missing images are skipped (they draw once loaded). */
export function drawFrame(ctx: CanvasRenderingContext2D, frame: Frame, images: Map<string, LoadedImage>, W: number, H: number) {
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
        const ox = op.x + op.w / 2;
        const oy = op.y + op.h;
        ctx.translate(ox, oy);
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
