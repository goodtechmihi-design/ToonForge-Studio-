'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { api, ApiError } from '@/lib/api';

interface Bio { personality?: string; catchphrases?: string[]; relationships?: { character_id: string; label: string }[] }
interface Character { id: string; name: string; status: string; bio: Bio; default_voice: { preset?: string } | null }

const VOICE_PRESETS = ['natural', 'deep', 'squeaky', 'robot', 'old_man', 'kid'];

export default function Profile() {
  const { id } = useParams<{ id: string }>();
  const [c, setC] = useState<Character | null>(null);
  const [others, setOthers] = useState<Character[]>([]);
  const [catchphrases, setCatchphrases] = useState('');
  const [relationships, setRelationships] = useState<{ character_id: string; label: string }[]>([]);
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      const [{ character }, { items }] = await Promise.all([
        api<{ character: Character }>(`/characters/${id}`),
        api<{ items: Character[] }>('/characters'),
      ]);
      setC(character);
      setOthers(items.filter((o) => o.id !== id));
      setCatchphrases((character.bio.catchphrases ?? []).join('\n'));
      setRelationships(character.bio.relationships ?? []);
    })();
  }, [id]);

  async function save(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    try {
      const { character } = await api<{ character: Character }>(`/characters/${id}`, {
        method: 'PATCH',
        json: {
          name: f.get('name'),
          bio: {
            personality: f.get('personality'),
            catchphrases: catchphrases.split('\n').map((s) => s.trim()).filter(Boolean),
            relationships: relationships.filter((r) => r.character_id && r.label),
          },
          default_voice: { preset: f.get('voice') },
        },
      });
      setC(character);
      setStatus('Saved.');
    } catch (err) {
      setStatus(err instanceof ApiError ? err.message : 'Could not save.');
    }
  }

  if (!c) return <main className="wrap">Loading…</main>;
  return (
    <main className="wrap" style={{ maxWidth: 720 }}>
      <p><Link href="/cast">← Cast</Link> · <Link href={`/cast/${id}/rig`}>Rig Review</Link></p>
      <h1 style={{ fontSize: 28 }}>{c.name}</h1>
      <form className="card" onSubmit={save}>
        <label htmlFor="name" style={{ marginTop: 0 }}>Name</label>
        <input id="name" name="name" defaultValue={c.name} required maxLength={80} />
        <label htmlFor="personality">Personality</label>
        <input id="personality" name="personality" defaultValue={c.bio.personality ?? ''} maxLength={1000} placeholder="Lazy, loving, terrible with money" />
        <label htmlFor="catchphrases">Catchphrases (one per line)</label>
        <textarea id="catchphrases" rows={3} value={catchphrases} onChange={(e) => setCatchphrases(e.target.value)}
          style={{ width: '100%', padding: 10, borderRadius: 8, border: '2px solid var(--line)', background: 'var(--panel)', color: 'var(--ink)', font: 'inherit' }} />
        <fieldset style={{ border: 0, padding: 0, marginTop: 12 }}>
          <legend style={{ fontWeight: 600 }}>Relationships</legend>
          {relationships.map((r, i) => (
            <div key={i} style={{ display: 'flex', gap: 8, marginTop: 6 }}>
              <select aria-label="Character" value={r.character_id} onChange={(e) => setRelationships((rs) => rs.map((x, j) => (j === i ? { ...x, character_id: e.target.value } : x)))}>
                <option value="">Pick a character</option>
                {others.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
              </select>
              <input aria-label="Relationship" placeholder="wife, boss, best friend" value={r.label} maxLength={60}
                onChange={(e) => setRelationships((rs) => rs.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} />
              <button type="button" className="btn secondary" aria-label="Remove relationship" onClick={() => setRelationships((rs) => rs.filter((_, j) => j !== i))}>×</button>
            </div>
          ))}
          <button type="button" className="btn secondary" style={{ marginTop: 8 }} onClick={() => setRelationships((rs) => [...rs, { character_id: '', label: '' }])} disabled={others.length === 0}>Add relationship</button>
        </fieldset>
        <label htmlFor="voice">Default voice preset</label>
        <select id="voice" name="voice" defaultValue={c.default_voice?.preset ?? 'natural'}>
          {VOICE_PRESETS.map((v) => <option key={v} value={v}>{v.replace('_', ' ')}</option>)}
        </select>
        <p style={{ marginTop: 20 }}><button className="btn" type="submit">Save</button> {status && <span role="status">{status}</span>}</p>
      </form>
    </main>
  );
}
