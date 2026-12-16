'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { ACTING_INTENSITIES, VOICE_PRESETS, type ActingIntensity, type VoicePresetId } from '@toonforge/shared';
import { api, ApiError } from '@/lib/api';
import { AssetAudio } from '@/lib/AssetAudio';
import { formatMs, meterLevel, pickRecorderMime, uploadMime } from '@/lib/audio';
import { uploadBlob } from '@/lib/upload';
import { useJobEvents } from '@/lib/useJobs';

interface Line { id: string; scene_id: string | null; character_id: string; position: number; text: string; direction: string | null; selected_recording_id: string | null }
interface Scene { id: string; name: string; position: number }
interface Character { id: string; name: string; status: string; current_rig_id: string | null }
interface Performance { id: string; intensity: ActingIntensity; status: string; analysis: { emotion?: string; gestures?: string[] } | null }
interface Recording {
  id: string; take_number: number; status: string; clean_asset_id: string | null; duration_ms: number | null;
  transcript: string | null; voice_effect: { preset: VoicePresetId; pitch?: number } | null; performances: Performance[];
}
interface ProjectDoc { id: string; title: string; scenes: Scene[]; lines: Line[] }

const EMOJI: Record<string, string> = { happy: '😀', sad: '😢', angry: '😠', shocked: '😲', smug: '😏', scared: '😨', laughing: '😂', crying: '😭', confused: '🤔', neutral: '🙂' };
const MAX_TAKE_MS = 60_000;

type RecState = { phase: 'idle' } | { phase: 'countdown'; n: number } | { phase: 'recording'; started: number } | { phase: 'uploading' };

export default function RecordPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [doc, setDoc] = useState<ProjectDoc | null>(null);
  const [cast, setCast] = useState<Character[]>([]);
  const [activeLine, setActiveLine] = useState<string | null>(null);
  const [takes, setTakes] = useState<Record<string, Recording[]>>({});
  const [preset, setPreset] = useState<VoicePresetId>('natural');
  const [pitch, setPitch] = useState(0);
  const [intensity, setIntensity] = useState<ActingIntensity>('normal');
  const [rec, setRec] = useState<RecState>({ phase: 'idle' });
  const [level, setLevel] = useState(0);
  const [clipping, setClipping] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [draft, setDraft] = useState({ text: '', direction: '', character_id: '', scene_id: '' });

  const media = useRef<{ stream: MediaStream; recorder: MediaRecorder; ctx: AudioContext; raf: number; timer: number } | null>(null);

  const fail = useCallback((err: unknown, fallback: string) => {
    if (err instanceof ApiError && err.problem.code === 'unauthenticated') router.push('/login');
    else setMessage(err instanceof ApiError ? (err.problem as { detail?: string }).detail ?? err.message : fallback);
  }, [router]);

  const loadTakes = useCallback(async (lineId: string) => {
    const r = await api<{ items: Recording[] }>(`/lines/${lineId}/recordings`);
    setTakes((t) => ({ ...t, [lineId]: r.items }));
  }, []);

  const load = useCallback(async () => {
    try {
      const [p, chars] = await Promise.all([
        api<{ project: ProjectDoc }>(`/projects/${id}`),
        api<{ items: Character[] }>('/characters'),
      ]);
      setDoc(p.project);
      const ready = chars.items.filter((c) => c.current_rig_id);
      setCast(ready);
      setDraft((d) => ({ ...d, character_id: d.character_id || ready[0]?.id || '', scene_id: d.scene_id || p.project.scenes[0]?.id || '' }));
      setActiveLine((a) => a ?? p.project.lines[0]?.id ?? null);
    } catch (err) {
      fail(err, 'Could not load this project.');
    }
  }, [id, fail]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { if (activeLine) void loadTakes(activeLine).catch(() => {}); }, [activeLine, loadTakes]);

  useJobEvents((e) => {
    if (!['audio_clean', 'perform', 'reactions'].includes(e.type)) return;
    if (e.status === 'succeeded' || e.status === 'failed') {
      if (activeLine) void loadTakes(activeLine).catch(() => {});
      if (e.type === 'reactions' && e.status === 'succeeded') setMessage('Listener reactions added to the scene.');
      if (e.status === 'failed') {
        void api<{ job: { error: string | null } }>(`/jobs/${e.id}`).then((j) => setMessage(j.job.error ?? 'That step failed. Try another take.')).catch(() => {});
      }
    }
  });

  const name = (cid: string) => cast.find((c) => c.id === cid)?.name ?? 'Unknown';
  const line = doc?.lines.find((l) => l.id === activeLine) ?? null;

  async function addLine(e: React.FormEvent) {
    e.preventDefault();
    if (!draft.text.trim() || !draft.character_id) return;
    try {
      const r = await api<{ line: Line }>(`/projects/${id}/lines`, {
        method: 'POST',
        json: { text: draft.text, character_id: draft.character_id, scene_id: draft.scene_id || null, direction: draft.direction || null },
      });
      setDraft((d) => ({ ...d, text: '', direction: '' }));
      setActiveLine(r.line.id);
      await load();
    } catch (err) {
      fail(err, 'Could not add the line.');
    }
  }

  async function removeLine(lineId: string) {
    try {
      await api(`/lines/${lineId}`, { method: 'DELETE' });
      if (activeLine === lineId) setActiveLine(null);
      await load();
    } catch (err) {
      fail(err, 'Could not delete the line.');
    }
  }

  const stopMedia = useCallback(() => {
    const m = media.current;
    if (!m) return;
    cancelAnimationFrame(m.raf);
    clearTimeout(m.timer);
    m.stream.getTracks().forEach((t) => t.stop());
    void m.ctx.close();
    media.current = null;
    setLevel(0);
  }, []);

  useEffect(() => stopMedia, [stopMedia]);

  async function submitTake(blob: Blob, mime: string, source: 'mic' | 'upload') {
    if (!line) return;
    const kind = uploadMime(mime);
    if (!kind) { setMessage('That audio format isn’t supported. Use WAV, MP3, M4A, WebM or OGG.'); return; }
    setRec({ phase: 'uploading' });
    try {
      const asset = await uploadBlob(blob, kind);
      await api(`/lines/${line.id}/recordings`, { method: 'POST', json: { asset_id: asset, source, voice_effect: { preset, pitch } } });
      setMessage('Take saved. Cleaning up the audio and acting it out…');
      await loadTakes(line.id);
    } catch (err) {
      fail(err, 'Could not save the take.');
    } finally {
      setRec({ phase: 'idle' });
    }
  }

  async function startRecording() {
    if (!line || rec.phase !== 'idle') return;
    setMessage(null);
    setClipping(false);
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: false } });
    } catch {
      setMessage('Microphone access was blocked. Allow the microphone in your browser, or upload a recording instead.');
      return;
    }
    for (let n = 3; n > 0; n--) {
      setRec({ phase: 'countdown', n });
      await new Promise((r) => setTimeout(r, 700));
    }
    const mime = pickRecorderMime((m) => MediaRecorder.isTypeSupported(m));
    const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    const chunks: Blob[] = [];
    recorder.ondataavailable = (ev) => { if (ev.data.size) chunks.push(ev.data); };
    recorder.onstop = () => {
      const type = recorder.mimeType || mime || 'audio/webm';
      stopMedia();
      void submitTake(new Blob(chunks, { type }), type, 'mic');
    };
    const ctx = new AudioContext();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    ctx.createMediaStreamSource(stream).connect(analyser);
    const buf = new Float32Array(analyser.fftSize);
    const tick = () => {
      analyser.getFloatTimeDomainData(buf);
      const m = meterLevel(buf);
      setLevel(m.level);
      if (m.clipping) setClipping(true);
      if (media.current) media.current.raf = requestAnimationFrame(tick);
    };
    const timer = window.setTimeout(() => recorder.state === 'recording' && recorder.stop(), MAX_TAKE_MS);
    media.current = { stream, recorder, ctx, raf: requestAnimationFrame(tick), timer };
    recorder.start(250);
    setRec({ phase: 'recording', started: Date.now() });
  }

  function stopRecording() {
    const r = media.current?.recorder;
    if (r && r.state === 'recording') r.stop();
  }

  async function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (f) await submitTake(f, f.type, 'upload');
  }

  async function selectTake(r: Recording) {
    if (!line) return;
    try {
      await api(`/lines/${line.id}/select`, { method: 'POST', json: { recording_id: r.id } });
      await load();
    } catch (err) { fail(err, 'Could not pick that take.'); }
  }

  async function reAct(r: Recording) {
    try {
      await api(`/recordings/${r.id}/performances`, { method: 'POST', json: { intensity } });
      setMessage(`Re-acting take ${r.take_number} at “${intensity}”…`);
      if (line) await loadTakes(line.id);
    } catch (err) { fail(err, 'Could not start the acting pass.'); }
  }

  async function reVoice(r: Recording) {
    try {
      await api(`/recordings/${r.id}/reprocess`, { method: 'POST', json: { voice_effect: { preset, pitch } } });
      setMessage(`Re-voicing take ${r.take_number} as “${VOICE_PRESETS.find((p) => p.id === preset)?.label}”…`);
      if (line) await loadTakes(line.id);
    } catch (err) { fail(err, 'Could not re-voice that take.'); }
  }

  async function reactions(sceneId: string) {
    try {
      await api(`/scenes/${sceneId}/reactions`, { method: 'POST' });
      setMessage('Placing lines on the timeline and adding listener reactions…');
    } catch (err) { fail(err, 'Could not add reactions.'); }
  }

  // Keyboard: R starts or stops recording when focus isn't in a text field.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.key.toLowerCase() !== 'r' || e.metaKey || e.ctrlKey || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName)) return;
      e.preventDefault();
      if (rec.phase === 'recording') stopRecording();
      else if (rec.phase === 'idle') void startRecording();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  if (!doc) return <main className="wrap"><p className="muted">{message ?? 'Loading…'}</p></main>;

  const lineTakes = line ? takes[line.id] ?? [] : [];
  const scenesWithLines = doc.scenes.filter((s) => doc.lines.some((l) => l.scene_id === s.id));

  return (
    <main className="wrap">
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <div>
          <Link href="/home" className="muted">← Studio</Link>
          <h1 style={{ margin: '4px 0 0' }}>{doc.title}: voices</h1>
        </div>
        <Link className="btn" href={`/projects/${id}/edit`}>Open editor</Link>
        {scenesWithLines.length > 0 && (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {scenesWithLines.map((s) => (
              <button key={s.id} className="btn secondary" onClick={() => reactions(s.id)}>Add reactions: {s.name}</button>
            ))}
          </div>
        )}
      </header>

      {message && <p className="banner" role="status" aria-live="polite">{message}</p>}

      {cast.length === 0 && (
        <p className="card">You need at least one character with an approved rig before recording. <Link href="/cast">Go to your cast</Link>.</p>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(260px, 1fr) minmax(320px, 1.4fr)', gap: 20, marginTop: 16 }}>
        <section aria-label="Script">
          <h2 style={{ marginTop: 0 }}>Script</h2>
          <ol style={{ listStyle: 'none', padding: 0, margin: 0, display: 'grid', gap: 8 }}>
            {doc.lines.map((l) => (
              <li key={l.id}>
                <div className="card" style={{ display: 'flex', gap: 8, alignItems: 'flex-start', outline: l.id === activeLine ? '2px solid var(--accent, #1f8a8a)' : undefined }}>
                  <button
                    onClick={() => setActiveLine(l.id)}
                    aria-pressed={l.id === activeLine}
                    style={{ all: 'unset', cursor: 'pointer', flex: 1 }}
                  >
                    <strong>{name(l.character_id)}</strong>
                    {l.direction && <span className="muted"> ({l.direction})</span>}
                    <div>{l.text}</div>
                    <div className="muted" style={{ fontSize: 12 }}>
                      {doc.scenes.find((s) => s.id === l.scene_id)?.name ?? 'No scene'} · {l.selected_recording_id ? 'recorded' : 'not recorded yet'}
                    </div>
                  </button>
                  <button className="btn secondary" aria-label={`Delete line: ${l.text}`} onClick={() => removeLine(l.id)}>✕</button>
                </div>
              </li>
            ))}
          </ol>

          <form onSubmit={addLine} className="card" style={{ display: 'grid', gap: 8, marginTop: 12 }} aria-label="Add a line">
            <div style={{ display: 'flex', gap: 8 }}>
              <label style={{ flex: 1 }}>Who
                <select value={draft.character_id} onChange={(e) => setDraft({ ...draft, character_id: e.target.value })} style={{ width: '100%' }}>
                  {cast.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </label>
              <label style={{ flex: 1 }}>Scene
                <select value={draft.scene_id} onChange={(e) => setDraft({ ...draft, scene_id: e.target.value })} style={{ width: '100%' }}>
                  {doc.scenes.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              </label>
            </div>
            <label>Line
              <textarea value={draft.text} onChange={(e) => setDraft({ ...draft, text: e.target.value })} rows={2} maxLength={1000} style={{ width: '100%' }} placeholder="Who ate my sandwich?" />
            </label>
            <label>Direction (optional)
              <input value={draft.direction} onChange={(e) => setDraft({ ...draft, direction: e.target.value })} maxLength={200} style={{ width: '100%' }} placeholder="furious, then deflated" />
            </label>
            <button className="btn" type="submit" disabled={!draft.text.trim() || !draft.character_id}>Add line</button>
          </form>
        </section>

        <section aria-label="Record">
          <h2 style={{ marginTop: 0 }}>Record</h2>
          {!line ? (
            <p className="muted">Add a line, then record it here.</p>
          ) : (
            <div className="card" style={{ display: 'grid', gap: 12 }}>
              <div>
                <div className="muted" style={{ fontSize: 13 }}>{name(line.character_id)}{line.direction ? ` · ${line.direction}` : ''}</div>
                <p style={{ fontSize: 22, margin: '4px 0' }}>{line.text}</p>
              </div>

              <fieldset style={{ border: 'none', padding: 0, margin: 0 }}>
                <legend className="muted" style={{ fontSize: 13 }}>Voice</legend>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }} role="radiogroup">
                  {VOICE_PRESETS.map((p) => (
                    <button key={p.id} type="button" role="radio" aria-checked={preset === p.id} title={p.hint}
                      className={preset === p.id ? 'btn' : 'btn secondary'} onClick={() => setPreset(p.id)}>{p.label}</button>
                  ))}
                </div>
                <label style={{ display: 'block', marginTop: 8, fontSize: 13 }}>Pitch {pitch > 0 ? `+${pitch}` : pitch}
                  <input type="range" min={-6} max={6} step={1} value={pitch} onChange={(e) => setPitch(Number(e.target.value))} style={{ width: '100%' }} />
                </label>
                <p className="muted" style={{ fontSize: 12, margin: 0 }}>Effects change your own voice. ToonForge never copies anyone else’s voice.</p>
              </fieldset>

              <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                {rec.phase === 'recording' ? (
                  <button className="btn" onClick={stopRecording} aria-label="Stop recording (R)">■ Stop</button>
                ) : (
                  <button className="btn" onClick={() => void startRecording()} disabled={rec.phase !== 'idle' || cast.length === 0} aria-label="Record this line (R)">
                    {rec.phase === 'countdown' ? `${rec.n}…` : rec.phase === 'uploading' ? 'Saving…' : '● Record'}
                  </button>
                )}
                <label className="btn secondary" style={{ cursor: 'pointer' }}>
                  Upload audio
                  <input type="file" accept="audio/*" onChange={onFile} style={{ display: 'none' }} disabled={rec.phase !== 'idle'} />
                </label>
                <div style={{ flex: 1, minWidth: 120 }}>
                  <div className="meter" role="meter" aria-label="Input level" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(level * 100)}>
                    <span style={{ width: `${Math.round(level * 100)}%`, background: level > 0.95 ? '#c0392b' : undefined, transition: 'width 60ms linear' }} />
                  </div>
                  {clipping && <div className="error" style={{ fontSize: 12 }}>Too loud: move back from the mic a little.</div>}
                </div>
              </div>
              <p className="muted" style={{ fontSize: 12, margin: 0 }}>Press R to start and stop. Takes can be up to a minute.</p>

              <h3 style={{ margin: '8px 0 0' }}>Takes</h3>
              <label style={{ fontSize: 13 }}>Acting intensity{' '}
                <select value={intensity} onChange={(e) => setIntensity(e.target.value as ActingIntensity)}>
                  {ACTING_INTENSITIES.map((i) => <option key={i} value={i}>{i}</option>)}
                </select>
              </label>
              {lineTakes.length === 0 && <p className="muted">No takes yet.</p>}
              <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'grid', gap: 8 }}>
                {lineTakes.map((r) => {
                  const perf = r.performances.find((p) => p.status === 'ready');
                  const emotion = perf?.analysis?.emotion;
                  const selected = line.selected_recording_id === r.id;
                  return (
                    <li key={r.id} className="card" style={{ display: 'grid', gap: 6, borderColor: selected ? 'var(--accent, #1f8a8a)' : undefined }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                        <strong>Take {r.take_number}{selected ? ' · in use' : ''}</strong>
                        <span className="muted" style={{ fontSize: 13 }}>
                          {VOICE_PRESETS.find((p) => p.id === r.voice_effect?.preset)?.label ?? 'Natural'} · {formatMs(r.duration_ms)} ·{' '}
                          {r.status === 'ready' ? (perf ? `${EMOJI[emotion ?? 'neutral'] ?? ''} ${emotion}` : 'acting…') : r.status === 'failed' ? 'failed' : 'cleaning up…'}
                        </span>
                      </div>
                      {r.clean_asset_id && <AssetAudio id={r.clean_asset_id} label={`Take ${r.take_number}`} />}
                      {r.transcript && r.transcript !== line.text && <div className="muted" style={{ fontSize: 12 }}>Heard: “{r.transcript}”</div>}
                      {perf?.analysis?.gestures && perf.analysis.gestures.length > 0 && (
                        <div className="muted" style={{ fontSize: 12 }}>Gestures: {perf.analysis.gestures.join(', ').replaceAll('_', ' ')}</div>
                      )}
                      {r.status === 'ready' && (
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {!selected && <button className="btn secondary" onClick={() => selectTake(r)}>Use this take</button>}
                          <button className="btn secondary" onClick={() => reAct(r)}>Re-act ({intensity})</button>
                          <button className="btn secondary" onClick={() => reVoice(r)}>Re-voice as {VOICE_PRESETS.find((p) => p.id === preset)?.label}</button>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
