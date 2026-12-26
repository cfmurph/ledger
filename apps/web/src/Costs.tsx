import { useEffect, useState } from 'react';
import { api, type Account, type Suggested } from './api';
import { PageHeader, toast } from './ui';

/** "What does your shop pay for?": adds common accounts, already on their tax lines. Part of setting up; reachable later from Chart of accounts. */
export function Costs() {
  const [list, setList] = useState<Suggested[]>();
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    api<Suggested[]>('/accounts/suggested').then(
      (l) => (setList(l), setPicked(new Set(l.filter((s) => s.usual && !s.account_id).map((s) => s.key)))),
      (e: Error) => setError(e.message),
    );
  }, []);

  const toggle = (key: string) => {
    const next = new Set(picked);
    if (!next.delete(key)) next.add(key);
    setPicked(next);
  };
  async function save() {
    setBusy(true);
    try {
      await api('/accounts/suggested', { keys: [...picked] });
      toast(`${picked.size} ${picked.size === 1 ? 'account' : 'accounts'} added.`);
      location.hash = '#/';
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }
  const boxes = (items: Suggested[]) => (
    <div className="choices-grid">
      {items.map((s) => (
        <label key={s.key} className="choice">
          <input type="checkbox" checked={!!s.account_id || picked.has(s.key)} disabled={!!s.account_id} onChange={() => toggle(s.key)} />
          <span>
            <strong>{s.name}</strong>
            <br />
            <span className="muted">{s.account_id ? 'You already have this' : s.hint}</span>
          </span>
        </label>
      ))}
    </div>
  );

  return (
    <>
      <PageHeader title="What does your shop pay for?" />
      {error && <p role="alert">{error}</p>}
      <p className="muted lead">
        Untick what you don't have. Each one goes on the right line at tax time. Sales, GST, tips, pay and shop rent are set up already. Bringing books from somewhere else? <a href="#/import">Import your accounts</a> first.
      </p>
      {list && (
        <>
          <section className="card">
            <h2>Everyday costs</h2>
            {boxes(list.filter((s) => !s.ask))}
          </section>
          <section className="card">
            <h2>Ask your accountant about these</h2>
            <p className="muted">They have their own tax rules. Most are used in journal entries and when importing bank files.</p>
            {boxes(list.filter((s) => s.ask))}
          </section>
          <div className="sticky-footer">
            <button className="button primary" onClick={save} disabled={busy || !picked.size}>
              {picked.size ? `Add ${picked.size}` : 'Nothing to add'}
            </button>
            <a className="button" href="#/">
              Skip for now
            </a>
          </div>
        </>
      )}
    </>
  );
}

/** Picks what a cost is for: the shop's expense accounts, then common ones it hasn't added yet. Give the choice to `costAccount`. */
export function CostSelect() {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [more, setMore] = useState<Suggested[]>([]);
  useEffect(() => {
    api<Account[]>('/accounts').then((a) => setAccounts(a.filter((x) => x.type === 'expense').sort((x, y) => x.name.localeCompare(y.name))), () => {});
    api<Suggested[]>('/accounts/suggested').then((l) => setMore(l.filter((s) => s.type === 'expense' && !s.account_id)), () => {});
  }, []);
  return (
    <select name="account" required defaultValue="">
      <option value="" disabled>
        Choose one
      </option>
      <optgroup label="Your accounts">
        {accounts.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
          </option>
        ))}
      </optgroup>
      {more.length > 0 && (
        <optgroup label="Add a common one">
          {more.map((s) => (
            <option key={s.key} value={`add:${s.key}`}>
              {s.name}
            </option>
          ))}
        </optgroup>
      )}
    </select>
  );
}

/** The chosen account's id, adding it first if it was one of the common ones. */
export async function costAccount(value: string) {
  if (!value.startsWith('add:')) return value;
  const key = value.slice(4);
  return (await api<Record<string, string>>('/accounts/suggested', { keys: [key] }))[key];
}
