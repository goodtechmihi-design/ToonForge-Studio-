import { drawFrame as drawShared, type Frame } from '@toonforge/shared';
import type { LoadedImage } from './media';

/** Draws one evaluated frame on a browser canvas (shared with the export renderer). */
export function drawFrame(ctx: CanvasRenderingContext2D, frame: Frame, images: Map<string, LoadedImage>, W: number, H: number) {
  drawShared(ctx as never, frame, images, W, H);
}
