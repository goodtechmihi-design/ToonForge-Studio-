import { describe, expect, it } from 'vitest';
import { History, floodFill, mirrorX, strokeWidth } from './drawing';

describe('floodFill', () => {
  it('fills an enclosed region and stops at the outline', () => {
    const w = 5, h = 5;
    const data = new Uint8ClampedArray(w * h * 4); // transparent
    // vertical black line at x = 2
    for (let y = 0; y < h; y++) data.set([0, 0, 0, 255], (y * w + 2) * 4);
    const n = floodFill(data, w, h, 0, 0, [255, 0, 0, 255]);
    expect(n).toBe(10);
    expect(Array.from(data.slice(0, 4))).toEqual([255, 0, 0, 255]);
    expect(Array.from(data.slice((3) * 4, (3) * 4 + 4))).toEqual([0, 0, 0, 0]);
  });
  it('does nothing when the colour is already the fill colour', () => {
    const data = new Uint8ClampedArray([255, 0, 0, 255]);
    expect(floodFill(data, 1, 1, 0, 0, [255, 0, 0, 255])).toBe(0);
  });
});

describe('helpers', () => {
  it('mirrors across the centre and scales by pen pressure only', () => {
    expect(mirrorX(100)).toBe(924);
    expect(strokeWidth(10, 0.5, 'mouse')).toBe(10);
    expect(strokeWidth(10, 1, 'pen')).toBeGreaterThan(strokeWidth(10, 0.2, 'pen'));
  });
  it('undoes and redoes', () => {
    const h = new History<number>();
    h.push(1);
    h.push(2);
    expect(h.undo(3)).toBe(2);
    expect(h.redo(2)).toBe(3);
    h.push(4);
    expect(h.canRedo).toBe(false);
  });
});
