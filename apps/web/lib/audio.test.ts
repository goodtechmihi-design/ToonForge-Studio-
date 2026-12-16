import { describe, expect, it } from 'vitest';
import { formatMs, meterLevel, pickRecorderMime, uploadMime } from './audio';

describe('recorder helpers', () => {
  it('picks the first supported format and strips codecs for upload', () => {
    expect(pickRecorderMime((m) => m === 'audio/mp4')).toBe('audio/mp4');
    expect(pickRecorderMime(() => false)).toBe('');
    expect(uploadMime('audio/webm;codecs=opus')).toBe('audio/webm');
    expect(uploadMime('video/webm')).toBeNull();
  });

  it('meters peaks in dBFS and flags clipping', () => {
    expect(meterLevel([0, 0]).level).toBe(0);
    expect(meterLevel([0.001]).level).toBeCloseTo(0, 1);
    expect(meterLevel([0.1, -0.5]).level).toBeCloseTo(0.9, 1);
    expect(meterLevel([1]).clipping).toBe(true);
  });

  it('formats durations', () => {
    expect(formatMs(2600)).toBe('2.6s');
    expect(formatMs(75000)).toBe('1:15');
    expect(formatMs(null)).toBe('–');
  });
});
