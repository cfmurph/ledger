import { useEffect, useState } from 'react';
import { api, type Appointment, type Company, type Me, type Staff } from './api';
import { fmtDate } from './dates';
import { Empty, PageHeader, toast } from './ui';

const ROW = 30; // px per 15 minutes; keep .cal-col's hour lines (4 × ROW) in step
const min = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const shiftDay = (d: string, n: number) => {
  const [y, m, day] = d.split('-').map(Number);
  return new Date(y, m - 1, day + n).toLocaleDateString('en-CA');
};

/** One day of bookings, a column per barber. Barbers see only their own column. */
export function Calendar({ me, company, date }: { me: Me; company: Company; date?: string }) {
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

  async function setStatus(a: Appointment, status: 'no_show' | 'booked') {
    try {
      await api(`/appointments/${a.id}/status`, { status });
      toast(status === 'no_show' ? `${a.customer_name} marked as a no-show.` : `${a.customer_name} is booked again.`);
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
  const bookingLink = `${location.origin}/book.html#${company.slug}`;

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
        <a className="button primary" href={bookingLink} target="_blank" rel="noreferrer">
          Book a customer
        </a>
      </PageHeader>
      {error && <p role="alert">{error}</p>}

      {!staff.length ? (
        <Empty title="No barbers yet">{me.role !== 'barber' && <a href="#/team">Add your team and their hours</a>}</Empty>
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
                          {a.status === 'booked' && (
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
