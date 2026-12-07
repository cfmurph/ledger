import { useEffect, useState, type FormEvent } from 'react';
import { api, type Account, type Entry } from './api';
import { today } from './dates';
import { fmt, fromUnits, lineAmount, sum, toUnits } from './money';

type Row = { accountId: string; debit: string; credit: string; description: string };
const blank = (): Row => ({ accountId: '', debit: '', credit: '', description: '' });
const blankRows = () => Array.from({ length: 8 }, blank);

const useAccounts = (tenant: string, fail: (e: Error) => void) => {
  const [accounts, setAccounts] = useState<Account[]>([]);
  useEffect(() => void api<Account[]>(tenant, '/accounts').then(setAccounts, fail), []);
  return accounts;
};

export function JournalForm({ tenant }: { tenant: string }) {
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const fail = (e: unknown) => setError((e as Error).message);
  const accounts = useAccounts(tenant, fail);
  const [date, setDate] = useState(today);
  const [memo, setMemo] = useState('');
  const [rows, setRows] = useState(blankRows);

  const total = (k: 'debit' | 'credit') => rows.reduce((s, r) => s + (toUnits(r[k]) ?? 0n), 0n);
  const debits = total('debit');
  const credits = total('credit');
  const balanced = debits === credits && debits > 0n;

  // Typing in the last row adds a fresh one, so there's always an empty row to use.
  const setRow = (i: number, patch: Partial<Row>) => {
    const next = rows.map((r, j) => (j === i ? { ...r, ...patch } : r));
    setRows(i === rows.length - 1 ? [...next, blank()] : next);
  };

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const close = (e.nativeEvent as SubmitEvent).submitter?.id === 'save-close';
    const lines = [];
    for (const r of rows) {
      if (!r.debit && !r.credit) continue;
      const amount = lineAmount(r.debit, r.credit);
      if (!r.accountId || !amount) {
        return setError('Each line needs an account and either a debit or a credit (a positive amount, up to 4 decimals).');
      }
      lines.push({ accountId: r.accountId, amount, description: r.description || undefined });
    }
    let entry: Entry;
    try {
      entry = await api<Entry>(tenant, '/entries', { date, memo: memo || undefined, lines });
    } catch (err) {
      return fail(err);
    }
    setRows(blankRows());
    setMemo('');
    setError('');
    if (!close) return setSaved(`Saved journal entry #${entry.id} as a draft.`);
    try {
      await api(tenant, `/entries/${entry.id}/post`, {});
      location.hash = '#/journal';
    } catch (err) {
      setError(`Saved #${entry.id} as a draft, but posting failed: ${(err as Error).message}`);
    }
  }

  if (!accounts.length) return <p className="card">Add accounts in the Chart of accounts before recording entries.</p>;

  return (
    <form className="card" onSubmit={save}>
      <div className="row">
        <label>
          Journal date
          <input type="date" required value={date} onChange={(e) => setDate(e.target.value)} />
        </label>
      </div>
      <table className="grid">
        <thead>
          <tr>
            <th>#</th>
            <th>Account</th>
            <th className="num">Debits</th>
            <th className="num">Credits</th>
            <th>Description</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              <td className="muted">{i + 1}</td>
              <td>
                <select aria-label={`Line ${i + 1} account`} value={r.accountId} onChange={(e) => setRow(i, { accountId: e.target.value })}>
                  <option value="" />
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.code} {a.name}
                    </option>
                  ))}
                </select>
              </td>
              <td>
                <input aria-label={`Line ${i + 1} debit`} className="num" inputMode="decimal" value={r.debit} onChange={(e) => setRow(i, { debit: e.target.value })} />
              </td>
              <td>
                <input aria-label={`Line ${i + 1} credit`} className="num" inputMode="decimal" value={r.credit} onChange={(e) => setRow(i, { credit: e.target.value })} />
              </td>
              <td>
                <input aria-label={`Line ${i + 1} description`} value={r.description} onChange={(e) => setRow(i, { description: e.target.value })} />
              </td>
              <td>
                {rows.length > 2 && (
                  <button type="button" className="icon" aria-label={`Delete line ${i + 1}`} onClick={() => setRows(rows.filter((_, j) => j !== i))}>
                    ×
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td />
            <td>Total</td>
            <td className="num">{fmt(fromUnits(debits))}</td>
            <td className="num">{fmt(fromUnits(credits))}</td>
            <td colSpan={2} aria-live="polite" className={balanced || debits === credits ? 'muted' : 'warn'}>
              {debits !== credits && `Out of balance by ${fmt(fromUnits(debits - credits))}`}
            </td>
          </tr>
        </tfoot>
      </table>
      <div className="row">
        <button type="button" onClick={() => setRows(blankRows())}>
          Clear all lines
        </button>
      </div>
      <label className="block">
        Memo
        <textarea rows={2} value={memo} onChange={(e) => setMemo(e.target.value)} />
      </label>
      {error && <p role="alert">{error}</p>}
      {saved && !error && <p role="status">{saved}</p>}
      <div className="form-footer">
        <a href="#/journal">Cancel</a>
        <span className="spacer" />
        <button id="save">Save</button>
        <button id="save-close" className="primary" disabled={!balanced}>
          Save and close
        </button>
      </div>
    </form>
  );
}

type SortKey = 'date' | 'no' | 'amount';
const sortValue: Record<SortKey, (e: Entry) => string | number | bigint> = {
  date: (e) => e.date,
  no: (e) => Number(e.id),
  amount: (e) => toUnits(debitTotal(e)) ?? 0n,
};
const debitTotal = (e: Entry) => sum(e.lines.filter((l) => !l.amount.startsWith('-')).map((l) => l.amount));

export function JournalList({ tenant, account }: { tenant: string; account: string | null }) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [error, setError] = useState('');
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: 'date', desc: true });
  const fail = (e: unknown) => setError((e as Error).message);
  const accounts = useAccounts(tenant, fail);
  const load = () => api<Entry[]>(tenant, '/entries').then(setEntries, fail);
  useEffect(() => void load(), []);

  const act = (path: string, body = {}) => api(tenant, path, body).then(() => setError(''), fail).then(load);
  const name = Object.fromEntries(accounts.map((a) => [a.id, `${a.code} ${a.name}`]));
  const reversed = new Set(entries.map((e) => e.reverses_entry_id));

  const shown = entries
    .filter((e) => !account || e.lines.some((l) => l.account_id === account))
    .sort((a, b) => {
      const [x, y] = [sortValue[sort.key](a), sortValue[sort.key](b)];
      return (x < y ? -1 : x > y ? 1 : 0) * (sort.desc ? -1 : 1);
    });

  const header = (key: SortKey, label: string, className?: string) => (
    <th className={className} aria-sort={sort.key === key ? (sort.desc ? 'descending' : 'ascending') : undefined}>
      <button className="sort" onClick={() => setSort({ key, desc: sort.key === key ? !sort.desc : true })}>
        {label} {sort.key === key ? (sort.desc ? '▼' : '▲') : ''}
      </button>
    </th>
  );

  return (
    <section className="card">
      <div className="toolbar">
        {account && (
          <span>
            Register: <strong>{name[account] ?? `account ${account}`}</strong> · <a href="#/journal">Show all</a>
          </span>
        )}
        <span className="spacer" />
        <a className="button primary" href="#/journal/new">
          New journal entry
        </a>
      </div>
      {error && <p role="alert">{error}</p>}
      <table>
        <thead>
          <tr>
            {header('date', 'Date')}
            {header('no', 'No.')}
            <th>Memo / lines</th>
            {header('amount', 'Amount', 'num')}
            <th>Status</th>
            <th>Action</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((e) => {
            const status = reversed.has(e.id) ? 'reversed' : e.status;
            return (
              <tr key={e.id}>
                <td>{e.date}</td>
                <td>{e.id}</td>
                <td>
                  {e.memo && <div>{e.memo}</div>}
                  {e.lines.map((l) => (
                    <div key={l.id} className="muted">
                      {name[l.account_id]}: {l.amount.startsWith('-') ? `Cr ${fmt(l.amount.slice(1))}` : `Dr ${fmt(l.amount)}`}
                      {l.description && ` · ${l.description}`}
                    </div>
                  ))}
                </td>
                <td className="num">{fmt(debitTotal(e))}</td>
                <td>
                  <span className={`pill ${status}`}>{status}</span>
                </td>
                <td>
                  {e.status === 'draft' && <button onClick={() => act(`/entries/${e.id}/post`)}>Post</button>}
                  {status === 'posted' && !e.reverses_entry_id && (
                    <button onClick={() => act(`/entries/${e.id}/reverse`, { date: today() })}>Reverse</button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {!shown.length && <p className="muted">No entries{account ? ' for this account' : ''} yet.</p>}
    </section>
  );
}
