import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from './api';
import { fmtDate, fmtDay } from './dates';
import { fromUnits, money, timesRate, toUnits } from './money';
import { Menu, toast } from './ui';
import { useWords } from './words';

type Renter = {
  id: string;
  name: string;
  days: number[]; // per week, as Ledger saw them
  gross: string; // services and tips taken through Ledger
  so_far: string; // insurable earnings already recorded this year
  recorded: { id: string; total: string } | null;
};
type Month = { month: string; weeks: { from: string; to: string }[]; ready: boolean; rates: { rate: string; max: string } | null; renters: Renter[] };

const step = (month: string, by: number) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + by, 1)).toISOString().slice(0, 7);
};
const monthFmt = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' });
const monthName = (month: string) => monthFmt.format(new Date(`${month}-01T00:00:00Z`));

/** Mirrors the API's rule (shop/renter-ei.ts) so the owner sees the amount before recording it. */
export function eiPreview(p: { days: number[] } | { net: string }, rates: { rate: string; max: string }, soFar: string) {
  const max = toUnits(rates.max)!;
  const week = (d: number) => ((2n * max * BigInt(Math.min(d, 5)) + 3900000n) / 7800000n) * 10000n; // days × 1/390 of the maximum, to the dollar
  const earned = 'net' in p ? (toUnits(p.net) ?? 0n) : p.days.reduce((t, d) => t + week(d), 0n);
  const room = max - toUnits(soFar)!;
  const insurable = earned < room ? earned : room > 0n ? room : 0n;
  const theirs = timesRate(fromUnits(insurable), (Number(rates.rate) / 100).toFixed(6));
  const yours = timesRate(theirs, '1.4');
  return { insurable: fromUnits(insurable), theirs, yours, total: fromUnits(toUnits(theirs)! + toUnits(yours)!) };
}

/** EI the shop pays for people who rent a chair, a month at a time. Shown only when the shop has some. */
export function RenterEi({ onChange }: { onChange: () => void }) {
  const { workers } = useWords();
  const [m, setM] = useState<Month>();
  const [open, setOpen] = useState<Renter>();
  const [error, setError] = useState('');
  const load = (month?: string) => api<Month>(`/renter-ei${month ? `?month=${month}` : ''}`).then((r) => (setM(r), setError('')), (e: Error) => setError(e.message));
  useEffect(() => void load(), []);
  // Nobody rents a chair: say nothing. Once a month has been shown, keep the card so the arrows still work.
  const [shown, setShown] = useState(false);
  useEffect(() => void (m?.renters.length && setShown(true)), [m]);
  if (!m || !shown) return error ? <p role="alert">{error}</p> : null;

  const last = m.weeks.at(-1)!.to;
  async function undo(r: Renter) {
    try {
      await api(`/renter-ei/${r.recorded!.id}/undo`, {});
      toast(`Undid ${r.name}'s EI for ${monthName(m!.month)}.`);
      await load(m!.month);
      onChange();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <section className="card">
      <div className="card-head wrap">
        <h2>EI for chair renters</h2>
        <span className="month-step">
          <button className="button" onClick={() => load(step(m.month, -1))} aria-label="Previous month">
            <span aria-hidden>←</span>
          </button>
          {monthName(m.month)}
          <button className="button" onClick={() => load(step(m.month, 1))} aria-label="Next month">
            <span aria-hidden>→</span>
          </button>
        </span>
      </div>
      <p className="muted">
        The CRA has the shop pay EI for {workers} who rent a chair: their share and yours. Usually due {fmtDate(`${step(m.month, 1)}-15`)}.
      </p>
      {error && <p role="alert">{error}</p>}
      {!m.ready && <p>You can record {monthName(m.month)} once its last week ends on {fmtDate(last)}.</p>}
      {m.ready && !m.rates && <p role="alert">Ledger doesn't have the CRA's EI rates for {m.month.slice(0, 4)}.</p>}
      {m.renters.length ? (
        <table className="list-table">
          <tbody>
            {m.renters.map((r) => (
              <tr key={r.id}>
                <td>{r.name}</td>
                <td className="num">
                  {r.recorded ? (
                    <>
                      {money(r.recorded.total)} <span className="pill posted">Recorded</span>
                    </>
                  ) : (
                    m.ready &&
                    m.rates && (
                      <button className="button" onClick={() => setOpen(r)} aria-label={`Work out EI for ${r.name}`}>
                        Work out EI
                      </button>
                    )
                  )}
                </td>
                <td className="c-del">
                  {r.recorded && (
                    <Menu label={`Actions for ${r.name}'s EI`}>
                      <button className="link" onClick={() => undo(r)}>
                        Undo
                      </button>
                    </Menu>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p>Nobody rented a chair that month.</p>
      )}
      {open && (
        <EiForm
          key={open.id + m.month}
          renter={open}
          month={m}
          onClose={() => setOpen(undefined)}
          onDone={async () => {
            await load(m.month);
            onChange();
          }}
        />
      )}
    </section>
  );
}

function EiForm({ renter, month, onClose, onDone }: { renter: Renter; month: Month; onClose: () => void; onDone: () => void }) {
  const panel = useRef<HTMLDialogElement>(null);
  const [basis, setBasis] = useState<'days' | 'net'>('days');
  const [days, setDays] = useState(renter.days.map(String));
  const [net, setNet] = useState('');
  const took = toUnits(renter.gross)! > 0n;
  const [gross, setGross] = useState(took ? renter.gross.replace(/00$/, '') : '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => panel.current?.showModal(), []);
  const how = basis === 'days' ? { basis, days: days.map(Number) } : { basis, net: net || '0' };
  const ei = eiPreview(how, month.rates!, renter.so_far);
  const some = toUnits(ei.total)! > 0n;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await api(`/barbers/${renter.id}/ei`, { month: month.month, gross, ...how });
      toast(`Recorded ${renter.name}'s EI for ${monthName(month.month)}.`);
      panel.current?.close();
      onDone();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <dialog ref={panel} className="side-panel" aria-labelledby="ei-title" onClose={onClose}>
      <form onSubmit={submit}>
        <h2 id="ei-title">
          EI for {renter.name}, {monthName(month.month)}
        </h2>
        <label className="field">
          Do you know what they spent to run their chair?
          <select value={basis} onChange={(e) => setBasis(e.target.value as 'days' | 'net')}>
            <option value="days">No, go by days worked</option>
            <option value="net">Yes, go by what they had left</option>
          </select>
        </label>
        {basis === 'days' ? (
          <>
            <p className="muted">Check the days worked each week. Ledger counted days with a sale or a finished visit.</p>
            {month.weeks.map((w, i) => (
              <label key={w.from} className="field">
                {fmtDay(w.from)} – {fmtDay(w.to)}
                <select value={days[i]} onChange={(e) => setDays(days.map((d, j) => (j === i ? e.target.value : d)))}>
                  {[0, 1, 2, 3, 4, 5, 6, 7].map((n) => (
                    <option key={n} value={n}>
                      {n} {n === 1 ? 'day' : 'days'}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </>
        ) : (
          <label className="field">
            Earned that month, less their expenses
            <input required inputMode="decimal" pattern="\d+(\.\d{1,2})?" placeholder="0.00" value={net} onChange={(e) => setNet(e.target.value)} />
          </label>
        )}
        <label className="field">
          Total they earned, before expenses and GST
          <input required inputMode="decimal" pattern="\d+(\.\d{1,2})?" placeholder="0.00" value={gross} onChange={(e) => setGross(e.target.value)} aria-describedby="gross-help" />
          <span id="gross-help" className="muted">
            {took ? `Ledger counted ${money(renter.gross)} in services and tips. Add anything they were paid outside Ledger.` : 'Ledger has no sales for them that month, so ask them.'} This goes on their T4.
          </span>
        </label>
        <p>
          {some ? (
            <>
              Their share {money(ei.theirs)} + shop's share {money(ei.yours)} = <strong>{money(ei.total)}</strong>. It's added to what you owe the CRA.
            </>
          ) : toUnits(renter.so_far)! >= toUnits(month.rates!.max)! ? (
            "They've reached the yearly maximum, so there's no EI to pay. Record it anyway: their T4 needs the total."
          ) : (
            "No EI for this month. Record it anyway if they didn't work, so it isn't flagged at year end."
          )}
        </p>
        {error && <p role="alert">{error}</p>}
        <div className="panel-footer">
          <button type="button" className="button" onClick={() => panel.current?.close()}>
            Cancel
          </button>
          <button className="button primary" disabled={busy}>
            Record {money(ei.total)}
          </button>
        </div>
      </form>
    </dialog>
  );
}
