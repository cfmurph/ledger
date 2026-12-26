import { Fragment, useEffect, useRef, useState, type FormEvent } from 'react';
import { api, type Account, type AccountType, type TrialRow } from './api';
import { fmt, naturalBalance, sum } from './money';
import { Empty, Menu, PageHeader, toast } from './ui';

const types: AccountType[] = ['asset', 'liability', 'equity', 'income', 'expense'];
const plural: Record<AccountType, string> = {
  asset: 'Assets',
  liability: 'Liabilities',
  equity: 'Equity',
  income: 'Income',
  expense: 'Expenses',
};

export function Accounts() {
  const [accounts, setAccounts] = useState<Account[]>();
  const [balances, setBalances] = useState<Record<string, string>>({});
  const [search, setSearch] = useState('');
  const [type, setType] = useState('');
  const [error, setError] = useState('');
  const [formError, setFormError] = useState('');
  const panel = useRef<HTMLDialogElement>(null);

  const load = () => {
    api<Account[]>('/accounts').then(setAccounts, (e: Error) => setError(e.message));
    api<TrialRow[]>('/reports/trial-balance').then(
      (rows) => setBalances(Object.fromEntries(rows.map((r) => [r.account_id, naturalBalance(r.type, r.debit, r.credit)]))),
      (e: Error) => setError(e.message),
    );
  };
  useEffect(load, []);

  async function add(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    try {
      const a = await api<Account>('/accounts', Object.fromEntries(new FormData(form)));
      form.reset();
      setFormError('');
      panel.current?.close();
      toast(`Account ${a.code} · ${a.name} added.`);
      load();
    } catch (err) {
      setFormError((err as Error).message);
    }
  }

  const q = search.toLowerCase();
  const shown = (accounts ?? []).filter(
    (a) => (!type || a.type === type) && (!q || `${a.code} ${a.name}`.toLowerCase().includes(q)),
  );
  const open = () => (setFormError(''), panel.current?.showModal());

  return (
    <>
      <PageHeader title="Chart of accounts">
        <a className="button" href="#/import">
          Import
        </a>
        <a className="button" href="#/costs">
          Suggestions
        </a>
        <button className="button primary" onClick={open}>
          New account
        </button>
      </PageHeader>
      {error && <p role="alert">{error}</p>}

      <section className="card flush">
        <div className="card-toolbar">
          <input type="search" aria-label="Search accounts" placeholder="Search by name or number" value={search} onChange={(e) => setSearch(e.target.value)} />
          <select aria-label="Filter by type" value={type} onChange={(e) => setType(e.target.value)}>
            <option value="">All types</option>
            {types.map((t) => (
              <option key={t} value={t}>
                {plural[t]}
              </option>
            ))}
          </select>
        </div>

        {accounts && !shown.length ? (
          <Empty title={accounts.length ? 'No accounts match' : 'No accounts yet'}>
            {!accounts.length && (
              <div className="row">
                <a className="button primary" href="#/import">
                  Import chart of accounts
                </a>
                <button className="button" onClick={open}>
                  Add an account
                </button>
              </div>
            )}
          </Empty>
        ) : (
          <table className="list-table">
            <thead>
              <tr>
                <th className="c-code">Number</th>
                <th>Name</th>
                <th className="num">Balance</th>
                <th className="c-del" />
              </tr>
            </thead>
            {types.map((t) => {
              const group = shown.filter((a) => a.type === t);
              if (!group.length) return null;
              return (
                <Fragment key={t}>
                  <tbody>
                    <tr className="group-head">
                      <th colSpan={2}>{plural[t]}</th>
                      <th className="num">{fmt(sum(group.map((a) => balances[a.id] ?? '0')))}</th>
                      <th />
                    </tr>
                    {group.map((a) => (
                      <tr key={a.id}>
                        <td className="muted">{a.code}</td>
                        <td>
                          <a href={`#/journal?account=${a.id}`}>{a.name}</a>
                        </td>
                        <td className="num">{fmt(balances[a.id] ?? '0')}</td>
                        <td>
                          <Menu label={`Actions for ${a.name}`}>
                            <a href={`#/journal?account=${a.id}`}>View register</a>
                          </Menu>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </Fragment>
              );
            })}
          </table>
        )}
      </section>

      {/* Native modal dialog: focus trap and Esc-to-close for free. */}
      <dialog ref={panel} className="side-panel" aria-labelledby="new-account-title">
        <form onSubmit={add}>
          <h2 id="new-account-title">New account</h2>
          <label className="field">
            Account type
            <select name="type">
              {types.map((t) => (
                <option key={t} value={t}>
                  {plural[t]}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            Name
            <input name="name" required />
          </label>
          <label className="field">
            Number
            <input name="code" required />
          </label>
          {formError && <p role="alert">{formError}</p>}
          <div className="panel-footer">
            <button type="button" className="button" onClick={() => panel.current?.close()}>
              Cancel
            </button>
            <button className="button primary">Save</button>
          </div>
        </form>
      </dialog>
    </>
  );
}
