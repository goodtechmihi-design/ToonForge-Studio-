import Link from 'next/link';
import { API_URL } from '@/lib/api';

interface Plan {
  id: string; name: string; price_month_cents: number; price_year_cents: number | null;
  max_resolution: number; max_characters: number | null; export_minutes_month: number | null;
  watermark: boolean; sound_tier: string; features: Record<string, boolean | number>;
}

const res = (h: number) => (h >= 2160 ? '4K' : `${h}p`);

export default async function Pricing() {
  let plans: Plan[] = [];
  try {
    const r = await fetch(`${API_URL}/v1/plans`, { next: { revalidate: 300 } });
    plans = (await r.json()).items;
  } catch {
    // API down: show the page without plans rather than crashing.
  }
  return (
    <main className="wrap">
      <h1>Pricing</h1>
      <p className="muted">Annual billing gives you 2 months free. You own 100% of the characters and videos you make.</p>
      <div className="grid" style={{ marginTop: 24 }}>
        {plans.map((p) => (
          <section key={p.id} className="card" aria-labelledby={`plan-${p.id}`}>
            <h2 id={`plan-${p.id}`} style={{ marginTop: 0 }}>{p.name}</h2>
            <p style={{ fontSize: 28, fontWeight: 800, margin: '8px 0' }}>
              {p.price_month_cents === 0 ? 'Free for 7 days' : `$${(p.price_month_cents / 100).toFixed(2)}/mo`}
            </p>
            <ul className="muted" style={{ paddingLeft: 18, lineHeight: 1.7 }}>
              <li>Up to {res(p.max_resolution)}</li>
              <li>{p.max_characters === null ? 'Unlimited characters' : `${p.max_characters} characters`}</li>
              <li>{p.export_minutes_month} export minutes / month</li>
              <li>{p.watermark ? 'Watermark' : 'No watermark'}</li>
              <li>{p.sound_tier === 'full' ? 'Full SFX and music library' : p.sound_tier === 'core' ? 'Core SFX library' : 'Limited SFX'}</li>
              {p.features.ai_voices ? <li>Licensed AI voices</li> : null}
            </ul>
            {p.id !== 'trial' && <Link className="btn secondary" href={`/settings/billing?plan=${p.id}`}>Choose {p.name}</Link>}
          </section>
        ))}
        <section className="card" aria-labelledby="plan-studio">
          <h2 id="plan-studio" style={{ marginTop: 0 }}>Studio</h2>
          <p className="muted">Teams of up to 5, series management, priority rendering. Coming soon.</p>
        </section>
      </div>
      <p style={{ marginTop: 32 }}><Link className="btn" href="/signup">Start your free trial</Link></p>
    </main>
  );
}
