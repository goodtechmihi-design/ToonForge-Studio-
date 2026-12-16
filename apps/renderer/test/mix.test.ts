import { exportSize, sceneOffsets } from '@toonforge/shared';
import { describe, expect, it } from 'vitest';
import { mixArgs } from '../src/mix.js';

describe('export geometry', () => {
  it('maps presets to pixel sizes', () => {
    expect(exportSize('16:9', 1080)).toEqual({ width: 1920, height: 1080 });
    expect(exportSize('9:16', 1080)).toEqual({ width: 1080, height: 1920 });
    expect(exportSize('16:9', 720)).toEqual({ width: 1280, height: 720 });
  });
  it('lays scenes end to end', () => {
    expect(sceneOffsets([{ duration_ms: 5000 }, { duration_ms: 2500 }, { duration_ms: 1000 }])).toEqual({ starts: [0, 5000, 7500], total_ms: 8500 });
  });
});

describe('audio mix', () => {
  it('renders silence when nothing plays', () => {
    const a = mixArgs([], 3000, 'out.wav');
    expect(a).toContain('anullsrc=r=48000:cl=stereo');
    expect(a.slice(a.indexOf('-t'), a.indexOf('-t') + 2)).toEqual(['-t', '3.000']);
  });

  it('delays, trims and ducks beds under dialogue', () => {
    const a = mixArgs([
      { file: 'v.wav', at_ms: 1000, offset_ms: 0, duration_ms: 2000, gain_db: 0, loop: false, track_kind: 'dialogue' },
      { file: 'b.wav', at_ms: 0, offset_ms: 0, duration_ms: 6000, gain_db: -12, loop: true, track_kind: 'bed' },
      { file: 's.wav', at_ms: 3100, offset_ms: 200, duration_ms: 1400, gain_db: -3, loop: false, track_kind: 'sfx' },
    ], 6000, 'mix.wav');
    const fc = a[a.indexOf('-filter_complex') + 1]!;
    expect(a.indexOf('-stream_loop')).toBe(a.indexOf('b.wav') - 3); // loop flag sits right before the bed input
    expect(fc).toContain('[0:a]aformat=sample_rates=48000:channel_layouts=stereo,atrim=start=0.000:duration=2.000');
    expect(fc).toContain('adelay=1000|1000[a0]');
    expect(fc).toContain('atrim=start=0.200:duration=1.400,asetpts=PTS-STARTPTS,volume=-3.0dB,adelay=3100|3100[a2]');
    expect(fc).toContain('afade=t=in'); // the bed fades in and out
    expect(fc).toContain('[bedmix][voxkey]sidechaincompress');
    expect(fc).toMatch(/\[vox1\]\[beds\]\[a2\]amix=inputs=3:normalize=0:duration=longest,apad,atrim=0:6\.000,alimiter/);
    expect(a.at(-1)).toBe('mix.wav');
  });
});
