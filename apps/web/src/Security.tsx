import { useEffect, useState, type FormEvent } from 'react';
import { api } from './api';
import { PageHeader, toast } from './ui';

type Status = { enabled: boolean; backupCodesLeft: number };

/** The signed-in user's password and two-step sign-in (a code from an authenticator app after the password). */
export function Security() {
  const [status, setStatus] = useState<Status>();
  const [setup, setSetup] = useState<{ secret: string; qr: string }>();
  const [codes, setCodes] = useState<string[]>(); // backup codes, shown once
  const [error, setError] = useState('');
  const load = () => api<Status>('/2fa').then(setStatus);
  useEffect(() => void load(), []);

  const attempt = (fn: () => Promise<unknown>) => fn().then(() => setError(''), (err: Error) => setError(err.message));
  const codeOf = (e: FormEvent<HTMLFormElement>) => (e.preventDefault(), String(new FormData(e.currentTarget).get('code')));

  const turnOn = (e: FormEvent<HTMLFormElement>) =>
    attempt(async () => {
      setCodes((await api<{ backupCodes: string[] }>('/2fa/enable', { code: codeOf(e) })).backupCodes);
      setSetup(undefined);
      await load();
    });
  const turnOff = (e: FormEvent<HTMLFormElement>) =>
    attempt(async () => {
      await api('/2fa/disable', { code: codeOf(e) });
      setCodes(undefined);
      await load();
      toast('Two-step sign-in is off.');
    });
  const newCodes = (e: FormEvent<HTMLFormElement>) =>
    attempt(async () => {
      setCodes((await api<{ backupCodes: string[] }>('/2fa/backup-codes', { code: codeOf(e) })).backupCodes);
      await load();
    });

  const codeForm = (label: string, button: string, onSubmit: (e: FormEvent<HTMLFormElement>) => void) => (
    <form className="row" onSubmit={onSubmit}>
      <label className="field">
        {label}
        <input name="code" required maxLength={20} autoComplete="one-time-code" />
      </label>
      <button className="button">{button}</button>
    </form>
  );

  return (
    <>
      <PageHeader title="Password and two-step sign-in" />
      <ChangePassword />
      <section className="card">
        <h2>Two-step sign-in</h2>
        {error && <p role="alert">{error}</p>}
        {codes && (
          <div className="backup-codes">
            <p>
              <strong>Save these backup codes</strong> somewhere safe, away from your phone. Each one signs you in once if you lose your phone. They won't be shown again.
            </p>
            <ul>
              {codes.map((c) => (
                <li key={c}>
                  <code>{c}</code>
                </li>
              ))}
            </ul>
            <button className="button" onClick={() => navigator.clipboard.writeText(codes.join('\n')).then(() => toast('Copied.'))}>
              Copy codes
            </button>{' '}
            <button className="button primary" onClick={() => setCodes(undefined)}>
              I've saved them
            </button>
          </div>
        )}
        {!status ? null : status.enabled ? (
          <>
            <p>
              <strong>On.</strong> Signing in asks for a code from your authenticator app after your password. {status.backupCodesLeft} backup codes left.
            </p>
            {codeForm('For new backup codes, enter a code from the app', 'Make new backup codes', newCodes)}
            {codeForm('To turn it off, enter a code from the app', 'Turn off', turnOff)}
          </>
        ) : setup ? (
          <>
            <ol>
              <li>
                Open an authenticator app (Google Authenticator, 1Password, Authy…) and scan this code:
                <p>
                  <img src={setup.qr} width={180} height={180} alt="QR code to add Ledger to your authenticator app" />
                </p>
                Can't scan? Choose "enter a setup key" and type <code className="secret">{setup.secret.match(/.{1,4}/g)!.join(' ')}</code>
              </li>
              <li>Enter the 6-digit code the app shows.</li>
            </ol>
            {codeForm('Code from the app', 'Turn on', turnOn)}
          </>
        ) : (
          <>
            <p>Off. Turn it on so a stolen password isn't enough to get into your shop's books.</p>
            <button className="button primary" onClick={() => attempt(async () => setSetup(await api('/2fa/setup', {})))}>
              Set up two-step sign-in
            </button>
          </>
        )}
      </section>
    </>
  );
}

function ChangePassword() {
  const [error, setError] = useState('');
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    try {
      await api('/password/change', Object.fromEntries(new FormData(form)));
      form.reset();
      setError('');
      toast('Password changed. Other devices are signed out.');
    } catch (err) {
      setError((err as Error).message);
    }
  }
  return (
    <section className="card">
      <h2>Change password</h2>
      <form className="row" onSubmit={submit}>
        <label className="field">
          Current password
          <input name="current" type="password" required autoComplete="current-password" />
        </label>
        <label className="field">
          New password
          <input name="password" type="password" required minLength={8} autoComplete="new-password" />
        </label>
        <button className="button">Change password</button>
      </form>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
