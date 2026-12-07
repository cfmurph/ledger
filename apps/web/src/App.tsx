import { useEffect, useState, type MouseEvent, type ReactNode } from 'react';
import { Accounts } from './Accounts';
import { api } from './api';
import { Home } from './Home';
import { JournalForm, JournalList } from './Journal';
import { ReportList, ReportView } from './Reports';

const nav = [
  { href: '#/', label: 'Home' },
  { group: 'Transactions', href: '#/journal', label: 'Journal' },
  { href: '#/reports', label: 'Reports' },
  { group: 'Accounting', href: '#/accounts', label: 'Chart of accounts' },
];

// Items without a backend yet stay visible but disabled, so the menu keeps its full shape.
const newMenu: { group: string; items: { label: string; href?: string }[] }[] = [
  { group: 'Customers', items: [{ label: 'Invoice' }, { label: 'Receive payment' }] },
  { group: 'Vendors', items: [{ label: 'Bill' }, { label: 'Expense' }] },
  { group: 'Other', items: [{ label: 'Journal entry', href: '#/journal/new' }] },
];

/** The part of the URL after '#', e.g. '/journal?account=5'. Back/forward/refresh keep the screen. */
function useHash() {
  const read = () => location.hash.slice(1) || '/';
  const [hash, setHash] = useState(read);
  useEffect(() => {
    const on = () => setHash(read());
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  return hash;
}

const closeMenu = (e: MouseEvent) => e.currentTarget.closest('details')?.removeAttribute('open');

export function App() {
  // shortcut: company is picked by raw ID with no login; replace with real auth sessions next.
  const [tenant, setTenant] = useState(localStorage.getItem('tenant') ?? '');
  const [company, setCompany] = useState('');
  const hash = useHash();
  const [path, query] = hash.split('?');
  const [, section = '', sub] = path.split('/');
  const valid = /^\d+$/.test(tenant);

  useEffect(() => {
    setCompany('');
    if (valid) api<{ name: string }>(tenant, '/company').then((c) => setCompany(c.name), () => setCompany(''));
  }, [tenant]);

  const screens: Record<string, [string, ReactNode]> = {
    '': ['Home', <Home tenant={tenant} />],
    accounts: ['Chart of accounts', <Accounts tenant={tenant} />],
    journal:
      sub === 'new'
        ? ['Journal entry', <JournalForm tenant={tenant} />]
        : ['Journal', <JournalList tenant={tenant} account={new URLSearchParams(query).get('account')} />],
    reports: sub
      ? ['Reports', <ReportView tenant={tenant} name={sub} company={company} />]
      : ['Reports', <ReportList />],
  };
  const [title, screen] = screens[section] ?? ['Not found', <p>That page doesn’t exist.</p>];

  return (
    <div className="shell">
      <aside>
        <div className="brand">Ledger</div>
        <nav aria-label="Main">
          {nav.map((n) => (
            <div key={n.href}>
              {n.group && <div className="nav-group">{n.group}</div>}
              <a href={n.href} aria-current={`#/${section}` === n.href ? 'page' : undefined}>
                {n.label}
              </a>
            </div>
          ))}
        </nav>
      </aside>
      <div className="content">
        <header>
          <details className="menu">
            <summary className="primary">+ New</summary>
            <div className="menu-panel new-menu" onClick={closeMenu}>
              {newMenu.map((g) => (
                <div key={g.group}>
                  <h3>{g.group}</h3>
                  {g.items.map((i) =>
                    i.href ? (
                      <a key={i.label} href={i.href}>
                        {i.label}
                      </a>
                    ) : (
                      <span key={i.label} aria-disabled="true" title="Coming soon">
                        {i.label}
                      </span>
                    ),
                  )}
                </div>
              ))}
            </div>
          </details>
          <span className="company">{company || (valid ? '' : 'No company selected')}</span>
          <details className="menu settings">
            <summary aria-label="Settings">⚙</summary>
            <div className="menu-panel">
              <label>
                Company ID{' '}
                <input
                  value={tenant}
                  inputMode="numeric"
                  size={6}
                  onChange={(e) => {
                    setTenant(e.target.value);
                    localStorage.setItem('tenant', e.target.value);
                  }}
                />
              </label>
            </div>
          </details>
        </header>
        <main>
          <h1>{title}</h1>
          {valid ? (
            <div key={tenant + hash}>{screen}</div>
          ) : (
            <p className="card">Open settings (⚙) and enter a company ID to start.</p>
          )}
        </main>
      </div>
    </div>
  );
}
