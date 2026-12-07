import { useEffect, useState } from 'react';
import { api } from './api';
import { fmt } from './money';

type Row = { account_id: string | null; code: string | null; name: string; type: string; amount: string };
type TrialRow = { account_id: string; code: string; name: string; debit: string; credit: string };

const today = new Date().toLocaleDateString('en-CA'); // local YYYY-MM-DD

export function Reports({ tenant }: { tenant: string }) {
  const [from, setFrom] = useState(`${today.slice(0, 4)}-01-01`);
  const [to, setTo] = useState(today);
  const [pnl, setPnl] = useState<{ rows: Row[]; netIncome: string }>();
  const [bs, setBs] = useState<{ rows: Row[]; assets: string; liabilitiesAndEquity: string }>();
  const [tb, setTb] = useState<TrialRow[]>([]);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!from || !to) return;
    let live = true; // drop responses for dates the user has already moved past
    const fail = (e: Error) => live && setError(e.message);
    setError('');
    api<typeof pnl>(tenant, `/reports/pnl?from=${from}&to=${to}`).then((d) => live && setPnl(d), fail);
    api<typeof bs>(tenant, `/reports/balance-sheet?asOf=${to}`).then((d) => live && setBs(d), fail);
    api<TrialRow[]>(tenant, '/reports/trial-balance').then((d) => live && setTb(d), fail);
    return () => {
      live = false;
    };
  }, [from, to]);

  const rows = (list: Row[] = []) =>
    list.map((r) => (
      <tr key={r.account_id ?? r.name}>
        <td>{r.code}</td>
        <td>{r.name}</td>
        <td>{r.type}</td>
        <td className="num">{fmt(r.amount)}</td>
      </tr>
    ));

  return (
    <section>
      <div className="row">
        <label>
          From <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label>
          To <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        </label>
      </div>
      {error && <p role="alert">{error}</p>}

      <h2>
        Profit &amp; loss, {from} to {to}
      </h2>
      <table>
        <tbody>{rows(pnl?.rows)}</tbody>
        <tfoot>
          <tr>
            <th colSpan={3}>Net income</th>
            <td className="num">{pnl && fmt(pnl.netIncome)}</td>
          </tr>
        </tfoot>
      </table>

      <h2>Balance sheet as of {to}</h2>
      <table>
        <tbody>{rows(bs?.rows)}</tbody>
        <tfoot>
          <tr>
            <th colSpan={3}>Total assets</th>
            <td className="num">{bs && fmt(bs.assets)}</td>
          </tr>
          <tr>
            <th colSpan={3}>Total liabilities &amp; equity</th>
            <td className="num">{bs && fmt(bs.liabilitiesAndEquity)}</td>
          </tr>
        </tfoot>
      </table>

      <h2>Trial balance (all posted entries)</h2>
      <table>
        <thead>
          <tr>
            <th>Code</th>
            <th>Name</th>
            <th className="num">Debit</th>
            <th className="num">Credit</th>
          </tr>
        </thead>
        <tbody>
          {tb.map((r) => (
            <tr key={r.account_id}>
              <td>{r.code}</td>
              <td>{r.name}</td>
              <td className="num">{fmt(r.debit)}</td>
              <td className="num">{fmt(r.credit)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
