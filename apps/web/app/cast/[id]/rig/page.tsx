'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { EXPRESSIONS, RIG_VIEWS, VISEMES } from '@toonforge/shared';
import { api, ApiError } from '@/lib/api';
import { AssetImage } from '@/lib/AssetImage';
import { useJobEvents } from '@/lib/useJobs';
import { MouthSetter } from '@/lib/MouthSetter';

interface RigSummary { id: string; version: number; rig_asset_id: string; approved_at: string | null }
interface Manifest { views: Record<string, string>; expressions: Record<string, string>; visemes: Record<string, string> }

const VIEW_LABEL: Record<string, string> = { front: 'Front', three_quarter: '3/4', profile: 'Profile', back: 'Back' };
const VISEME_HINT: Record<string, string> = {
  rest: 'rest', AI: 'ah', E: 'ee', O: 'oh', U: 'oo', MBP: 'm b p', FV: 'f v', L: 'l', WQ: 'w', CDGKNRSThYZ: 's t k', etc: 'other', smile: 'smile',
};

export default function RigReview() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [rig, setRig] = useState<RigSummary | null>(null);
  const [manifest, setManifest] = useState<Manifest | null>(null);
  const [view, setView] = useState<string>('front');
  const [tab, setTab] = useState<'expressions' | 'mouths'>('expressions');
  const [jobId, setJobId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [bodyTypeId, setBodyTypeId] = useState('man');

  const load = useCallback(async () => {
    const { items } = await api<{ items: RigSummary[] }>(`/characters/${id}/rigs`);
    const latest = items[0] ?? null;
    const ch = await api<{ character: { body_type: string } }>(`/characters/${id}`);
    setBodyTypeId(ch.character.body_type);
    setRig(latest);
    if (latest) {
      const { url } = await api<{ url: string }>(`/assets/${latest.rig_asset_id}/url`);
      setManifest(await (await fetch(url)).json());
    }
  }, [id]);
  useEffect(() => { void load().catch(() => setMessage('Could not load the rig.')); }, [load]);

  useJobEvents((e) => {
    if (e.id !== jobId) return;
    if (e.status === 'succeeded') { setJobId(null); void load(); }
    if (e.status === 'failed') { setJobId(null); setMessage('Rigging failed. Try again, or pick a different option.'); }
  });

  async function buildRig() {
    setMessage(null);
    try {
      const { job } = await api<{ job: { id: string } }>(`/characters/${id}/rig`, { method: 'POST' });
      setJobId(job.id);
    } catch (err) {
      setMessage(err instanceof ApiError ? err.message : 'Could not start rigging.');
    }
  }

  async function approve() {
    if (!rig) return;
    await api(`/characters/${id}/rigs/${rig.id}/approve`, { method: 'POST' });
    router.push(`/cast/${id}/profile`);
  }

  return (
    <main className="wrap" style={{ maxWidth: 1200 }}>
      <p><Link href={`/cast/${id}`}>← Character</Link></p>
      <h1 style={{ fontSize: 28 }}>Rig Review {rig && <span className="muted" style={{ fontSize: 16 }}>version {rig.version}{rig.approved_at ? ' · approved' : ''}</span>}</h1>
      {message && <p className="banner" role="alert">{message}</p>}
      {jobId && <p className="card" role="status">Building the rig: turnaround, 9 expressions and 12 mouth shapes. This takes a minute or two.</p>}
      {!rig && !jobId && (
        <div className="card">
          <p>No rig yet. Building one creates the turnaround, expressions and mouth shapes from the option you picked.</p>
          <button className="btn" onClick={buildRig}>Build rig</button>
        </div>
      )}
      {rig && manifest && (
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 320px', gap: 24 }}>
          <section>
            <div role="tablist" aria-label="View" style={{ display: 'flex', gap: 6, marginBottom: 12 }}>
              {RIG_VIEWS.map((v) => (
                <button key={v} role="tab" aria-selected={view === v} className={`btn ${view === v ? '' : 'secondary'}`} onClick={() => setView(v)}>{VIEW_LABEL[v]}</button>
              ))}
            </div>
            {manifest.views[view] && <AssetImage id={manifest.views[view]!} alt={`${VIEW_LABEL[view]} view`} style={{ height: 420, width: '100%', borderRadius: 12 }} />}
            <div role="tablist" aria-label="Sheets" style={{ display: 'flex', gap: 6, margin: '20px 0 12px' }}>
              <button role="tab" aria-selected={tab === 'expressions'} className={`btn ${tab === 'expressions' ? '' : 'secondary'}`} onClick={() => setTab('expressions')}>Expressions</button>
              <button role="tab" aria-selected={tab === 'mouths'} className={`btn ${tab === 'mouths' ? '' : 'secondary'}`} onClick={() => setTab('mouths')}>Mouth shapes</button>
            </div>
            <div className="grid" style={{ gridTemplateColumns: `repeat(${tab === 'expressions' ? 3 : 4}, 1fr)` }}>
              {(tab === 'expressions' ? EXPRESSIONS : VISEMES).map((name) => {
                const asset = tab === 'expressions' ? manifest.expressions[name] : manifest.visemes[name];
                return (
                  <figure key={name} className="card" style={{ margin: 0, padding: 8 }}>
                    {asset && <AssetImage id={asset} alt={name} style={{ width: '100%', aspectRatio: '1', borderRadius: 8 }} />}
                    <figcaption style={{ textAlign: 'center', marginTop: 4, fontSize: 13 }}>{tab === 'expressions' ? name : VISEME_HINT[name]}</figcaption>
                  </figure>
                );
              })}
            </div>
          </section>
          <aside className="card">
            <h2 style={{ fontSize: 16, marginTop: 0 }}>Something looks off?</h2>
            <p className="muted" style={{ fontSize: 14 }}>Re-rig to generate a new version. Earlier versions stay available, and projects keep the version they were made with.</p>
            <button className="btn secondary" onClick={buildRig} disabled={Boolean(jobId)}>Re-rig</button>
            <hr style={{ border: 0, borderTop: '1px solid var(--line)', margin: '16px 0' }} />
            {manifest.views.front && (manifest.expressions.happy ?? Object.values(manifest.expressions)[0]) && (
              <>
                <MouthSetter characterId={id} rigId={rig.id} frontAsset={manifest.views.front} portraitAsset={(manifest.expressions.happy ?? Object.values(manifest.expressions)[0])!} bodyTypeId={bodyTypeId} />
                <hr style={{ border: 0, borderTop: '1px solid var(--line)', margin: '16px 0' }} />
              </>
            )}
            <p style={{ fontSize: 14 }}>Approving locks this look so the character stays the same in every scene and episode.</p>
            <button className="btn" onClick={approve} disabled={Boolean(rig.approved_at)}>{rig.approved_at ? 'Approved' : 'Approve and add to Cast'}</button>
          </aside>
        </div>
      )}
    </main>
  );
}
