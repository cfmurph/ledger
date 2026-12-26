import { useEffect, useState } from 'react';
import { api, type Me } from './api';
import { fmtDate, period, today } from './dates';
import { downloadCsv } from './Tax';
import { toast } from './ui';

type Status = { on: false } | { on: true; connection: { active: boolean; error: string | null; last_sent_at: string | null; start_date: string } | null };
type Row = { id: string; code: string; name: string; qbo_id: string | null; options: { id: string; name: string }[] };
const results: Record<string, string> = {
  connected: '',
  cancelled: 'QuickBooks was not connected.',
  expired: 'That took too long, or was started somewhere else. Try connecting again.',
  failed: "QuickBooks didn't finish connecting. Try again.",
};
const plural = (n: number) => (n ? `Sent ${n} ${n === 1 ? 'day' : 'days'} to QuickBooks.` : 'QuickBooks is up to date.');

/** Sends the books to QuickBooks Online: by itself each day once connected, or as a file. */
export function QuickBooks({ me, result }: { me: Me; result?: string }) {
  const [s, setS] = useState<Status>();
  const [accounts, setAccounts] = useState<Row[]>();
  const [from, setFrom] = useState(period('this-month').from);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState((result && results[result]) ?? '');
  const load = () => api<Status>('/quickbooks').then(setS, (e: Error) => setError(e.message));
  useEffect(() => void load(), []);
  const c = s?.on ? s.connection : null;
  const owner = me.role === 'owner';

  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
      void load();
    }
  }
  const connect = () => act(async () => void (location.href = (await api<{ url: string }>('/quickbooks/connect', { start_date: c?.start_date ?? from })).url));
  const review = () => act(async () => setAccounts(await api<Row[]>('/quickbooks/accounts')));
  const start = () =>
    act(async () => {
      const { sent } = await api<{ sent: number }>('/quickbooks/start', { accounts: Object.fromEntries(accounts!.map((a) => [a.id, a.qbo_id])) });
      setAccounts(undefined);
      toast(plural(sent));
    });
  const send = () => act(async () => toast(plural((await api<{ sent: number }>('/quickbooks/send', {})).sent)));
  const disconnect = () => confirm('Stop sending to QuickBooks? What was already sent stays there.') && act(() => api('/quickbooks/disconnect', {}));

  return (
    <section className="card">
      <h2>QuickBooks</h2>
      {error && <p role="alert">{error}</p>}
      {c?.error && !error && <p role="alert">Sending stopped. {c.error}</p>}

      {s?.on &&
        (!c ? (
          <>
            <p className="muted">Connect QuickBooks Online and Ledger sends one summary for each finished day: sales, GST, tips, fees, pay and bills. Nothing in QuickBooks changes your Ledger books.</p>
            {owner ? (
              <div className="row">
                <label className="field">
                  First day to send
                  <input type="date" value={from} max={today()} onChange={(e) => setFrom(e.target.value)} />
                </label>
                <button className="button primary" onClick={connect} disabled={busy || !from}>
                  Connect QuickBooks
                </button>
              </div>
            ) : (
              <p className="muted">Only the shop owner can connect it.</p>
            )}
          </>
        ) : accounts ? (
          <>
            <p>Choose where each Ledger account goes in QuickBooks. Ask your accountant if you're not sure: changing this later doesn't move what was already sent.</p>
            <table className="list-table">
              <thead>
                <tr>
                  <th>In Ledger</th>
                  <th>In QuickBooks</th>
                </tr>
              </thead>
              <tbody>
                {accounts.map((a) => (
                  <tr key={a.id}>
                    <td>
                      {a.code} {a.name}
                    </td>
                    <td>
                      <select
                        aria-label={`QuickBooks account for ${a.name}`}
                        value={a.qbo_id ?? ''}
                        onChange={(e) => setAccounts(accounts.map((x) => (x.id === a.id ? { ...x, qbo_id: e.target.value || null } : x)))}
                      >
                        <option value="">Add a new account when needed</option>
                        {a.options.map((o) => (
                          <option key={o.id} value={o.id}>
                            {o.name}
                          </option>
                        ))}
                      </select>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="row">
              <button className="button primary" onClick={start} disabled={busy}>
                {busy ? 'Sending…' : c.active ? 'Save' : 'Save and start sending'}
              </button>
              <button className="button" onClick={() => setAccounts(undefined)}>
                Cancel
              </button>
            </div>
          </>
        ) : (
          <>
            <p>
              {c.active
                ? `Connected. Ledger sends each day once it's over, starting from ${fmtDate(c.start_date)}.${c.last_sent_at ? ` Last checked ${new Date(c.last_sent_at).toLocaleString()}.` : ''}`
                : 'Connected. One step left: check where your accounts go. Nothing is sent until you do.'}
            </p>
            <div className="row">
              <button className={`button${c.active ? '' : ' primary'}`} onClick={review} disabled={busy}>
                {c.active ? 'Accounts' : 'Check accounts'}
              </button>
              {c.active && (
                <button className="button" onClick={send} disabled={busy}>
                  Send now
                </button>
              )}
              {owner && c.error && (
                <button className="button" onClick={connect} disabled={busy}>
                  Connect again
                </button>
              )}
              {owner && (
                <button className="button" onClick={disconnect} disabled={busy}>
                  Disconnect
                </button>
              )}
            </div>
          </>
        ))}
      {c ? null : <FileExport />}
    </section>
  );
}

/** The same books as files, for QuickBooks Online's own import. Hidden while connected, so days don't go in twice. */
function FileExport() {
  const [{ from, to }, setRange] = useState(period('last-month'));
  const [note, setNote] = useState('');
  async function download() {
    try {
      const { header, files } = await api<{ header: string[]; files: string[][][] }>(`/export/quickbooks?from=${from}&to=${to}`);
      files.forEach((rows, i) => downloadCsv(`quickbooks-${from}-to-${to}${files.length > 1 ? `-${i + 1}` : ''}.csv`, [header, ...rows]));
      setNote(files.length ? `Downloaded ${files.length === 1 ? 'one file' : `${files.length} files; import them one at a time`}.` : 'Nothing was posted in those dates.');
    } catch (err) {
      setNote((err as Error).message);
    }
  }
  return (
    <details>
      <summary>Download a file for your accountant instead</summary>
      <p className="muted">
        In QuickBooks Online: Settings, Import data, Journal entries. First, your accountant adds accounts there with the same names as in Ledger. Import each period once; doing it twice counts it twice.
      </p>
      <div className="row">
        <label className="field">
          From
          <input type="date" value={from} onChange={(e) => setRange({ from: e.target.value, to })} />
        </label>
        <label className="field">
          To
          <input type="date" value={to} onChange={(e) => setRange({ from, to: e.target.value })} />
        </label>
        <button className="button" onClick={download} disabled={!from || !to || from > to}>
          Download
        </button>
      </div>
      {note && <p role="status">{note}</p>}
    </details>
  );
}
