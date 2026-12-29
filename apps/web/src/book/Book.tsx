import { depositTerms, type Booked, type Customer, type PayStart, type ShopInfo, type Slot, type Visit } from '@ledger/customer-api';
import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api';
import { fmtDay, fmtTime } from '../dates';
import { money } from '../money';
import { Icon } from '../ui';
import { Account } from './Account';
import { CardForm, Visits } from './Visits';

// A shop's booking link and QR code: book.html?shop=<slug> (older links: book.html#<slug>). With the app installed the
// link opens the app on that shop; everyone else books here. Adding &visits=1 opens My visits (from emails).
const params = new URLSearchParams(location.search ?? '');
const slug = params.get('shop') ?? location.hash.slice(1).split('/')[0];
const stores = [
  { name: 'App Store', url: import.meta.env.VITE_APP_STORE_URL as string | undefined },
  { name: 'Google Play', url: import.meta.env.VITE_PLAY_STORE_URL as string | undefined },
].filter((s) => s.url);

const localDay = (offset: number) => new Date(Date.now() + offset * 86400000).toLocaleDateString('en-CA');
const days = Array.from({ length: 14 }, (_, i) => localDay(i));
const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'short' });

type Details = { name: string; phone: string; text_ok: boolean };

/** Customer booking: service → who → time → details → an emailed code the first time → a deposit if the service needs one → booked. */
export function Book() {
  const [info, setInfo] = useState<ShopInfo>();
  const [me, setMe] = useState<Customer | null>(); // null when signed out
  const [view, setView] = useState<'book' | 'visits' | 'account'>(params.has('visits') || !slug ? 'visits' : 'book');
  const [service, setService] = useState<ShopInfo['services'][number]>();
  const [who, setWho] = useState<string>(); // '' = anyone
  const [day, setDay] = useState(days[0]);
  const [slots, setSlots] = useState<Slot[]>();
  const [slot, setSlot] = useState<Slot>();
  const [details, setDetails] = useState<Details>(); // typed, and waiting for the emailed code
  const [booked, setBooked] = useState<Booked>();
  const [moving, setMoving] = useState<Visit>(); // picking a time moves this visit instead of booking
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const loadMe = () => api<Customer>('/customer/me').then(setMe, () => setMe(null));
  useEffect(() => {
    void loadMe();
    if (slug) api<ShopInfo>(`/public/${slug}`).then((i) => (setInfo(i), (document.title = `Book · ${i.shop.name}`)), () => setError("We couldn't find that shop. Check the link."));
  }, []);
  useEffect(() => {
    if (!service || who === undefined) return;
    let live = true; // a slow answer for a day they've moved past is dropped
    setSlots(undefined);
    api<Slot[]>(`/public/${slug}/slots?service=${service.id}&date=${day}${who ? `&staff=${who}` : ''}`).then((r) => live && setSlots(r), (e: Error) => live && (setSlots([]), setError(e.message)));
    return () => void (live = false);
  }, [service, who, day, slot === undefined]); // back on the times: they may have changed

  /** Runs one step with the buttons off. If the time was taken, they go back to pick another. */
  async function step(fn: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (err) {
      setError((err as Error).message);
      if ((err as { status?: number }).status === 409) (setSlot(undefined), setDetails(undefined));
    } finally {
      setBusy(false);
    }
  }
  const book = (d: Details) =>
    step(async () => {
      setBooked(await api<Booked>(`/public/${slug}/appointments`, { ...d, service_id: service!.id, staff_id: slot!.staff_id, date: day, time: slot!.time }));
      setDetails(undefined);
      void loadMe(); // the booking filled in their name and phone
    });
  const pick = (s: Slot) =>
    moving
      ? step(async () => {
          setBooked(await api<Booked>(`/customer/appointments/${moving.id}/move`, { date: day, time: s.time, staff_id: s.staff_id }));
          setMoving(undefined);
        })
      : setSlot(s);

  function startOver() {
    setBooked(undefined);
    setService(undefined);
    setWho(undefined);
    setSlot(undefined);
    setDetails(undefined);
    setMoving(undefined);
    setError('');
    setView('book');
  }
  /** Picks a time for the same service and barber: to move the visit, or to book it again. */
  function again(v: Visit, moving = false) {
    const same = info?.services.find((x) => x.id === v.service_id);
    if (!same) return setError(`${v.service} can't be booked online any more; call the shop${moving ? ' to move this visit' : ''}.`);
    startOver();
    setService(same);
    if (moving) (setMoving(v), setWho(v.staff_id), setDay(v.date));
    else if (name(v.staff_id)) setWho(v.staff_id); // else they choose: that barber can't be booked now
  }

  const name = (id: string) => info?.staff.find((s) => s.id === id)?.name;
  const tab = (id: typeof view, label: string, open = () => setView(id)) => (
    <button aria-current={view === id ? 'page' : undefined} onClick={() => (setError(''), open())}>
      {label}
    </button>
  );
  const back = (fn: () => void, label = 'Back') => (
    <button className="link back" onClick={() => (fn(), setError(''))}>
      ← {label}
    </button>
  );
  const summary = service && slot && (
    <p>
      {service.name} with {name(slot.staff_id)}
      <br />
      <strong>
        {fmtDay(day)} at {fmtTime(slot.time)}
      </strong>
    </p>
  );

  return (
    <main className="book">
      <header className="book-head">
        <Icon.Scissors />
        <h1>{info?.shop.name ?? 'Book a visit'}</h1>
      </header>
      <nav className="tabs" aria-label="Your booking">
        {slug && tab('book', 'Book', startOver)}
        {tab('visits', me === null ? 'Sign in' : 'My visits')}
        {me && tab('account', 'Account')}
      </nav>
      {error && <p role="alert">{error}</p>}

      {view !== 'book' ? (
        me ? (
          view === 'account' ? (
            <Account me={me} onChanged={(c) => (setMe(c), c || setView('visits'))} />
          ) : (
            <Visits slug={slug} onMove={(v) => again(v, true)} onAgain={(v) => again(v)} />
          )
        ) : (
          me === null && (
            <section className="card book-card">
              <h2>Sign in</h2>
              <EmailCode why="See, move or cancel your visits, and pay your bill." onDone={loadMe} />
            </section>
          )
        )
      ) : booked?.deposit ? (
        <section className="card book-card">
          <h2>Pay your deposit to book</h2>
          <p>
            {booked.service} with {booked.staff}
            <br />
            <strong>
              {fmtDay(booked.date)} at {fmtTime(booked.time)}
            </strong>
          </p>
          <p>
            <strong>{money(booked.deposit.amount)} deposit.</strong> {depositTerms(booked.deposit.cancel_hours, !booked.deposit.refundable)}
          </p>
          <p className="muted">We're holding this time for {booked.deposit.minutes} minutes.</p>
          <CardForm start={() => api<PayStart>(`/customer/appointments/${booked.id}/deposit`, {})} onPaid={() => setBooked({ ...booked, deposit: undefined })} />
        </section>
      ) : booked ? (
        <section className="card book-card">
          <h2>You're booked</h2>
          <p>
            {booked.service} with {booked.staff}
            <br />
            <strong>
              {fmtDay(booked.date)} at {fmtTime(booked.time)}
            </strong>
          </p>
          <p className="muted">{booked.date > localDay(1) && "We'll email you a reminder the day before. "}Need to change it? Open My visits.</p>
          <button className="button" onClick={() => setView('visits')}>
            See my visits
          </button>
        </section>
      ) : !info ? (
        !error && <p className="muted">Loading…</p>
      ) : !service ? (
        <section className="card book-card">
          <h2>Choose a service</h2>
          <div className="choices">
            {info.services.map((s) => (
              <button key={s.id} className="tile" onClick={() => setService(s)}>
                <span>{s.name}</span>
                <span className="muted">
                  {s.minutes} min · {money(s.price)}
                  {Number(s.deposit) > 0 && ` · ${money(s.deposit)} deposit`}
                </span>
              </button>
            ))}
          </div>
          {!info.services.length && <p className="muted">No services are open for booking yet. Call the shop to book.</p>}
        </section>
      ) : who === undefined ? (
        <section className="card book-card">
          {back(() => setService(undefined))}
          <h2>Who with?</h2>
          <div className="choices">
            <button className="tile" onClick={() => setWho('')}>
              <span>Anyone</span>
              <span className="muted">First available</span>
            </button>
            {info.staff.map((s) => (
              <button key={s.id} className="tile" onClick={() => setWho(s.id)}>
                <span>{s.name}</span>
              </button>
            ))}
          </div>
        </section>
      ) : !slot ? (
        <section className="card book-card">
          {moving ? back(() => (setMoving(undefined), setView('visits')), 'Keep my current time') : back(() => setWho(undefined))}
          <h2>
            {moving && 'Move: '}
            {service.name}
            {who && ` with ${name(who) ?? moving?.barber}`}
          </h2>
          <div className="days" role="group" aria-label="Day">
            {days.map((d) => (
              <button key={d} aria-pressed={d === day} aria-label={fmtDay(d)} onClick={() => setDay(d)}>
                <span>{weekday.format(new Date(`${d}T12:00`))}</span>
                <strong>{Number(d.slice(8))}</strong>
              </button>
            ))}
          </div>
          <label className="field">
            Or pick a later day
            <input type="date" value={day} min={days[0]} max={localDay(60)} onChange={(e) => e.target.value && setDay(e.target.value)} />
          </label>
          {!slots ? (
            <p className="muted">Finding times…</p>
          ) : slots.length ? (
            <div className="slots">
              {slots.map((s) => (
                <button key={s.time} className="button" disabled={busy} onClick={() => pick(s)}>
                  {fmtTime(s.time)}
                </button>
              ))}
            </div>
          ) : (
            <p className="muted">No times left on {fmtDay(day)}. Try another day.</p>
          )}
        </section>
      ) : details ? (
        <section className="card book-card">
          {back(() => setDetails(undefined))}
          <h2>Confirm it's you</h2>
          {summary}
          <EmailCode why={`No password needed. We'll email you a code, and ${Number(service.deposit) > 0 ? 'you pay the deposit' : 'your booking is made'} once you enter it.`} onDone={() => loadMe().then(() => book(details))} />
        </section>
      ) : (
        <section className="card book-card">
          {back(() => setSlot(undefined))}
          <h2>Your details</h2>
          {summary}
          <form
            className="book-form"
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              const d: Details = { name: String(f.get('name')), phone: String(f.get('phone')), text_ok: f.has('text_ok') };
              me ? book(d) : (setDetails(d), setError(''));
            }}
          >
            <label className="field">
              Name
              <input name="name" required maxLength={100} autoComplete="name" defaultValue={me?.name ?? ''} />
            </label>
            <label className="field">
              Phone
              <input name="phone" type="tel" required minLength={7} autoComplete="tel" defaultValue={me?.phone ?? ''} />
            </label>
            {info.shop.texts && (
              <label className="check">
                <input type="checkbox" name="text_ok" /> Text me a reminder the day before
              </label>
            )}
            {Number(service.deposit) > 0 && (
              <p>
                <strong>{money(service.deposit)} deposit to book.</strong> {depositTerms(info.shop.cancel_hours)}
              </p>
            )}
            {me && <p className="muted">Booking as {me.email}</p>}
            <button className="button primary" disabled={busy || me === undefined}>
              {me === null ? 'Continue' : Number(service.deposit) > 0 ? 'Continue to deposit' : 'Book it'}
            </button>
          </form>
        </section>
      )}

      {stores.length > 0 && (
        <p className="muted store-links">
          Or get the app:{' '}
          {stores.map((s) => (
            <a key={s.name} href={s.url}>
              {s.name}
            </a>
          ))}
        </p>
      )}
    </main>
  );
}

/** Signs the customer in with a code sent to their email: no password. */
function EmailCode({ why, onDone }: { why: string; onDone: () => unknown }) {
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    setBusy(true);
    setError('');
    try {
      if (sent) {
        await api('/customer/verify', { email, code: f.code, web: true });
        await onDone();
      } else {
        await api('/customer/code', { email: f.email });
        setEmail(f.email);
        setSent(true);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="book-form" onSubmit={submit} key={String(sent)}>
      <p className="muted">{sent ? `We sent a 6-digit code to ${email}. It works for 10 minutes. Check your spam folder if it isn't there.` : why}</p>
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
      <button className="button primary" disabled={busy}>
        {sent ? 'Confirm' : 'Email me a code'}
      </button>
      {sent && (
        <button type="button" className="link" onClick={() => (setSent(false), setError(''))}>
          Use a different email, or send a new code
        </button>
      )}
    </form>
  );
}
