import { useEffect, useMemo, useState, type DragEvent } from 'react';
import { api, type Account, type AccountType } from '../api';
import { fmtDate, today } from '../dates';
import { fmt, sum } from '../money';
import { Empty, PageHeader, toast } from '../ui';
import {
  accountFor,
  buildAccounts,
  buildOpening,
  finalize,
  matchAccount,
  OPENING_EQUITY,
  unknownRefs,
  type DraftEntry,
  type Issue,
  type NewAccount,
  type Options,
} from './build';
import { accountType, autoMap, fields, kinds, mappingProblems, suggestKind, type Kind, type Mapping } from './mapping';
import { dateFormats, detectDateFormats, detectDecimalComma, type DateFormat } from './normalize';
import { readFile, type Parsed } from './readers';

const ACCEPT = '.csv,.tsv,.txt,.xlsx,.xlsm,.xls,.ods';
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
        <span className="muted">CSV, TSV and other delimited text, Excel (.xlsx, .xls), Sage 50 exports. Several files at once is fine.</span>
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

function FileImport({ file, tenant, onDone }: { file: File; tenant: string; onDone: (summary: string) => void }) {
  const [parsed, setParsed] = useState<Parsed>();
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [kind, setKind] = useState<Kind>('bank');
  const [map, setMap] = useState<Mapping>({});
  const [opts, setOpts] = useState<Options>({ dateFormat: 'ymd', decimalComma: false, date: today() });
  const [dateChoices, setDateChoices] = useState<DateFormat[]>([]);
  const [step, setStep] = useState<'map' | 'review'>('map');
  const [resolutions, setResolutions] = useState<Record<string, string>>({}); // ref → 'id:…' | 'new:<type>'
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    readFile(file).then(
      (p) => (setParsed(p), choose(p, suggestKind(p.headers))),
      (e: Error) => setError(`Couldn’t read ${file.name}: ${e.message}`),
    );
    api<Account[]>(tenant, '/accounts').then(setAccounts, (e: Error) => setError(e.message));
  }, []);

  /** Picks a kind, restores a saved column mapping for this exact header layout, and detects formats. */
  function choose(p: Parsed, k: Kind, m?: Mapping) {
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

  const problems = parsed ? mappingProblems(kind, map) : [];

  const built = useMemo(() => {
    if (!parsed || problems.length) return undefined;
    if (kind === 'accounts') return { kind, ...buildAccounts(parsed, map) } as const;
    const b = buildOpening(parsed, map, opts);
    return { kind, ...b } as const;
  }, [parsed, kind, map, opts, problems.length]);

  const entries: DraftEntry[] = built && built.kind !== 'accounts' ? built.entries : [];
  const unknown = unknownRefs(entries, accounts);

  // Accounts this import must create: unknown references marked "create", plus a balancing equity account.
  const toCreate: (NewAccount & { ref?: string })[] = [
    ...unknown.flatMap((ref, i) => {
      const r = resolutions[ref] ?? `new:${accountType(ref) ?? 'expense'}`;
      return r.startsWith('new:') ? [{ ...accountFor(ref, r.slice(4) as AccountType, i + 1), ref }] : [];
    }),
    ...(kind === 'opening' && !matchAccount(OPENING_EQUITY.name, accounts) ? [OPENING_EQUITY] : []),
  ];

  const resolver = (list: Account[]) => (ref: string) => {
    const r = resolutions[ref];
    if (r?.startsWith('id:')) return matchAccount(r, list);
    const created = toCreate.find((c) => c.ref === ref);
    return matchAccount(ref, list) ?? (created ? list.find((a) => a.code === created.code) : undefined);
  };
  // Preview against the accounts as they will be once the new ones exist.
  const preview = finalize(entries, resolver([...accounts, ...toCreate.map((c, i) => ({ ...c, id: `new-${i}` }))]));
  const issues: Issue[] = [...(built?.issues ?? []), ...preview.issues];

  async function run() {
    setError('');
    try {
      if (built?.kind === 'accounts') {
        let created = 0;
        let skipped = 0;
        for (let i = 0; i < built.accounts.length; i += 1000) {
          setBusy(`Importing accounts ${i + 1}–${Math.min(i + 1000, built.accounts.length)} of ${built.accounts.length}…`);
          const r = await api<{ created: number; skipped: number }>(tenant, '/import/accounts', { accounts: built.accounts.slice(i, i + 1000) });
          created += r.created;
          skipped += r.skipped;
        }
        return done(`${created} accounts added${skipped ? `, ${skipped} already existed` : ''}`);
      }
      if (toCreate.length) {
        setBusy(`Creating ${toCreate.length} account(s)…`);
        await api(tenant, '/import/accounts', { accounts: toCreate.map(({ code, name, type }) => ({ code, name, type })) });
      }
      const fresh = await api<Account[]>(tenant, '/accounts');
      const final = finalize(entries, resolver(fresh));
      if (final.issues.length) throw new Error(final.issues[0].message);
      const source = parsed?.format.startsWith('Excel') ? 'xlsx' : 'csv';
      let created = 0;
      let skipped = 0;
      for (let i = 0; i < final.entries.length; i += 500) {
        setBusy(`Importing entries ${i + 1}–${Math.min(i + 500, final.entries.length)} of ${final.entries.length}…`);
        const r = await api<{ created: number; skipped: number }>(tenant, '/import/entries', { source, entries: final.entries.slice(i, i + 500) });
        created += r.created;
        skipped += r.skipped;
      }
      done(`${created} ${created === 1 ? 'entry' : 'entries'} imported${skipped ? `, ${skipped} skipped as already imported` : ''}`);
    } catch (e) {
      setError((e as Error).message);
      setBusy('');
    }
  }

  function done(summary: string) {
    if (parsed) localStorage.setItem(mapKey(kind, parsed.headers), JSON.stringify(map));
    toast(`${file.name}: ${summary}.`);
    onDone(summary);
  }

  if (!parsed) return error ? <p role="alert">{error}</p> : <p className="muted">Reading {file.name}…</p>;
  if (!parsed.rows.length) return <Empty title={`${file.name} has no rows to import`}><button className="button" onClick={() => onDone('Empty file')}>Skip</button></Empty>;

  const sample = (i?: number) => (i === undefined ? '' : parsed.rows.find((r) => r[i])?.[i] ?? '');

  return (
    <section className="card import-card">
      <div className="card-head">
        <div>
          <h2>{file.name}</h2>
          <span className="muted">
            {parsed.format} · {parsed.rows.length} rows
          </span>
        </div>
        <div className="steps" aria-label="Progress">
          <span aria-current={step === 'map' ? 'step' : undefined}>1 Map columns</span>
          <span aria-current={step === 'review' ? 'step' : undefined}>2 Review &amp; import</span>
        </div>
      </div>

      {step === 'map' && (
        <>
          <div className="form-grid">
            <label className="field">
              What’s in this file?
              <select value={kind} onChange={(e) => choose(parsed, e.target.value as Kind)}>
                {(Object.keys(kinds) as Kind[]).filter((k) => k === 'accounts' || k === 'opening').map((k) => (
                  <option key={k} value={k}>
                    {kinds[k]}
                  </option>
                ))}
              </select>
            </label>
            {kind === 'opening' && (
              <label className="field">
                Balances as of
                <input type="date" value={opts.date} onChange={(e) => setOpts({ ...opts, date: e.target.value })} />
              </label>
            )}
            {fields[kind].some((f) => f.key === 'date') && (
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
            {kind !== 'accounts' && (
              <label className="check">
                <input type="checkbox" checked={opts.decimalComma} onChange={(e) => setOpts({ ...opts, decimalComma: e.target.checked })} />
                Amounts use a decimal comma (1.234,56)
              </label>
            )}
          </div>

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
                      onChange={(e) => choose(parsed, kind, { ...map, [f.key]: e.target.value === '' ? undefined : Number(e.target.value) })}
                    >
                      <option value="">— Not in file —</option>
                      {parsed.headers.map((h, i) => (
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
            {built.kind === 'accounts'
              ? `${built.accounts.length} accounts ready to import.`
              : `${preview.entries.length} ${preview.entries.length === 1 ? 'entry' : 'entries'} ready with ${preview.entries.reduce((n, e) => n + e.lines.length, 0)} lines.`}{' '}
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
            <button className="button" disabled={!!busy} onClick={() => setStep('map')}>
              Back
            </button>
            <button
              className="button primary"
              disabled={!!busy || (built.kind === 'accounts' ? !built.accounts.length : !preview.entries.length)}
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
