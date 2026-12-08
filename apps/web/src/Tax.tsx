import { useEffect, useState, type FormEvent } from 'react';
import { api, type Account, type Company } from './api';
import { fmtDate, period, today } from './dates';
import { fmt, timesRate, toUnits } from './money';
import { PageHeader, toast } from './ui';

type GstReturn = { from: string; to: string; line101: string; line105: string; line108: string; line109: string; paid: { id: string; date: string } | null };

const lastPeriod = { monthly: 'last-month', quarterly: 'last-quarter', annual: 'last-year' } as const;

/** The GST34 return for a period: the numbers to type into CRA's GST/HST NETFILE, then record it as filed. */
export function Gst({ company }: { company: Company }) {
  const [{ from, to }, setRange] = useState(period(lastPeriod[company.gst_period]));
  const [r, setR] = useState<GstReturn>();
  const [error, setError] = useState('');
  const load = () => api<GstReturn>(`/reports/gst?from=${from}&to=${to}`).then(setR, (e: Error) => setError(e.message));
  useEffect(() => void (from && to && from <= to && load()), [from, to]);

  async function record() {
    try {
      await api('/reports/gst/pay', { from, to });
      toast(toUnits(r!.line109)! < 0n ? 'GST refund recorded as received into checking.' : 'GST return recorded as paid from checking.');
      setError('');
      load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const refund = r && toUnits(r.line109)! < 0n;
  return (
    <>
      <PageHeader title="GST return">
        <label className="field inline">
          From
          <input type="date" value={from} onChange={(e) => setRange({ from: e.target.value, to })} />
        </label>
        <label className="field inline">
          To
          <input type="date" value={to} onChange={(e) => setRange({ from, to: e.target.value })} />
        </label>
      </PageHeader>
      {error && <p role="alert">{error}</p>}
      {!company.gst_number && <p className="muted">Add your GST registration number in Settings to charge GST on booth rent.</p>}
      {r && (
        <section className="card report-sheet">
          <h2>
            {fmtDate(r.from)} – {fmtDate(r.to)} {company.gst_number && <span className="muted">· {company.gst_number}</span>}
          </h2>
          <table>
            <tbody>
              <tr>
                <td>101</td>
                <td>Sales and other revenue</td>
                <td className="num">{fmt(r.line101)}</td>
              </tr>
              <tr>
                <td>105</td>
                <td>GST collected</td>
                <td className="num">{fmt(r.line105)}</td>
              </tr>
              <tr>
                <td>108</td>
                <td>Input tax credits (GST you paid)</td>
                <td className="num">{fmt(r.line108)}</td>
              </tr>
              <tr className="total">
                <td>109</td>
                <td>Net tax {refund ? '(refund due to you)' : 'to pay'}</td>
                <td className="num">{fmt(r.line109)}</td>
              </tr>
            </tbody>
          </table>
          {r.paid ? (
            <p className="muted">Recorded as filed on {fmtDate(r.paid.date)}.</p>
          ) : (
            <p className="row">
              <button className="button primary" onClick={record} disabled={!toUnits(r.line105) && !toUnits(r.line108)}>
                Record as filed {refund ? '(refund to checking)' : '(paid from checking)'}
              </button>
              <span className="muted">File on CRA's GST/HST NETFILE or My Business Account first.</span>
            </p>
          )}
        </section>
      )}
    </>
  );
}

/** A bill paid on the spot, with the GST on it claimed back. */
export function Expense({ company }: { company: Company }) {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [amount, setAmount] = useState('');
  const [gst, setGst] = useState<string>(); // undefined = work it out from the amount
  const [error, setError] = useState('');
  useEffect(() => void api<Account[]>('/accounts').then((a) => setAccounts(a.filter((x) => x.type === 'expense'))), []);
  const autoGst = company.gst_number && toUnits(amount) ? timesRate(amount, company.sales_tax_rate).replace(/(\.\d\d)00$/, '$1') : '';

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    try {
      await api('/expenses', { account_id: f.account, amount, gst: (gst ?? autoGst) || '0', paid_from: f.paid_from, memo: f.memo, date: f.date });
      toast('Expense recorded.');
      location.hash = '#/journal';
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <>
      <PageHeader title="Record an expense" />
      <section className="card">
        <form className="settings-form" onSubmit={save}>
          <label className="field">
            Account
            <select name="account" required>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.code} {a.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            Amount before GST
            <input required inputMode="decimal" pattern="\d+(\.\d{1,2})?" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </label>
          <label className="field">
            GST paid
            <input inputMode="decimal" pattern="\d+(\.\d{1,2})?" value={gst ?? autoGst} onChange={(e) => setGst(e.target.value)} placeholder="0.00" />
          </label>
          <label className="field">
            Paid from
            <select name="paid_from">
              <option value="checking">Checking</option>
              <option value="cash">Cash drawer</option>
            </select>
          </label>
          <label className="field">
            Date
            <input name="date" type="date" defaultValue={today()} required />
          </label>
          <label className="field">
            Memo
            <input name="memo" placeholder="e.g. December rent" />
          </label>
          {error && <p role="alert">{error}</p>}
          <div>
            <button className="button primary">Save</button>
          </div>
        </form>
      </section>
    </>
  );
}
