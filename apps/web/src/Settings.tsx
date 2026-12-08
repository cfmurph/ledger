import { useState, type FormEvent } from 'react';
import { api, type Company } from './api';
import { PageHeader, toast } from './ui';

const zones = Intl.supportedValuesOf('timeZone');

export function Settings({ company, onSaved }: { company: Company; onSaved: () => void }) {
  const [error, setError] = useState('');
  const bookingLink = `${location.origin}/book.html#${company.slug}`;

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    try {
      // A setting, not money: float percent → 5-place fraction is exact enough (8.25 → 0.08250).
      await api('/settings', { name: f.name, timezone: f.timezone, salesTaxRate: (Number(f.tax) / 100).toFixed(5) }, 'PUT');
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
            Time zone
            <select name="timezone" defaultValue={company.timezone}>
              {[company.timezone, ...zones.filter((z) => z !== company.timezone)].map((z) => (
                <option key={z}>{z}</option>
              ))}
            </select>
          </label>
          <label className="field">
            Sales tax rate (%)
            <input name="tax" type="number" min="0" max="99" step="0.001" defaultValue={+(Number(company.sales_tax_rate) * 100).toFixed(3)} />
          </label>
          <p className="muted">
            Booking link for customers: <a href={bookingLink}>{bookingLink}</a>
          </p>
          {error && <p role="alert">{error}</p>}
          <div>
            <button className="button primary">Save</button>
          </div>
        </form>
      </section>
    </>
  );
}
