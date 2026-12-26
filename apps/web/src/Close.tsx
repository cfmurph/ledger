import { useEffect, useState, type FormEvent } from 'react';
import { api } from './api';
import { fmtDate } from './dates';
import { money, toUnits } from './money';
import { PageHeader, toast } from './ui';

type Drawer = { date: string; opening: string; cash_in: string; cash_out: string; expected: string; closed: boolean; difference?: string };

/** End of day: count the cash drawer; any gap from the books is booked to Cash over/short. */
export function Close() {
  const [d, setD] = useState<Drawer>();
  const [error, setError] = useState('');
  const load = (date?: string) => api<Drawer>(`/close${date ? `?date=${date}` : ''}`).then(setD, (e: Error) => setError(e.message));
  useEffect(() => void load(), []);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const counted = String(new FormData(e.currentTarget).get('counted'));
    try {
      const r = await api<Drawer>('/close', { date: d!.date, counted });
      setD(r);
      setError('');
      const diff = toUnits(r.difference ?? '0') ?? 0n;
      toast(diff === 0n ? 'Drawer matches the books.' : `Drawer ${diff > 0n ? 'over' : 'short'} by ${money(r.difference!.replace('-', ''))}; booked to Cash over/short.`);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <>
      <PageHeader title="Close the day">
        <input type="date" aria-label="Day" value={d?.date ?? ''} onChange={(e) => e.target.value && load(e.target.value)} />
      </PageHeader>
      {error && <p role="alert">{error}</p>}
      {d && (
        <section className="card">
          <h2>Cash drawer, {fmtDate(d.date)}</h2>
          <dl className="totals close-totals">
            <dt>In the drawer at the start of the day</dt>
            <dd>{money(d.opening)}</dd>
            <dt>Cash in (sales)</dt>
            <dd>{money(d.cash_in)}</dd>
            <dt>Cash out (refunds, payouts, purchases)</dt>
            <dd>−{money(d.cash_out)}</dd>
            <dt className="total">Should be in the drawer</dt>
            <dd className="total">{money(d.expected)}</dd>
            {d.difference !== undefined && (
              <>
                <dt>Counted difference</dt>
                <dd>{money(d.difference)}</dd>
              </>
            )}
          </dl>
          {d.closed ? (
            <p className="muted">This day's count is booked.</p>
          ) : (
            <form className="row close-form" onSubmit={submit}>
              <label className="field">
                Cash counted
                <input name="counted" required inputMode="decimal" pattern="\d+(\.\d{1,2})?" />
              </label>
              <button className="button primary">Book the count</button>
            </form>
          )}
        </section>
      )}
    </>
  );
}
