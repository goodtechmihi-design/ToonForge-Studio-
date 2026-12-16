'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type { Entitlements } from '@toonforge/shared';
import { api, ApiError } from '@/lib/api';
import { AssetImage } from '@/lib/AssetImage';

interface Character { id: string; name: string; status: string; thumbnail_asset_id: string | null }

export default function Cast() {
  const router = useRouter();
  const [items, setItems] = useState<Character[]>([]);
  const [ent, setEnt] = useState<Entitlements | null>(null);
  const [name, setName] = useState('');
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
      const { character } = await api<{ character: Character }>('/characters', { method: 'POST', json: { name } });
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
      <form onSubmit={create} className="card" style={{ display: 'flex', gap: 12, alignItems: 'end', maxWidth: 520 }}>
        <div style={{ flex: 1 }}>
          <label htmlFor="name" style={{ marginTop: 0 }}>New character name</label>
          <input id="name" value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} placeholder="e.g. Gus" />
        </div>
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
            <span className="muted" style={{ fontSize: 13 }}>{c.status}</span>
          </Link>
        ))}
      </div>
    </main>
  );
}
