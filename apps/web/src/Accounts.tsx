import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, type Account, type AccountType, type TrialRow } from './api';
import { fmt, naturalBalance } from './money';

const types: AccountType[] = ['asset', 'liability', 'equity', 'income', 'expense'];

export function Accounts({ tenant }: { tenant: string }) {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [balances, setBalances] = useState<Record<string, string>>({});
  const [search, setSearch] = useState('');
  const [type, setType] = useState('');
  const [error, setError] = useState('');
  const panel = useRef<HTMLDialogElement>(null);

  const load = () => {
    api<Account[]>(tenant, '/accounts').then(setAccounts, (e: Error) => setError(e.message));
    api<TrialRow[]>(tenant, '/reports/trial-balance').then(
      (rows) => setBalances(Object.fromEntries(rows.map((r) => [r.account_id, naturalBalance(r.type, r.debit, r.credit)]))),
      (e: Error) => setError(e.message),
    );
  };
  useEffect(load, []);

  async function add(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    try {
      await api(tenant, '/accounts', Object.fromEntries(new FormData(form)));
      form.reset();
      setError('');
      panel.current?.close();
      load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const q = search.toLowerCase();
  const shown = accounts.filter(
    (a) => (!type || a.type === type) && (!q || `${a.code} ${a.name}`.toLowerCase().includes(q)),
  );

  return (
    <section className="card">
      <div className="toolbar">
        <input type="search" aria-label="Search accounts" placeholder="Search by name or code" value={search} onChange={(e) => setSearch(e.target.value)} />
        <select aria-label="Filter by type" value={type} onChange={(e) => setType(e.target.value)}>
          <option value="">All types</option>
          {types.map((t) => (
            <option key={t}>{t}</option>
          ))}
        </select>
        <span className="spacer" />
        <button className="primary" onClick={() => panel.current?.showModal()}>
          New
        </button>
      </div>
      {error && !panel.current?.open && <p role="alert">{error}</p>}

      <table>
        <thead>
          <tr>
            <th>Code</th>
            <th>Name</th>
            <th>Type</th>
            <th className="num">Balance</th>
            <th>Action</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((a) => (
            <tr key={a.id}>
              <td>{a.code}</td>
              <td>{a.name}</td>
              <td className="cap">{a.type}</td>
              <td className="num">{fmt(balances[a.id] ?? '0')}</td>
              <td>
                <a href={`#/journal?account=${a.id}`}>View register</a>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!shown.length && <p className="muted">{accounts.length ? 'No accounts match.' : 'No accounts yet. Click New to add one.'}</p>}

      {/* Native modal dialog: focus trap and Esc-to-close for free. */}
      <dialog ref={panel} className="side-panel" aria-labelledby="new-account-title">
        <form onSubmit={add}>
          <h2 id="new-account-title">New account</h2>
          <label>
            Account type
            <select name="type">
              {types.map((t) => (
                <option key={t}>{t}</option>
              ))}
            </select>
          </label>
          <label>
            Name
            <input name="name" required />
          </label>
          <label>
            Number
            <input name="code" required />
          </label>
          {error && <p role="alert">{error}</p>}
          <div className="row">
            <button type="button" onClick={() => panel.current?.close()}>
              Cancel
            </button>
            <button className="primary">Save</button>
          </div>
        </form>
      </dialog>
    </section>
  );
}
