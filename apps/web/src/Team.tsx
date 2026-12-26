import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, type PayType, type Staff } from './api';
import { calendarLink } from './calendarLink';
import { fmtTime } from './dates';
import { money } from './money';
import { Empty, Menu, PageHeader, toast } from './ui';
import { useWords } from './words';

export const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const payLabel: Record<PayType, string> = { commission: 'Commission', booth_rent: 'Booth rent', hourly: 'Hourly / salary' };
const hm = (t: string) => t.slice(0, 5);

/** 'Mon–Fri 9:00 a.m.–6:00 p.m.': days in a row with the same hours go together. */
export function hoursText(hours: Staff['hours']) {
  const runs: { from: number; to: number; text: string }[] = [];
  for (const h of [...hours].sort((a, b) => a.weekday - b.weekday)) {
    const text = `${fmtTime(h.start_time)}–${fmtTime(h.end_time)}`;
    const last = runs.at(-1);
    if (last && last.text === text && last.to === h.weekday - 1) last.to = h.weekday;
    else runs.push({ from: h.weekday, to: h.weekday, text });
  }
  if (!runs.length) return 'No booking hours';
  return runs.map((r) => `${r.from === 0 && r.to === 6 ? 'Every day' : r.from === r.to ? days[r.from] : `${days[r.from]}–${days[r.to]}`} ${r.text}`).join(' · ');
}

function payText(s: Staff) {
  if (s.pay_type === 'commission') return `${Number(s.commission_pct)}% commission${s.commission_cap !== null ? `, shop capped at ${money(s.commission_cap)}/month` : ''}`;
  if (s.pay_type === 'booth_rent') return `${money(s.rent_amount)}/month booth rent`;
  return `${money(s.hourly_rate)}/hour`;
}

export function Team() {
  const { worker, workers, Workers } = useWords();
  const [staff, setStaff] = useState<Staff[]>();
  const [editing, setEditing] = useState<Staff | null>(null);
  const [pay, setPay] = useState<PayType>('commission');
  const [loginFor, setLoginFor] = useState<Staff | null>(null);
  const [error, setError] = useState('');
  const panel = useRef<HTMLDialogElement>(null);
  const loginPanel = useRef<HTMLDialogElement>(null);
  const load = () => void api<Staff[]>('/staff').then(setStaff, (e: Error) => setError(e.message));
  useEffect(load, []);

  const open = (s: Staff | null) => (setEditing(s), setPay(s?.pay_type ?? 'commission'), setError(''), panel.current?.showModal());

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const get = (k: string) => String(f.get(k) ?? '').trim();
    const hours = days.flatMap((_, weekday) =>
      f.has(`on${weekday}`) ? [{ weekday, start_time: get(`start${weekday}`), end_time: get(`end${weekday}`) }] : [],
    );
    const body = { name: get('name'), pay_type: pay, commission_pct: get('commission_pct') || '0', commission_cap: get('commission_cap') || null, rent_amount: get('rent_amount') || '0', hourly_rate: get('hourly_rate') || '0', ei_applies: pay === 'booth_rent' ? f.has('ei_applies') : (editing?.ei_applies ?? true), active: f.has('active'), hours };
    try {
      await api(editing ? `/staff/${editing.id}` : '/staff', body, editing ? 'PUT' : 'POST');
      panel.current?.close();
      toast(`${body.name} saved.`);
      load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function giveLogin(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    try {
      const r = await api<{ email: string }>(`/staff/${loginFor!.id}/login`, Object.fromEntries(new FormData(e.currentTarget)));
      loginPanel.current?.close();
      toast(`${loginFor!.name} can now sign in as ${r.email}.`);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <>
      <PageHeader title="Team">
        <button className="button primary" onClick={() => open(null)}>
          Add {worker}
        </button>
      </PageHeader>
      {error && !editing && !loginFor && <p role="alert">{error}</p>}
      <section className="card flush">
        {staff && !staff.length ? (
          <Empty title={`No ${workers} yet`}>
            <p>Add your {workers}, how they're paid and the hours they take bookings.</p>
          </Empty>
        ) : (
          <table className="list-table stack">
            <thead>
              <tr>
                <th>Name</th>
                <th>Pay</th>
                <th>Hours</th>
                <th className="c-del" />
              </tr>
            </thead>
            <tbody>
              {staff?.map((s) => (
                <tr key={s.id} className={s.active ? undefined : 'muted'}>
                  <td className="main">{s.name}</td>
                  <td data-label="Pay">{payText(s)}</td>
                  <td className="muted" data-label="Hours">
                    {hoursText(s.hours)}
                  </td>
                  <td className="act">
                    <Menu label={`Actions for ${s.name}`}>
                      <button className="link" onClick={() => open(s)}>
                        Edit
                      </button>
                      <button className="link" onClick={() => (setLoginFor(s), setError(''), loginPanel.current?.showModal())}>
                        Give sign-in
                      </button>
                      <button className="link" onClick={() => calendarLink(s.id).catch((e: Error) => setError(e.message))}>
                        Calendar app link
                      </button>
                    </Menu>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <dialog ref={panel} className="side-panel" aria-labelledby="staff-title" onClose={() => setEditing(null)}>
        <form key={editing?.id ?? 'new'} onSubmit={save}>
          <h2 id="staff-title">{editing ? `Edit ${editing.name}` : `Add ${worker}`}</h2>
          <label className="field">
            Name
            <input name="name" required defaultValue={editing?.name} />
          </label>
          <label className="field">
            Paid by
            <select value={pay} onChange={(e) => setPay(e.target.value as PayType)}>
              {Object.entries(payLabel).map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </label>
          {pay === 'commission' && (
            <label className="field">
              Commission (% of service sales)
              <input name="commission_pct" required inputMode="decimal" pattern="\d{1,3}(\.\d{1,2})?" defaultValue={editing ? Number(editing.commission_pct) : ''} />
            </label>
          )}
          {pay === 'commission' && (
            <label className="field">
              Shop's monthly cap (optional)
              <input
                name="commission_cap"
                inputMode="decimal"
                pattern="\d+(\.\d{1,4})?"
                placeholder="No cap"
                defaultValue={editing?.commission_cap != null ? Number(editing.commission_cap) : ''}
                aria-describedby="cap-help"
              />
              <span id="cap-help" className="muted">
                Once the shop's share of their sales reaches this in a month, they keep 100% until the 1st.
              </span>
            </label>
          )}
          {pay === 'booth_rent' && (
            <label className="field">
              Booth rent per month
              <input name="rent_amount" required inputMode="decimal" pattern="\d+(\.\d{1,4})?" defaultValue={editing ? Number(editing.rent_amount) : ''} />
            </label>
          )}
          {pay === 'booth_rent' && (
            <label className="check">
              <input type="checkbox" name="ei_applies" defaultChecked={editing?.ei_applies ?? true} /> They cut or style hair, so the shop pays their EI (a CRA rule)
            </label>
          )}
          {pay === 'hourly' && (
            <label className="field">
              Hourly rate
              <input name="hourly_rate" required inputMode="decimal" pattern="\d+(\.\d{1,4})?" defaultValue={editing ? Number(editing.hourly_rate) : ''} />
            </label>
          )}
          {pay !== 'booth_rent' && <p className="muted">Employees are paid through payroll, with CPP, EI and income tax withheld.</p>}
          <fieldset className="hours">
            <legend>Booking hours</legend>
            {days.map((d, i) => {
              const h = editing?.hours.find((x) => x.weekday === i);
              return (
                <div key={d} className="hours-row">
                  <label className="check">
                    <input type="checkbox" name={`on${i}`} defaultChecked={editing ? !!h : i > 1} /> {d}
                  </label>
                  <input type="time" name={`start${i}`} aria-label={`${d} start`} defaultValue={h ? hm(h.start_time) : '09:00'} />
                  <input type="time" name={`end${i}`} aria-label={`${d} end`} defaultValue={h ? hm(h.end_time) : '18:00'} />
                </div>
              );
            })}
          </fieldset>
          <label className="check">
            <input type="checkbox" name="active" defaultChecked={editing?.active ?? true} /> Active
          </label>
          {error && <p role="alert">{error}</p>}
          <div className="panel-footer">
            <button type="button" className="button" onClick={() => panel.current?.close()}>
              Cancel
            </button>
            <button className="button primary">Save</button>
          </div>
        </form>
      </dialog>

      <dialog ref={loginPanel} className="side-panel" aria-labelledby="login-title" onClose={() => setLoginFor(null)}>
        <form key={loginFor?.id} onSubmit={giveLogin}>
          <h2 id="login-title">Sign-in for {loginFor?.name}</h2>
          <p className="muted">{Workers} see their own calendar and can check customers out. They can't see the books.</p>
          <label className="field">
            Email
            <input name="email" type="email" required autoComplete="off" />
          </label>
          <label className="field">
            Temporary password
            <input name="password" type="password" required minLength={8} autoComplete="new-password" />
          </label>
          {error && <p role="alert">{error}</p>}
          <div className="panel-footer">
            <button type="button" className="button" onClick={() => loginPanel.current?.close()}>
              Cancel
            </button>
            <button className="button primary">Create sign-in</button>
          </div>
        </form>
      </dialog>
    </>
  );
}
