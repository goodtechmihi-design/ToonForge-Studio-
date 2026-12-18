/** Builds the FFmpeg command that mixes every audio event of the export into one track. Pure, for testing. */

export interface MixEvent {
  file: string;
  at_ms: number;
  offset_ms: number;
  duration_ms: number;
  gain_db: number;
  loop: boolean;
  /** Dialogue ducks the ambience and music under it. */
  track_kind: string;
}

export function mixArgs(events: MixEvent[], totalMs: number, out: string): string[] {
  const total = (totalMs / 1000).toFixed(3);
  if (events.length === 0) {
    return ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `anullsrc=r=48000:cl=stereo`, '-t', total, '-c:a', 'pcm_s16le', out];
  }
  const args = ['-hide_banner', '-loglevel', 'error', '-y'];
  const filters: string[] = [];
  const labels: string[] = [];
  const beds: string[] = [];
  const voices: string[] = [];
  events.forEach((e, i) => {
    if (e.loop) args.push('-stream_loop', '-1');
    args.push('-i', e.file);
    const dur = (e.duration_ms / 1000).toFixed(3);
    const off = (e.offset_ms / 1000).toFixed(3);
    const delay = Math.max(0, Math.round(e.at_ms));
    const fade = e.track_kind === 'bed' || e.track_kind === 'music' ? `,afade=t=in:d=0.3,afade=t=out:st=${Math.max(0, e.duration_ms / 1000 - 0.5).toFixed(3)}:d=0.5` : '';
    filters.push(
      `[${i}:a]aformat=sample_rates=48000:channel_layouts=stereo,atrim=start=${off}:duration=${dur},asetpts=PTS-STARTPTS,volume=${e.gain_db.toFixed(1)}dB${fade},adelay=${delay}|${delay}[a${i}]`,
    );
    const label = `[a${i}]`;
    if (e.track_kind === 'dialogue') voices.push(label);
    else if (e.track_kind === 'bed' || e.track_kind === 'music') beds.push(label);
    else labels.push(label);
  });
  // Ambience and music duck by ~9 dB while anyone speaks.
  const parts: string[] = [];
  if (voices.length) {
    filters.push(`${voices.join('')}amix=inputs=${voices.length}:normalize=0:duration=longest[vox]`);
  }
  if (beds.length) {
    filters.push(`${beds.join('')}amix=inputs=${beds.length}:normalize=0:duration=longest[bedmix]`);
    if (voices.length) {
      filters.push('[vox]asplit=2[vox1][voxkey]');
      filters.push('[bedmix][voxkey]sidechaincompress=threshold=0.03:ratio=6:attack=20:release=400[beds]');
      parts.push('[vox1]', '[beds]');
    } else parts.push('[bedmix]');
  } else if (voices.length) parts.push('[vox]');
  parts.push(...labels);
  filters.push(`${parts.join('')}amix=inputs=${parts.length}:normalize=0:duration=longest,apad,atrim=0:${total},alimiter=limit=0.95[out]`);
  args.push('-filter_complex', filters.join(';'), '-map', '[out]', '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', out);
  return args;
}
