'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type { Entitlements } from '@toonforge/shared';
import { api, ApiError } from '@/lib/api';

interface ProjectSummary { id: string; title: string; form: 'short' | 'long'; aspect: string; updated_at: string }

const TEMPLATES = [
  { id: 'skit', label: 'Skit', form: 'short' },
  { id: 'pov', label: 'POV', form: 'short' },
  { id: 'storytime', label: 'Storytime', form: 'short' },
  { id: 'reaction', label: 'Reaction', form: 'short' },
  { id: 'episode_acts', label: 'Episode (cold open, acts, tag)', form: 'long' },
] as const;

function Meter({ label, used, limit, unit }: { label: string; used: number; limit: number | null; unit: string }) {
  const pct = limit ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  return (
    <div style={{ minWidth: 180 }}>
      <div className="muted" style={{ fontSize: 13 }}>{label}</div>
      <div style={{ fontWeight: 700 }}>{limit === null ? `${used} ${unit} (unlimited)` : `${used} of ${limit} ${unit}`}</div>
      {limit !== null && <div className="meter" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={label}><span style={{ width: `${pct}%` }} /></div>}
    </div>
  );
}

export default function Home() {
  const router = useRouter();
  const [ent, setEnt] = useState<Entitlements | null>(null);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [e, p] = await Promise.all([api<Entitlements>('/me/entitlements'), api<{ items: ProjectSummary[] }>('/projects')]);
      setEnt(e);
      setProjects(p.items);
    } catch (err) {
      if (err instanceof ApiError && err.problem.code === 'unauthenticated') router.push('/login');
      else setError('Could not load your studio.');
    }
  }, [router]);

  useEffect(() => { void load(); }, [load]);

  async function create(form: 'short' | 'long', template = 'blank') {
    try {
      await api('/projects', { method: 'POST', json: { title: 'Untitled cartoon', form, template } });
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not create the project.');
    }
  }

  const trialDaysLeft = ent?.status === 'trialing' ? Math.max(0, Math.ceil((Date.parse(ent.period_end) - Date.now()) / 864e5)) : null;

  return (
    <main className="wrap">
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
        <h1 style={{ fontSize: 32, margin: 0 }}>Your studio</h1>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn" onClick={() => create('short')}>New short (9:16)</button>
          <button className="btn secondary" onClick={() => create('long')}>New long (16:9)</button>
          <Link className="btn secondary" href="/cast">Cast</Link>
          <Link className="btn secondary" href="/settings/billing">Plan</Link>
        </div>
      </header>

      {error && <p className="error" role="alert">{error}</p>}

      {ent && (
        <section className="card" style={{ display: 'flex', gap: 32, flexWrap: 'wrap', marginTop: 20 }} aria-label="Plan usage">
          <Meter label="Export minutes this month" used={Math.ceil(ent.export_seconds_used / 60)} limit={ent.export_seconds_limit === null ? null : ent.export_seconds_limit / 60} unit="min" />
          <Meter label="Characters" used={ent.characters_used} limit={ent.max_characters} unit="" />
          {trialDaysLeft !== null && <div><div className="muted" style={{ fontSize: 13 }}>Free trial</div><div style={{ fontWeight: 700 }}>{trialDaysLeft} days left</div></div>}
        </section>
      )}
      {ent && (ent.status === 'expired' || ent.status === 'canceled') && (
        <p className="banner">Your plan has ended. <Link href="/settings/billing">Choose a plan</Link> to keep creating.</p>
      )}

      <h2>Continue</h2>
      {projects.length === 0 ? (
        <div className="card"><strong>Make your first 15-second cartoon.</strong> <span className="muted">Pick a template below to start.</span></div>
      ) : (
        <div className="grid">
          {projects.map((p) => (
            <article key={p.id} className="card">
              <div style={{ aspectRatio: p.aspect === '9:16' ? '9 / 16' : '16 / 9', maxHeight: 160, background: 'var(--line)', borderRadius: 8, marginBottom: 12 }} aria-hidden />
              <strong>{p.title}</strong>
              <div className="muted" style={{ fontSize: 13 }}>{p.aspect} · edited {new Date(p.updated_at).toLocaleString()}</div>
              <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
                <Link className="btn" href={`/projects/${p.id}/edit`}>Open editor</Link>
                <Link className="btn secondary" href={`/projects/${p.id}/record`}>Record voices</Link>
                <Link className="btn secondary" href={`/projects/${p.id}/export`}>Export</Link>
              </div>
            </article>
          ))}
        </div>
      )}

      <h2>Start from a template</h2>
      <div className="grid">
        {TEMPLATES.map((t) => (
          <button key={t.id} className="card" style={{ textAlign: 'left', cursor: 'pointer', font: 'inherit', color: 'inherit' }} onClick={() => create(t.form, t.id)}>
            <strong>{t.label}</strong>
            <div className="muted" style={{ fontSize: 13 }}>{t.form === 'short' ? 'Vertical 9:16' : 'Widescreen 16:9'}</div>
          </button>
        ))}
      </div>
    </main>
  );
}
