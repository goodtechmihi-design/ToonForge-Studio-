'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { bodyType } from '@toonforge/shared';
import { api, ApiError } from '@/lib/api';
import { AssetImage } from '@/lib/AssetImage';
import { useJobEvents } from '@/lib/useJobs';

interface Option { idx: number; asset_id: string; selected: boolean }
interface Design { id: string; prompt: string | null; status: string; options: Option[] }
interface Character { id: string; name: string; status: string; body_type: string }

const TRAITS = ['tall and skinny', 'short and round', 'big glasses', 'curly hair', 'freckles', 'goofy grin', 'smug look', 'deadpan stare', 'teal hoodie', 'coral jacket'];

export default function CharacterStudio() {
  const { id } = useParams<{ id: string }>();
  const [character, setCharacter] = useState<Character | null>(null);
  const [prompt, setPrompt] = useState('');
  const [history, setHistory] = useState<Design[]>([]);
  const [current, setCurrent] = useState<Design | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    api<{ character: Character }>(`/characters/${id}`).then((r) => setCharacter(r.character)).catch(() => setMessage('Character not found.'));
  }, [id]);

  const refresh = useCallback(async (designId: string) => {
    const { design } = await api<{ design: Design }>(`/characters/${id}/designs/${designId}`);
    setCurrent(design);
    setHistory((h) => [...h.filter((d) => d.id !== design.id), design]);
  }, [id]);

  useJobEvents((e) => {
    if (e.id !== jobId || !current) return;
    if (e.status === 'succeeded') { setJobId(null); void refresh(current.id); }
    if (e.status === 'failed') { setJobId(null); setMessage('Generation failed. Try again in a moment.'); void refresh(current.id); }
  });

  async function generate(text: string, parent?: string) {
    setMessage(null);
    try {
      const r = await api<{ design: { id: string; status: string }; job: { id: string } }>(`/characters/${id}/designs`, {
        method: 'POST',
        json: { mode: 'describe', prompt: text, parent_design_id: parent },
      });
      setCurrent({ id: r.design.id, prompt: text, status: r.design.status, options: [] });
      setJobId(r.job.id);
    } catch (err) {
      setMessage(err instanceof ApiError ? (err.problem.detail as string) ?? err.message : 'Something went wrong.');
    }
  }

  async function pick(idx: number) {
    if (!current) return;
    await api(`/characters/${id}/designs/${current.id}/options/${idx}/select`, { method: 'POST' });
    await refresh(current.id);
  }

  const picked = current?.options.find((o) => o.selected);

  return (
    <main className="wrap" style={{ maxWidth: 1200 }}>
      <p><Link href="/cast">← Cast</Link></p>
      <h1 style={{ fontSize: 28 }}>{character?.name ?? 'Character'} <span className="muted" style={{ fontSize: 16 }}>Describe mode · <Link href={`/cast/${id}/draw`}>Draw instead</Link></span></h1>
      {message && <p className="banner" role="alert">{message}</p>}
      <div style={{ display: 'grid', gridTemplateColumns: '360px 1fr', gap: 24 }}>
        <aside>
          <form className="card" onSubmit={(e) => { e.preventDefault(); void generate(prompt); }}>
            <label htmlFor="prompt" style={{ marginTop: 0 }}>Describe your character</label>
            <textarea id="prompt" value={prompt} onChange={(e) => setPrompt(e.target.value)} rows={5} required minLength={3} maxLength={2000}
              placeholder="A tall, lazy dad in his 40s with a round belly, a 5 o'clock shadow, a green polo shirt, and a goofy grin"
              style={{ width: '100%', padding: 10, borderRadius: 8, border: '2px solid var(--line)', background: 'var(--panel)', color: 'var(--ink)', font: 'inherit' }} />
            {character && (
              <p style={{ fontSize: 13, margin: '6px 0' }}>
                <span className="muted">{bodyType(character.body_type).label} · </span>
                <button type="button" style={{ all: 'unset', cursor: 'pointer', textDecoration: 'underline' }}
                  onClick={() => setPrompt(bodyType(character.body_type).example)}>Start from an example</button>
              </p>
            )}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, margin: '10px 0' }}>
              {TRAITS.map((t) => (
                <button key={t} type="button" className="btn secondary" style={{ padding: '4px 10px', fontSize: 13 }}
                  onClick={() => setPrompt((p) => (p ? `${p}, ${t}` : t))}>{t}</button>
              ))}
            </div>
            <button className="btn" type="submit" disabled={Boolean(jobId)}>{jobId ? 'Drawing 4 options…' : 'Generate 4 options'}</button>
          </form>
          <h2 style={{ fontSize: 16 }}>History</h2>
          <ol className="muted" style={{ paddingLeft: 18, fontSize: 14 }}>
            {history.map((d) => (
              <li key={d.id}><button type="button" style={{ all: 'unset', cursor: 'pointer', textDecoration: 'underline' }} onClick={() => setCurrent(d)}>{d.prompt}</button></li>
            ))}
          </ol>
          <p className="muted" style={{ fontSize: 13 }}>Characters must be your own originals. Lookalikes of existing shows are blocked.</p>
        </aside>
        <section aria-live="polite">
          {!current && <div className="card muted">Your 4 options will appear here.</div>}
          {current && current.options.length === 0 && current.status === 'blocked' && (
            <div className="banner" role="alert">These came out too close to an existing character, so they were not kept. Try a more specific, original description.</div>
          )}
          {current && current.options.length === 0 && current.status !== 'blocked' && current.status !== 'failed' && <div className="card">Drawing 4 options…</div>}
          {current && current.options.length > 0 && (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
              {current.options.length < 4 && <p className="muted" style={{ gridColumn: '1 / -1', margin: 0 }}>Some options were dropped because they looked too close to an existing character.</p>}
              {current.options.map((o) => (
                <button key={o.idx} type="button" onClick={() => pick(o.idx)} className="card"
                  aria-pressed={o.selected} style={{ cursor: 'pointer', borderColor: o.selected ? 'var(--accent)' : undefined, borderWidth: o.selected ? 3 : 2 }}>
                  <AssetImage id={o.asset_id} alt={`Option ${o.idx + 1}`} style={{ width: '100%', aspectRatio: '1', borderRadius: 8 }} />
                  <div style={{ marginTop: 8, fontWeight: 700 }}>{o.selected ? 'Picked' : `Pick option ${o.idx + 1}`}</div>
                </button>
              ))}
            </div>
          )}
          {picked && current && (
            <form className="card" style={{ marginTop: 16, display: 'flex', gap: 12, alignItems: 'end' }}
              onSubmit={(e) => { e.preventDefault(); const f = new FormData(e.currentTarget); void generate(String(f.get('refine')), current.id); }}>
              <div style={{ flex: 1 }}>
                <label htmlFor="refine" style={{ marginTop: 0 }}>Refine the picked option</label>
                <input id="refine" name="refine" required placeholder="make the nose bigger" />
              </div>
              <button className="btn secondary" type="submit" disabled={Boolean(jobId)}>Generate variations</button>
            </form>
          )}
          {picked && (
            <p style={{ marginTop: 16 }}><Link className="btn" href={`/cast/${id}/rig`}>Next: build the rig</Link></p>
          )}
        </section>
      </div>
    </main>
  );
}
