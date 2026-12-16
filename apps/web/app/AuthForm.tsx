'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { api, ApiError } from '@/lib/api';

export function AuthForm({ mode }: { mode: 'login' | 'signup' }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    try {
      await api(`/auth/${mode}`, {
        method: 'POST',
        json: Object.fromEntries(form.entries()),
      });
      router.push('/home');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Something went wrong. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="wrap" style={{ maxWidth: 420 }}>
      <h1 style={{ fontSize: 32 }}>{mode === 'signup' ? 'Start your free trial' : 'Welcome back'}</h1>
      <form onSubmit={onSubmit} className="card">
        {mode === 'signup' && (
          <>
            <label htmlFor="display_name">Your name</label>
            <input id="display_name" name="display_name" required maxLength={80} autoComplete="name" />
          </>
        )}
        <label htmlFor="email">Email</label>
        <input id="email" name="email" type="email" required autoComplete="email" />
        <label htmlFor="password">Password</label>
        <input id="password" name="password" type="password" required minLength={mode === 'signup' ? 10 : 1}
          autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} />
        {error && <p className="error" role="alert">{error}</p>}
        <p style={{ marginTop: 20 }}>
          <button className="btn" disabled={busy} type="submit">{mode === 'signup' ? 'Create account' : 'Sign in'}</button>
        </p>
      </form>
      <p className="muted">
        {mode === 'signup' ? <>Already have an account? <Link href="/login">Sign in</Link></> : <>New here? <Link href="/signup">Start a free trial</Link></>}
      </p>
    </main>
  );
}
