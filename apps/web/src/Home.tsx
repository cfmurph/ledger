import { useEffect, useState } from 'react';
import { api, type Account, type Entry, type ReportRow, type TrialRow } from './api';
import { fmtDate, monthNames, period, today } from './dates';
import { fmt, naturalBalance, sum } from './money';
import { Empty, PageHeader } from './ui';

type Pnl = { rows: ReportRow[]; netIncome: string };
type Month = { month: number; income: string; expenses: string };

// shortcut: bank accounts found by name; switch to an account detail-type field when accounts get one.
const isBank = (r: TrialRow) => r.type === 'asset' && /cash|bank|checking|chequing|savings/i.test(r.name);

export function Home({ tenant, company }: { tenant: string; company: string }) {
  const [accounts, setAccounts] = useState<Account[]>();
  const [ytd, setYtd] = useState<Pnl>();
  const [months, setMonths] = useState<Month[]>([]);
  const [tb, setTb] = useState<TrialRow[]>([]);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [error, setError] = useState('');
  const year = new Date().getFullYear();

  useEffect(() => {
    const fail = (e: Error) => setError(e.message);
    api<Account[]>(tenant, '/accounts').then(setAccounts, fail);
    api<Pnl>(tenant, `/reports/pnl?from=${period('this-year').from}&to=${today()}`).then(setYtd, fail);
    api<Month[]>(tenant, `/reports/monthly?year=${year}`).then(setMonths, fail);
    api<TrialRow[]>(tenant, '/reports/trial-balance').then(setTb, fail);
    api<Entry[]>(tenant, '/entries').then(setEntries, fail);
  }, []);

  if (accounts && !accounts.length) {
    return (
      <>
        <PageHeader title={company || 'Home'} />
        <Empty title="Set up your books">
          <p>Bring in your chart of accounts and history, or start from scratch.</p>
          <div className="row">
            <a className="button primary" href="#/import">
              Import data
            </a>
            <a className="button" href="#/accounts">
              Add accounts
            </a>
          </div>
        </Empty>
      </>
    );
  }

  const banks = tb.filter(isBank);
  const income = ytd ? sum(ytd.rows.filter((r) => r.type === 'income').map((r) => r.amount)) : undefined;
  const expenses = ytd ? sum(ytd.rows.filter((r) => r.type === 'expense').map((r) => r.amount)) : undefined;
  const cash = sum(banks.map((b) => naturalBalance(b.type, b.debit, b.credit)));

  return (
    <>
      <PageHeader title={company || 'Home'}>
        <a className="button" href="#/reports/pnl">
          View P&amp;L
        </a>
      </PageHeader>
      {error && <p role="alert">{error}</p>}

      <div className="kpis">
        <Kpi label={`Income ${year} YTD`} value={income} />
        <Kpi label={`Expenses ${year} YTD`} value={expenses} />
        <Kpi label="Net income YTD" value={ytd?.netIncome} signed />
        <Kpi label="Cash on hand" value={cash} signed />
      </div>

      <div className="dash-grid">
        <section className="card">
          <div className="card-head">
            <h2>Income vs expenses, {year}</h2>
            <span className="legend">
              <i className="sw income" /> Income <i className="sw expense" /> Expenses
            </span>
          </div>
          <MonthlyChart months={months} />
        </section>

        <section className="card">
          <div className="card-head">
            <h2>Bank &amp; cash</h2>
          </div>
          {banks.length ? (
            <ul className="list">
              {banks.map((b) => (
                <li key={b.account_id}>
                  <a href={`#/journal?account=${b.account_id}`}>{b.name}</a>
                  <span className="num">{fmt(naturalBalance(b.type, b.debit, b.credit))}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">Name an asset account “Checking”, “Savings” or “Cash” and its balance shows here.</p>
          )}
        </section>
      </div>

      <section className="card">
        <div className="card-head">
          <h2>Recent activity</h2>
          <a href="#/journal">View all</a>
        </div>
        {entries.length ? (
          <table className="compact">
            <tbody>
              {entries.slice(0, 6).map((e) => (
                <tr key={e.id}>
                  <td className="date">{fmtDate(e.date)}</td>
                  <td>{e.memo || `Journal entry #${e.id}`}</td>
                  <td>
                    <span className={`pill ${e.status}`}>{e.status}</span>
                  </td>
                  <td className="num">{fmt(sum(e.lines.filter((l) => !l.amount.startsWith('-')).map((l) => l.amount)))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="muted">No transactions yet.</p>
        )}
      </section>
    </>
  );
}

function Kpi({ label, value, signed }: { label: string; value?: string; signed?: boolean }) {
  const negative = signed && value?.startsWith('-');
  return (
    <div className="kpi">
      <span className="kpi-label">{label}</span>
      <span className={`kpi-value${negative ? ' neg' : ''}`}>{value === undefined ? '—' : fmt(value)}</span>
    </div>
  );
}

/** Rounds a chart maximum up to 1, 2, 2.5 or 5 × a power of ten so axis ticks are readable. */
function niceMax(v: number) {
  const mag = 10 ** Math.floor(Math.log10(v || 1));
  return [1, 2, 2.5, 5, 10].map((m) => m * mag).find((n) => n >= v)!;
}

const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });

function MonthlyChart({ months }: { months: Month[] }) {
  const byMonth = new Map(months.map((m) => [m.month, m]));
  // Display scaling only (floats are fine for pixel heights); every number shown comes from exact strings.
  const values = months.flatMap((m) => [Number(m.income), Number(m.expenses)]);
  const max = niceMax(Math.max(...values, 0));
  const [W, H, left, bottom] = [720, 220, 44, 22];
  const plotH = H - bottom - 8;
  const slot = (W - left) / 12;
  const y = (v: number) => 8 + plotH - (Math.max(0, v) / max) * plotH;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((t) => t * max);

  return (
    <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Monthly income and expenses chart">
      {ticks.map((t) => (
        <g key={t}>
          <line x1={left} x2={W} y1={y(t)} y2={y(t)} className="gridline" />
          <text x={left - 8} y={y(t) + 4} textAnchor="end" className="axis">
            {compact.format(t)}
          </text>
        </g>
      ))}
      {monthNames.map((name, i) => {
        const m = byMonth.get(i + 1);
        const x = left + i * slot + slot * 0.18;
        const bw = slot * 0.3;
        return (
          <g key={name}>
            {m && (
              <>
                <rect x={x} y={y(Number(m.income))} width={bw} height={y(0) - y(Number(m.income))} rx="2" className="bar income">
                  <title>{`${name} income ${fmt(m.income)}`}</title>
                </rect>
                <rect x={x + bw + 2} y={y(Number(m.expenses))} width={bw} height={y(0) - y(Number(m.expenses))} rx="2" className="bar expense">
                  <title>{`${name} expenses ${fmt(m.expenses)}`}</title>
                </rect>
              </>
            )}
            <text x={left + i * slot + slot / 2} y={H - 4} textAnchor="middle" className="axis">
              {name}
            </text>
          </g>
        );
      })}
    </svg>
  );
}
