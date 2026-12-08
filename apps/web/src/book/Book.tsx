import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from '../api';
import { fmtDate } from '../dates';
import { fmt } from '../money';
import { Icon } from '../ui';

type Info = { shop: { name: string }; captcha: string | null; services: { id: string; name: string; minutes: number; price: string }[]; staff: { id: string; name: string }[] };
type Slot = { time: string; staff_id: string };
type Booked = { id: string; date: string; time: string; staff: string; service: string; cancel_token?: string };
type Customer = { email: string; name: string | null; phone: string | null };
type SaleRow = { id: string; date: string; subtotal: string; tax: string; total: string; status: 'open' | 'paid' | 'refunded'; shop: string; barber: string };
type Receipt = SaleRow & { subtotal: string; tax: string; tip: string; gst_number: string | null; lines: { name: string; qty: number; amount: string }[] };
type Visit = { id: string; shop: string; slug: string; staff_id: string; barber: string; service_id: string; service: string; date: string; time: string; status: string; upcoming: boolean };

// The page's address is book.html#<shop slug>, or book.html#<slug>/cancel/<token> from a confirmation.
const [slug = '', action, token] = location.hash.slice(1).split('/');
const localDay = (offset: number) => new Date(Date.now() + offset * 86400000).toLocaleDateString('en-CA');
const days = Array.from({ length: 14 }, (_, i) => localDay(i));
const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'short' });

/** Customer booking: service → barber → time → contact details → confirmation. No sign-in. */
export function Book() {
  const [info, setInfo] = useState<Info>();
  const [error, setError] = useState('');
  const [service, setService] = useState<Info['services'][number]>();
  const [barber, setBarber] = useState<string>(); // '' = anyone
  const [day, setDay] = useState(days[0]);
  const [slots, setSlots] = useState<Slot[]>();
  const [slot, setSlot] = useState<Slot>();
  const [booked, setBooked] = useState<Booked>();
  const [busy, setBusy] = useState(false);
  const [me, setMe] = useState<Customer | null>(); // the signed-in customer, if any
  const [view, setView] = useState<'book' | 'signin' | 'visits'>(slug ? 'book' : 'visits');
  const [moving, setMoving] = useState<Visit>(); // a visit being moved: picking a time moves it instead of booking

  const loadMe = () => api<Customer>('/customer/me').then(setMe, () => setMe(null));
  useEffect(() => void loadMe(), []);
  useEffect(() => {
    if (slug && action !== 'cancel') api<Info>(`/public/${slug}`).then((i) => (setInfo(i), (document.title = `Book · ${i.shop.name}`)), (e: Error) => setError(e.message));
  }, []);
  useEffect(() => {
    if (!service || barber === undefined) return;
    setSlots(undefined);
    api<Slot[]>(`/public/${slug}/slots?service=${service.id}&date=${day}${barber ? `&staff=${barber}` : ''}`).then(setSlots, (e: Error) => setError(e.message));
  }, [service, barber, day]);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    try {
      const f = Object.fromEntries(new FormData(e.currentTarget));
      setBooked(await api<Booked>(`/public/${slug}/appointments`, { ...f, service_id: service!.id, staff_id: slot!.staff_id, date: day, time: slot!.time }));
      setError('');
      if (me) loadMe(); // the booking filled in their name and phone
    } catch (err) {
      setError((err as Error).message);
      setSlot(undefined); // the time may be gone: pick again
      setSlots(undefined);
      api<Slot[]>(`/public/${slug}/slots?service=${service!.id}&date=${day}${barber ? `&staff=${barber}` : ''}`).then(setSlots);
    } finally {
      setBusy(false);
    }
  }

  if (action === 'cancel') return <Cancel />;

  // Picking a time while moving a visit moves it at once: the details are already on the visit.
  async function pick(s: Slot) {
    if (!moving) return setSlot(s);
    try {
      setBooked(await api<Booked>(`/customer/appointments/${moving.id}/move`, { date: day, time: s.time, staff_id: s.staff_id }));
      setMoving(undefined);
      setError('');
    } catch (err) {
      setError((err as Error).message);
    }
  }
  function move(v: Visit) {
    setMoving(v);
    setService(info?.services.find((x) => x.id === v.service_id));
    setBarber(info?.staff.some((x) => x.id === v.staff_id) ? v.staff_id : '');
    setDay(v.date);
    setSlot(undefined);
    setBooked(undefined);
    setView('book');
  }
  const startOver = () => (setBooked(undefined), setService(undefined), setBarber(undefined), setSlot(undefined), setMoving(undefined), setView('book'));

  const name = (id: string) => info?.staff.find((s) => s.id === id)?.name;
  const back = (fn: () => void) => (
    <button className="link back" onClick={() => (fn(), setError(''))}>
      ← Back
    </button>
  );

  return (
    <main className="book">
      <header className="book-head">
        <Icon.Scissors />
        <h1>{info?.shop.name ?? 'Book an appointment'}</h1>
        <nav className="book-account">
          {me ? (
            <>
              {view === 'visits' && slug ? (
                <button className="link" onClick={startOver}>
                  Book
                </button>
              ) : (
                <button className="link" onClick={() => setView('visits')}>
                  My visits
                </button>
              )}
              <button className="link" onClick={() => api('/customer/logout', {}).then(() => (setMe(null), setView(slug ? 'book' : 'signin')))}>
                Sign out
              </button>
            </>
          ) : (
            me === null &&
            view !== 'signin' && (
              <button className="link" onClick={() => setView('signin')}>
                Sign in
              </button>
            )
          )}
        </nav>
      </header>
      {error && <p role="alert">{error}</p>}

      {view === 'signin' || (view === 'visits' && me === null) ? (
        <SignIn onDone={() => (loadMe(), setView(slug ? 'book' : 'visits'))} onCancel={slug ? () => setView('book') : undefined} />
      ) : view === 'visits' ? (
        me && <Visits onMove={move} slug={slug} />
      ) : booked ? (
        <section className="card book-card">
          <h2>You're booked</h2>
          <p>
            {booked.service} with {booked.staff}
            <br />
            <strong>
              {fmtDate(booked.date)} at {booked.time}
            </strong>
          </p>
          {me ? (
            <p>
              <button className="link" onClick={() => setView('visits')}>
                See or change my visits
              </button>
            </p>
          ) : (
            <p className="muted">
              Can't make it? <a href={`#${slug}/cancel/${booked.cancel_token}`}>Cancel this booking</a>. Save this link, or{' '}
              <button className="link" onClick={() => setView('signin')}>
                sign in with your email
              </button>{' '}
              to see and change your visits.
            </p>
          )}
        </section>
      ) : !service ? (
        <section className="card book-card">
          <h2>Choose a service</h2>
          <div className="choices">
            {info?.services.map((s) => (
              <button key={s.id} className="tile" onClick={() => setService(s)}>
                <span>{s.name}</span>
                <span className="muted">
                  {s.minutes} min · {fmt(s.price)}
                </span>
              </button>
            ))}
            {info && !info.services.length && <p className="muted">No services are open for booking yet.</p>}
          </div>
        </section>
      ) : barber === undefined ? (
        <section className="card book-card">
          {back(() => setService(undefined))}
          <h2>Choose a barber</h2>
          <div className="choices">
            <button className="tile" onClick={() => setBarber('')}>
              <span>Anyone</span>
              <span className="muted">First available</span>
            </button>
            {info?.staff.map((s) => (
              <button key={s.id} className="tile" onClick={() => setBarber(s.id)}>
                <span>{s.name}</span>
              </button>
            ))}
          </div>
        </section>
      ) : !slot ? (
        <section className="card book-card">
          {moving ? (
            <button className="link back" onClick={() => (setMoving(undefined), setView('visits'))}>
              ← Keep my current time
            </button>
          ) : (
            back(() => setBarber(undefined))
          )}
          <h2>
            {moving ? 'Move: ' : ''}
            {service.name} {barber ? `with ${name(barber)}` : ''}
          </h2>
          <div className="days" role="group" aria-label="Day">
            {days.map((d) => (
              <button key={d} aria-pressed={d === day} onClick={() => setDay(d)}>
                <span>{weekday.format(new Date(`${d}T12:00`))}</span>
                <strong>{Number(d.slice(8))}</strong>
              </button>
            ))}
          </div>
          {!slots ? (
            <p className="muted">Finding times…</p>
          ) : slots.length ? (
            <div className="slots">
              {slots.map((s) => (
                <button key={s.time} className="button" onClick={() => pick(s)}>
                  {s.time}
                </button>
              ))}
            </div>
          ) : (
            <p className="muted">No times left on {fmtDate(day)}. Try another day.</p>
          )}
        </section>
      ) : (
        <section className="card book-card">
          {back(() => setSlot(undefined))}
          <h2>Your details</h2>
          <p>
            {service.name} with {name(slot.staff_id)}, {fmtDate(day)} at {slot.time}
          </p>
          <form className="book-form" onSubmit={submit}>
            <label className="field">
              Name
              <input name="name" required autoComplete="name" defaultValue={me?.name ?? ''} />
            </label>
            <label className="field">
              Phone
              <input name="phone" type="tel" required autoComplete="tel" defaultValue={me?.phone ?? ''} />
            </label>
            {me ? (
              <p className="muted">Booking as {me.email}</p>
            ) : (
              <label className="field">
                Email (optional)
                <input name="email" type="email" autoComplete="email" />
              </label>
            )}
            {info?.captcha && !me && <Captcha siteKey={info.captcha} />}
            <button className="button primary" disabled={busy}>
              Book it
            </button>
          </form>
        </section>
      )}
    </main>
  );
}

/** Sign in with a code sent to the customer's email: no password. */
function SignIn({ onDone, onCancel }: { onDone: () => void; onCancel?: () => void }) {
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [error, setError] = useState('');
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    try {
      if (!sent) {
        await api('/customer/code', { email: f.email });
        setEmail(f.email);
        setSent(true);
      } else {
        await api('/customer/verify', { email, code: f.code });
        onDone();
      }
      setError('');
    } catch (err) {
      setError((err as Error).message);
    }
  }
  return (
    <section className="card book-card">
      {onCancel && (
        <button className="link back" onClick={onCancel}>
          ← Back
        </button>
      )}
      <h2>Sign in</h2>
      <p className="muted">{sent ? `We sent a 6-digit code to ${email}. It works for 10 minutes.` : 'Book faster, and see or change your visits. No password: we email you a code.'}</p>
      <form className="book-form" onSubmit={submit} key={String(sent)}>
        {sent ? (
          <label className="field">
            Code
            <input name="code" required inputMode="numeric" pattern="\d{6}" maxLength={6} autoComplete="one-time-code" autoFocus />
          </label>
        ) : (
          <label className="field">
            Email
            <input name="email" type="email" required autoComplete="email" />
          </label>
        )}
        {error && <p role="alert">{error}</p>}
        <button className="button primary">{sent ? 'Sign in' : 'Email me a code'}</button>
        {sent && (
          <button type="button" className="link" onClick={() => (setSent(false), setError(''))}>
            Use a different email
          </button>
        )}
      </form>
    </section>
  );
}

/** The signed-in customer's visits at every shop: upcoming ones can be moved (at this shop) or cancelled. */
function Visits({ onMove, slug }: { onMove: (v: Visit) => void; slug: string }) {
  const [visits, setVisits] = useState<Visit[]>();
  const [error, setError] = useState('');
  const load = () => api<Visit[]>('/customer/appointments').then(setVisits, (e: Error) => setError(e.message));
  useEffect(() => void load(), []);
  const cancel = (v: Visit) => confirm(`Cancel ${v.service} on ${fmtDate(v.date)} at ${v.time}?`) && api(`/customer/appointments/${v.id}/cancel`, {}).then(load, (e: Error) => setError(e.message));
  const upcoming = visits?.filter((v) => v.upcoming && v.status === 'booked').reverse() ?? [];
  const past = visits?.filter((v) => v.status !== 'cancelled' && !upcoming.includes(v)) ?? []; // includes visits checked out early
  const line = (v: Visit) => (
    <span>
      <strong>
        {fmtDate(v.date)} at {v.time}
      </strong>{' '}
      · {v.service} with {v.barber} · {v.slug === slug ? v.shop : <a href={`book.html#${v.slug}`}>{v.shop}</a>}
    </span>
  );
  return (
    <section className="card book-card">
      <h2>My visits</h2>
      {error && <p role="alert">{error}</p>}
      {!visits ? (
        <p className="muted">Loading…</p>
      ) : (
        <>
          {upcoming.length ? (
            <ul className="visits">
              {upcoming.map((v) => (
                <li key={v.id}>
                  {line(v)}
                  <span className="visit-actions">
                    {v.slug === slug && (
                      <button className="link" onClick={() => onMove(v)}>
                        Move
                      </button>
                    )}
                    <button className="link" onClick={() => cancel(v)}>
                      Cancel
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">No upcoming visits.</p>
          )}
          <Receipts />
          {past.length > 0 && (
            <>
              <h3>Past visits</h3>
              <ul className="visits">
                {past.map((v) => (
                  <li key={v.id}>
                    {line(v)}
                    {v.status === 'no_show' && <span className="muted"> · missed</span>}
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </section>
  );
}

/** What the customer paid at each visit; tap one for the itemized receipt. */
function Receipts() {
  const [sales, setSales] = useState<SaleRow[]>();
  const [open, setOpen] = useState<Receipt>();
  const [paying, setPaying] = useState<SaleRow>();
  const load = () => api<SaleRow[]>('/customer/sales').then(setSales);
  useEffect(() => void load(), []);
  if (!sales?.length) return null;
  const show = (id: string) => (open?.id === id ? setOpen(undefined) : api<Receipt>(`/customer/sales/${id}`).then(setOpen));
  return (
    <>
      <h3>Receipts</h3>
      <ul className="visits">
        {sales.map((x) => (
          <li key={x.id}>
            <span>
              <strong>{fmtDate(x.date)}</strong> · {x.shop} · {x.barber}
              {x.status === 'refunded' && <span className="muted"> · refunded</span>}
              {x.status === 'open' && <span className="muted"> · not paid yet</span>}
            </span>
            {x.status === 'open' ? (
              <button className="button primary" onClick={() => setPaying(x)}>
                Pay
              </button>
            ) : (
              <button className="link" aria-expanded={open?.id === x.id} onClick={() => show(x.id)}>
                {fmt(x.total)}
              </button>
            )}
            {paying?.id === x.id && <PayBill sale={x} onPaid={() => (setPaying(undefined), load())} />}
            {open?.id === x.id && (
              <table className="receipt">
                <tbody>
                  {open.lines.map((l, i) => (
                    <tr key={i}>
                      <td>
                        {l.name}
                        {l.qty > 1 && ` × ${l.qty}`}
                      </td>
                      <td className="num">{fmt(l.amount)}</td>
                    </tr>
                  ))}
                  <tr>
                    <td>GST{open.gst_number && <span className="muted"> ({open.gst_number})</span>}</td>
                    <td className="num">{fmt(open.tax)}</td>
                  </tr>
                  <tr>
                    <td>Tip</td>
                    <td className="num">{fmt(open.tip)}</td>
                  </tr>
                  <tr>
                    <th>Total</th>
                    <th className="num">{fmt(open.total)}</th>
                  </tr>
                </tbody>
              </table>
            )}
          </li>
        ))}
      </ul>
    </>
  );
}

type StripeJs = {
  elements(o: { clientSecret: string }): { create(type: 'payment'): { mount(el: HTMLElement): void; destroy(): void } };
  confirmPayment(o: { elements: unknown; redirect: 'if_required' }): Promise<{ error?: { message: string } }>;
};
const STRIPE_JS = 'https://js.stripe.com/v3';
const loadStripeJs = () =>
  new Promise<(key: string) => StripeJs>((resolve, reject) => {
    const w = window as unknown as { Stripe?: (key: string) => StripeJs };
    if (w.Stripe) return resolve(w.Stripe);
    // Stripe requires loading Stripe.js from its own site; one script tag however often this runs.
    const tag = document.querySelector<HTMLScriptElement>(`script[src="${STRIPE_JS}"]`) ?? document.head.appendChild(Object.assign(document.createElement('script'), { src: STRIPE_JS }));
    tag.addEventListener('load', () => resolve(w.Stripe!));
    tag.addEventListener('error', () => reject(new Error("couldn't load the payment form; check your connection")));
  });

const sub = (total: string, pct: number) => ((Number(total) * pct) / 100).toFixed(2);

/** Pays an open bill: pick a tip, then Stripe's card form (Apple Pay and Google Pay where the browser has them). */
function PayBill({ sale, onPaid }: { sale: SaleRow; onPaid: () => void }) {
  const [tip, setTip] = useState(sub(sale.subtotal, 20)); // tips are on the price before GST, as at the shop's checkout
  const [form, setForm] = useState<{ stripe: StripeJs; elements: unknown; total: string }>();
  const [state, setState] = useState<'tip' | 'card' | 'paying' | 'waiting'>('tip');
  const [error, setError] = useState('');
  const box = useRef<HTMLDivElement>(null);

  async function toCard() {
    try {
      const r = await api<{ client_secret: string; publishable_key: string | null; total: string }>(`/customer/sales/${sale.id}/pay`, { tip });
      if (!r.publishable_key) throw new Error('online payments are not set up at this shop yet');
      const stripe = (await loadStripeJs())(r.publishable_key);
      const elements = stripe.elements({ clientSecret: r.client_secret });
      setForm({ stripe, elements, total: r.total });
      setState('card');
      setError('');
      setTimeout(() => box.current && elements.create('payment').mount(box.current));
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function confirm() {
    setState('paying');
    const { error: e } = await form!.stripe.confirmPayment({ elements: form!.elements, redirect: 'if_required' });
    if (e) return (setError(e.message), setState('card'));
    // Stripe tells the API by webhook; wait for the bill to show paid.
    setState('waiting');
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      if ((await api<Receipt>(`/customer/sales/${sale.id}`)).status === 'paid') return onPaid();
    }
    setError("Payment sent. It'll show as paid in a minute.");
  }

  return (
    <div className="pay-bill">
      {state === 'tip' ? (
        <>
          <div className="tip" role="group" aria-label="Tip">
            {[0, 15, 18, 20, 25].map((p) => (
              <button key={p} aria-pressed={tip === sub(sale.subtotal, p)} onClick={() => setTip(sub(sale.subtotal, p))}>
                {p ? `${p}%` : 'None'}
              </button>
            ))}
          </div>
          <label className="field">
            Tip
            <input inputMode="decimal" value={tip} onChange={(e) => setTip(e.target.value)} />
          </label>
          <button className="button primary" onClick={toCard}>
            Continue to payment · {fmt((Number(sale.subtotal) + Number(sale.tax) + (Number(tip) || 0)).toFixed(2))}
          </button>
        </>
      ) : (
        <>
          <div ref={box} />
          <button className="button primary" disabled={state !== 'card'} onClick={confirm}>
            {state === 'card' ? `Pay ${fmt(form!.total)}` : 'Paying…'}
          </button>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

function Cancel() {
  const [state, setState] = useState<'ask' | 'done' | string>('ask');
  const cancel = () => api('/public/appointments/cancel', { token }).then(() => setState('done'), (e: Error) => setState(e.message));
  return (
    <main className="book">
      <section className="card book-card">
        <h2>Cancel your booking</h2>
        {state === 'ask' ? (
          <button className="button primary" onClick={cancel}>
            Yes, cancel it
          </button>
        ) : state === 'done' ? (
          <p>
            Cancelled. <a href={`#${slug}`}>Book another time</a>
          </p>
        ) : (
          <p role="alert">{state}</p>
        )}
      </section>
    </main>
  );
}

type Turnstile = { render(el: HTMLElement, opts: { sitekey: string }): string; remove(id: string): void };
const SCRIPT = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

/** Cloudflare Turnstile's "not a robot" box. It adds a cf-turnstile-response field to the form it sits in. */
function Captcha({ siteKey }: { siteKey: string }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let live = true;
    let id: string | undefined;
    const w = window as unknown as { turnstile?: Turnstile };
    const draw = () => {
      if (live && box.current && w.turnstile) id = w.turnstile.render(box.current, { sitekey: siteKey });
    };
    if (w.turnstile) draw();
    else {
      // One script tag, however many times the form mounts.
      const tag = document.querySelector<HTMLScriptElement>(`script[src="${SCRIPT}"]`) ?? document.head.appendChild(Object.assign(document.createElement('script'), { src: SCRIPT, async: true }));
      tag.addEventListener('load', draw);
    }
    return () => {
      live = false;
      if (id) w.turnstile?.remove(id);
    };
  }, [siteKey]);
  return <div ref={box} className="captcha" />;
}
