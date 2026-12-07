import { useEffect, useState, type FormEvent } from 'react';
import { api, type Account } from './api';
import { fmt, fromUnits, toUnits } from './money';

type Line = { accountId: string; debit: string; credit: string };
type Entry = {
  id: string;
  date: string;
  memo: string | null;
  status: 'draft' | 'posted';
  reverses_entry_id: string | null;
  lines: { id: string; account_id: string; amount: string }[];
};

const blank = (): Line => ({ accountId: '', debit: '', credit: '' });
const today = () => new Date().toLocaleDateString('en-CA'); // en-CA gives local YYYY-MM-DD

export function Journal({ tenant }: { tenant: string }) {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [date, setDate] = useState(today);
  const [memo, setMemo] = useState('');
  const [lines, setLines] = useState<Line[]>([blank(), blank()]);
  const [error, setError] = useState('');

  const fail = (e: unknown) => setError((e as Error).message);
  const load = () => api<Entry[]>(tenant, '/entries').then(setEntries, fail);
  useEffect(() => {
    api<Account[]>(tenant, '/accounts').then(setAccounts, fail);
    load();
  }, []);

  const sum = (k: 'debit' | 'credit') => lines.reduce((s, l) => s + (toUnits(l[k]) ?? 0n), 0n);
  const debits = sum('debit');
  const credits = sum('credit');
  const balanced = debits === credits && debits > 0n;

  const setLine = (i: number, patch: Partial<Line>) =>
    setLines(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));

  async function save(e: FormEvent<HTMLFormElement>, post: boolean) {
    e.preventDefault();
    const payload = [];
    for (const l of lines) {
      if (!l.debit && !l.credit) continue;
      const d = toUnits(l.debit || '0');
      const c = toUnits(l.credit || '0');
      if (!l.accountId || d === null || c === null || d < 0n || c < 0n || (d > 0n) === (c > 0n)) {
        return setError('Each line needs an account and either a debit or a credit (a positive amount, up to 4 decimals).');
      }
      payload.push({ accountId: l.accountId, amount: fromUnits(d - c) });
    }
    try {
      const entry = await api<Entry>(tenant, '/entries', { date, memo: memo || undefined, lines: payload });
      setLines([blank(), blank()]);
      setMemo('');
      setError('');
      if (post) await api(tenant, `/entries/${entry.id}/post`, {});
    } catch (err) {
      fail(err);
    }
    load();
  }

  const act = (path: string) => api(tenant, path, {}).then(() => setError(''), fail).then(load);
  const name = Object.fromEntries(accounts.map((a) => [a.id, `${a.code} ${a.name}`]));
  const reversed = new Set(entries.map((e) => e.reverses_entry_id));

  if (!accounts.length) return <p>Add accounts on the Accounts screen before recording entries.</p>;

  return (
    <section>
      <h2>New journal entry</h2>
      <form onSubmit={(e) => save(e, (e.nativeEvent as SubmitEvent).submitter?.id === 'post')}>
        <div className="row">
          <label>
            Date <input type="date" required value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
          <label>
            Memo <input value={memo} onChange={(e) => setMemo(e.target.value)} />
          </label>
        </div>
        <table>
          <thead>
            <tr>
              <th>Account</th>
              <th className="num">Debit</th>
              <th className="num">Credit</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {lines.map((l, i) => (
              <tr key={i}>
                <td>
                  <select aria-label={`Line ${i + 1} account`} value={l.accountId} onChange={(e) => setLine(i, { accountId: e.target.value })}>
                    <option value="">Choose…</option>
                    {accounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {name[a.id]}
                      </option>
                    ))}
                  </select>
                </td>
                <td>
                  <input aria-label={`Line ${i + 1} debit`} className="num" inputMode="decimal" value={l.debit} onChange={(e) => setLine(i, { debit: e.target.value })} />
                </td>
                <td>
                  <input aria-label={`Line ${i + 1} credit`} className="num" inputMode="decimal" value={l.credit} onChange={(e) => setLine(i, { credit: e.target.value })} />
                </td>
                <td>
                  {lines.length > 2 && (
                    <button type="button" aria-label={`Remove line ${i + 1}`} onClick={() => setLines(lines.filter((_, j) => j !== i))}>
                      ×
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td>
                <button type="button" onClick={() => setLines([...lines, blank()])}>
                  Add line
                </button>
              </td>
              <td className="num">{fmt(fromUnits(debits))}</td>
              <td className="num">{fmt(fromUnits(credits))}</td>
              <td />
            </tr>
          </tfoot>
        </table>
        <p aria-live="polite">
          {balanced ? 'Balanced.' : debits === credits ? 'Enter amounts.' : `Out of balance by ${fmt(fromUnits(debits - credits))}.`}
        </p>
        <div className="row">
          <button id="draft">Save draft</button>
          <button id="post" disabled={!balanced}>
            Save &amp; post
          </button>
        </div>
      </form>
      {error && <p role="alert">{error}</p>}

      <h2>Entries</h2>
      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>Date</th>
            <th>Memo</th>
            <th>Lines</th>
            <th>Status</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {entries.map((e) => (
            <tr key={e.id}>
              <td>{e.id}</td>
              <td>{e.date}</td>
              <td>{e.memo}</td>
              <td>
                {e.lines.map((l) => (
                  <div key={l.id}>
                    {name[l.account_id]}: {l.amount.startsWith('-') ? `Cr ${fmt(l.amount.slice(1))}` : `Dr ${fmt(l.amount)}`}
                  </div>
                ))}
              </td>
              <td>{reversed.has(e.id) ? 'reversed' : e.status}</td>
              <td>
                {e.status === 'draft' && <button onClick={() => act(`/entries/${e.id}/post`)}>Post</button>}
                {e.status === 'posted' && !reversed.has(e.id) && !e.reverses_entry_id && (
                  <button onClick={() => act(`/entries/${e.id}/reverse`)}>Reverse</button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!entries.length && <p>No entries yet.</p>}
    </section>
  );
}
