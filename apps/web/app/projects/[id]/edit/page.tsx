'use client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import {
  DEFAULT_ANCHORS, audioEvents, autoCamera, bodyType, frameAt,
  type ClipLike, type PerformanceDoc, type RigForScene, type SceneInputs, type SceneLike, type TimelineOp, type TrackLike,
} from '@toonforge/shared';
import { api, ApiError } from '@/lib/api';
import { AssetImage } from '@/lib/AssetImage';
import { drawFrame } from '@/lib/drawFrame';
import { formatMs } from '@/lib/audio';
import { MediaCache, type LoadedImage } from '@/lib/media';
import { useJobEvents } from '@/lib/useJobs';

interface Track extends TrackLike { position: number; locked: boolean; gain_db: number; clips: (ClipLike & { auto_source: string | null })[] }
interface Scene extends SceneLike { name: string; position: number; background_id: string | null; tracks: Track[] }
interface Project { id: string; title: string; aspect: '9:16' | '16:9'; revision: number; scenes: Scene[]; cast: { character_id: string }[]; lines: { id: string; text: string; character_id: string }[] }
interface Media {
  cast: { character_id: string; name: string; body_type: string; rig_id: string; rig_asset_id: string; anchors: Partial<RigForScene['anchors']> | null }[];
  performances: Record<string, { id: string; track_data_asset_id: string; clean_asset_id: string; character_id: string; analysis: { emotion: string } | null }>;
  backgrounds: Record<string, { id: string; image_asset_id: string; floor_line: { y: number } | null; name: string }>;
  sounds: Record<string, { id: string; asset_id: string; name: string }>;
}
interface Sound { id: string; key: string; type: 'sfx' | 'bed' | 'music'; category: string; name: string; asset_id: string; duration_ms: number; loopable: boolean; locked: boolean; tier: string }
interface Background { id: string; name: string; aspect: string; image_asset_id: string | null; status: string; preset: boolean; locked: boolean; prompt: string | null }
interface RigManifest { views: Record<string, string>; expressions: Record<string, string>; visemes: Record<string, string> }
type Undo = { redo: TimelineOp[]; undo: TimelineOp[] };

const TRACK_LABEL: Record<string, string> = { camera: 'Camera', dialogue: 'Dialogue', sfx: 'Sound effects', bed: 'Ambience', music: 'Music', character: 'Character', caption: 'Captions' };
const LIGHTS = ['day', 'night', 'sunset', 'rain', 'flashback'] as const;
const PX_PER_SEC = 80;

export default function Editor() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [project, setProject] = useState<Project | null>(null);
  const [media, setMedia] = useState<Media | null>(null);
  const [sceneId, setSceneId] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [t, setT] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [panel, setPanel] = useState<'sounds' | 'backgrounds' | 'cast'>('sounds');
  const [sounds, setSounds] = useState<Sound[]>([]);
  const [soundQ, setSoundQ] = useState('');
  const [bgs, setBgs] = useState<Background[]>([]);
  const [bgPrompt, setBgPrompt] = useState('');
  const [history, setHistory] = useState<{ past: Undo[]; future: Undo[] }>({ past: [], future: [] });
  const [rigs, setRigs] = useState<Record<string, RigForScene>>({});
  const [perfDocs, setPerfDocs] = useState<Record<string, PerformanceDoc>>({});
  const [, setImagesVersion] = useState(0);

  const cache = useRef(new MediaCache());
  const images = useRef(new Map<string, LoadedImage>());
  const canvas = useRef<HTMLCanvasElement>(null);
  const audioCtx = useRef<AudioContext | null>(null);
  const playingNodes = useRef<AudioBufferSourceNode[]>([]);
  const playStart = useRef<{ wall: number; from: number } | null>(null);

  const scene = project?.scenes.find((s) => s.id === sceneId) ?? project?.scenes[0] ?? null;
  const [W, H] = project?.aspect === '9:16' ? [540, 960] : [960, 540];

  const fail = useCallback((err: unknown, fallback: string) => {
    if (err instanceof ApiError && err.problem.code === 'unauthenticated') router.push('/login');
    else if (err instanceof ApiError && err.problem.code === 'feature_not_in_plan') setMessage(`${err.message}. See plans on the pricing page.`);
    else setMessage(err instanceof ApiError ? (err.problem as { detail?: string }).detail ?? err.message : fallback);
  }, [router]);

  const load = useCallback(async () => {
    try {
      const [p, m] = await Promise.all([api<{ project: Project }>(`/projects/${id}`), api<Media>(`/projects/${id}/media`)]);
      setProject(p.project);
      setMedia(m);
      setSceneId((s) => s ?? p.project.scenes[0]?.id ?? null);
    } catch (err) { fail(err, 'Could not load the project.'); }
  }, [id, fail]);
  useEffect(() => { void load(); }, [load]);

  useJobEvents((e) => {
    if (['reactions', 'sfx_suggest', 'bg_generate', 'perform'].includes(e.type) && e.status === 'succeeded') {
      void load();
      if (e.type === 'bg_generate') void loadBackgrounds();
    }
    if (e.status === 'failed' && ['reactions', 'sfx_suggest', 'bg_generate'].includes(e.type)) {
      void api<{ job: { error: string | null } }>(`/jobs/${e.id}`).then((j) => setMessage(j.job.error ?? 'That step failed.')).catch(() => {});
    }
  });

  // ---- media for the preview
  const remember = useCallback((img: LoadedImage) => { images.current.set(img.meta.asset_id, img); setImagesVersion((v) => v + 1); return img; }, []);

  useEffect(() => {
    if (!media) return;
    let live = true;
    (async () => {
      const next: Record<string, RigForScene> = {};
      for (const c of media.cast) {
        try {
          const man = await cache.current.getJson<RigManifest>(c.rig_asset_id);
          const bt = bodyType(c.body_type as never);
          const load = async (ids: Record<string, string>) => {
            const out: Record<string, LoadedImage['meta']> = {};
            await Promise.all(Object.entries(ids).map(async ([k, aid]) => { out[k] = remember(await cache.current.image(aid, true)).meta; }));
            return out;
          };
          const [views, expressions, visemes] = await Promise.all([load(man.views), load(man.expressions), load(man.visemes)]);
          next[c.character_id] = {
            character_id: c.character_id,
            height_scale: { adult: 1, young_adult: 0.98, teen: 0.9, child: 0.72 }[bt.ageGroup],
            views, expressions, visemes,
            anchors: {
              body_mouth: c.anchors?.body_mouth ?? DEFAULT_ANCHORS.body_mouth(bt.headRatio),
              portrait_mouth: c.anchors?.portrait_mouth ?? DEFAULT_ANCHORS.portrait_mouth,
            },
          };
        } catch { /* a rig that fails to load is simply not drawn */ }
      }
      const docs: Record<string, PerformanceDoc> = {};
      await Promise.all(Object.values(media.performances).map(async (p) => {
        try { docs[p.id] = await cache.current.getJson<PerformanceDoc>(p.track_data_asset_id); } catch { /* skip */ }
      }));
      await Promise.all(Object.values(media.backgrounds).map(async (b) => { try { remember(await cache.current.image(b.image_asset_id, false)); } catch { /* skip */ } }));
      if (live) { setRigs(next); setPerfDocs(docs); }
    })();
    return () => { live = false; };
  }, [media, remember]);

  const inputs = useMemo<SceneInputs | null>(() => {
    if (!scene || !media) return null;
    const bg = scene.background_id ? media.backgrounds[scene.background_id] : undefined;
    const bgImg = bg ? images.current.get(bg.image_asset_id) : undefined;
    return {
      width: W, height: H,
      background: bg && bgImg ? { sprite: bgImg.meta, floor_y: bg.floor_line?.y ?? 0.8 } : null,
      rigs, performances: perfDocs,
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scene, media, rigs, perfDocs, W, H, images.current.size]);

  // ---- drawing
  const draw = useCallback((at: number) => {
    const ctx = canvas.current?.getContext('2d');
    if (!ctx || !scene || !inputs) return;
    drawFrame(ctx, frameAt(scene, inputs, at), images.current, W, H);
  }, [scene, inputs, W, H]);
  useEffect(() => { if (!playing) draw(t); }, [t, draw, playing]);

  // ---- playback
  const stop = useCallback(() => {
    playingNodes.current.forEach((n) => { try { n.stop(); } catch { /* already stopped */ } });
    playingNodes.current = [];
    playStart.current = null;
    setPlaying(false);
  }, []);

  async function play() {
    if (!scene || !media) return;
    if (playing) { stop(); return; }
    const ctx = (audioCtx.current ??= new AudioContext());
    await ctx.resume();
    const from = t >= scene.duration_ms ? 0 : t;
    const events = audioEvents(scene, (c) => {
      if (c.kind === 'performance') return c.ref_id ? media.performances[c.ref_id]?.clean_asset_id ?? null : null;
      return c.ref_id ? media.sounds[c.ref_id]?.asset_id ?? null : null;
    }).filter((e) => e.at_ms + e.duration_ms > from);
    const buffers = await Promise.all(events.map((e) => cache.current.getAudio(e.asset_id, ctx).catch(() => null)));
    const base = ctx.currentTime + 0.05;
    events.forEach((e, i) => {
      const buf = buffers[i];
      if (!buf) return;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.loop = e.loop;
      const gain = ctx.createGain();
      gain.gain.value = 10 ** (e.gain_db / 20);
      src.connect(gain).connect(ctx.destination);
      const startIn = Math.max(0, e.at_ms - from) / 1000;
      const into = Math.max(0, from - e.at_ms + e.offset_ms) / 1000;
      const len = (e.duration_ms - Math.max(0, from - e.at_ms)) / 1000;
      src.start(base + startIn, e.loop ? into % buf.duration : into, e.loop ? undefined : len);
      if (e.loop) src.stop(base + startIn + len);
      playingNodes.current.push(src);
    });
    playStart.current = { wall: performance.now() + 50, from };
    setPlaying(true);
  }

  useEffect(() => {
    if (!playing || !scene) return;
    let raf = 0;
    const tick = () => {
      const ps = playStart.current;
      if (!ps) return;
      const now = ps.from + Math.max(0, performance.now() - ps.wall);
      if (now >= scene.duration_ms) { setT(scene.duration_ms); stop(); return; }
      draw(now);
      setT(now);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, scene, draw, stop]);

  // ---- edits
  const send = useCallback(async (ops: TimelineOp[], undo?: TimelineOp[]) => {
    if (!project) return null;
    try {
      const r = await api<{ revision: number; created: Record<number, string> }>(`/projects/${project.id}/ops`, {
        method: 'POST', json: { ops }, headers: { 'If-Match': String(project.revision) },
      });
      if (undo) setHistory((h) => ({ past: [...h.past, { redo: ops, undo }], future: [] }));
      await load();
      return r;
    } catch (err) {
      if (err instanceof ApiError && err.problem.code === 'revision_conflict') { setMessage('This project changed in another tab. Reloaded the latest version.'); await load(); }
      else fail(err, 'That edit didn’t save.');
      return null;
    }
  }, [project, load, fail]);

  async function undo() {
    const last = history.past.at(-1);
    if (!last || !project) return;
    try {
      await api(`/projects/${project.id}/ops`, { method: 'POST', json: { ops: last.undo }, headers: { 'If-Match': String(project.revision) } });
      setHistory((h) => ({ past: h.past.slice(0, -1), future: [last, ...h.future] }));
      await load();
    } catch (err) { fail(err, 'Couldn’t undo that.'); await load(); }
  }
  async function redo() {
    const next = history.future[0];
    if (!next || !project) return;
    try {
      await api(`/projects/${project.id}/ops`, { method: 'POST', json: { ops: next.redo }, headers: { 'If-Match': String(project.revision) } });
      setHistory((h) => ({ past: [...h.past, next], future: h.future.slice(1) }));
      await load();
    } catch (err) { fail(err, 'Couldn’t redo that.'); await load(); }
  }

  const clipById = (cid: string) => scene?.tracks.flatMap((tr) => tr.clips.map((c) => ({ c, tr }))).find((x) => x.c.id === cid);

  async function moveClip(cid: string, start: number) {
    const x = clipById(cid);
    if (!x || x.c.start_ms === start) return;
    await send([{ op: 'clip.move', clip_id: cid, start_ms: start }], [{ op: 'clip.move', clip_id: cid, start_ms: x.c.start_ms }]);
  }
  async function trimClip(cid: string, dur: number) {
    const x = clipById(cid);
    if (!x || x.c.duration_ms === dur) return;
    await send([{ op: 'clip.trim', clip_id: cid, duration_ms: dur }], [{ op: 'clip.trim', clip_id: cid, duration_ms: x.c.duration_ms }]);
  }
  async function removeClip(cid: string) {
    const x = clipById(cid);
    if (!x) return;
    // Undo re-adds an equal clip (it gets a new id, so redo of this step is not offered).
    const ok = await send([{ op: 'clip.remove', clip_id: cid }]);
    if (ok) setHistory((h) => ({ past: [...h.past, { redo: [], undo: [{ op: 'clip.add', track_id: x.tr.id, clip: { kind: x.c.kind as never, start_ms: x.c.start_ms, duration_ms: x.c.duration_ms, ref_id: x.c.ref_id, params: x.c.params } }] }], future: [] }));
    setSelected(null);
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement).tagName;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag)) return;
      if (e.key === ' ') { e.preventDefault(); void play(); }
      if ((e.key === 'Delete' || e.key === 'Backspace') && selected) { e.preventDefault(); void removeClip(selected); }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); void (e.shiftKey ? redo() : undo()); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // ---- library panels
  const loadSounds = useCallback(async () => {
    try { setSounds((await api<{ items: Sound[] }>(`/sounds${soundQ ? `?q=${encodeURIComponent(soundQ)}` : ''}`)).items); } catch (err) { fail(err, 'Could not load sounds.'); }
  }, [soundQ, fail]);
  useEffect(() => { void loadSounds(); }, [loadSounds]);
  const loadBackgrounds = useCallback(async () => {
    if (!project) return;
    try { setBgs((await api<{ items: Background[] }>(`/backgrounds?aspect=${encodeURIComponent(project.aspect)}`)).items); } catch (err) { fail(err, 'Could not load backgrounds.'); }
  }, [project, fail]);
  useEffect(() => { if (panel === 'backgrounds') void loadBackgrounds(); }, [panel, loadBackgrounds]);

  async function audition(s: Sound) {
    const ctx = (audioCtx.current ??= new AudioContext());
    await ctx.resume();
    const buf = await cache.current.getAudio(s.asset_id, ctx);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    src.start(0, 0, Math.min(buf.duration, 4));
  }

  async function addSound(s: Sound) {
    if (!scene) return;
    const track = scene.tracks.find((tr) => tr.kind === s.type);
    if (!track) return;
    const dur = s.loopable ? Math.max(1000, scene.duration_ms - Math.round(t)) : s.duration_ms;
    await send([{ op: 'clip.add', track_id: track.id, clip: { kind: s.type, start_ms: Math.round(t), duration_ms: dur, ref_id: s.id, params: { sound_key: s.key, loop: s.loopable, gain_db: 0 } } }]);
  }

  async function generateBackground(e: React.FormEvent) {
    e.preventDefault();
    if (!project || bgPrompt.trim().length < 3) return;
    try {
      await api('/backgrounds', { method: 'POST', json: { prompt: bgPrompt, aspect: project.aspect } });
      setBgPrompt('');
      setMessage('Drawing your background. It shows up here in a minute.');
      await loadBackgrounds();
    } catch (err) { fail(err, 'Could not start the background.'); }
  }

  async function setSceneField(fields: { background_id?: string | null; lighting?: (typeof LIGHTS)[number]; name?: string; duration_ms?: number }) {
    if (!scene) return;
    const before = { background_id: scene.background_id, lighting: scene.lighting as (typeof LIGHTS)[number], name: scene.name, duration_ms: scene.duration_ms };
    const undoFields = Object.fromEntries(Object.keys(fields).map((k) => [k, before[k as keyof typeof before]]));
    await send([{ op: 'scene.update', scene_id: scene.id, ...fields }], [{ op: 'scene.update', scene_id: scene.id, ...undoFields }]);
  }

  async function addCharacterToScene(characterId: string) {
    if (!scene || scene.tracks.some((tr) => tr.kind === 'character' && tr.character_id === characterId)) return;
    await send([{ op: 'track.add', scene_id: scene.id, kind: 'character', character_id: characterId }]);
  }

  async function placeCharacter(track: Track, fields: { x?: number; facing?: 'left' | 'right' | null }) {
    if (!scene) return;
    const place = track.clips.find((c) => c.kind === 'placement');
    if (place) await send([{ op: 'clip.update', clip_id: place.id, params: fields }], [{ op: 'clip.update', clip_id: place.id, params: { x: place.params.x ?? null, facing: place.params.facing ?? null } }]);
    else await send([{ op: 'clip.add', track_id: track.id, clip: { kind: 'placement', start_ms: 0, duration_ms: scene.duration_ms, params: fields } }]);
  }

  async function runAutoCamera() {
    if (!scene || !media) return;
    const cam = scene.tracks.find((tr) => tr.kind === 'camera');
    if (!cam) return;
    const emotions = Object.fromEntries(Object.values(media.performances).map((p) => [p.id, p.analysis ?? undefined]));
    const shots = autoCamera(scene, emotions);
    const ops: TimelineOp[] = [
      ...cam.clips.map((c) => ({ op: 'clip.remove', clip_id: c.id }) as TimelineOp),
      ...shots.map((s) => ({ op: 'clip.add', track_id: cam.id, clip: { kind: 'camera', start_ms: s.start_ms, duration_ms: s.duration_ms, params: { shot: s.shot, target_character_id: s.target_character_id } } }) as TimelineOp),
    ];
    await send(ops);
    setMessage(`Camera: ${shots.length} shots, cutting to whoever is talking.`);
  }

  async function job(path: string, msg: string) {
    try { await api(path, { method: 'POST' }); setMessage(msg); } catch (err) { fail(err, 'Could not start that.'); }
  }

  if (!project || !scene) return <main className="wrap"><p className="muted">{message ?? 'Loading…'}</p></main>;

  const castName = (cid: string | null) => media?.cast.find((c) => c.character_id === cid)?.name ?? 'Character';
  const widthPx = (scene.duration_ms / 1000) * PX_PER_SEC;
  const clipLabel = (tr: Track, c: Track['clips'][number]) => {
    if (c.kind === 'performance') return project.lines.find((l) => l.id === c.params.line_id)?.text ?? 'Line';
    if (c.kind === 'camera') return `${c.params.shot ?? 'wide'}${c.params.target_character_id ? ` · ${castName(c.params.target_character_id as string)}` : ''}`;
    if (c.kind === 'action') return String(c.params.name ?? 'action').replace('_', ' ');
    if (c.kind === 'placement') return 'position';
    return (c.ref_id && media?.sounds[c.ref_id]?.name) || String(c.params.sound_key ?? c.kind);
  };

  return (
    <main className="wrap" style={{ maxWidth: 1400 }}>
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <div>
          <Link href="/home" className="muted">← Studio</Link>
          <h1 style={{ margin: '4px 0 0' }}>{project.title}</h1>
        </div>
        <nav style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <Link className="btn secondary" href={`/projects/${id}/record`}>Record voices</Link>
          <Link className="btn" href={`/projects/${id}/export`}>Export video</Link>
          <button className="btn secondary" onClick={() => undo()} disabled={!history.past.length} aria-label="Undo (Ctrl+Z)">Undo</button>
          <button className="btn secondary" onClick={() => redo()} disabled={!history.future.length} aria-label="Redo (Ctrl+Shift+Z)">Redo</button>
        </nav>
      </header>
      {message && <p className="banner" role="status" aria-live="polite">{message} <button className="btn secondary" onClick={() => setMessage(null)} aria-label="Dismiss">✕</button></p>}

      <div role="tablist" aria-label="Scenes" style={{ display: 'flex', gap: 6, margin: '12px 0', flexWrap: 'wrap' }}>
        {project.scenes.map((s) => (
          <button key={s.id} role="tab" aria-selected={s.id === scene.id} className={s.id === scene.id ? 'btn' : 'btn secondary'} onClick={() => { stop(); setSceneId(s.id); setT(0); }}>{s.name}</button>
        ))}
        <button className="btn secondary" onClick={() => send([{ op: 'scene.add', name: `Scene ${project.scenes.length + 1}` }])}>+ Scene</button>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1.5fr) minmax(280px, 1fr)', gap: 16 }}>
        <section aria-label="Preview">
          <canvas ref={canvas} width={W} height={H} style={{ width: '100%', maxHeight: 560, objectFit: 'contain', background: '#222', borderRadius: 8 }} aria-label={`Preview of ${scene.name}`} />
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 }}>
            <button className="btn" onClick={() => play()} aria-label={playing ? 'Pause (space)' : 'Play (space)'}>{playing ? '❚❚ Pause' : '▶ Play'}</button>
            <span className="muted">{formatMs(t)} / {formatMs(scene.duration_ms)}</span>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
            <button className="btn secondary" onClick={() => job(`/scenes/${scene.id}/reactions`, 'Laying out lines and adding listener reactions…')}>Auto reactions</button>
            <button className="btn secondary" onClick={() => job(`/scenes/${scene.id}/sfx-suggest`, 'Picking sound effects and ambience…')}>Auto sound effects</button>
            <button className="btn secondary" onClick={() => runAutoCamera()}>Auto camera</button>
            <label className="muted" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>Lighting
              <select value={scene.lighting} onChange={(e) => setSceneField({ lighting: e.target.value as (typeof LIGHTS)[number] })}>
                {LIGHTS.map((l) => <option key={l} value={l}>{l}</option>)}
              </select>
            </label>
            <label className="muted" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>Length (s)
              <input type="number" min={1} max={600} step={0.5} defaultValue={scene.duration_ms / 1000} key={scene.id + scene.duration_ms} style={{ width: 70 }}
                onBlur={(e) => { const v = Math.round(Number(e.target.value) * 1000); if (v > 0 && v !== scene.duration_ms) void setSceneField({ duration_ms: v }); }} />
            </label>
          </div>
        </section>

        <aside aria-label="Library">
          <div role="tablist" style={{ display: 'flex', gap: 6 }}>
            {(['sounds', 'backgrounds', 'cast'] as const).map((p) => (
              <button key={p} role="tab" aria-selected={panel === p} className={panel === p ? 'btn' : 'btn secondary'} onClick={() => setPanel(p)}>{p === 'cast' ? 'Cast' : p[0]!.toUpperCase() + p.slice(1)}</button>
            ))}
          </div>
          <div className="card" style={{ marginTop: 8, maxHeight: 520, overflow: 'auto' }}>
            {panel === 'sounds' && (
              <>
                <input type="search" placeholder="Search: punchline, door, rain…" value={soundQ} onChange={(e) => setSoundQ(e.target.value)} style={{ width: '100%' }} aria-label="Search sounds" />
                <ul style={{ listStyle: 'none', padding: 0, margin: '8px 0 0', display: 'grid', gap: 4 }}>
                  {sounds.map((s) => (
                    <li key={s.id} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                      <button className="btn secondary" onClick={() => audition(s)} aria-label={`Listen to ${s.name}`}>▶</button>
                      <span style={{ flex: 1 }}>{s.name} <span className="muted" style={{ fontSize: 12 }}>{s.type === 'sfx' ? s.category : s.type === 'bed' ? 'ambience' : 'music'} · {formatMs(s.duration_ms)}</span></span>
                      {s.locked
                        ? <Link href="/pricing" className="muted" title={`In the ${s.tier === 'full' ? 'Creator' : 'Starter'} plan`}>🔒 Upgrade</Link>
                        : <button className="btn secondary" onClick={() => addSound(s)} aria-label={`Add ${s.name} at ${formatMs(t)}`}>Add</button>}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {panel === 'backgrounds' && (
              <>
                <form onSubmit={generateBackground} style={{ display: 'flex', gap: 6 }}>
                  <input value={bgPrompt} onChange={(e) => setBgPrompt(e.target.value)} placeholder="Describe a place: a messy science lab…" maxLength={500} style={{ flex: 1 }} aria-label="Describe a background" />
                  <button className="btn" type="submit">Create</button>
                </form>
                <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(120px, 1fr))', gap: 8, marginTop: 8 }}>
                  <button className={scene.background_id === null ? 'btn' : 'btn secondary'} onClick={() => setSceneField({ background_id: null })}>None</button>
                  {bgs.map((b) => (
                    <button key={b.id} disabled={b.status !== 'ready' || b.locked} onClick={() => setSceneField({ background_id: b.id })}
                      className="card" style={{ padding: 4, cursor: b.status === 'ready' && !b.locked ? 'pointer' : 'default', outline: scene.background_id === b.id ? '2px solid var(--accent, #1f8a8a)' : undefined, font: 'inherit', color: 'inherit', textAlign: 'left' }}>
                      {b.image_asset_id ? <AssetImage id={b.image_asset_id} alt={b.name} style={{ width: '100%', aspectRatio: project.aspect === '9:16' ? '9 / 16' : '16 / 9' }} /> : <div style={{ aspectRatio: '16 / 9', background: 'var(--line)' }} />}
                      <div style={{ fontSize: 12 }}>{b.locked ? '🔒 ' : ''}{b.name}{b.status === 'queued' ? ' (drawing…)' : b.status === 'blocked' ? ' (too close to an existing show; try another description)' : b.status === 'failed' ? ' (failed)' : ''}</div>
                    </button>
                  ))}
                </div>
              </>
            )}
            {panel === 'cast' && (
              <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'grid', gap: 8 }}>
                {media?.cast.length === 0 && <li className="muted">Give characters lines on Record voices first; they join the cast then.</li>}
                {media?.cast.map((c) => {
                  const tr = scene.tracks.find((x) => x.kind === 'character' && x.character_id === c.character_id);
                  const place = tr?.clips.find((k) => k.kind === 'placement');
                  return (
                    <li key={c.character_id} className="card" style={{ display: 'grid', gap: 4 }}>
                      <strong>{c.name}</strong>
                      {!tr ? <button className="btn secondary" onClick={() => addCharacterToScene(c.character_id)}>Add to this scene</button> : (
                        <>
                          <label style={{ fontSize: 13 }}>Position
                            <input type="range" min={0.1} max={0.9} step={0.01} defaultValue={Number(place?.params.x ?? 0.5)} key={place?.id ?? 'none'} style={{ width: '100%' }}
                              onPointerUp={(e) => placeCharacter(tr, { x: Number((e.target as HTMLInputElement).value) })}
                              onKeyUp={(e) => placeCharacter(tr, { x: Number((e.target as HTMLInputElement).value) })} />
                          </label>
                          <label style={{ fontSize: 13 }}>Facing{' '}
                            <select value={String(place?.params.facing ?? 'auto')} onChange={(e) => placeCharacter(tr, { facing: e.target.value === 'auto' ? null : (e.target.value as 'left' | 'right') })}>
                              <option value="auto">auto (looks at whoever talks)</option><option value="left">left</option><option value="right">right</option>
                            </select>
                          </label>
                        </>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </aside>
      </div>

      <section aria-label="Timeline" style={{ marginTop: 16, overflowX: 'auto', border: '1px solid var(--line)', borderRadius: 8 }}>
        <div style={{ position: 'relative', minWidth: widthPx + 140 }}>
          <div onPointerDown={(e) => { const r = e.currentTarget.getBoundingClientRect(); setT(Math.max(0, Math.min(scene.duration_ms, ((e.clientX - r.left - 140) / PX_PER_SEC) * 1000))); }}
            style={{ height: 22, marginLeft: 0, position: 'relative', cursor: 'pointer', borderBottom: '1px solid var(--line)' }} aria-label="Timeline ruler: click to move the playhead">
            {Array.from({ length: Math.ceil(scene.duration_ms / 1000) + 1 }, (_, s) => (
              <span key={s} className="muted" style={{ position: 'absolute', left: 140 + s * PX_PER_SEC, fontSize: 11 }}>{s}s</span>
            ))}
          </div>
          {[...scene.tracks].sort((a, b) => a.position - b.position).map((tr) => (
            <div key={tr.id} style={{ display: 'flex', height: 40, borderBottom: '1px solid var(--line)' }}>
              <div style={{ width: 140, flexShrink: 0, display: 'flex', alignItems: 'center', gap: 4, padding: '0 6px', fontSize: 12 }}>
                <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{tr.kind === 'character' ? castName(tr.character_id) : TRACK_LABEL[tr.kind]}</span>
                <button onClick={() => send([{ op: 'track.update', track_id: tr.id, muted: !tr.muted }], [{ op: 'track.update', track_id: tr.id, muted: tr.muted }])} aria-pressed={tr.muted} title="Mute" style={{ opacity: tr.muted ? 1 : 0.4 }}>M</button>
                <button onClick={() => send([{ op: 'track.update', track_id: tr.id, locked: !tr.locked }], [{ op: 'track.update', track_id: tr.id, locked: tr.locked }])} aria-pressed={tr.locked} title="Lock" style={{ opacity: tr.locked ? 1 : 0.4 }}>🔒</button>
              </div>
              <div style={{ position: 'relative', flex: 1, background: tr.muted ? 'repeating-linear-gradient(45deg,#0000,#0000 6px,#0001 6px,#0001 12px)' : undefined }}>
                {tr.clips.map((c) => (
                  <ClipBlock key={c.id} clip={c} label={clipLabel(tr, c)} selected={selected === c.id} locked={tr.locked}
                    onSelect={() => setSelected(c.id)} onMove={(ms) => moveClip(c.id, ms)} onTrim={(ms) => trimClip(c.id, ms)} kind={tr.kind} />
                ))}
              </div>
            </div>
          ))}
          <div aria-hidden style={{ position: 'absolute', top: 0, bottom: 0, left: 140 + (t / 1000) * PX_PER_SEC, width: 2, background: '#c0392b', pointerEvents: 'none' }} />
        </div>
      </section>
      <p className="muted" style={{ fontSize: 12 }}>Space plays and pauses. Drag clips to move them, drag a clip’s right edge to trim, Delete removes the selected clip, Ctrl+Z undoes. Sounds are added at the playhead.</p>
    </main>
  );
}

const CLIP_COLOURS: Record<string, string> = { dialogue: '#1f8a8a', character: '#7a4b8c', sfx: '#e0704f', bed: '#9aa36b', music: '#d9a521', camera: '#55606e', caption: '#888' };

function ClipBlock({ clip, label, selected, locked, onSelect, onMove, onTrim, kind }: {
  clip: ClipLike; label: string; selected: boolean; locked: boolean; kind: string;
  onSelect: () => void; onMove: (ms: number) => void; onTrim: (ms: number) => void;
}) {
  const [drag, setDrag] = useState<{ mode: 'move' | 'trim'; x0: number; dx: number } | null>(null);
  const left = (clip.start_ms / 1000) * PX_PER_SEC + (drag?.mode === 'move' ? drag.dx : 0);
  const width = Math.max(6, (clip.duration_ms / 1000) * PX_PER_SEC + (drag?.mode === 'trim' ? drag.dx : 0));
  const start = (mode: 'move' | 'trim') => (e: React.PointerEvent) => {
    e.stopPropagation();
    onSelect();
    if (locked) return;
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    setDrag({ mode, x0: e.clientX, dx: 0 });
  };
  const moveP = (e: React.PointerEvent) => drag && setDrag({ ...drag, dx: e.clientX - drag.x0 });
  const end = () => {
    if (!drag) return;
    const ms = Math.round((drag.dx / PX_PER_SEC) * 1000 / 10) * 10;
    if (drag.mode === 'move') onMove(Math.max(0, clip.start_ms + ms));
    else onTrim(Math.max(100, clip.duration_ms + ms));
    setDrag(null);
  };
  return (
    <div role="button" tabIndex={0} aria-pressed={selected} aria-label={`${label}, ${formatMs(clip.start_ms)} for ${formatMs(clip.duration_ms)}`}
      onPointerDown={start('move')} onPointerMove={moveP} onPointerUp={end} onKeyDown={(e) => { if (e.key === 'Enter') onSelect(); }}
      style={{
        position: 'absolute', top: 4, bottom: 4, left, width, borderRadius: 6, padding: '2px 6px', fontSize: 11, color: '#fff', overflow: 'hidden', whiteSpace: 'nowrap',
        textOverflow: 'ellipsis', background: CLIP_COLOURS[kind] ?? '#666', opacity: (clip as { auto_source?: string | null }).auto_source ? 0.85 : 1,
        outline: selected ? '2px solid #222' : undefined, cursor: locked ? 'not-allowed' : 'grab', touchAction: 'none', userSelect: 'none',
      }}>
      {label}
      <span onPointerDown={start('trim')} onPointerMove={moveP} onPointerUp={end} aria-hidden
        style={{ position: 'absolute', right: 0, top: 0, bottom: 0, width: 8, cursor: 'ew-resize', background: '#0002' }} />
    </div>
  );
}
