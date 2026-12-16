import Link from 'next/link';

export default function Landing() {
  return (
    <main className="wrap">
      <nav style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 64 }}>
        <strong style={{ fontSize: 20 }}>ToonForge Studio</strong>
        <div style={{ display: 'flex', gap: 12 }}>
          <Link href="/pricing" className="btn secondary">Pricing</Link>
          <Link href="/login" className="btn secondary">Sign in</Link>
        </div>
      </nav>
      <h1>Your voice. Your characters.<br />Your cartoon.</h1>
      <p className="muted" style={{ fontSize: 18, maxWidth: 560 }}>
        Design original characters, record your lines, and ToonForge animates the performance: lip-sync, expressions
        and gestures. Export for TikTok, Reels, Shorts or YouTube.
      </p>
      <p style={{ marginTop: 24 }}>
        <Link href="/signup" className="btn">Start your 7-day free trial</Link>
      </p>
      <p className="muted" style={{ marginTop: 48, fontSize: 14 }}>
        Everything you make is yours. Characters must be your own originals: ToonForge blocks lookalikes of existing
        shows and never clones a real person&apos;s voice.
      </p>
    </main>
  );
}
