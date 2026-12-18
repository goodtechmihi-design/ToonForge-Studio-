import { describe, expect, it } from 'vitest';
import { knockOutBackground } from '@toonforge/shared';

function img(w: number, h: number, fill: [number, number, number]) {
  const d = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) d.set([...fill, 255], i * 4);
  return d;
}
const set = (d: Uint8ClampedArray, w: number, x: number, y: number, c: [number, number, number]) => d.set([...c, 255], (y * w + x) * 4);

describe('sprite background knock-out', () => {
  it('clears the border-connected background and keeps enclosed light pixels', () => {
    const w = 10, h = 10;
    const d = img(w, h, [230, 230, 230]);
    for (let y = 2; y <= 7; y++) for (let x = 3; x <= 6; x++) set(d, w, x, y, [60, 40, 30]); // a figure
    set(d, w, 4, 4, [232, 232, 232]); // light pixel inside the figure (e.g. an eye)
    const b = knockOutBackground(d, w, h);
    expect(d[3]).toBe(0);
    expect(d[(4 * w + 4) * 4 + 3]).toBe(255);
    expect(b).toEqual({ x: 0.3, y: 0.2, w: 0.4, h: 0.6 });
  });

  it('drops a neighbour sliver at the cell edge but keeps the main drawing', () => {
    const w = 20, h = 20;
    const d = img(w, h, [230, 230, 230]);
    for (let y = 5; y <= 19; y++) for (let x = 4; x <= 15; x++) set(d, w, x, y, [60, 40, 30]); // main, touches bottom
    for (let x = 6; x <= 9; x++) set(d, w, x, 0, [200, 90, 60]); // sliver of the cell above
    const b = knockOutBackground(d, w, h);
    expect(d[(0 * w + 7) * 4 + 3]).toBe(0);
    expect(b).toEqual({ x: 0.2, y: 0.25, w: 0.6, h: 0.75 });
  });

  it('returns full bounds for an empty image', () => {
    expect(knockOutBackground(img(4, 4, [200, 200, 200]), 4, 4)).toEqual({ x: 0, y: 0, w: 1, h: 1 });
  });
});
