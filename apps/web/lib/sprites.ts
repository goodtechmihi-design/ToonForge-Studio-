/**
 * Rig sprites are cut from sheets drawn on a plain light background. Before
 * compositing, the background connected to the image border is made transparent
 * (a flood fill from the edges, so light colours inside the character stay).
 */

export interface Bounds { x: number; y: number; w: number; h: number }

/** Clears border-connected background pixels in place; returns the tight bounds of what's left (normalised). */
export function knockOutBackground(data: Uint8ClampedArray, width: number, height: number, tolerance = 28): Bounds {
  const idx = (x: number, y: number) => (y * width + x) * 4;
  // Background colour: median-ish of the four corners.
  const corners = [idx(0, 0), idx(width - 1, 0), idx(0, height - 1), idx(width - 1, height - 1)];
  const bg = [0, 1, 2].map((c) => corners.map((i) => data[i + c]!).sort((a, b) => a - b)[1]!);
  const isBg = (i: number) =>
    data[i + 3]! < 16 || Math.abs(data[i]! - bg[0]!) + Math.abs(data[i + 1]! - bg[1]!) + Math.abs(data[i + 2]! - bg[2]!) <= tolerance * 3;
  const seen = new Uint8Array(width * height);
  const stack: number[] = [];
  const push = (x: number, y: number) => {
    const p = y * width + x;
    if (!seen[p] && isBg(p * 4)) { seen[p] = 1; stack.push(p); }
  };
  for (let x = 0; x < width; x++) { push(x, 0); push(x, height - 1); }
  for (let y = 0; y < height; y++) { push(0, y); push(width - 1, y); }
  while (stack.length) {
    const p = stack.pop()!;
    data[p * 4 + 3] = 0;
    const x = p % width;
    const y = (p - x) / width;
    if (x > 0) push(x - 1, y);
    if (x < width - 1) push(x + 1, y);
    if (y > 0) push(x, y - 1);
    if (y < height - 1) push(x, y + 1);
  }
  dropBorderFragments(data, width, height);
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[idx(x, y) + 3]! > 0) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return { x: 0, y: 0, w: 1, h: 1 };
  return { x: minX / width, y: minY / height, w: (maxX - minX + 1) / width, h: (maxY - minY + 1) / height };
}

/**
 * Grid cells often catch a sliver of the neighbouring drawing at their edge. Removes opaque
 * pieces that touch the border and are much smaller than the main drawing.
 */
function dropBorderFragments(data: Uint8ClampedArray, width: number, height: number) {
  const label = new Int32Array(width * height).fill(-1);
  const sizes: number[] = [];
  const touches: boolean[] = [];
  const stack: number[] = [];
  for (let start = 0; start < width * height; start++) {
    if (label[start] !== -1 || data[start * 4 + 3] === 0) continue;
    const id = sizes.length;
    sizes.push(0);
    touches.push(false);
    label[start] = id;
    stack.push(start);
    while (stack.length) {
      const p = stack.pop()!;
      sizes[id]!++;
      const x = p % width;
      const y = (p - x) / width;
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) touches[id] = true;
      for (const q of [x > 0 ? p - 1 : -1, x < width - 1 ? p + 1 : -1, y > 0 ? p - width : -1, y < height - 1 ? p + width : -1]) {
        if (q >= 0 && label[q] === -1 && data[q * 4 + 3] !== 0) { label[q] = id; stack.push(q); }
      }
    }
  }
  const biggest = Math.max(0, ...sizes);
  const drop = sizes.map((n, i) => touches[i]! && n < biggest * 0.2);
  if (!drop.some(Boolean)) return;
  for (let p = 0; p < width * height; p++) if (label[p]! >= 0 && drop[label[p]!]) data[p * 4 + 3] = 0;
}
