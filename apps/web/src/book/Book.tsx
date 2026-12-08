import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from '../api';
import { fmtDate } from '../dates';
import { fmt } from '../money';
import { Icon } from '../ui';

type Info = { shop: { name: string }; captcha: string | null; services: { id: string; name: string; minutes: number; price: string }[]; staff: { id: string; name: string }[] };
type Slot = { time: string; staff_id: string };
type Booked = { id: string; date: string; time: string; staff: string; service: string; cancel_token: string };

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

  useEffect(() => {
    if (action !== 'cancel') api<Info>(`/public/${slug}`).then((i) => (setInfo(i), (document.title = `Book · ${i.shop.name}`)), (e: Error) => setError(e.message));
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
      </header>
      {error && <p role="alert">{error}</p>}

      {booked ? (
        <section className="card book-card">
          <h2>You're booked</h2>
          <p>
            {booked.service} with {booked.staff}
            <br />
            <strong>
              {fmtDate(booked.date)} at {booked.time}
            </strong>
          </p>
          <p className="muted">
            Can't make it? <a href={`#${slug}/cancel/${booked.cancel_token}`}>Cancel this booking</a>. Save this link; it's the only way to cancel online.
          </p>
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
          {back(() => setBarber(undefined))}
          <h2>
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
                <button key={s.time} className="button" onClick={() => setSlot(s)}>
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
              <input name="name" required autoComplete="name" />
            </label>
            <label className="field">
              Phone
              <input name="phone" type="tel" required autoComplete="tel" />
            </label>
            <label className="field">
              Email (optional)
              <input name="email" type="email" autoComplete="email" />
            </label>
            {info?.captcha && <Captcha siteKey={info.captcha} />}
            <button className="button primary" disabled={busy}>
              Book it
            </button>
          </form>
        </section>
      )}
    </main>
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
