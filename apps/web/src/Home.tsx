import { useEffect, useState } from 'react';
import { api, type Entry, type ReportRow, type TrialRow } from './api';
import { period, today } from './dates';
import { fmt, naturalBalance, sum } from './money';

type Pnl = { rows: ReportRow[]; netIncome: string };

const totals = (p: Pnl) => ({
  income: sum(p.rows.filter((r) => r.type === 'income').map((r) => r.amount)),
  expenses: sum(p.rows.filter((r) => r.type === 'expense').map((r) => r.amount)),
  net: p.netIncome,
});

export function Home({ tenant }: { tenant: string }) {
  const [month, setMonth] = useState<Pnl>();
  const [ytd, setYtd] = useState<Pnl>();
  const [tb, setTb] = useState<TrialRow[]>([]);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [error, setError] = useState('');

  useEffect(() => {
    const fail = (e: Error) => setError(e.message);
    const m = period('this-month');
    api<Pnl>(tenant, `/reports/pnl?from=${m.from}&to=${m.to}`).then(setMonth, fail);
    api<Pnl>(tenant, `/reports/pnl?from=${period('this-year').from}&to=${today()}`).then(setYtd, fail);
    api<TrialRow[]>(tenant, '/reports/trial-balance').then(setTb, fail);
    api<Entry[]>(tenant, '/entries').then(setEntries, fail);
  }, []);

  // shortcut: bank accounts found by name; switch to an account detail-type field when accounts get one.
  const banks = tb.filter((r) => r.type === 'asset' && /cash|bank|checking|chequing|savings/i.test(r.name));

  return (
    <div className="dashboard">
      {error && <p role="alert">{error}</p>}
      <section className="card">
        <h2>Profit &amp; loss</h2>
        {month && <PnlBars label="This month" {...totals(month)} />}
        {ytd && <PnlBars label="Year to date" {...totals(ytd)} />}
        <a href="#/reports/pnl">View report</a>
      </section>

      <section className="card">
        <h2>Bank &amp; cash accounts</h2>
        {banks.length ? (
          <table>
            <tbody>
              {banks.map((b) => (
                <tr key={b.account_id}>
                  <td>
                    <a href={`#/journal?account=${b.account_id}`}>{b.name}</a>
                  </td>
                  <td className="num">{fmt(naturalBalance(b.type, b.debit, b.credit))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="muted">No asset accounts named cash, bank, checking or savings yet.</p>
        )}
      </section>

      <section className="card wide">
        <h2>Recent transactions</h2>
        <table>
          <tbody>
            {entries.slice(0, 5).map((e) => (
              <tr key={e.id}>
                <td>{e.date}</td>
                <td>{e.memo || `Journal entry #${e.id}`}</td>
                <td>
                  <span className={`pill ${e.status}`}>{e.status}</span>
                </td>
                <td className="num">{fmt(sum(e.lines.filter((l) => !l.amount.startsWith('-')).map((l) => l.amount)))}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {!entries.length && <p className="muted">No transactions yet.</p>}
        <a href="#/journal">View all</a>
      </section>
    </div>
  );
}

/** Income vs expenses as two bars scaled to the larger one. */
function PnlBars({ label, income, expenses, net }: { label: string; income: string; expenses: string; net: string }) {
  const max = Math.max(Number(income), Number(expenses), 1); // display scaling only; amounts shown are exact
  const bar = (v: string) => `${(Math.max(0, Number(v)) / max) * 100}%`; // refunds can make a total negative
  return (
    <div className="pnl">
      <div className="pnl-head">
        <span>{label}</span>
        <strong>Net {fmt(net)}</strong>
      </div>
      <svg width="100%" height="44" role="img" aria-label={`${label}: income ${fmt(income)}, expenses ${fmt(expenses)}`}>
        <rect y="2" height="18" rx="3" width={bar(income)} className="bar-income" />
        <rect y="24" height="18" rx="3" width={bar(expenses)} className="bar-expense" />
      </svg>
      <div className="pnl-legend">
        <span>
          <i className="bar-income" /> Income {fmt(income)}
        </span>
        <span>
          <i className="bar-expense" /> Expenses {fmt(expenses)}
        </span>
      </div>
    </div>
  );
}
