import { useEffect, useState, type FormEvent } from 'react';
import { api, type Account, type Bill, type Books as Summary, type Company } from './api';
import { fmtDate, today } from './dates';
import { money, timesRate, toUnits } from './money';
import { Empty, Menu, PageHeader, toast } from './ui';

const monthName = (ym: string) => new Date(Number(ym.slice(0, 4)), Number(ym.slice(5)) - 1, 1).toLocaleDateString(undefined, { month: 'long' });

/** The owner's bookkeeping in plain words: how the month is going, what's really theirs to spend, and the bills to pay. */
export function Books() {
  const [s, setS] = useState<Summary>();
  const [bills, setBills] = useState<Bill[]>();
  const [error, setError] = useState('');
  const load = () => {
    const fail = (e: Error) => setError(e.message);
    api<Summary>('/books').then(setS, fail);
    api<Bill[]>('/bills').then(setBills, fail);
  };
  useEffect(load, []);

  async function act(path: string, body: object, done: string) {
    try {
      await api(path, body);
      setError('');
      toast(done);
    } catch (err) {
      setError((err as Error).message);
    }
    load();
  }

  const owes: [string, string, string][] = s
    ? [
        ['Bills to pay', s.owes.bills, '#/books'],
        ['GST you hold for CRA', s.owes.gst, '#/reports/gst'],
        ['Tips and commission owed to staff', s.owes.staff, '#/pay'],
        ['Payroll deductions owed to CRA', s.owes.payroll, '#/pay'],
      ]
    : [];

  return (
    <>
      <PageHeader title="Books">
        <a className="button" href="#/expense">
          Record an expense
        </a>
        <a className="button primary" href="#/bill">
          Add a bill
        </a>
      </PageHeader>
      {error && <p role="alert">{error}</p>}

      {s && (
        <>
          <div className="kpis">
            <Figure label={`Money in, ${monthName(s.this_month.month)}`} value={s.this_month.income} />
            <Figure label={`Costs, ${monthName(s.this_month.month)}`} value={s.this_month.expenses} />
            <Figure label={`Profit, ${monthName(s.this_month.month)}`} value={s.this_month.net} />
            <Figure label={`Profit, ${monthName(s.last_month.month)}`} value={s.last_month.net} />
          </div>

          <section className="card">
            <h2>What's yours to spend</h2>
            <table>
              <tbody>
                <tr>
                  <td>Bank and cash drawer</td>
                  <td className="num">{money(s.cash)}</td>
                </tr>
                {owes.map(([label, amount, href]) => (
                  <tr key={label}>
                    <td className="indent">
                      Less: <a href={href}>{label}</a>
                    </td>
                    <td className="num">{money(amount)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="grand-total">
                  <th>Left after what you owe</th>
                  <td className="num">{money(s.left)}</td>
                </tr>
              </tfoot>
            </table>
            <p className="muted">
              {toUnits(s.on_the_way) !== 0n && `Another ${money(s.on_the_way)} in card sales is on its way from Stripe. `}
              This is only as complete as your books: hourly wages not run through payroll and your own income tax aren't taken off.
            </p>
          </section>
        </>
      )}

      <section className="card flush">
        {bills && !bills.length ? (
          <Empty title="No bills yet">
            <p>Add rent, supplies and other bills when they arrive, and pay them here when they're due.</p>
          </Empty>
        ) : (
          <table className="list-table stack">
            <thead>
              <tr>
                <th>Bill</th>
                <th>For</th>
                <th>Due</th>
                <th>Status</th>
                <th className="num">Total</th>
                <th className="c-del" />
              </tr>
            </thead>
            <tbody>
              {bills?.map((b) => (
                <tr key={b.id} className={b.status === 'open' ? undefined : 'muted'}>
                  <td className="main">
                    {b.vendor} {b.memo && <span className="muted">· {b.memo}</span>}
                  </td>
                  <td data-label="For">{b.account}</td>
                  <td data-label="Due">{fmtDate(b.due_date)}</td>
                  <td data-label="Status">
                    <span className={`pill ${b.status === 'paid' ? 'posted' : 'draft'}`}>
                      {b.status === 'paid' ? `Paid ${fmtDate(b.paid_on!)}` : b.status === 'void' ? 'Voided' : b.overdue ? 'Overdue' : 'To pay'}
                    </span>
                  </td>
                  <td className="num" data-label="Total">
                    {money(b.total)}
                  </td>
                  <td className="act">
                    {b.status === 'open' && (
                      <Menu label={`Actions for ${b.vendor}`}>
                        <button className="link" onClick={() => act(`/bills/${b.id}/pay`, { paid_from: 'checking' }, `${b.vendor} paid from checking.`)}>
                          Mark paid from checking
                        </button>
                        <button className="link" onClick={() => act(`/bills/${b.id}/pay`, { paid_from: 'cash' }, `${b.vendor} paid from the cash drawer.`)}>
                          Mark paid from the cash drawer
                        </button>
                        <button className="link" onClick={() => confirm(`Void the ${b.vendor} bill for ${money(b.total)}?`) && act(`/bills/${b.id}/void`, {}, 'Bill voided.')}>
                          Void: entered by mistake
                        </button>
                      </Menu>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <p className="muted">Marking a bill paid records it here; it doesn't send the money.</p>
    </>
  );
}

function Figure({ label, value }: { label: string; value: string }) {
  return (
    <div className="kpi">
      <span className="kpi-label">{label}</span>
      <span className={`kpi-value${value.startsWith('-') ? ' neg' : ''}`}>{money(value)}</span>
    </div>
  );
}

/** A bill to pay later. One paid on the spot is an expense instead. */
export function BillForm({ company }: { company: Company }) {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [amount, setAmount] = useState('');
  const [gst, setGst] = useState<string>(); // undefined = work it out from the amount
  const [key] = useState(() => crypto.randomUUID()); // one bill, however many clicks
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => void api<Account[]>('/accounts').then((a) => setAccounts(a.filter((x) => x.type === 'expense')), (e: Error) => setError(e.message)), []);
  const autoGst = company.gst_number && toUnits(amount) ? timesRate(amount, company.sales_tax_rate).replace(/(\.\d\d)00$/, '$1') : '';

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    setBusy(true);
    try {
      await api('/bills', { vendor: f.vendor, memo: f.memo, account_id: f.account, amount, gst: (gst ?? autoGst) || '0', bill_date: f.bill_date, due_date: f.due_date, key });
      toast('Bill added.');
      location.hash = '#/books';
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader title="Add a bill" />
      <section className="card">
        <form className="settings-form" onSubmit={save}>
          <p className="muted">
            For a bill you'll pay later. Already paid it? <a href="#/expense">Record an expense</a> instead.
          </p>
          <label className="field">
            Who it's from
            <input name="vendor" required maxLength={100} />
          </label>
          <label className="field">
            What it's for
            <select name="account" required defaultValue="">
              <option value="" disabled>
                Choose an account
              </option>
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
            GST on the bill
            <input inputMode="decimal" pattern="\d+(\.\d{1,2})?" value={gst ?? autoGst} onChange={(e) => setGst(e.target.value)} placeholder="0.00" />
          </label>
          <label className="field">
            Bill date
            <input name="bill_date" type="date" required defaultValue={today()} max={today()} />
          </label>
          <label className="field">
            Due date
            <input name="due_date" type="date" required />
          </label>
          <label className="field">
            Memo
            <input name="memo" maxLength={200} placeholder="e.g. January rent" />
          </label>
          {error && <p role="alert">{error}</p>}
          <div>
            <button className="button primary" disabled={busy}>
              Save
            </button>
          </div>
        </form>
      </section>
    </>
  );
}
