import type { Customer } from '@ledger/customer-api';
import { useState, type FormEvent } from 'react';
import { api } from '../api';

/** Name and phone for bookings, signing out, and deleting the account (as in the phone app). */
export function Account({ me, onChanged }: { me: Customer; onChanged: (c: Customer | null) => void }) {
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  const fail = (e: Error) => setError(e.message);

  function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError('');
    api<Customer>('/customer/me', Object.fromEntries(new FormData(e.currentTarget)), 'PUT').then((c) => (onChanged(c), setSaved(true)), fail);
  }
  const remove = () =>
    confirm("Delete your account? Your sign-in, saved details and visit history here are deleted. This doesn't cancel upcoming visits: cancel those first. Shops keep their own records of your visits.") &&
    api('/customer/me', undefined, 'DELETE').then(() => onChanged(null), fail);

  return (
    <section className="card book-card">
      <h2>Your details</h2>
      <p className="muted">Signed in as {me.email}</p>
      <form className="book-form" onSubmit={save} onChange={() => setSaved(false)}>
        <label className="field">
          Name
          <input name="name" required maxLength={100} autoComplete="name" defaultValue={me.name ?? ''} />
        </label>
        <label className="field">
          Phone
          <input name="phone" type="tel" required minLength={7} autoComplete="tel" defaultValue={me.phone ?? ''} />
        </label>
        <button className="button primary">Save</button>
        <p className="muted" role="status">
          {saved && 'Saved. Your next booking will use these.'}
        </p>
      </form>
      {error && <p role="alert">{error}</p>}
      <button className="button" onClick={() => api('/customer/logout', {}).then(() => onChanged(null), fail)}>
        Sign out
      </button>
      <button className="link" onClick={remove}>
        Delete my account
      </button>
    </section>
  );
}
