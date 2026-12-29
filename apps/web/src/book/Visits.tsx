import { cancelNote, losesDeposit, tipFor, type PayStart, type Receipt, type SaleRow, type Visit } from '@ledger/customer-api';
import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { fmtDate, fmtDay, fmtTime } from '../dates';
import { money } from '../money';

/** The signed-in customer's bills and visits at every shop. A visit is moved on its own shop's page. */
export function Visits({ slug, onMove, onAgain }: { slug: string; onMove: (v: Visit) => void; onAgain: (v: Visit) => void }) {
  const [visits, setVisits] = useState<Visit[]>();
  const [sales, setSales] = useState<SaleRow[]>([]);
  const [paying, setPaying] = useState<string>();
  const [receipt, setReceipt] = useState<Receipt>();
  const [error, setError] = useState('');
  const fail = (e: Error) => setError(e.message);
  const load = () => Promise.all([api<Visit[]>('/customer/appointments').then(setVisits), api<SaleRow[]>('/customer/sales').then(setSales)]).then(() => setError(''), fail);
  useEffect(() => void load(), []);

  const cancel = (v: Visit) =>
    confirm(`Cancel ${v.service} on ${fmtDay(v.date)} at ${fmtTime(v.time)}? ${cancelNote(v, money)}`) &&
    api(`/customer/appointments/${v.id}/cancel`, { keep: losesDeposit(v) }).then(load, (e: Error) => load().then(() => fail(e))); // too late since they looked: show the new terms
  if (!visits) return error ? <p role="alert">{error}</p> : <p className="muted">Loading…</p>;

  const upcoming = visits.filter((v) => v.upcoming && v.status === 'booked').reverse();
  const past = visits.filter((v) => v.status !== 'cancelled' && !upcoming.includes(v));
  const bills = sales.filter((x) => x.status === 'open' && x.kind === 'sale'); // open prepays and tips are payments they didn't finish
  const receipts = sales.filter((x) => x.status !== 'open');
  const line = (v: Visit) => (
    <span>
      <strong>
        {fmtDay(v.date)} at {fmtTime(v.time)}
      </strong>
      <br />
      {v.service} with {v.barber} · {v.shop}
      {v.prepaid && ' · prepaid'}
      {v.deposit_status === 'due' && ' · not booked until the deposit is paid'}
      {v.deposit_status === 'paid' && v.status === 'booked' && ` · ${money(v.deposit)} deposit paid`}
      {v.deposit_status === 'kept' && ' · deposit kept'}
      {v.deposit_status === 'refunded' && ' · deposit refunded'}
      {v.status === 'no_show' && ' · missed'}
    </span>
  );

  return (
    <>
      {error && <p role="alert">{error}</p>}
      {bills.map((b) => (
        <section key={b.id} className="card book-card pay-bill">
          <h2>Your bill at {b.shop}</h2>
          <p className="muted">
            {fmtDate(b.date)} · {b.barber} · {money(b.subtotal)} + GST {money(b.tax)}
            {Number(b.deposit) > 0 && `, less your ${money(b.deposit)} deposit`}
          </p>
          {paying === b.id ? (
            <PayBill sale={b} onPaid={() => (setPaying(undefined), load())} />
          ) : (
            <button className="button primary" onClick={() => setPaying(b.id)}>
              Add a tip and pay
            </button>
          )}
        </section>
      ))}

      <section className="card book-card">
        <h2>Upcoming visits</h2>
        {!upcoming.length && <p className="muted">No upcoming visits.</p>}
        <ul className="visits">
          {upcoming.map((v) => (
            <li key={v.id}>
              {line(v)}
              {paying === v.id ? (
                <CardForm start={() => api<PayStart>(`/customer/appointments/${v.id}/deposit`, {})} onPaid={() => (setPaying(undefined), load())} />
              ) : v.billed ? (
                <span className="muted">Checked out</span>
              ) : v.deposit_status === 'due' ? (
                <span className="visit-actions">
                  <button className="button primary" onClick={() => setPaying(v.id)}>
                    Pay deposit
                  </button>
                  <button className="button" onClick={() => cancel(v)}>
                    Cancel
                  </button>
                </span>
              ) : (
                <span className="visit-actions">
                  {v.slug === slug ? (
                    <button className="button" onClick={() => onMove(v)}>
                      Move
                    </button>
                  ) : (
                    <a className="button" href={`book.html?shop=${v.slug}&visits=1`}>
                      Move
                    </a>
                  )}
                  <button className="button" onClick={() => cancel(v)}>
                    Cancel
                  </button>
                </span>
              )}
            </li>
          ))}
        </ul>
      </section>

      {past.length > 0 && (
        <section className="card book-card">
          <h2>Past visits</h2>
          <ul className="visits">
            {past.map((v) => (
              <li key={v.id}>
                {line(v)}
                {v.slug === slug ? (
                  <button className="button" aria-label={`Book again: ${v.service} with ${v.barber}`} onClick={() => onAgain(v)}>
                    Book again
                  </button>
                ) : (
                  <a className="button" href={`book.html?shop=${v.slug}`}>
                    Book again
                  </a>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {receipts.length > 0 && (
        <section className="card book-card">
          <h2>Receipts</h2>
          <ul className="visits">
            {receipts.map((x) => (
              <li key={x.id}>
                <span>
                  {fmtDate(x.date)} · {x.shop}
                  {x.kind === 'deposit' && (x.kept ? ' · deposit, kept by the shop' : ' · deposit')}
                  {x.status === 'refunded' && ' · refunded'}
                </span>
                <button
                  className="link"
                  aria-expanded={receipt?.id === x.id}
                  aria-label={`Receipt for ${money(x.total)}, ${fmtDate(x.date)}`}
                  onClick={() => (receipt?.id === x.id ? setReceipt(undefined) : api<Receipt>(`/customer/sales/${x.id}`).then(setReceipt, fail))}
                >
                  {money(x.total)}
                </button>
                {receipt?.id === x.id && <Lines r={receipt} />}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

function Lines({ r }: { r: Receipt }) {
  const row = (label: string, amount: string, key = label) => (
    <tr key={key}>
      <td>{label}</td>
      <td className="num">{money(amount)}</td>
    </tr>
  );
  return (
    <table className="receipt">
      <tbody>
        {r.lines.map((l, i) => row(`${l.name}${l.qty > 1 ? ` × ${l.qty}` : ''}`, l.amount, `line${i}`))}
        {r.kind === 'deposit' && row('Deposit', r.subtotal)}
        {row(`GST${r.gst_number ? ` (${r.gst_number})` : ''}`, r.tax)}
        {row('Tip', r.tip)}
        {row('Total', r.total)}
        {Number(r.deposit) > 0 && row('Deposit paid when booking', `-${r.deposit}`)}
      </tbody>
    </table>
  );
}

type StripeJs = {
  elements(o: { clientSecret: string }): { create(type: 'payment'): { mount(el: HTMLElement): void } };
  confirmPayment(o: { elements: unknown; redirect: 'if_required'; confirmParams: { return_url: string } }): Promise<{ error?: { message: string } }>;
};
type StripeInit = (key: string, o: { stripeAccount: string }) => StripeJs;
const STRIPE_JS = 'https://js.stripe.com/v3';
/** Stripe must load from its own site. One script tag, however often this runs. */
const loadStripe = () =>
  new Promise<StripeInit>((resolve, reject) => {
    const w = window as unknown as { Stripe?: StripeInit };
    if (w.Stripe) return resolve(w.Stripe);
    const tag = document.querySelector<HTMLScriptElement>(`script[src="${STRIPE_JS}"]`) ?? document.head.appendChild(Object.assign(document.createElement('script'), { src: STRIPE_JS }));
    tag.addEventListener('load', () => resolve(w.Stripe!));
    tag.addEventListener('error', () => (tag.remove(), reject(new Error("couldn't load the payment form; check your connection and try again"))));
  });

/** Stripe's card form, in the shop's own Stripe account. `start` makes the payment; `open` is the button that asks for it, or the form opens by itself. */
export function CardForm({ start, open, onOpen, onPaid, disabled }: { start: () => Promise<PayStart>; open?: string; onOpen?: () => void; onPaid: () => void; disabled?: boolean }) {
  const [form, setForm] = useState<{ stripe: StripeJs; elements: ReturnType<StripeJs['elements']>; total: string; sale: string }>();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (form && box.current) form.elements.create('payment').mount(box.current);
  }, [form]);
  const started = useRef(false); // effects may run twice
  useEffect(() => {
    if (open || started.current) return;
    started.current = true;
    void toCard();
  }, []);

  async function toCard() {
    setBusy('Loading…');
    setError('');
    try {
      const p = await start();
      if (!p.publishable_key) throw new Error("this shop can't take payments online yet; pay at the shop");
      const stripe = (await loadStripe())(p.publishable_key, { stripeAccount: p.stripe_account });
      setForm({ stripe, elements: stripe.elements({ clientSecret: p.client_secret }), total: p.total, sale: p.sale_id });
      onOpen?.();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy('');
    }
  }

  async function pay() {
    setBusy('Paying…');
    setError('');
    const back = new URL(location.href); // only some banks' checks leave the page; they come back to My visits
    back.searchParams.set('visits', '1');
    const { error: e } = await form!.stripe.confirmPayment({ elements: form!.elements, redirect: 'if_required', confirmParams: { return_url: back.href } });
    if (e) return (setError(e.message), setBusy(''));
    // Paid at Stripe, which tells the API; wait for it to show.
    for (let i = 0; i < 15; i++) {
      const paid = await api<Receipt>(`/customer/sales/${form!.sale}`).then((r) => r.status === 'paid', () => false);
      if (paid) return onPaid();
      await new Promise((r) => setTimeout(r, 2000));
    }
    setBusy("Payment sent. It'll show as paid in a minute.");
  }

  return (
    <>
      {form && <div ref={box} />}
      {error && <p role="alert">{error}</p>}
      <button className="button primary" disabled={!!busy || disabled} onClick={form ? pay : toCard}>
        {busy || (form ? `Pay ${money(form.total)}` : (open ?? 'Try again'))}
      </button>
    </>
  );
}

/** Pays an open bill: pick a tip, then the card. */
function PayBill({ sale, onPaid }: { sale: SaleRow; onPaid: () => void }) {
  const [tip, setTip] = useState(tipFor(sale.subtotal, 20)); // on the price before GST, as at the shop's checkout
  const [chosen, setChosen] = useState(false); // the card form is up: the tip is settled
  const total = (Number(sale.subtotal) + Number(sale.tax) - Number(sale.deposit) + (Number(tip) || 0)).toFixed(2);

  return (
    <>
      {!chosen && (
        <>
          <div className="slots" role="group" aria-label="Tip">
            {[0, 15, 18, 20, 25].map((pct) => {
              const on = tip === tipFor(sale.subtotal, pct);
              return (
                <button key={pct} className={`button${on ? ' primary' : ''}`} aria-pressed={on} onClick={() => setTip(tipFor(sale.subtotal, pct))}>
                  {pct ? `${pct}%` : 'No tip'}
                </button>
              );
            })}
          </div>
          <label className="field">
            Tip
            <input inputMode="decimal" value={tip} onChange={(e) => setTip(e.target.value)} />
          </label>
        </>
      )}
      <CardForm
        start={() => api<PayStart>(`/customer/sales/${sale.id}/pay`, { tip })}
        open={`Continue to payment · ${money(total)}`}
        disabled={!/^\d{1,6}(\.\d{1,2})?$/.test(tip)}
        onOpen={() => setChosen(true)}
        onPaid={onPaid}
      />
    </>
  );
}
