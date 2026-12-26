import { Fragment, useEffect, useRef, useState, type FormEvent } from 'react';
import { api, type Account, type Entry } from './api';
import { fmtDate, today } from './dates';
import { fmt, fromUnits, lineAmount, sum, toUnits } from './money';
import { Empty, Menu, PageHeader, toast } from './ui';

type Row = { accountId: string; debit: string; credit: string; description: string };
const blank = (): Row => ({ accountId: '', debit: '', credit: '', description: '' });
const blankRows = () => Array.from({ length: 4 }, blank);

const useAccounts = (fail: (e: Error) => void) => {
  const [accounts, setAccounts] = useState<Account[]>();
  useEffect(() => void api<Account[]>('/accounts').then(setAccounts, fail), []);
  return accounts;
};

export function JournalForm() {
  const [error, setError] = useState('');
  const fail = (e: unknown) => setError((e as Error).message);
  const accounts = useAccounts(fail);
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
      entry = await api<Entry>('/entries', { date, memo: memo || undefined, lines });
    } catch (err) {
      return fail(err);
    }
    setRows(blankRows());
    setMemo('');
    setError('');
    if (!close) return toast(`Journal entry #${entry.id} saved as a draft.`);
    try {
      await api(`/entries/${entry.id}/post`, {});
      toast(`Journal entry #${entry.id} posted.`);
      location.hash = '#/journal';
    } catch (err) {
      setError(`Saved #${entry.id} as a draft, but posting failed: ${(err as Error).message}`);
    }
  }

  if (accounts && !accounts.length) {
    return (
      <>
        <PageHeader title="Journal entry" />
        <Empty title="No accounts yet">
          <a className="button primary" href="#/accounts">
            Add accounts first
          </a>
        </Empty>
      </>
    );
  }

  return (
    <form onSubmit={save}>
      <PageHeader title="Journal entry" />
      <section className="card">
        <label className="field">
          Journal date
          <input type="date" required value={date} onChange={(e) => setDate(e.target.value)} />
        </label>
        <table className="entry-grid">
          <colgroup>
            <col className="c-no" />
            <col className="c-account" />
            <col className="c-amount" />
            <col className="c-amount" />
            <col />
            <col className="c-del" />
          </colgroup>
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
                <td className="muted none">{i + 1}</td>
                <td className="wide">
                  <select aria-label={`Line ${i + 1} account`} value={r.accountId} onChange={(e) => setRow(i, { accountId: e.target.value })}>
                    <option value="">Select account</option>
                    {accounts?.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.code} · {a.name}
                      </option>
                    ))}
                  </select>
                </td>
                <td>
                  <input aria-label={`Line ${i + 1} debit`} placeholder="Debit" className="num" inputMode="decimal" value={r.debit} onChange={(e) => setRow(i, { debit: e.target.value })} />
                </td>
                <td>
                  <input aria-label={`Line ${i + 1} credit`} placeholder="Credit" className="num" inputMode="decimal" value={r.credit} onChange={(e) => setRow(i, { credit: e.target.value })} />
                </td>
                <td className="wide">
                  <input placeholder="Description (optional)" aria-label={`Line ${i + 1} description`} value={r.description} onChange={(e) => setRow(i, { description: e.target.value })} />
                </td>
                <td>
                  {rows.length > 2 && (
                    <button type="button" className="row-delete" aria-label={`Delete line ${i + 1}`} onClick={() => setRows(rows.filter((_, j) => j !== i))}>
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
              <td className="muted">Total</td>
              <td className="num">{fmt(fromUnits(debits))}</td>
              <td className="num">{fmt(fromUnits(credits))}</td>
              <td colSpan={2} />
            </tr>
          </tfoot>
        </table>
        <label className="field wide">
          Memo
          <textarea rows={2} value={memo} onChange={(e) => setMemo(e.target.value)} />
        </label>
        {error && <p role="alert">{error}</p>}
      </section>

      <div className="sticky-footer">
        <a href="#/journal">Cancel</a>
        <span className="spacer" />
        <span aria-live="polite" className={`chip ${balanced ? 'ok' : debits === credits ? '' : 'warn'}`}>
          {balanced ? 'Balanced' : debits === credits ? 'Enter amounts' : `Out of balance by ${fmt(fromUnits(debits - credits))}`}
        </span>
        <button id="save" className="button">
          Save draft
        </button>
        <button id="save-close" className="button primary" disabled={!balanced}>
          Save and post
        </button>
      </div>
    </form>
  );
}

type Tab = 'all' | 'draft' | 'posted';
type SortKey = 'date' | 'no' | 'amount';
const debitTotal = (e: Entry) => sum(e.lines.filter((l) => !l.amount.startsWith('-')).map((l) => l.amount));
const sortValue: Record<SortKey, (e: Entry) => string | number | bigint> = {
  date: (e) => e.date,
  no: (e) => Number(e.id),
  amount: (e) => toUnits(debitTotal(e)) ?? 0n,
};

export function JournalList({ account, q }: { account: string | null; q: string }) {
  const [entries, setEntries] = useState<Entry[]>();
  const [error, setError] = useState('');
  const [tab, setTab] = useState<Tab>('all');
  const [open, setOpen] = useState<string>();
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: 'date', desc: true });
  const fail = (e: unknown) => setError((e as Error).message);
  const accounts = useAccounts(fail) ?? [];
  const [more, setMore] = useState(false);
  const latest = useRef(0); // a slow answer to an older search is dropped
  const load = (offset = 0) => {
    const n = ++latest.current;
    const params = new URLSearchParams({ ...(account && { account }), ...(q.trim() && { q }), ...(tab !== 'all' && { status: tab }), offset: String(offset) });
    return api<Entry[]>(`/entries?${params}`).then((page) => {
      if (n !== latest.current) return;
      setEntries((old) => (offset ? [...(old ?? []), ...page] : page));
      setMore(page.length === 100);
    }, fail);
  };
  useEffect(() => void load(), [account, q, tab]);

  const act = (path: string, done: string, body = {}) =>
    api(path, body)
      .then(() => (setError(''), toast(done)), fail)
      .then(() => load());
  const name = Object.fromEntries(accounts.map((a) => [a.id, a.name]));
  const statusOf = (e: Entry) => (e.reversed ? 'reversed' : e.status);

  const shown = [...(entries ?? [])]
    .sort((a, b) => {
      const [x, y] = [sortValue[sort.key](a), sortValue[sort.key](b)];
      return (x < y ? -1 : x > y ? 1 : 0) * (sort.desc ? -1 : 1);
    });

  const header = (key: SortKey, label: string, className?: string) => (
    <th className={className} aria-sort={sort.key === key ? (sort.desc ? 'descending' : 'ascending') : undefined}>
      <button className="sort" onClick={() => setSort({ key, desc: sort.key === key ? !sort.desc : true })}>
        {label} {sort.key === key ? (sort.desc ? '↓' : '↑') : ''}
      </button>
    </th>
  );

  const summary = (e: Entry) =>
    e.lines.length > 2 ? `Split (${e.lines.length} lines)` : e.lines.map((l) => name[l.account_id] ?? '…').join(' / ');

  return (
    <>
      <PageHeader title={account ? `Register: ${name[account] ?? '…'}` : 'Journal'}>
        <a className="button primary" href="#/journal/new">
          New journal entry
        </a>
      </PageHeader>
      {error && <p role="alert">{error}</p>}

      <section className="card flush">
        <div className="card-toolbar">
          <div className="tabs" role="tablist" aria-label="Filter by status">
            {(['all', 'draft', 'posted'] as Tab[]).map((t) => (
              <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)}>
                {{ all: 'All', draft: 'Drafts', posted: 'Posted' }[t]}
              </button>
            ))}
          </div>
          {(account || q) && (
            <span className="filter-chip">
              {q ? `Matching “${q}”` : 'One account'} <a href="#/journal">Clear</a>
            </span>
          )}
        </div>

        {entries && !shown.length ? (
          <Empty title={account || q || tab !== 'all' ? 'No matching entries' : 'No journal entries yet'}>
            {!account && !q && tab === 'all' && (
              <a className="button primary" href="#/journal/new">
                Record your first entry
              </a>
            )}
          </Empty>
        ) : (
          <table className="list-table stack journal">
            <thead>
              <tr>
                {header('date', 'Date')}
                {header('no', 'No.')}
                <th>Memo</th>
                <th>Accounts</th>
                {header('amount', 'Amount', 'num')}
                <th>Status</th>
                <th className="c-del" />
              </tr>
            </thead>
            <tbody>
              {shown.map((e) => {
                const status = statusOf(e);
                const isOpen = open === e.id;
                return (
                  <Fragment key={e.id}>
                    <tr className={`clickable${isOpen ? ' open' : ''}`} onClick={() => setOpen(isOpen ? undefined : e.id)}>
                      <td className="date">{fmtDate(e.date)}</td>
                      <td className="muted none">{e.id}</td>
                      <td className="main">
                        <button className="link" aria-expanded={isOpen} onClick={(ev) => (ev.stopPropagation(), setOpen(isOpen ? undefined : e.id))}>
                          {e.memo || 'Journal entry'}
                        </button>
                      </td>
                      <td className="muted ellipsis none">{summary(e)}</td>
                      <td className="num">{fmt(debitTotal(e))}</td>
                      <td className="status">
                        <span className={`pill ${status}`}>{status}</span>
                      </td>
                      <td className="act" onClick={(ev) => ev.stopPropagation()}>
                        {(e.status === 'draft' || (status === 'posted' && !e.reverses_entry_id)) && (
                          <Menu label={`Actions for entry ${e.id}`}>
                            {e.status === 'draft' && <button onClick={() => act(`/entries/${e.id}/post`, `Entry #${e.id} posted.`)}>Post</button>}
                            {status === 'posted' && !e.reverses_entry_id && (
                              <button onClick={() => act(`/entries/${e.id}/reverse`, `Entry #${e.id} reversed.`, { date: today() })}>Reverse</button>
                            )}
                          </Menu>
                        )}
                      </td>
                    </tr>
                    {isOpen && (
                      <tr className="detail">
                        <td />
                        <td colSpan={6}>
                          <table className="lines">
                            <tbody>
                              {e.lines.map((l) => (
                                <tr key={l.id}>
                                  <td>{name[l.account_id]}</td>
                                  <td className="muted">{l.description}</td>
                                  <td className="num">{l.amount.startsWith('-') ? '' : fmt(l.amount)}</td>
                                  <td className="num">{l.amount.startsWith('-') ? fmt(l.amount.slice(1)) : ''}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        )}
        {more && (
          <button className="button" onClick={() => load(entries!.length)}>
            Show older entries
          </button>
        )}
      </section>
    </>
  );
}
