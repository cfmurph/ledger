import { useEffect, useState, type ReactNode } from 'react';
import { api, type AccountType, type ReportRow, type TrialRow } from './api';
import { period, periods, today, type Period } from './dates';
import { fmt, sum } from './money';

const reports = {
  pnl: { title: 'Profit and Loss', blurb: 'Income and expenses for a period, and the net income left over.' },
  'balance-sheet': { title: 'Balance Sheet', blurb: 'What you own, what you owe, and equity, as of a date.' },
  'trial-balance': { title: 'Trial Balance', blurb: 'Debit and credit totals for every account. They should match.' },
};
type ReportName = keyof typeof reports;

const readFavorites = (): string[] => JSON.parse(localStorage.getItem('favoriteReports') ?? '[]');

export function ReportList() {
  const [favorites, setFavorites] = useState(readFavorites);
  const toggle = (name: string) => {
    const next = favorites.includes(name) ? favorites.filter((f) => f !== name) : [...favorites, name];
    localStorage.setItem('favoriteReports', JSON.stringify(next));
    setFavorites(next);
  };
  const card = (name: ReportName) => (
    <div key={name} className="report-card">
      <a href={`#/reports/${name}`}>{reports[name].title}</a>
      <button
        className="icon star"
        aria-pressed={favorites.includes(name)}
        aria-label={`Favorite ${reports[name].title}`}
        onClick={() => toggle(name)}
      >
        {favorites.includes(name) ? '★' : '☆'}
      </button>
      <p className="muted">{reports[name].blurb}</p>
    </div>
  );
  const names = Object.keys(reports) as ReportName[];
  const favs = names.filter((n) => favorites.includes(n));

  return (
    <>
      {favs.length > 0 && (
        <section className="card">
          <h2>Favorites</h2>
          <div className="report-grid">{favs.map(card)}</div>
        </section>
      )}
      <section className="card">
        <h2>Business overview</h2>
        <div className="report-grid">{names.map(card)}</div>
      </section>
    </>
  );
}

type Pnl = { rows: ReportRow[]; netIncome: string };
type Bs = { rows: ReportRow[]; assets: string; liabilitiesAndEquity: string };

export function ReportView({ tenant, name, company }: { tenant: string; name: string; company: string }) {
  const [preset, setPreset] = useState<Period>('this-year');
  const [custom, setCustom] = useState(period('this-year'));
  const { from, to } = preset === 'custom' ? custom : period(preset);
  const [pnl, setPnl] = useState<Pnl>();
  const [bs, setBs] = useState<Bs>();
  const [tb, setTb] = useState<TrialRow[]>();
  const [error, setError] = useState('');

  useEffect(() => {
    if (!from || !to) return;
    let live = true; // drop responses for dates the user has already moved past
    const fail = (e: Error) => live && setError(e.message);
    setError('');
    if (name === 'pnl') api<Pnl>(tenant, `/reports/pnl?from=${from}&to=${to}`).then((d) => live && setPnl(d), fail);
    if (name === 'balance-sheet') api<Bs>(tenant, `/reports/balance-sheet?asOf=${to}`).then((d) => live && setBs(d), fail);
    if (name === 'trial-balance') api<TrialRow[]>(tenant, '/reports/trial-balance').then((d) => live && setTb(d), fail);
    return () => {
      live = false;
    };
  }, [from, to]);

  if (!(name in reports)) return <p className="card">Unknown report.</p>;
  const { title } = reports[name as ReportName];
  const range =
    name === 'pnl' ? `${from} – ${to}` : name === 'balance-sheet' ? `As of ${to}` : `All posted entries through ${today()}`;

  return (
    <>
      <div className="toolbar no-print">
        <a href="#/reports">← Back to report list</a>
        {name !== 'trial-balance' && (
          <label>
            Report period{' '}
            <select value={preset} onChange={(e) => setPreset(e.target.value as Period)}>
              {Object.entries(periods).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
        )}
        {preset === 'custom' && name !== 'trial-balance' && (
          <>
            {name === 'pnl' && (
              <input type="date" aria-label="From" value={custom.from} onChange={(e) => setCustom({ ...custom, from: e.target.value })} />
            )}
            <input type="date" aria-label="To" value={custom.to} onChange={(e) => setCustom({ ...custom, to: e.target.value })} />
          </>
        )}
        <span className="spacer" />
        <button onClick={() => print()}>Print</button>
      </div>
      {error && <p role="alert">{error}</p>}

      <section className="card report">
        <header className="report-head">
          <div>{company}</div>
          <h2>{title}</h2>
          <div className="muted">{range}</div>
        </header>
        {name === 'pnl' && pnl && (
          <table>
            <tbody>
              <Section title="Income" rows={pnl.rows} types={['income']} />
              <Section title="Expenses" rows={pnl.rows} types={['expense']} />
            </tbody>
            <tfoot>
              <Total label="Net income" amount={pnl.netIncome} />
            </tfoot>
          </table>
        )}
        {name === 'balance-sheet' && bs && (
          <table>
            <tbody>
              <Section title="Assets" rows={bs.rows} types={['asset']} />
              <Section title="Liabilities" rows={bs.rows} types={['liability']} />
              <Section title="Equity" rows={bs.rows} types={['equity']} />
            </tbody>
            <tfoot>
              <Total label="Total liabilities and equity" amount={bs.liabilitiesAndEquity} />
            </tfoot>
          </table>
        )}
        {name === 'trial-balance' && tb && (
          <table>
            <thead>
              <tr>
                <th />
                <th className="num">Debit</th>
                <th className="num">Credit</th>
              </tr>
            </thead>
            <tbody>
              {tb.map((r) => (
                <tr key={r.account_id}>
                  <td>
                    {r.code} {r.name}
                  </td>
                  <td className="num">{fmt(r.debit)}</td>
                  <td className="num">{fmt(r.credit)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th>Total</th>
                <td className="num">{fmt(sum(tb.map((r) => r.debit)))}</td>
                <td className="num">{fmt(sum(tb.map((r) => r.credit)))}</td>
              </tr>
            </tfoot>
          </table>
        )}
      </section>
    </>
  );
}

/** A report section: heading, indented account rows, and an exact subtotal. */
function Section({ title, rows, types }: { title: string; rows: ReportRow[]; types: AccountType[] }) {
  const mine = rows.filter((r) => types.includes(r.type));
  return (
    <>
      <tr className="section-head">
        <th colSpan={2}>{title}</th>
      </tr>
      {mine.map((r) => (
        <tr key={r.account_id ?? r.name}>
          <td className="indent">
            {r.code} {r.name}
          </td>
          <td className="num">{fmt(r.amount)}</td>
        </tr>
      ))}
      <Total label={`Total ${title.toLowerCase()}`} amount={sum(mine.map((r) => r.amount))} sub />
    </>
  );
}

function Total({ label, amount, sub }: { label: string; amount: string; sub?: boolean }): ReactNode {
  return (
    <tr className={sub ? 'subtotal' : 'grand-total'}>
      <th>{label}</th>
      <td className="num">{fmt(amount)}</td>
    </tr>
  );
}
