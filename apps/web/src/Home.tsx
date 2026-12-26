import { useEffect, useState } from 'react';
import { api, type Account, type CardStatus, type Entry, type ReportRow, type Suggested, type TrialRow } from './api';
import { fmtDate, monthNames, period, today } from './dates';
import { money, naturalBalance, sum } from './money';
import { Empty, PageHeader } from './ui';

type Pnl = { rows: ReportRow[]; netIncome: string };
type Month = { month: number; income: string; expenses: string };

// shortcut: bank accounts found by name; switch to an account detail-type field when accounts get one.
const isBank = (r: TrialRow) => r.type === 'asset' && /cash|bank|checking|chequing|savings/i.test(r.name);

export function Home({ company }: { company: string }) {
  const [accounts, setAccounts] = useState<Account[]>();
  const [ytd, setYtd] = useState<Pnl>();
  const [months, setMonths] = useState<Month[]>([]);
  const [tb, setTb] = useState<TrialRow[]>([]);
  const [entries, setEntries] = useState<Entry[]>();
  const [setup, setSetup] = useState<{ services: boolean; team: boolean; costs: boolean; cards?: CardStatus }>(); // what a new shop has done so far
  const [error, setError] = useState('');
  const year = new Date().getFullYear();

  useEffect(() => {
    const fail = (e: Error) => setError(e.message);
    api<Account[]>('/accounts').then(setAccounts, fail);
    api<Pnl>(`/reports/pnl?from=${period('this-year').from}&to=${today()}`).then(setYtd, fail);
    api<Month[]>(`/reports/monthly?year=${year}`).then(setMonths, fail);
    api<TrialRow[]>('/reports/trial-balance').then(setTb, fail);
    api<Entry[]>('/entries').then(setEntries, fail);
    Promise.all([api<unknown[]>('/services'), api<unknown[]>('/staff'), api<Suggested[]>('/accounts/suggested'), api<CardStatus>('/stripe/status').catch(() => undefined)]).then(
      ([services, staff, costs, cards]) => setSetup({ services: !!services.length, team: !!staff.length, costs: costs.some((c) => c.usual && c.account_id), cards }),
      fail,
    );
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

  if (!entries || !setup) return error ? <p role="alert">{error}</p> : null;
  const settingUp = !setup.services || !setup.team;
  const banks = tb.filter(isBank);
  const income = ytd ? sum(ytd.rows.filter((r) => r.type === 'income').map((r) => r.amount)) : undefined;
  const expenses = ytd ? sum(ytd.rows.filter((r) => r.type === 'expense').map((r) => r.amount)) : undefined;
  const cash = sum(banks.map((b) => naturalBalance(b.type, b.debit, b.credit)));

  return (
    <>
      <PageHeader title={company || 'Home'}>
        <a className="button" href="#/reports/pnl">
          Profit and loss
        </a>
      </PageHeader>
      {error && <p role="alert">{error}</p>}

      {settingUp && <Setup {...setup} />}
      {(!settingUp || entries.length > 0) && (
        <>
      <div className="kpis">
        <Kpi label={`Money in, ${year}`} value={income} />
        <Kpi label={`Costs, ${year}`} value={expenses} />
        <Kpi label={`Profit, ${year}`} value={ytd?.netIncome} signed />
        <Kpi label="In the bank and drawer" value={cash} signed />
      </div>

      <div className="dash-grid">
        <section className="card">
          <div className="card-head">
            <h2>Money in and costs, {year}</h2>
            <span className="legend">
              <i className="sw income" /> Money in <i className="sw expense" /> Costs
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
                  <span className="num">{money(naturalBalance(b.type, b.debit, b.credit))}</span>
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
                    {e.status !== 'posted' && <span className={`pill ${e.status}`}>{e.status}</span>}
                  </td>
                  <td className="num">{money(sum(e.lines.filter((l) => !l.amount.startsWith('-')).map((l) => l.amount)))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="muted">No transactions yet.</p>
        )}
      </section>
        </>
      )}
    </>
  );
}

/** What a new shop needs before its first booking. Gone once there are services and a team. */
function Setup({ services, team, costs, cards }: { services: boolean; team: boolean; costs: boolean; cards?: CardStatus }) {
  const steps = [
    { done: services, href: '#/services', title: 'Add your services', why: 'What you offer, how long it takes and the price.' },
    { done: team, href: '#/team', title: 'Add your team', why: 'Yourself too, with the hours you take bookings.' },
    { done: costs, href: '#/costs', title: 'Choose what your shop pays for', why: 'Optional. Puts insurance, phone and other costs in the right place at tax time.' },
    ...(cards?.configured ? [{ done: cards.account === 'ready', href: '#/settings', title: 'Connect card payments', why: 'Optional. You can take cash and e-transfers right away.' }] : []),
    { done: false, href: '#/settings', title: 'Share your booking link', why: 'Print the QR code, or put the link on Google and Instagram.' },
  ];
  return (
    <section className="card">
      <h2>Get your shop ready</h2>
      <ol className="setup">
        {steps.map((s, i) => (
          <li key={s.title} className={s.done ? 'done' : undefined}>
            <span className="setup-mark" aria-hidden>
              {s.done ? '✓' : i + 1}
            </span>
            <span>
              <a href={s.href}>{s.title}</a>
              {s.done && <span className="muted"> · done</span>}
              <br />
              <span className="muted">{s.why}</span>
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}

function Kpi({ label, value, signed }: { label: string; value?: string; signed?: boolean }) {
  const negative = signed && value?.startsWith('-');
  return (
    <div className="kpi">
      <span className="kpi-label">{label}</span>
      <span className={`kpi-value${negative ? ' neg' : ''}`}>{value === undefined ? '—' : money(value)}</span>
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
                  <title>{`${name} income ${money(m.income)}`}</title>
                </rect>
                <rect x={x + bw + 2} y={y(Number(m.expenses))} width={bw} height={y(0) - y(Number(m.expenses))} rx="2" className="bar expense">
                  <title>{`${name} expenses ${money(m.expenses)}`}</title>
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
