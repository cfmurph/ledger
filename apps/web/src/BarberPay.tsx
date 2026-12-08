import { useEffect, useState } from 'react';
import { api, type Me, type PayType } from './api';
import { period } from './dates';
import { fmt, toUnits } from './money';
import { Empty, Menu, PageHeader, toast } from './ui';

type Row = { id: string; name: string; pay_type: PayType; tips: string; earnings: string; paid: string; owed: string; rent_due: string };

/** What each barber earned (tips, commission or booth-renter sales), was paid, and is owed; booth rent. */
export function BarberPay({ me }: { me: Me }) {
  const [{ from, to }, setRange] = useState(period('this-month'));
  const [rows, setRows] = useState<Row[]>();
  const [error, setError] = useState('');
  const owner = me.role === 'owner';
  const load = () => api<Row[]>(`/barbers/statement?from=${from}&to=${to}`).then(setRows, (e: Error) => setError(e.message));
  useEffect(() => void load(), [from, to]);

  async function act(path: string, body: object, done: string) {
    try {
      await api(path, body);
      toast(done);
      setError('');
      load();
    } catch (err) {
      setError((err as Error).message);
    }
  }
  const month = to.slice(0, 7);
  const positive = (s: string) => (toUnits(s) ?? 0n) > 0n;

  return (
    <>
      <PageHeader title="Barber pay">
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
      <section className="card flush">
        {rows && !rows.length ? (
          <Empty title="No barbers yet" />
        ) : (
          <table className="list-table">
            <thead>
              <tr>
                <th>Barber</th>
                <th className="num">Tips</th>
                <th className="num">Commission / sales</th>
                <th className="num">Paid or settled</th>
                <th className="num">Owed now</th>
                <th className="num">Rent due</th>
                <th className="c-del" />
              </tr>
            </thead>
            <tbody>
              {rows?.map((r) => (
                <tr key={r.id}>
                  <td>{r.name}</td>
                  <td className="num">{fmt(r.tips)}</td>
                  <td className="num">{fmt(r.earnings)}</td>
                  <td className="num">{fmt(r.paid)}</td>
                  <td className="num">
                    <strong>{fmt(r.owed)}</strong>
                  </td>
                  <td className="num">{r.pay_type === 'booth_rent' ? fmt(r.rent_due) : <span className="muted">—</span>}</td>
                  <td>
                    {owner && (
                      <Menu label={`Actions for ${r.name}`}>
                        {positive(r.owed) && (
                          <>
                            <button className="link" onClick={() => act(`/barbers/${r.id}/pay`, { paid_from: 'cash' }, `Paid ${r.name} ${fmt(r.owed)} from the cash drawer.`)}>
                              Pay {fmt(r.owed)} in cash
                            </button>
                            <button className="link" onClick={() => act(`/barbers/${r.id}/pay`, { paid_from: 'checking' }, `Paid ${r.name} ${fmt(r.owed)} from checking.`)}>
                              Pay {fmt(r.owed)} by bank transfer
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
                                  <button key={from} className="link" onClick={() => act(`/barbers/${r.id}/rent/receive`, { amount, from }, `Recorded ${fmt(amount)} rent from ${r.name}.`)}>
                                    Rent {fmt(amount)} {from === 'cash' ? 'received in cash' : from === 'checking' ? 'received by transfer' : 'kept from their earnings'}
                                  </button>
                                );
                              })}
                          </>
                        )}
                        {r.pay_type === 'hourly' && <span className="menu-note">Record wages in the Journal (account 6300).</span>}
                      </Menu>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <p className="muted">Tips and commission build up as Owed when sales are paid. Paying a barber clears what they're owed as of today.</p>
    </>
  );
}
