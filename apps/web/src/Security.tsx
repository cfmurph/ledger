import { useEffect, useState, type FormEvent } from 'react';
import { api } from './api';
import { PageHeader, toast } from './ui';

/** Two-step sign-in for the signed-in user: a code from an authenticator app after the password. */
export function Security() {
  const [enabled, setEnabled] = useState<boolean>();
  const [setup, setSetup] = useState<{ secret: string; uri: string }>();
  const [error, setError] = useState('');
  useEffect(() => void api<{ enabled: boolean }>('/2fa').then((r) => setEnabled(r.enabled)), []);

  async function start() {
    try {
      setSetup(await api('/2fa/setup', {}));
      setError('');
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function confirm(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const code = String(new FormData(e.currentTarget).get('code'));
    try {
      const r = await api<{ enabled: boolean }>(enabled ? '/2fa/disable' : '/2fa/enable', { code });
      setEnabled(r.enabled);
      setSetup(undefined);
      setError('');
      toast(r.enabled ? 'Two-step sign-in is on.' : 'Two-step sign-in is off.');
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const codeField = (label: string) => (
    <form className="row" onSubmit={confirm}>
      <label className="field">
        {label}
        <input name="code" required inputMode="numeric" pattern="\d{6}" maxLength={6} autoComplete="one-time-code" />
      </label>
      <button className="button primary">{enabled ? 'Turn off' : 'Turn on'}</button>
    </form>
  );

  return (
    <>
      <PageHeader title="Two-step sign-in" />
      <section className="card">
        {error && <p role="alert">{error}</p>}
        {enabled === undefined ? null : enabled ? (
          <>
            <p>
              <strong>On.</strong> Signing in asks for a code from your authenticator app after your password.
            </p>
            {codeField('To turn it off, enter a code from the app')}
          </>
        ) : setup ? (
          <>
            <ol>
              <li>
                Open an authenticator app (Google Authenticator, 1Password, Authy…) and add an account. On this phone you can{' '}
                <a href={setup.uri}>open it in the app</a>; otherwise choose "enter a setup key" and type:
                <p>
                  <code className="secret">{setup.secret.match(/.{1,4}/g)!.join(' ')}</code>
                </p>
              </li>
              <li>Enter the 6-digit code the app shows.</li>
            </ol>
            {codeField('Code from the app')}
          </>
        ) : (
          <>
            <p>Off. Turn it on so a stolen password isn't enough to get into your shop's books.</p>
            <button className="button primary" onClick={start}>
              Set up two-step sign-in
            </button>
          </>
        )}
      </section>
    </>
  );
}
