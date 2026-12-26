import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, type Me, type PayType } from './api';
import { fmtDate, fmtDay, period } from './dates';
import { money, fromUnits, timesRate, toUnits } from './money';
import { RenterEi } from './RenterEi';
import { Empty, Menu, PageHeader, toast } from './ui';
import { useWords } from './words';

type Row = {
  id: string;
  name: string;
  pay_type: PayType;
  hourly_rate: string;
  tips: string;
  earnings: string;
  paid: string;
  owed: string;
  rent_due: string;
  commission_cap: string | null;
  shop_cut_month: string; // the shop's share of their services so far in the month of `to`
  by_method: { cash: string; etransfer: string; card: string };
  paid_for_period: boolean;
};
const tookIn = (r: Row) =>
  (
    [
      ['Cash', r.by_method.cash],
      ['E-transfer', r.by_method.etransfer],
      ['Card', r.by_method.card],
    ] as const
  )
    .filter(([, v]) => toUnits(v))
    .map(([l, v]) => `${l} ${money(v)}`)
    .join(' · ') || 'Nothing yet';
type PayPeriod = { from: string; to: string; payday: string };

/** What each barber earned (tips, commission or booth-renter sales), was paid, and is owed; booth rent. */
export function BarberPay({ me }: { me: Me }) {
  const { worker, workers, Worker } = useWords();
  const [{ from, to }, setRange] = useState(period('this-month'));
  const [offset, setOffset] = useState(0); // pay periods back (-) or forward (+) from the latest that has ended
  const [pp, setPp] = useState<PayPeriod | null>(); // null: the shop has no pay schedule; pick dates instead
  useEffect(() => {
    api<PayPeriod | null>(`/barbers/pay-period?offset=${offset}`).then((p) => (setPp(p), p && setRange(p)), (e: Error) => setError(e.message));
  }, [offset]);
  const [rows, setRows] = useState<Row[]>();
  const [error, setError] = useState('');
  const owner = me.role !== 'barber'; // the owner or an admin
  const [remit, setRemit] = useState<{
    cpp: string;
    ei: string;
    tax: string;
    total: string;
  }>();
  const [paying, setPaying] = useState<Row>();
  const load = () => {
    api<Row[]>(`/barbers/statement?from=${from}&to=${to}`).then(setRows, (e: Error) => setError(e.message));
    if (owner) api<typeof remit>('/payroll/remittance').then(setRemit);
  };
  useEffect(() => void (pp !== undefined && load()), [from, to, pp]);
  const through = pp ? { through: pp.to } : {}; // paying a period pays what was earned by its last day, once

  async function act(path: string, body: object, done: string) {
    try {
      await api(path, body);
      toast(done);
      setError('');
      load();
      return true;
    } catch (err) {
      setError((err as Error).message);
      return false;
    }
  }
  const month = to.slice(0, 7);
  const positive = (s: string) => (toUnits(s) ?? 0n) > 0n;

  return (
    <>
      <PageHeader title={`${Worker} pay`}>
        {pp ? (
          <>
            <button className="button" onClick={() => setOffset((n) => n - 1)} aria-label="Previous pay period">
              <span aria-hidden>←</span>
            </button>
            <span>
              {fmtDay(pp.from)} – {fmtDay(pp.to)}
            </span>
            <button className="button" onClick={() => setOffset((n) => n + 1)} aria-label="Next pay period">
              <span aria-hidden>→</span>
            </button>
          </>
        ) : (
          <>
            <label className="field inline">
              From
              <input type="date" value={from} onChange={(e) => setRange({ from: e.target.value, to })} />
            </label>
            <label className="field inline">
              To
              <input type="date" value={to} onChange={(e) => setRange({ from, to: e.target.value })} />
            </label>
          </>
        )}
      </PageHeader>
      {pp && rows && (
        <p className="lead">
          <strong>Payday {fmtDate(pp.payday)}</strong> · {rows.filter((r) => r.paid_for_period).length} of {rows.length} paid for this period
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      <section className="card flush">
        {rows && !rows.length ? (
          <Empty title={`No ${workers} yet`} />
        ) : (
          <table className="list-table stack">
            <thead>
              <tr>
                <th>{Worker}</th>
                <th>Took in</th>
                <th className="num">Tips</th>
                <th className="num">Commission / sales</th>
                <th className="num">Paid</th>
                <th className="num">Owed now</th>
                <th className="num">Rent due</th>
                <th className="c-del" />
              </tr>
            </thead>
            <tbody>
              {rows?.map((r) => (
                <tr key={r.id}>
                  <td className="main">
                    {r.name} {pp && r.paid_for_period && <span className="pill posted">Paid</span>}
                    {r.commission_cap !== null && (
                      <div className="muted">
                        Shop {money(r.shop_cut_month)} of {money(r.commission_cap)} cap this month
                      </div>
                    )}
                  </td>
                  <td className="muted" data-label="Took in">
                    {tookIn(r)}
                  </td>
                  <td className="num" data-label="Tips">
                    {money(r.tips)}
                  </td>
                  <td className="num" data-label={r.pay_type === 'booth_rent' ? 'Sales' : 'Commission'}>
                    {money(r.earnings)}
                  </td>
                  <td className="num" data-label="Paid">
                    {money(r.paid)}
                  </td>
                  <td className="num" data-label="Owed now">
                    <strong>{money(r.owed)}</strong>
                  </td>
                  <td className={`num${r.pay_type === 'booth_rent' ? '' : ' none'}`} data-label="Rent due">
                    {r.pay_type === 'booth_rent' ? money(r.rent_due) : <span className="muted">—</span>}
                  </td>
                  <td className="act">
                    {owner && (
                      <Menu label={`Actions for ${r.name}`}>
                        {r.pay_type !== 'booth_rent' && (
                          <button className="link" onClick={() => setPaying(r)}>
                            {pp ? 'Run payroll for this period…' : 'Run payroll…'}
                          </button>
                        )}
                        {r.pay_type === 'booth_rent' && positive(r.owed) && (
                          <>
                            <button className="link" onClick={() => act(`/barbers/${r.id}/pay`, { paid_from: 'cash', ...through }, `Paid ${r.name} ${money(r.owed)} from the cash drawer.`)}>
                              Pay {money(r.owed)} in cash
                            </button>
                            <button className="link" onClick={() => act(`/barbers/${r.id}/pay`, { paid_from: 'checking', ...through }, `Paid ${r.name} ${money(r.owed)} from checking.`)}>
                              Pay {money(r.owed)} by bank transfer
                            </button>
                          </>
                        )}
                        {r.pay_type === 'booth_rent' && (
                          <>
                            <button className="link" onClick={() => act(`/barbers/${r.id}/rent/charge`, { month }, `Charged ${r.name}'s rent for ${month}.`)}>
                              Charge rent for {month}
                            </button>
                            {positive(r.rent_due) &&
                              (['cash', 'checking', 'earnings'] as const).map((from) => {
                                const due = toUnits(r.rent_due)!;
                                const owed = toUnits(r.owed) ?? 0n;
                                const amount = from === 'earnings' ? (owed < due ? r.owed : r.rent_due) : r.rent_due;
                                if (from === 'earnings' && owed <= 0n) return null;
                                return (
                                  <button
                                    key={from}
                                    className="link"
                                    onClick={() => act(`/barbers/${r.id}/rent/receive`, { amount, from }, `Recorded ${money(amount)} rent from ${r.name}.`)}
                                  >
                                    Rent {money(amount)} {from === 'cash' ? 'received in cash' : from === 'checking' ? 'received by transfer' : 'kept from their earnings'}
                                  </button>
                                );
                              })}
                          </>
                        )}
                      </Menu>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <p className="muted">
        Tips and commission build up as Owed when sales are paid.{' '}
        {pp ? 'Paying for a period pays what was earned by its last day, once; later earnings wait for the next payday.' : `Paying a ${worker} clears what they're owed as of today. Set a pay schedule in Settings to pay every 2 weeks.`}
      </p>
      {owner && <RenterEi onChange={load} />}
      {owner && remit && (
        <section className="card">
          <div className="card-head">
            <h2>Owing to the CRA</h2>
            <strong>{money(remit.total)}</strong>
          </div>
          <p className="muted">
            CPP {money(remit.cpp)} · EI {money(remit.ei)} · Income tax {money(remit.tax)}. Includes the shop's share and EI for chair renters. Usually due by the 15th of the next month.
          </p>
          {positive(remit.total) && (
            <button className="button" onClick={() => act('/payroll/remittance', {}, `Recorded ${money(remit.total)} sent to CRA from checking.`)}>
              Record remittance from checking
            </button>
          )}
        </section>
      )}
      {paying && <Payroll row={paying} through={pp?.to} onClose={() => setPaying(undefined)} act={act} />}
    </>
  );
}

const PDOC = 'https://www.canada.ca/en/revenue-agency/services/e-services/digital-services-businesses/payroll-deductions-online-calculator.html';

/** Pays an employee what they're owed (plus hours × rate), less the deductions from CRA's calculator. */
function Payroll({ row, through, onClose, act }: { row: Row; through?: string; onClose: () => void; act: (path: string, body: object, done: string) => Promise<boolean> }) {
  const panel = useRef<HTMLDialogElement>(null);
  const [f, setF] = useState({ hours: '', cpp: '', cpp2: '', ei: '', tax: '' });
  const [key] = useState(() => crypto.randomUUID()); // one pay, however many clicks
  const [busy, setBusy] = useState(false);
  useEffect(() => panel.current?.showModal(), []);
  const u = (v: string) => toUnits(v || '0') ?? 0n;
  const owed = u(row.owed) > 0n ? u(row.owed) : 0n;
  const wages = /^\d+(\.\d{1,2})?$/.test(f.hours) ? u(timesRate(row.hourly_rate, f.hours)) : 0n;
  const gross = owed + wages;
  const net = gross - u(f.cpp) - u(f.cpp2) - u(f.ei) - u(f.tax);
  const field = (k: keyof typeof f, label: string) => (
    <label className="field">
      {label}
      <input inputMode="decimal" pattern="\d+(\.\d{1,2})?" placeholder="0.00" value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} />
    </label>
  );

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const paid_from = String(new FormData(e.currentTarget).get('paid_from'));
    setBusy(true);
    const ok = await act(
      `/barbers/${row.id}/payroll`,
      {
        paid_from,
        key,
        through,
        ...Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v || '0'])),
      },
      `Paid ${row.name} ${money(fromUnits(net))} net.`,
    );
    setBusy(false);
    if (ok) panel.current?.close();
  }

  return (
    <dialog ref={panel} className="side-panel" aria-labelledby="payroll-title" onClose={onClose}>
      <form onSubmit={submit}>
        <h2 id="payroll-title">Payroll: {row.name}</h2>
        {through && <p className="muted">For the pay period ending {fmtDate(through)}</p>}
        <p className="muted">Owed from commission and tips: {money(fromUnits(owed))}</p>
        {row.pay_type === 'hourly' && field('hours', `Hours worked (at ${money(row.hourly_rate)}/hour)`)}
        <p>
          Gross pay <strong>{money(fromUnits(gross))}</strong>. Enter it in{' '}
          <a href={PDOC} target="_blank" rel="noreferrer">
            CRA's payroll deductions calculator
          </a>{' '}
          (Alberta, your pay period) and copy the amounts it gives:
        </p>
        {field('cpp', 'CPP')}
        {field('cpp2', 'CPP2 (second additional CPP)')}
        {field('ei', 'EI')}
        {field('tax', 'Income tax (federal + Alberta)')}
        <label className="field">
          Paid from
          <select name="paid_from">
            <option value="checking">Checking</option>
            <option value="cash">Cash drawer</option>
          </select>
        </label>
        <p>
          Net pay <strong>{money(fromUnits(net))}</strong>
        </p>
        <div className="panel-footer">
          <button type="button" className="button" onClick={() => panel.current?.close()}>
            Cancel
          </button>
          <button className="button primary" disabled={busy || gross <= 0n || net < 0n}>
            Pay {money(fromUnits(net > 0n ? net : 0n))}
          </button>
        </div>
      </form>
    </dialog>
  );
}
