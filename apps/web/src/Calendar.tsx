import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, type Appointment, type Company, type Me, type Service, type Staff } from './api';
import { fmtDate } from './dates';
import { calendarLink } from './calendarLink';
import { Empty, PageHeader, toast } from './ui';
import { useWords } from './words';

const ROW = 30; // px per 15 minutes; keep .cal-col's hour lines (4 × ROW) in step
const min = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const shiftDay = (d: string, n: number) => {
  const [y, m, day] = d.split('-').map(Number);
  return new Date(y, m - 1, day + n).toLocaleDateString('en-CA');
};

/** One day of bookings, a column per barber. Barbers see only their own column. */
export function Calendar({ me, company, date }: { me: Me; company: Company; date?: string }) {
  const { workers } = useWords();
  const [staff, setStaff] = useState<Staff[]>([]);
  const [day, setDay] = useState(date ?? '');
  const [appts, setAppts] = useState<Appointment[]>();
  const [error, setError] = useState('');

  const load = (d = day) =>
    api<{ date: string; appointments: Appointment[] }>(`/appointments${d ? `?date=${d}` : ''}`).then(
      (r) => (setDay(r.date), setAppts(r.appointments)),
      (e: Error) => setError(e.message),
    );
  useEffect(() => {
    api<Staff[]>('/staff').then((s) => setStaff(s.filter((x) => x.active && (me.role !== 'barber' || x.id === me.staffId))), (e: Error) => setError(e.message));
    load();
  }, []);
  const go = (d: string) => (setAppts(undefined), load(d));
  const panel = useRef<HTMLDialogElement>(null);
  const [booking, setBooking] = useState(0); // a new form each time the panel opens

  async function setStatus(a: Appointment, status: 'no_show' | 'booked' | 'done') {
    try {
      await api(`/appointments/${a.id}/status`, { status });
      toast({ no_show: `${a.customer_name} marked as a no-show.`, booked: `${a.customer_name} is booked again.`, done: `${a.customer_name} is done; they can add a tip in the app.` }[status]);
      load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  // The grid spans everyone's hours that weekday, and any booking outside them.
  const weekday = day ? new Date(`${day}T12:00`).getDay() : 0;
  const hours = staff.flatMap((s) => s.hours.filter((h) => h.weekday === weekday));
  const bounds = [...hours.flatMap((h) => [min(h.start_time), min(h.end_time)]), ...(appts ?? []).flatMap((a) => [min(a.start), min(a.end)])];
  const from = Math.floor(Math.min(9 * 60, ...bounds) / 60) * 60;
  const to = Math.ceil(Math.max(17 * 60, ...bounds) / 60) * 60;
  const y = (m: number) => ((m - from) / 15) * ROW;

  return (
    <>
      <PageHeader title={day ? fmtDate(day) : 'Calendar'}>
        <button className="button" onClick={() => go(shiftDay(day, -1))} aria-label="Previous day">
          ←
        </button>
        <button className="button" onClick={() => go('')}>
          Today
        </button>
        <button className="button" onClick={() => go(shiftDay(day, 1))} aria-label="Next day">
          →
        </button>
        {me.role === 'barber' && me.staffId && (
          <button className="button" onClick={() => calendarLink(me.staffId!).catch((e: Error) => setError(e.message))}>
            Add to my calendar app
          </button>
        )}
        <button className="button primary" onClick={() => (setBooking((n) => n + 1), panel.current?.showModal())} disabled={!staff.length}>
          Book a customer
        </button>
      </PageHeader>
      {error && <p role="alert">{error}</p>}
      <dialog ref={panel} className="side-panel" aria-labelledby="book-title">
        {booking > 0 && (
          <BookCustomer
            key={booking}
            slug={company.slug}
            texts={company.text_reminders && company.texts_available}
            staff={staff}
            day={day}
            onClose={() => panel.current?.close()}
            onBooked={(d) => (panel.current?.close(), go(d))}
          />
        )}
      </dialog>

      {!staff.length ? (
        <Empty title={`No ${workers} yet`}>{me.role !== 'barber' && <a href="#/team">Add your team and their hours</a>}</Empty>
      ) : (
        <section className="card flush calendar" style={{ gridTemplateColumns: `56px repeat(${staff.length}, minmax(140px, 1fr))` }}>
          <div className="cal-head" />
          {staff.map((s) => (
            <div key={s.id} className="cal-head">
              {s.name}
            </div>
          ))}
          <div className="cal-times" style={{ height: y(to) }}>
            {Array.from({ length: (to - from) / 60 }, (_, i) => (
              <span key={i} style={{ top: y(from + i * 60) }}>
                {String((from / 60 + i) % 24).padStart(2, '0')}:00
              </span>
            ))}
          </div>
          {staff.map((s) => {
            const h = s.hours.find((x) => x.weekday === weekday);
            return (
              <div key={s.id} className="cal-col" style={{ height: y(to) }}>
                {h && <div className="cal-open" style={{ top: y(min(h.start_time)), height: y(min(h.end_time)) - y(min(h.start_time)) }} />}
                {appts
                  ?.filter((a) => a.staff_id === s.id)
                  .map((a) => {
                    const checkout = new URLSearchParams({ staff: a.staff_id, service: a.service_id, customer: a.customer_name, appointment: a.id });
                    return (
                      <div key={a.id} className={`appt ${a.status}`} style={{ top: y(min(a.start)), height: Math.max(y(min(a.end)) - y(min(a.start)) - 2, ROW * 2 - 2) }}>
                        <strong>
                          {a.customer_name} <span className="muted">{a.start}–{a.end}</span>
                        </strong>
                        <span className="appt-line">
                          {a.service} · {a.phone}
                        </span>
                        <span className="appt-actions">
                          {a.status === 'booked' && a.prepaid && (
                            <>
                              <span className="pill posted">Prepaid</span>
                              <button className="link" onClick={() => setStatus(a, 'done')}>
                                Mark done
                              </button>
                              <button className="link" onClick={() => setStatus(a, 'no_show')}>
                                No-show
                              </button>
                            </>
                          )}
                          {a.status === 'booked' && !a.prepaid && (
                            <>
                              <a href={`#/checkout?${checkout}`}>Check out</a>
                              <button className="link" onClick={() => setStatus(a, 'no_show')}>
                                No-show
                              </button>
                            </>
                          )}
                          {a.status === 'done' && <span className="pill posted">Paid</span>}
                          {a.status === 'no_show' && (
                            <button className="link" onClick={() => setStatus(a, 'booked')}>
                              No-show · undo
                            </button>
                          )}
                        </span>
                      </div>
                    );
                  })}
              </div>
            );
          })}
        </section>
      )}
    </>
  );
}

type Slot = { time: string; staff_id: string };

/** Books a phone-in or walk-in: service, barber (or anyone), a free time, then who. Customers book themselves in the app. */
function BookCustomer({ slug, texts, staff, day, onClose, onBooked }: { slug: string; texts: boolean; staff: Staff[]; day: string; onClose: () => void; onBooked: (day: string) => void }) {
  const { Worker } = useWords();
  const [services, setServices] = useState<Service[]>([]);
  const [service, setService] = useState('');
  const [barber, setBarber] = useState(staff.length === 1 ? staff[0].id : ''); // a barber books themselves
  const [date, setDate] = useState(day || new Date().toLocaleDateString('en-CA'));
  const [slots, setSlots] = useState<Slot[]>();
  const [slot, setSlot] = useState<Slot>();
  const [error, setError] = useState('');
  useEffect(() => void api<Service[]>('/services').then((all) => setServices(all.filter((x) => x.active)), (e: Error) => setError(e.message)), []);
  useEffect(() => {
    setSlot(undefined);
    if (!service) return setSlots(undefined);
    api<Slot[]>(`/public/${slug}/slots?service=${service}&date=${date}${barber ? `&staff=${barber}` : ''}`).then(
      (r) => (setSlots(r), setError('')),
      (e: Error) => (setSlots([]), setError(e.message)),
    );
  }, [service, barber, date]);

  async function book(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    try {
      const b = await api<{ date: string; time: string; staff: string }>('/appointments', { service_id: service, staff_id: slot!.staff_id, date, time: slot!.time, name: f.name, phone: f.phone, email: f.email, text_ok: !!f.text_ok });
      toast(`${f.name} is booked with ${b.staff}, ${fmtDate(b.date)} at ${b.time}.`);
      onBooked(date);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const name = (id: string) => staff.find((s) => s.id === id)?.name;
  return (
    <form onSubmit={book}>
      <h2 id="book-title">Book a customer</h2>
      <label className="field">
        Service
        <select value={service} onChange={(e) => setService(e.target.value)} required>
          <option value="">Choose a service</option>
          {services.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name} · {s.minutes} min
            </option>
          ))}
        </select>
      </label>
      {staff.length > 1 && (
        <label className="field">
          {Worker}
          <select value={barber} onChange={(e) => setBarber(e.target.value)}>
            <option value="">Anyone</option>
            {staff.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="field">
        Day
        <input type="date" value={date} onChange={(e) => e.target.value && setDate(e.target.value)} required />
      </label>
      {service && (
        <div className="slots" role="group" aria-label="Free times">
          {slots === undefined ? (
            <span className="muted">Finding free times…</span>
          ) : slots.length ? (
            slots.map((s) => (
              <button key={s.time} type="button" className={`button${slot?.time === s.time ? ' primary' : ''}`} aria-pressed={slot?.time === s.time} onClick={() => setSlot(s)}>
                {s.time}
              </button>
            ))
          ) : (
            <span className="muted">No free times that day.</span>
          )}
        </div>
      )}
      {slot && (
        <>
          <p className="muted">
            {fmtDate(date)} at {slot.time} with {name(slot.staff_id)}
          </p>
          <label className="field">
            Name
            <input name="name" required autoComplete="off" />
          </label>
          <label className="field">
            Phone
            <input name="phone" type="tel" required />
          </label>
          <label className="field">
            Email (optional)
            <input name="email" type="email" placeholder="Links the visit to their account" />
          </label>
          {texts && (
            <label className="check">
              <input type="checkbox" name="text_ok" /> They agreed to a text reminder
            </label>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
      <div className="panel-footer">
        <button type="button" className="button" onClick={onClose}>
          Cancel
        </button>
        <button className="button primary" disabled={!slot}>
          Book
        </button>
      </div>
    </form>
  );
}
