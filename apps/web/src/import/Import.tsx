import { useEffect, useMemo, useState, type DragEvent } from 'react';
import { api, type Account, type AccountType } from '../api';
import { fmtDate, today } from '../dates';
import { fmt, sum } from '../money';
import { Empty, PageHeader, toast } from '../ui';
import {
  accountFor,
  bankEntries,
  buildAccounts,
  freeCode,
  buildJournal,
  buildOpening,
  finalize,
  matchAccount,
  OPENING_EQUITY,
  payeeKey,
  tableTxns,
  UNCATEGORIZED_EXPENSE,
  UNCATEGORIZED_INCOME,
  uncategorized,
  unknownRefs,
  type BankTxn,
  type DraftEntry,
  type Issue,
  type NewAccount,
  type Options,
} from './build';
import { accountType, autoMap, fields, kinds, mappingProblems, suggestKind, type Kind, type Mapping } from './mapping';
import { dateFormats, detectDateFormats, detectDecimalComma, type DateFormat } from './normalize';
import { readFile, type Parsed, type Table } from './readers';

const ACCEPT = '.csv,.tsv,.txt,.xlsx,.xlsm,.xls,.ods,.ofx,.qfx,.qbo,.iif';
const types: AccountType[] = ['asset', 'liability', 'equity', 'income', 'expense'];

export function Import({ tenant }: { tenant: string }) {
  const [queue, setQueue] = useState<File[]>([]);
  const [results, setResults] = useState<Record<number, string>>({});
  const [active, setActive] = useState(0);
  const [dragging, setDragging] = useState(false);

  const add = (list: FileList | null) => {
    const files = Array.from(list ?? []); // copy now: the input is cleared right after, which empties its FileList
    if (files.length) setQueue((q) => [...q, ...files]);
  };
  const drop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    add(e.dataTransfer.files);
  };
  const finish = (summary: string) => {
    setResults((r) => ({ ...r, [active]: summary }));
    setActive((a) => a + 1);
  };

  return (
    <>
      <PageHeader title="Import data" />
      <label
        className={`dropzone${dragging ? ' over' : ''}`}
        onDragOver={(e) => (e.preventDefault(), setDragging(true))}
        onDragLeave={() => setDragging(false)}
        onDrop={drop}
      >
        <input type="file" multiple accept={ACCEPT} onChange={(e) => (add(e.target.files), (e.target.value = ''))} />
        <strong>Drop files here, or click to choose</strong>
        <span className="muted">CSV, TSV and other delimited text, Excel (.xlsx, .xls), bank files (.ofx, .qfx, .qbo), QuickBooks .iif, Sage 50 exports. Several files at once is fine.</span>
      </label>

      {queue.length > 0 && (
        <ol className="file-queue">
          {queue.map((f, i) => (
            <li key={i} className={i === active ? 'active' : ''}>
              <span>{f.name}</span>
              <span className="muted">{results[i] ?? (i === active ? 'In progress' : i > active ? 'Waiting' : 'Skipped')}</span>
            </li>
          ))}
        </ol>
      )}

      {queue[active] && <FileImport key={active} file={queue[active]} tenant={tenant} onDone={finish} />}
    </>
  );
}

const mapKey = (kind: Kind, headers: string[]) => `importMap:${kind}:${headers.join('|')}`;
const AUTO_ACCOUNTS = [OPENING_EQUITY, UNCATEGORIZED_INCOME, UNCATEGORIZED_EXPENSE];

/** Remembered choices: payee group → category, and OFX account number → ledger account. Per browser. */
const remembered = (key: string): Record<string, string> => JSON.parse(localStorage.getItem(key) ?? '{}');
const remember = (key: string, patch: Record<string, string>) => localStorage.setItem(key, JSON.stringify({ ...remembered(key), ...patch }));

function FileImport({ file, tenant, onDone }: { file: File; tenant: string; onDone: (summary: string) => void }) {
  const [parsed, setParsed] = useState<Parsed>();
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [kind, setKind] = useState<Kind>('bank');
  const [map, setMap] = useState<Mapping>({});
  const [opts, setOpts] = useState<Options>({ dateFormat: 'ymd', decimalComma: false, date: today() });
  const [flipSigns, setFlipSigns] = useState(false);
  const [dateChoices, setDateChoices] = useState<DateFormat[]>([]);
  const [statementAccount, setStatementAccount] = useState('');
  const [categories, setCategories] = useState<Record<string, string>>(() => remembered(`payeeRules:${tenant}`));
  const [step, setStep] = useState<'map' | 'review'>('map');
  const [resolutions, setResolutions] = useState<Record<string, string>>({}); // ref → 'id:…' | 'new:<type>'
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    const read = readFile(file).catch((e: Error) => Promise.reject(new Error(`Couldn’t read ${file.name}: ${e.message}`)));
    // Nothing can be imported before the chart is here: new accounts are numbered around it.
    Promise.all([read, api<Account[]>('/accounts')]).then(
      ([p, chart]) => {
        setAccounts(chart);
        setParsed(p);
        if (p.kind === 'table') choose(p, suggestKind(p.headers));
        else if (p.kind === 'iif') setStep('review'); // nothing to map
        else setStatementAccount(remembered(`ofxAccounts:${tenant}`)[p.accountId] ?? '');
      },
      (e: Error) => setError(e.message),
    );
  }, []);

  /** Picks a kind, restores a saved column mapping for this exact header layout, and detects formats. */
  function choose(p: Table, k: Kind, m?: Mapping) {
    const saved = localStorage.getItem(mapKey(k, p.headers));
    const next = m ?? (saved ? (JSON.parse(saved) as Mapping) : autoMap(p.headers, k));
    setKind(k);
    setMap(next);
    const col = (key: string) => (next[key] === undefined ? [] : p.rows.slice(0, 200).map((r) => r[next[key]!]));
    const dates = detectDateFormats(col('date'));
    setDateChoices(dates);
    setOpts((o) => ({
      ...o,
      dateFormat: dates[0] ?? o.dateFormat,
      decimalComma: detectDecimalComma(['amount', 'balance', 'debit', 'credit', 'moneyIn', 'moneyOut'].flatMap(col)),
    }));
  }

  const table = parsed?.kind === 'table' ? parsed : undefined;
  const ofx = parsed?.kind === 'ofx' ? parsed : undefined;
  const iif = parsed?.kind === 'iif' ? parsed : undefined;
  // Sage 50 is told apart by its "G/L Account" header, so its re-imports dedupe against each other.
  const source = ofx ? 'ofx' : iif ? 'iif' : table?.headers.some((h) => /g\/l account/i.test(h)) ? 'sage50' : table?.format.startsWith('Excel') ? 'xlsx' : 'csv';
  const isBank = table ? kind === 'bank' : !!ofx;
  const problems = [
    ...(table ? mappingProblems(kind, map) : []),
    ...(isBank && !statementAccount ? ['Choose which account this statement is for.'] : []),
  ];

  // Bank statements: rows → transactions → one entry each, categorized per payee group.
  const bank = useMemo(() => {
    if (!isBank || problems.length) return undefined;
    if (ofx) {
      const txns: BankTxn[] = ofx.transactions.map((t, i) => ({ row: i + 1, date: t.date, amount: t.amount, payee: t.payee, key: `fitid:${t.fitid}` }));
      return { txns, issues: ofx.issues.map((message, i) => ({ row: i + 1, message })), prefix: `ofx:${ofx.accountId}` };
    }
    return { ...tableTxns(table!, map, { ...opts, flipSigns }), prefix: `csv:${statementAccount}` };
  }, [parsed, kind, map, opts, flipSigns, statementAccount, problems.length]);

  const built = useMemo(() => {
    if (!parsed || problems.length) return undefined;
    if (bank) {
      const entries = bankEntries(bank.txns, `id:${statementAccount}`, bank.prefix, (t) => categories[payeeKey(t.payee)] ?? uncategorized(t));
      return { kind: 'bank', entries, issues: bank.issues } as const;
    }
    if (iif) return { kind: 'iif', accounts: iif.accounts, entries: iif.entries, issues: iif.issues } as const;
    if (kind === 'accounts') return { kind, ...buildAccounts(table!, map) } as const;
    if (kind === 'journal') return { kind, ...buildJournal(table!, map, opts, source) } as const;
    return { kind: 'opening', ...buildOpening(table!, map, opts) } as const;
  }, [parsed, bank, kind, map, opts, categories, problems.length]);

  const entries: DraftEntry[] = built && built.kind !== 'accounts' ? built.entries : [];
  // IIF entries name their accounts, so one whose name is already in the chart is used as it is.
  // IIF numbers and generated codes (IMP-n, and the helper accounts' 3900/4999/6999) move to a free number if taken,
  // so a new account never lands on an existing one's code and gets its entries.
  const taken = new Set(accounts.map((a) => a.code));
  const fileAccounts = (built?.kind === 'accounts' || built?.kind === 'iif' ? built.accounts : [])
    .filter((a) => !(iif && matchAccount(a.name, accounts)))
    .map((a) => ({ ...a, code: iif ? freeCode(a.code, taken) : (taken.add(a.code), a.code) }));
  // The accounts as they will be once this file's own accounts are in.
  const known = [...accounts, ...fileAccounts.map((a, i) => ({ ...a, id: `file-${i}` }))];
  const isAuto = (ref: string) => AUTO_ACCOUNTS.some((a) => a.name === ref);
  const unknown = unknownRefs(entries, known).filter((r) => !isAuto(r));
  const referenced = new Set(entries.flatMap((e) => [...e.lines.map((l) => l.ref), e.offsetRef]));

  // Accounts this import must create: unknown references marked "create", plus built-in helper accounts it uses.
  const toCreate: (NewAccount & { ref?: string })[] = [
    ...unknown.flatMap((ref) => {
      const r = resolutions[ref] ?? `new:${accountType(ref) ?? 'expense'}`;
      if (!r.startsWith('new:')) return [];
      const a = accountFor(ref, r.slice(4) as AccountType);
      return [{ ...a, code: freeCode(a.code, taken), ref }];
    }),
    ...AUTO_ACCOUNTS.filter((a) => referenced.has(a.name) && !matchAccount(a.name, known)).map((a) => ({ ...a, code: freeCode(a.code, taken) })),
  ];

  const resolver = (list: Account[]) => (ref: string) => {
    const r = resolutions[ref];
    if (r?.startsWith('id:')) return matchAccount(r, list);
    const created = toCreate.find((c) => c.ref === ref);
    return matchAccount(ref, list) ?? (created ? list.find((a) => a.code === created.code) : undefined);
  };
  // Preview against the accounts as they will be once the new ones exist.
  const preview = finalize(entries, resolver([...known, ...toCreate.map((c, i) => ({ ...c, id: `new-${i}` }))]));
  const issues: Issue[] = [...(built?.issues ?? []), ...preview.issues];

  // Payee groups for categorizing a statement in one pass.
  const groups = bank
    ? [...Map.groupBy(bank.txns, (t) => payeeKey(t.payee))].map(([key, txns]) => ({
        key,
        txns,
        total: sum(txns.map((t) => t.amount)),
        samples: [...new Set(txns.map((t) => t.payee))].slice(0, 3),
      }))
    : [];

  async function run() {
    setError('');
    try {
      let added = 0;
      let existed = 0;
      for (let i = 0; i < fileAccounts.length; i += 1000) {
        setBusy(`Importing accounts ${i + 1}–${Math.min(i + 1000, fileAccounts.length)} of ${fileAccounts.length}…`);
        const r = await api<{ created: number; skipped: number }>('/import/accounts', { accounts: fileAccounts.slice(i, i + 1000) });
        added += r.created;
        existed += r.skipped;
      }
      const accountSummary = fileAccounts.length ? `${added} accounts added${existed ? `, ${existed} already existed` : ''}` : '';
      if (!entries.length) return done(accountSummary);
      if (toCreate.length) {
        setBusy(`Creating ${toCreate.length} account(s)…`);
        await api('/import/accounts', { accounts: toCreate.map(({ code, name, type }) => ({ code, name, type })) });
      }
      const fresh = await api<Account[]>('/accounts');
      const final = finalize(entries, resolver(fresh));
      // Rows flagged in review are skipped as promised; anything new failing here means the accounts changed underneath us.
      if (final.entries.length < preview.entries.length) throw new Error(final.issues.at(-1)!.message);
      let created = 0;
      let skipped = 0;
      for (let i = 0; i < final.entries.length; i += 500) {
        setBusy(`Importing entries ${i + 1}–${Math.min(i + 500, final.entries.length)} of ${final.entries.length}…`);
        const r = await api<{ created: number; skipped: number }>('/import/entries', { source, entries: final.entries.slice(i, i + 500) });
        created += r.created;
        skipped += r.skipped;
      }
      const entrySummary = `${created} ${created === 1 ? 'entry' : 'entries'} imported${skipped ? `, ${skipped} skipped as already imported` : ''}`;
      done([accountSummary, entrySummary].filter(Boolean).join('; '));
    } catch (e) {
      setError((e as Error).message);
      setBusy('');
    }
  }

  function done(summary: string) {
    if (table) localStorage.setItem(mapKey(kind, table.headers), JSON.stringify(map));
    if (ofx) remember(`ofxAccounts:${tenant}`, { [ofx.accountId]: statementAccount });
    if (bank) remember(`payeeRules:${tenant}`, Object.fromEntries(groups.filter((g) => categories[g.key]).map((g) => [g.key, categories[g.key]])));
    toast(`${file.name}: ${summary}.`);
    onDone(summary);
  }

  if (!parsed)
    return error ? (
      <Empty title={`${file.name} wasn’t imported`}>
        <p role="alert">{error}</p>
        <button className="button" onClick={() => onDone('Couldn’t read')}>
          Skip this file
        </button>
      </Empty>
    ) : (
      <p className="muted">Reading {file.name}…</p>
    );
  const rowCount = table ? table.rows.length : ofx ? ofx.transactions.length : iif!.accounts.length + iif!.entries.length;
  if (!rowCount) return <Empty title={`${file.name} has no rows to import`}><button className="button" onClick={() => onDone('Empty file')}>Skip</button></Empty>;

  const sample = (i?: number) => (i === undefined ? '' : table!.rows.find((r) => r[i])?.[i] ?? '');
  const statementAccounts = accounts.filter((a) => a.type === 'asset' || a.type === 'liability');
  // Category choices: every account except the statement account itself.
  const categoryOptions = accounts.filter((a) => a.id !== statementAccount);

  return (
    <section className="card import-card">
      <div className="card-head">
        <div>
          <h2>{file.name}</h2>
          <span className="muted">
            {parsed.format} · {rowCount} {ofx ? 'transactions' : iif ? 'records' : 'rows'}
            {ofx?.accountId && ` · account …${ofx.accountId.slice(-4)}`}
          </span>
        </div>
        {!iif && (
        <div className="steps" aria-label="Progress">
          <span aria-current={step === 'map' ? 'step' : undefined}>1 {table ? 'Map columns' : 'Choose account'}</span>
          <span aria-current={step === 'review' ? 'step' : undefined}>2 Review &amp; import</span>
        </div>
        )}
      </div>

      {step === 'map' && (
        <>
          <div className="form-grid">
            {table && (
              <label className="field">
                What’s in this file?
                <select value={kind} onChange={(e) => choose(table, e.target.value as Kind)}>
                  {(Object.keys(kinds) as Kind[]).map((k) => (
                    <option key={k} value={k}>
                      {kinds[k]}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {isBank && (
              <label className="field">
                Statement for account
                <select value={statementAccount} onChange={(e) => setStatementAccount(e.target.value)}>
                  <option value="">Select an account</option>
                  {statementAccounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.code} · {a.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {kind === 'opening' && (
              <label className="field">
                Balances as of
                <input type="date" value={opts.date} onChange={(e) => setOpts({ ...opts, date: e.target.value })} />
              </label>
            )}
            {table && fields[kind].some((f) => f.key === 'date') && (
              <label className="field">
                Date format {dateChoices.length > 1 && <span className="warn-text">(ambiguous, please check)</span>}
                <select value={opts.dateFormat} onChange={(e) => setOpts({ ...opts, dateFormat: e.target.value as DateFormat })}>
                  {Object.entries(dateFormats).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {table && kind !== 'accounts' && (
              <label className="check">
                <input type="checkbox" checked={opts.decimalComma} onChange={(e) => setOpts({ ...opts, decimalComma: e.target.checked })} />
                Amounts use a decimal comma (1.234,56)
              </label>
            )}
            {table && kind === 'bank' && (
              <label className="check">
                <input type="checkbox" checked={flipSigns} onChange={(e) => setFlipSigns(e.target.checked)} />
                Flip signs (charges are shown as positive)
              </label>
            )}
          </div>

          {table && (
          <table className="map-table">
            <thead>
              <tr>
                <th>Field</th>
                <th>Column in your file</th>
                <th>First value</th>
              </tr>
            </thead>
            <tbody>
              {fields[kind].map((f) => (
                <tr key={f.key}>
                  <td>
                    {f.label}
                    {f.required && <span className="req" aria-label="required"> *</span>}
                  </td>
                  <td>
                    <select
                      aria-label={`Column for ${f.label}`}
                      value={map[f.key] ?? ''}
                      onChange={(e) => choose(table, kind, { ...map, [f.key]: e.target.value === '' ? undefined : Number(e.target.value) })}
                    >
                      <option value="">— Not in file —</option>
                      {table.headers.map((h, i) => (
                        <option key={i} value={i}>
                          {h}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td className="muted ellipsis">{sample(map[f.key])}</td>
                </tr>
              ))}
            </tbody>
          </table>
          )}
          {problems.map((p) => (
            <p key={p} className="warn-text">
              {p}
            </p>
          ))}
          <div className="panel-footer">
            <button className="button" onClick={() => onDone('Skipped')}>
              Skip this file
            </button>
            <button className="button primary" disabled={!!problems.length} onClick={() => setStep('review')}>
              Continue
            </button>
          </div>
        </>
      )}

      {step === 'review' && built && (
        <>
          <p className="summary">
            {fileAccounts.length > 0 && `${fileAccounts.length} accounts ready to import. `}
            {built.kind !== 'accounts' &&
              `${preview.entries.length} ${preview.entries.length === 1 ? 'entry' : 'entries'} ready with ${preview.entries.reduce((n, e) => n + e.lines.length, 0)} lines.`}{' '}
            {issues.length > 0 && <strong className="warn-text">{issues.length} row(s) will be skipped.</strong>}
          </p>

          {unknown.length > 0 && (
            <div className="resolver">
              <h3>Accounts not in your chart ({unknown.length})</h3>
              <p className="muted">Create each one, or point it at an account you already have.</p>
              <table className="map-table">
                <tbody>
                  {unknown.map((ref) => (
                    <tr key={ref}>
                      <td>{ref}</td>
                      <td>
                        <select
                          aria-label={`What to do with ${ref}`}
                          value={resolutions[ref] ?? `new:${accountType(ref) ?? 'expense'}`}
                          onChange={(e) => setResolutions({ ...resolutions, [ref]: e.target.value })}
                        >
                          <optgroup label="Create new account">
                            {types.map((t) => (
                              <option key={t} value={`new:${t}`}>
                                New {t} account
                              </option>
                            ))}
                          </optgroup>
                          <optgroup label="Use existing account">
                            {accounts.map((a) => (
                              <option key={a.id} value={`id:${a.id}`}>
                                {a.code} · {a.name}
                              </option>
                            ))}
                          </optgroup>
                        </select>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {groups.length > 0 && (
            <div className="payees">
              <h3>Categorize by payee</h3>
              <p className="muted">One choice covers every transaction in the group and is remembered for next time. Uncategorized ones go to {UNCATEGORIZED_INCOME.name} or {UNCATEGORIZED_EXPENSE.name}.</p>
              <table className="map-table">
                <tbody>
                  {groups.map((g) => (
                    <tr key={g.key}>
                      <td>
                        {g.samples.join(', ')}
                        <span className="muted"> · {g.txns.length}</span>
                      </td>
                      <td className="num">{fmt(g.total)}</td>
                      <td>
                        <select
                          aria-label={`Category for ${g.samples[0]}`}
                          value={categories[g.key] ?? ''}
                          onChange={(e) => setCategories({ ...categories, [g.key]: e.target.value })}
                        >
                          <option value="">Uncategorized</option>
                          {categoryOptions.map((a) => (
                            <option key={a.id} value={`id:${a.id}`}>
                              {a.code} · {a.name}
                            </option>
                          ))}
                        </select>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {issues.length > 0 && (
            <details className="issues" open={issues.length <= 5}>
              <summary>Rows that won’t be imported ({issues.length})</summary>
              <ul>
                {issues.slice(0, 100).map((i, n) => (
                  <li key={n}>
                    Row {i.row}: {i.message}
                  </li>
                ))}
              </ul>
            </details>
          )}

          {built.kind === 'accounts' ? (
            <table className="list-table preview">
              <thead>
                <tr>
                  <th>Number</th>
                  <th>Name</th>
                  <th>Type</th>
                </tr>
              </thead>
              <tbody>
                {built.accounts.slice(0, 50).map((a, i) => (
                  <tr key={i}>
                    <td>{a.code}</td>
                    <td>{a.name}</td>
                    <td className="cap">{a.type}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <table className="list-table preview">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Memo</th>
                  <th className="num">Lines</th>
                  <th className="num">Debits</th>
                </tr>
              </thead>
              <tbody>
                {preview.entries.slice(0, 50).map((e, i) => (
                  <tr key={i}>
                    <td className="date">{fmtDate(e.date)}</td>
                    <td>{e.memo}</td>
                    <td className="num">{e.lines.length}</td>
                    <td className="num">{fmt(sum(e.lines.filter((l) => !l.amount.startsWith('-')).map((l) => l.amount)))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {error && <p role="alert">{error}</p>}
          <div className="panel-footer">
            {busy && <span className="muted">{busy}</span>}
            {iif ? (
              <button className="button" disabled={!!busy} onClick={() => onDone('Skipped')}>
                Skip this file
              </button>
            ) : (
              <button className="button" disabled={!!busy} onClick={() => setStep('map')}>
                Back
              </button>
            )}
            <button
              className="button primary"
              disabled={!!busy || (!fileAccounts.length && !preview.entries.length)}
              onClick={run}
            >
              Import
            </button>
          </div>
        </>
      )}
    </section>
  );
}
