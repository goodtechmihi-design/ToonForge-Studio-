/** Recorder helpers kept free of browser APIs so they can be unit tested. */

const PREFERRED = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
const UPLOADABLE = new Set(['audio/wav', 'audio/x-wav', 'audio/mpeg', 'audio/mp4', 'audio/webm', 'audio/ogg']);

/** The best recording format this browser supports, or '' to let it choose. */
export function pickRecorderMime(isSupported: (mime: string) => boolean): string {
  return PREFERRED.find((m) => isSupported(m)) ?? '';
}

/** "audio/webm;codecs=opus" -> "audio/webm"; null if the API won't accept it. */
export function uploadMime(mime: string): string | null {
  const base = mime.split(';')[0]!.trim().toLowerCase();
  return UPLOADABLE.has(base) ? base : null;
}

/** Peak level of a block of samples on a 0..1 meter scale (-60 dBFS .. 0 dBFS). */
export function meterLevel(samples: ArrayLike<number>): { level: number; clipping: boolean } {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]!));
  const db = peak > 0 ? 20 * Math.log10(peak) : -Infinity;
  return { level: Math.max(0, Math.min(1, (db + 60) / 60)), clipping: peak >= 0.99 };
}

export function formatMs(ms: number | null | undefined): string {
  if (!ms && ms !== 0) return '–';
  const s = ms / 1000;
  return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;
}
