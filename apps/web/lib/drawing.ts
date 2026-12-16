/** Pure helpers for the draw canvas, kept free of React so they are easy to test. */

export const CANVAS_SIZE = 1024;

/** Mirrors an x coordinate across the vertical centre line (symmetry mode). */
export const mirrorX = (x: number, width = CANVAS_SIZE) => width - x;

/** Brush width from stylus pressure; mouse and touch report 0.5 when pressure is unknown. */
export function strokeWidth(base: number, pressure: number, pointerType: string): number {
  if (pointerType !== 'pen' || pressure <= 0) return base;
  return Math.max(1, base * (0.35 + pressure * 1.3));
}

/**
 * Scanline flood fill on RGBA pixels. Fills the region of the colour at (x, y)
 * with `rgba`, treating pixels within `tolerance` (0 to 255) as the same colour.
 */
export function floodFill(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  x: number,
  y: number,
  rgba: [number, number, number, number],
  tolerance = 32,
): number {
  x = Math.floor(x);
  y = Math.floor(y);
  if (x < 0 || y < 0 || x >= width || y >= height) return 0;
  const start = (y * width + x) * 4;
  const target = [data[start]!, data[start + 1]!, data[start + 2]!, data[start + 3]!];
  if (target.every((v, i) => Math.abs(v - rgba[i]!) <= 0)) return 0;
  const same = (i: number) =>
    Math.abs(data[i]! - target[0]!) <= tolerance &&
    Math.abs(data[i + 1]! - target[1]!) <= tolerance &&
    Math.abs(data[i + 2]! - target[2]!) <= tolerance &&
    Math.abs(data[i + 3]! - target[3]!) <= tolerance;
  const seen = new Uint8Array(width * height);
  const stack: [number, number][] = [[x, y]];
  let filled = 0;
  while (stack.length) {
    const [sx, sy] = stack.pop()!;
    let lx = sx;
    while (lx > 0 && !seen[sy * width + lx - 1] && same((sy * width + lx - 1) * 4)) lx--;
    let rx = sx;
    while (rx < width - 1 && !seen[sy * width + rx + 1] && same((sy * width + rx + 1) * 4)) rx++;
    for (let px = lx; px <= rx; px++) {
      const p = sy * width + px;
      if (seen[p] || !same(p * 4)) continue;
      seen[p] = 1;
      data.set(rgba, p * 4);
      filled++;
      for (const ny of [sy - 1, sy + 1]) {
        if (ny < 0 || ny >= height) continue;
        const q = ny * width + px;
        if (!seen[q] && same(q * 4)) stack.push([px, ny]);
      }
    }
  }
  return filled;
}

export function hexToRgba(hex: string): [number, number, number, number] {
  const n = Number.parseInt(hex.replace('#', ''), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 255];
}

/** Bounded undo history of layer snapshots. */
export class History<T> {
  private past: T[] = [];
  private future: T[] = [];
  constructor(private limit = 50) {}
  push(state: T) {
    this.past.push(state);
    if (this.past.length > this.limit) this.past.shift();
    this.future = [];
  }
  undo(current: T): T | undefined {
    const prev = this.past.pop();
    if (prev !== undefined) this.future.push(current);
    return prev;
  }
  redo(current: T): T | undefined {
    const next = this.future.pop();
    if (next !== undefined) this.past.push(current);
    return next;
  }
  get canUndo() { return this.past.length > 0; }
  get canRedo() { return this.future.length > 0; }
}
