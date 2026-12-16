'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { BODY_TYPES, type BodyTypeId, type Entitlements } from '@toonforge/shared';
import { api, ApiError } from '@/lib/api';
import { AssetImage } from '@/lib/AssetImage';

interface Character { id: string; name: string; status: string; body_type: BodyTypeId; thumbnail_asset_id: string | null }

export default function Cast() {
  const router = useRouter();
  const [items, setItems] = useState<Character[]>([]);
  const [ent, setEnt] = useState<Entitlements | null>(null);
  const [name, setName] = useState('');
  const [bodyType, setBodyType] = useState<BodyTypeId>('man');
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [c, e] = await Promise.all([api<{ items: Character[] }>('/characters'), api<Entitlements>('/me/entitlements')]);
      setItems(c.items);
      setEnt(e);
    } catch (err) {
      if (err instanceof ApiError && err.problem.code === 'unauthenticated') router.push('/login');
    }
  }, [router]);
  useEffect(() => { void load(); }, [load]);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      const { character } = await api<{ character: Character }>('/characters', { method: 'POST', json: { name, body_type: bodyType } });
      router.push(`/cast/${character.id}`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not create the character.');
    }
  }

  return (
    <main className="wrap">
      <p><Link href="/home">← Studio</Link></p>
      <h1 style={{ fontSize: 32 }}>Your cast</h1>
      {ent && <p className="muted">{ent.max_characters === null ? `${ent.characters_used} characters` : `${ent.characters_used} of ${ent.max_characters} characters on your plan`}</p>}
      <form onSubmit={create} className="card" style={{ maxWidth: 640 }}>
        <label htmlFor="name" style={{ marginTop: 0 }}>New character name</label>
        <input id="name" value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} placeholder="e.g. Gus" />
        <fieldset style={{ border: 0, padding: 0, margin: '12px 0' }}>
          <legend style={{ fontWeight: 600, marginBottom: 6 }}>Who is it?</legend>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {BODY_TYPES.map((b) => (
              <button key={b.id} type="button" aria-pressed={bodyType === b.id} className={`btn ${bodyType === b.id ? '' : 'secondary'}`}
                style={{ padding: '6px 12px', fontSize: 14 }} onClick={() => setBodyType(b.id)}>{b.label}</button>
            ))}
          </div>
        </fieldset>
        <button className="btn" type="submit">Create</button>
      </form>
      {error && <p className="banner" role="alert">{error}</p>}
      <div className="grid" style={{ marginTop: 24 }}>
        {items.map((c) => (
          <Link key={c.id} href={`/cast/${c.id}`} className="card" style={{ textDecoration: 'none' }}>
            {c.thumbnail_asset_id
              ? <AssetImage id={c.thumbnail_asset_id} alt={c.name} style={{ width: '100%', aspectRatio: '1', borderRadius: 8 }} />
              : <div style={{ width: '100%', aspectRatio: '1', borderRadius: 8, background: 'var(--line)' }} aria-hidden />}
            <strong style={{ display: 'block', marginTop: 8 }}>{c.name}</strong>
            <span className="muted" style={{ fontSize: 13 }}>{BODY_TYPES.find((b) => b.id === c.body_type)?.label} · {c.status}</span>
          </Link>
        ))}
      </div>
    </main>
  );
}
