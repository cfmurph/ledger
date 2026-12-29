import QRCode from 'qrcode';
import { useEffect, useState, type FormEvent } from 'react';
import { api, type CardStatus, type Company, type Me } from './api';
import { BillingCard } from './Billing';
import { ShopTypeSelect } from './ShopTypeSelect';
import { PageHeader, toast } from './ui';
import { useWords } from './words';

const zones = Intl.supportedValuesOf('timeZone');

export function Settings({ company, me, onSaved }: { company: Company; me: Me; onSaved: () => void }) {
  const { workers } = useWords();
  const [error, setError] = useState('');

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    try {
      // A setting, not money: float percent → 5-place fraction is exact enough (8.25 → 0.08250).
      await api('/settings', { name: f.name, timezone: f.timezone, salesTaxRate: (Number(f.tax) / 100).toFixed(5), gstNumber: f.gstNumber, gstPeriod: f.gstPeriod, payPeriodStart: f.payPeriodStart, cancelHours: Number(f.cancelHours), shopType: f.shopType, ...(company.texts_available && { textReminders: !!f.textReminders }) }, 'PUT');
      setError('');
      toast('Settings saved.');
      onSaved();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <>
      <PageHeader title="Settings" />
      <section className="card">
        <form className="settings-form" onSubmit={save}>
          <label className="field">
            Shop name
            <input name="name" defaultValue={company.name} required />
          </label>
          <label className="field">
            Kind of shop
            <ShopTypeSelect defaultValue={company.shop_type} />
          </label>
          <label className="field">
            Time zone
            <select name="timezone" defaultValue={company.timezone}>
              {[company.timezone, ...zones.filter((z) => z !== company.timezone)].map((z) => (
                <option key={z}>{z}</option>
              ))}
            </select>
          </label>
          <label className="field">
            GST rate (%)
            <input name="tax" type="number" min="0" max="99" step="0.001" defaultValue={+(Number(company.sales_tax_rate) * 100).toFixed(3)} />
          </label>
          <label className="field">
            GST registration number
            <input name="gstNumber" defaultValue={company.gst_number ?? ''} placeholder="123456789RT0001" pattern="\d{9}[Rr][Tt]\d{4}" />
          </label>
          <label className="field">
            GST filing period
            <select name="gstPeriod" defaultValue={company.gst_period}>
              <option value="monthly">Monthly</option>
              <option value="quarterly">Quarterly</option>
              <option value="annual">Annual</option>
            </select>
          </label>
          <p className="muted">GST is charged on sales and booth rent only once your registration number is here. Register once taxable sales pass $30,000 in four quarters in a row.</p>
          <label className="field">
            Pay {workers} every 2 weeks, starting
            <input name="payPeriodStart" type="date" defaultValue={company.pay_period_start ?? ''} />
          </label>
          <p className="muted">The first day of any pay period; payday is the day after each period ends. Leave it empty to pay whenever you choose.</p>
          <label className="field">
            Give deposits back if a visit is cancelled
            <select name="cancelHours" defaultValue={company.cancel_hours}>
              {[...new Set([0, 2, 12, 24, 48, 72, company.cancel_hours])].sort((a, b) => a - b).map((h) => (
                <option key={h} value={h}>
                  {h ? `at least ${h} hours before` : 'any time before it starts'}
                </option>
              ))}
            </select>
          </label>
          <p className="muted">
            After that, or if the customer doesn't show up, you keep the deposit. Visits already booked keep the terms they were booked on. Choose which <a href="#/services">services</a> need a deposit.
          </p>
          {company.texts_available && (
            <label className="check">
              <input type="checkbox" name="textReminders" defaultChecked={company.text_reminders} /> Text a reminder the day before, to customers who say yes
            </label>
          )}
          {error && <p role="alert">{error}</p>}
          <div>
            <button className="button primary">Save</button>
          </div>
        </form>
      </section>
      <BillingCard me={me} />
      <BookingPoster company={company} />
      <LockBooks company={company} onSaved={onSaved} />
      <CardPayments me={me} />
      <Logins me={me} />
    </>
  );
}

/** The shop's booking link and a QR code to print for the counter: customers scan it to book or add the shop in the app. */
function BookingPoster({ company }: { company: Company }) {
  const link = `${location.origin}/book.html?shop=${company.slug}`;
  const [qr, setQr] = useState('');
  useEffect(() => void QRCode.toDataURL(link, { width: 600, margin: 1 }).then(setQr), [link]);
  const print = () => {
    document.body.classList.add('print-poster'); // the print styles then hide everything but this card
    window.print();
    document.body.classList.remove('print-poster');
  };
  return (
    <section className="card poster">
      <h2>Book online at {company.name}</h2>
      <p>
        <a href={link}>{link}</a>
      </p>
      {qr && <img src={qr} width={240} height={240} alt={`QR code for ${link}`} />}
      <p className="muted">Scan to book, see your visits or pay your bill.</p>
      <div className="no-print poster-actions">
        <button className="button" onClick={() => navigator.clipboard.writeText(link).then(() => toast('Link copied.'))}>
          Copy link
        </button>
        <button className="button primary" onClick={print}>
          Print QR code
        </button>
      </div>
      <details className="no-print">
        <summary>Put your booking link on Google and Instagram</summary>
        <ul>
          <li>
            <strong>Google:</strong> open your Business Profile, choose to edit it, and add the link as your booking or appointment link.
          </li>
          <li>
            <strong>Instagram:</strong> edit your profile, then add it under Links.
          </li>
          <li>
            <strong>Your website:</strong> point a “Book now” button at it.
          </li>
        </ul>
      </details>
    </section>
  );
}

/** Locks filed periods: nothing can be added, changed or reversed on or before the date. */
function LockBooks({ company, onSaved }: { company: Company; onSaved: () => void }) {
  const [error, setError] = useState('');
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    try {
      await api('/period-lock', { lockedThrough: new FormData(e.currentTarget).get('lockedThrough') }, 'PUT');
      setError('');
      toast('Books locked.');
      onSaved();
    } catch (err) {
      setError((err as Error).message);
    }
  }
  return (
    <section className="card">
      <h2>Lock the books</h2>
      <p className="muted">After filing a GST return or a tax year, lock it so no sale, expense or pay can change what you filed.</p>
      <form className="row" onSubmit={save}>
        <label className="field">
          Locked through
          <input name="lockedThrough" type="date" required defaultValue={company.locked_through ?? ''} />
        </label>
        <button className="button">Lock</button>
      </form>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

/** Card payments: the owner connects the shop's own Stripe account, then its card reader. */
function CardPayments({ me }: { me: Me }) {
  const [status, setStatus] = useState<CardStatus>();
  const [error, setError] = useState('');
  const load = () => api<CardStatus>('/stripe/status').then(setStatus, (e: Error) => setError(e.message));
  useEffect(() => void load(), []);

  async function openStripe() {
    try {
      location.href = (await api<{ url: string }>('/stripe/connect', {})).url;
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function connect(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    try {
      await api('/stripe/reader', Object.fromEntries(new FormData(e.currentTarget)));
      toast('Card reader connected.');
      setError('');
      load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <section className="card">
      <div className="card-head">
        <h2>Card payments</h2>
        {status?.testMode && <span className="pill draft">Stripe test mode</span>}
      </div>
      {error && <p role="alert">{error}</p>}
      {!status ? null : !status.configured ? (
        <p className="muted">Card payments aren't available yet. You can take cash and e-transfers in Checkout.</p>
      ) : status.account !== 'ready' ? (
        <>
          <p className="muted">
            {status.account === 'none'
              ? 'Connect Stripe to take cards. The money goes straight to your own Stripe account, then to your bank.'
              : "Stripe needs a few more details, or is still checking them. Card payments start once it's done."}
          </p>
          {me.role === 'owner' ? (
            <button className="button primary" onClick={openStripe}>
              {status.account === 'none' ? 'Connect Stripe' : 'Continue on Stripe'}
            </button>
          ) : (
            <p className="muted">Only the shop owner can do this.</p>
          )}
        </>
      ) : status.reader ? (
        <p>
          Reader connected <span className="muted">({status.reader})</span>. Checkout can take cards.
        </p>
      ) : (
        <form className="settings-form" onSubmit={connect}>
          <p className="muted">
            Enter the code shown on your Stripe card reader and the shop's address.{' '}
            {status.testMode && (
              <>
                In test mode, the code <code>simulated-wpe</code> adds a simulated reader.
              </>
            )}
          </p>
          <label className="field">
            Reader registration code
            <input name="registration_code" required defaultValue={status.testMode ? 'simulated-wpe' : ''} />
          </label>
          <label className="field">
            Street address
            <input name="line1" required autoComplete="address-line1" />
          </label>
          <div className="row">
            <label className="field">
              City
              <input name="city" required autoComplete="address-level2" />
            </label>
            <label className="field">
              Province
              <input name="state" size={4} autoComplete="address-level1" />
            </label>
            <label className="field">
              Postal code
              <input name="postal_code" required size={8} autoComplete="postal-code" />
            </label>
          </div>
          <div>
            <button className="button primary">Connect reader</button>
          </div>
        </form>
      )}
    </section>
  );
}

type Login = { id: string; email: string; role: Me['role']; staff_id: string | null; staff_name: string | null; two_step: boolean };

/** Who can sign in: admins manage the shop like the owner; barbers see only their own calendar, sales and pay. */
function Logins({ me }: { me: Me }) {
  const { worker, Worker, Workers } = useWords();
  const [logins, setLogins] = useState<Login[]>([]);
  const [error, setError] = useState('');
  const load = () => api<Login[]>('/users').then(setLogins, (e: Error) => setError(e.message));
  useEffect(() => void load(), []);

  async function act(p: Promise<unknown>, done: string) {
    try {
      await p;
      toast(done);
      setError('');
      load();
      return true;
    } catch (err) {
      setError((err as Error).message);
      return false;
    }
  }

  async function addAdmin(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const f = Object.fromEntries(new FormData(form)) as Record<string, string>;
    if (await act(api('/users', f), `${f.email} can now sign in as an admin.`)) form.reset();
  }

  return (
    <section className="card">
      <h2>Who can sign in</h2>
      <p className="muted">Admins can do everything you can. {Workers} see only their own calendar, sales and pay. Give a {worker} a sign-in from Team.</p>
      {error && <p role="alert">{error}</p>}
      <table className="list-table stack">
        <tbody>
          {logins.map((u) => (
            <tr key={u.id}>
              <td className="main">
                {u.email} {u.staff_name && <span className="muted">· {u.staff_name}</span>} {u.two_step && <span className="pill">2-step</span>}
              </td>
              <td>
                {u.role === 'owner' ? (
                  'Owner'
                ) : (
                  <select
                    aria-label={`Role for ${u.email}`}
                    value={u.role}
                    disabled={u.id === me.userId}
                    onChange={(e) => act(api(`/users/${u.id}`, { role: e.target.value }, 'PUT'), `${u.email} is now ${e.target.value === 'admin' ? 'an admin' : `a ${worker}`}.`)}
                  >
                    <option value="admin">Admin</option>
                    {u.staff_id && <option value="barber">{Worker} (own data only)</option>}
                  </select>
                )}
              </td>
              <td className="num">
                {u.role !== 'owner' && u.two_step && (
                  <button
                    className="link"
                    onClick={() =>
                      confirm(`Turn off two-step sign-in for ${u.email}? Do this if they lost their phone.`) &&
                      act(api(`/users/${u.id}/2fa`, undefined, 'DELETE'), `Two-step sign-in is off for ${u.email}.`)
                    }
                  >
                    Turn off 2-step
                  </button>
                )}{' '}
                {u.role !== 'owner' && u.id !== me.userId && (
                  <button
                    className="link"
                    onClick={() => confirm(`Remove ${u.email}'s sign-in?`) && act(api(`/users/${u.id}`, undefined, 'DELETE'), `${u.email} can no longer sign in.`)}
                  >
                    Remove
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <form className="row" onSubmit={addAdmin}>
        <label className="field">
          Admin email
          <input name="email" type="email" required autoComplete="off" />
        </label>
        <label className="field">
          Temporary password
          <input name="password" type="password" required minLength={8} autoComplete="new-password" />
        </label>
        <button className="button">Add admin</button>
      </form>
    </section>
  );
}
