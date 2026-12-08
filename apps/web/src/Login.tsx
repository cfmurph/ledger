import { useState, type FormEvent } from 'react';
import { api } from './api';
import { Icon } from './ui';

/** Sign in, or create a shop (its owner login and chart of accounts). */
export function Login({ onDone }: { onDone: () => void }) {
  const [mode, setMode] = useState<'login' | 'signup'>('login');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const body = { ...Object.fromEntries(new FormData(e.currentTarget)), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone };
    setBusy(true);
    try {
      await api(mode === 'login' ? '/login' : '/signup', body);
      onDone();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth">
      <form className="card auth-card" onSubmit={submit}>
        <span className="brand">
          <Icon.Logo /> Ledger
        </span>
        <h1>{mode === 'login' ? 'Sign in' : 'Set up your shop'}</h1>
        {mode === 'signup' && (
          <label className="field">
            Shop name
            <input name="shop" required autoComplete="organization" />
          </label>
        )}
        <label className="field">
          Email
          <input name="email" type="email" required autoComplete="email" />
        </label>
        <label className="field">
          Password
          <input name="password" type="password" required minLength={mode === 'signup' ? 8 : undefined} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} />
        </label>
        {error && <p role="alert">{error}</p>}
        <button className="button primary" disabled={busy}>
          {mode === 'login' ? 'Sign in' : 'Create shop'}
        </button>
        <button type="button" className="link" onClick={() => (setMode(mode === 'login' ? 'signup' : 'login'), setError(''))}>
          {mode === 'login' ? 'New here? Set up a shop' : 'Already have an account? Sign in'}
        </button>
      </form>
    </div>
  );
}
