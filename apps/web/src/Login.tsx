import { useState, type FormEvent } from 'react';
import { api } from './api';
import { ShopTypeSelect } from './ShopTypeSelect';
import { Icon } from './ui';

type Mode = 'login' | 'signup' | 'forgot' | 'reset';
const titles: Record<Mode, string> = { login: 'Sign in', signup: 'Set up your shop', forgot: 'Reset your password', reset: 'Choose a new password' };

/** Sign in (with a code if two-step sign-in is on), create a shop, or reset a forgotten password. */
export function Login({ onDone }: { onDone: () => void }) {
  const resetToken = /^#\/reset\/([\w-]+)/.exec(location.hash)?.[1]; // from the emailed link
  const [mode, setMode] = useState<Mode>(resetToken ? 'reset' : 'login');
  const [twoStep, setTwoStep] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const go = (m: Mode) => (setMode(m), setError(''), setNote(''), setTwoStep(false));

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    setBusy(true);
    setError('');
    try {
      if (mode === 'forgot') {
        await api('/password/forgot', { email: f.email });
        setNote("If that email has a sign-in, we've sent it a link to set a new password. It works for one hour.");
      } else if (mode === 'reset') {
        await api('/password/reset', { token: resetToken, password: f.password });
        history.replaceState(null, '', location.pathname); // the link is spent
        go('login');
        setNote('Password changed. Sign in with your new password.');
      } else {
        await api(mode === 'login' ? '/login' : '/signup', { ...f, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
        onDone();
      }
    } catch (err) {
      if ((err as { data?: { twoStep?: boolean } }).data?.twoStep) setTwoStep(true);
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
        <h1>{titles[mode]}</h1>
        {note && <p className="muted">{note}</p>}
        {mode === 'signup' && (
          <label className="field">
            Shop name
            <input name="shop" required autoComplete="organization" />
          </label>
        )}
        {mode === 'signup' && (
          <label className="field">
            Kind of shop
            <ShopTypeSelect />
          </label>
        )}
        {mode !== 'reset' && (
          <label className="field">
            Email
            <input name="email" type="email" required autoComplete="email" />
          </label>
        )}
        {mode !== 'forgot' && (
          <label className="field">
            {mode === 'reset' ? 'New password' : 'Password'}
            <input name="password" type="password" required minLength={mode === 'login' ? undefined : 8} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} />
          </label>
        )}
        {mode === 'login' && twoStep && (
          <label className="field">
            Code from your authenticator app, or a backup code
            <input name="code" required maxLength={20} autoComplete="one-time-code" autoFocus />
          </label>
        )}
        {error && <p role="alert">{error}</p>}
        <button className="button primary" disabled={busy}>
          {{ login: 'Sign in', signup: 'Create shop', forgot: 'Email me a link', reset: 'Save password' }[mode]}
        </button>
        {mode === 'login' && (
          <button type="button" className="link" onClick={() => go('forgot')}>
            Forgot your password?
          </button>
        )}
        <button type="button" className="link" onClick={() => go(mode === 'login' ? 'signup' : 'login')}>
          {mode === 'login' ? 'New here? Set up a shop' : 'Back to sign in'}
        </button>
      </form>
    </div>
  );
}
