'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { EXPORT_PRESETS, type Entitlements, type ExportPreset } from '@toonforge/shared';
import { api, ApiError } from '@/lib/api';
import { useJobEvents } from '@/lib/useJobs';

interface ExportRow {
  id: string; preset: ExportPreset; aspect: string; height: number; watermark: boolean; duration_ms: number;
  seconds_charged: number; status: 'queued' | 'rendering' | 'ready' | 'failed' | 'canceled'; job_id: string;
  progress: number; created_at: string;
}
interface ProjectDoc { id: string; title: string; aspect: '9:16' | '16:9'; scenes: { duration_ms: number }[] }

const label = (h: number) => (h >= 2160 ? '4K' : `${h}p`);
const mins = (s: number) => (s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60 ? `${s % 60} s` : ''}`.trim());
const STATUS: Record<ExportRow['status'], string> = {
  queued: 'Waiting to render', rendering: 'Rendering', ready: 'Ready', failed: 'Failed (minutes refunded)', canceled: 'Canceled (minutes refunded)',
};

export default function ExportPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [project, setProject] = useState<ProjectDoc | null>(null);
  const [ent, setEnt] = useState<Entitlements | null>(null);
  const [rows, setRows] = useState<ExportRow[]>([]);
  const [height, setHeight] = useState(720);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [upgrade, setUpgrade] = useState(false);

  const load = useCallback(async () => {
    try {
      const [p, e, x] = await Promise.all([
        api<{ project: ProjectDoc }>(`/projects/${id}`),
        api<Entitlements>('/me/entitlements'),
        api<{ items: ExportRow[] }>(`/exports?project_id=${id}`),
      ]);
      setProject(p.project);
      setEnt(e);
      setRows(x.items);
    } catch (err) {
      if (err instanceof ApiError && err.problem.code === 'unauthenticated') router.push('/login');
      else setMessage('Could not load this project.');
    }
  }, [id, router]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { if (ent) setHeight((h) => Math.min(h, ent.max_resolution) || 720); }, [ent]);

  // Live progress from the job stream; reload the list when a render finishes.
  useJobEvents((e) => {
    if (e.type !== 'render') return;
    setRows((r) => r.map((x) => (x.job_id === e.id ? { ...x, progress: e.progress, status: e.status === 'running' ? 'rendering' : x.status } : x)));
    if (e.status === 'succeeded' || e.status === 'failed' || e.status === 'canceled') void load();
  });

  if (!project) return <main className="wrap">{message ? <p className="error" role="alert">{message}</p> : <p className="muted">Loading…</p>}</main>;

  const preset = (Object.keys(EXPORT_PRESETS) as ExportPreset[]).find((k) => EXPORT_PRESETS[k].aspect === project.aspect)!;
  const seconds = Math.ceil(project.scenes.reduce((s, x) => s + x.duration_ms, 0) / 1000);
  const remaining = ent?.export_seconds_limit == null ? null : Math.max(0, ent.export_seconds_limit - ent.export_seconds_used);

  async function start() {
    setBusy(true);
    setMessage(null);
    setUpgrade(false);
    try {
      await api(`/projects/${id}/exports`, { method: 'POST', json: { preset, height } });
      await load();
    } catch (err) {
      if (err instanceof ApiError) {
        setMessage(err.message);
        setUpgrade(err.problem.status === 402);
      } else setMessage('Could not start the export.');
    } finally {
      setBusy(false);
    }
  }

  async function cancel(x: ExportRow) {
    try { await api(`/exports/${x.id}/cancel`, { method: 'POST' }); await load(); } catch (err) { setMessage(err instanceof ApiError ? err.message : 'Could not cancel.'); }
  }

  async function download(x: ExportRow) {
    try {
      const { url } = await api<{ url: string }>(`/exports/${x.id}/download`);
      window.location.href = url;
    } catch (err) {
      setMessage(err instanceof ApiError ? err.message : 'Could not get the download link.');
    }
  }

  return (
    <main className="wrap">
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <h1 style={{ margin: 0 }}>Export “{project.title}”</h1>
        <Link className="btn secondary" href={`/projects/${id}/edit`}>Back to editor</Link>
      </header>

      <section className="card" style={{ marginTop: 20 }} aria-labelledby="new-export">
        <h2 id="new-export" style={{ marginTop: 0 }}>{EXPORT_PRESETS[preset].label}</h2>
        <p className="muted">MP4 video, {mins(seconds)} long. Uses {mins(seconds)} of export time{remaining !== null ? `; you have ${mins(remaining)} left this month` : ''}.</p>
        <fieldset style={{ border: 0, padding: 0, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <legend className="muted" style={{ marginBottom: 6 }}>Resolution</legend>
          {EXPORT_PRESETS[preset].heights.map((h) => {
            const locked = ent ? h > ent.max_resolution : false;
            return (
              <label key={h} className={`btn ${height === h ? '' : 'secondary'}`} style={{ opacity: locked ? 0.5 : 1, cursor: locked ? 'not-allowed' : 'pointer' }}>
                <input type="radio" name="height" value={h} checked={height === h} disabled={locked} onChange={() => setHeight(h)} style={{ width: 'auto', marginRight: 6 }} />
                {label(h)}{locked ? ' (upgrade)' : ''}
              </label>
            );
          })}
        </fieldset>
        {ent?.watermark && <p className="muted">Free Trial videos carry a small “Made with ToonForge” watermark. <Link href="/settings/billing">Upgrade to remove it.</Link></p>}
        <button className="btn" style={{ marginTop: 12 }} disabled={busy || seconds === 0} onClick={() => start()}>{busy ? 'Starting…' : 'Export video'}</button>
        {message && <p className="error" role="alert">{message} {upgrade && <Link href="/settings/billing">See plans</Link>}</p>}
      </section>

      <h2>Exports</h2>
      {rows.length === 0 ? <p className="muted">No exports yet.</p> : (
        <ul style={{ listStyle: 'none', padding: 0, display: 'grid', gap: 12 }}>
          {rows.map((x) => (
            <li key={x.id} className="card" style={{ display: 'flex', gap: 16, alignItems: 'center', flexWrap: 'wrap' }}>
              <div style={{ flex: 1, minWidth: 200 }}>
                <strong>{x.aspect} · {label(x.height)}{x.watermark ? ' · watermark' : ''}</strong>
                <div className="muted" style={{ fontSize: 13 }}>{new Date(x.created_at).toLocaleString()} · {mins(Math.ceil(x.duration_ms / 1000))}</div>
                <div aria-live="polite">{STATUS[x.status]}{x.status === 'rendering' ? ` ${Math.round(x.progress * 100)}%` : ''}</div>
                {(x.status === 'queued' || x.status === 'rendering') && (
                  <div className="meter" role="progressbar" aria-label="Render progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(x.progress * 100)}>
                    <span style={{ width: `${Math.round(x.progress * 100)}%` }} />
                  </div>
                )}
              </div>
              {x.status === 'ready' && <button className="btn" onClick={() => download(x)}>Download MP4</button>}
              {(x.status === 'queued' || x.status === 'rendering') && <button className="btn secondary" onClick={() => cancel(x)}>Cancel</button>}
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
