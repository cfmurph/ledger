import { useEffect, useState, type FormEvent } from 'react';
import { api, type Account } from './api';

const types = ['asset', 'liability', 'equity', 'income', 'expense'];

export function Accounts({ tenant }: { tenant: string }) {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [error, setError] = useState('');
  const load = () => api<Account[]>(tenant, '/accounts').then(setAccounts, (e: Error) => setError(e.message));
  useEffect(() => void load(), []);

  async function add(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    try {
      await api(tenant, '/accounts', Object.fromEntries(new FormData(form)));
      form.reset();
      setError('');
      load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <section>
      <h2>Chart of accounts</h2>
      <form onSubmit={add} className="row">
        <label>
          Code <input name="code" required size={6} />
        </label>
        <label>
          Name <input name="name" required />
        </label>
        <label>
          Type{' '}
          <select name="type">
            {types.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
        </label>
        <button>Add account</button>
      </form>
      {error && <p role="alert">{error}</p>}
      <table>
        <thead>
          <tr>
            <th>Code</th>
            <th>Name</th>
            <th>Type</th>
          </tr>
        </thead>
        <tbody>
          {accounts.map((a) => (
            <tr key={a.id}>
              <td>{a.code}</td>
              <td>{a.name}</td>
              <td>{a.type}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {!accounts.length && <p>No accounts yet. Add your first one above.</p>}
    </section>
  );
}
