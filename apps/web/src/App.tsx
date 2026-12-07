import { useEffect, useState, type ReactNode } from 'react';
import { Accounts } from './Accounts';
import { api } from './api';
import { Home } from './Home';
import { Import } from './import/Import';
import { JournalForm, JournalList } from './Journal';
import { ReportList, ReportView } from './Reports';
import { closeMenu, Empty, Icon, Toasts } from './ui';

const nav = [
  { href: '#/', label: 'Home', icon: Icon.Home },
  { href: '#/journal', label: 'Journal', icon: Icon.Journal },
  { href: '#/reports', label: 'Reports', icon: Icon.Reports },
  { href: '#/accounts', label: 'Chart of accounts', icon: Icon.Accounts },
  { href: '#/import', label: 'Import data', icon: Icon.Import },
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

export function App() {
  // shortcut: company is picked by raw ID with no login; replace with real auth sessions next.
  const [tenant, setTenant] = useState(localStorage.getItem('tenant') ?? '');
  const [company, setCompany] = useState('');
  const hash = useHash();
  const [path, query] = hash.split('?');
  const params = new URLSearchParams(query);
  const [, section = '', sub] = path.split('/');
  const [search, setSearch] = useState(params.get('q') ?? '');
  const valid = /^\d+$/.test(tenant);

  useEffect(() => {
    setCompany('');
    if (valid) api<{ name: string }>(tenant, '/company').then((c) => setCompany(c.name), () => setCompany(''));
  }, [tenant]);

  // <details> menus don't close on outside clicks by themselves.
  useEffect(() => {
    const on = (e: Event) =>
      document.querySelectorAll('details.menu[open]').forEach((d) => d.contains(e.target as Node) || d.removeAttribute('open'));
    document.addEventListener('click', on);
    return () => document.removeEventListener('click', on);
  }, []);

  const screens: Record<string, ReactNode> = {
    '': <Home tenant={tenant} company={company} />,
    accounts: <Accounts tenant={tenant} />,
    journal:
      sub === 'new' ? (
        <JournalForm tenant={tenant} />
      ) : (
        <JournalList tenant={tenant} account={params.get('account')} q={params.get('q') ?? ''} />
      ),
    reports: sub ? <ReportView tenant={tenant} name={sub} company={company} /> : <ReportList />,
    import: <Import tenant={tenant} />,
  };

  return (
    <div className="shell">
      <aside className="sidebar">
        <a className="brand" href="#/">
          <Icon.Logo /> Ledger
        </a>
        <nav aria-label="Main">
          {nav.map(({ href, label, icon: I }) => (
            <a key={href} href={href} aria-current={`#/${section}` === href ? 'page' : undefined}>
              <I /> {label}
            </a>
          ))}
        </nav>
      </aside>

      <div className="main-col">
        <header className="topbar">
          <details className="menu">
            <summary className="company-switch">
              {company || 'Select a company'} <Icon.Chevron />
            </summary>
            <div className="menu-panel">
              <label>
                Company ID
                <input
                  value={tenant}
                  inputMode="numeric"
                  size={8}
                  onChange={(e) => {
                    setTenant(e.target.value);
                    localStorage.setItem('tenant', e.target.value);
                  }}
                />
              </label>
            </div>
          </details>
          <form
            className="search"
            role="search"
            onSubmit={(e) => {
              e.preventDefault();
              location.hash = `#/journal?q=${encodeURIComponent(search)}`;
            }}
          >
            <Icon.Search />
            <input type="search" aria-label="Search transactions" placeholder="Search transactions" value={search} onChange={(e) => setSearch(e.target.value)} />
          </form>
          <details className="menu">
            <summary className="button primary">
              <Icon.Plus /> New
            </summary>
            <div className="menu-panel right new-menu" onClick={closeMenu}>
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
        </header>

        <main>
          {!valid ? (
            <Empty title="Choose a company">
              <p>Open the company menu at the top left and enter a company ID.</p>
            </Empty>
          ) : section in screens ? (
            <div key={tenant + hash}>{screens[section]}</div>
          ) : (
            <Empty title="Page not found">
              <a href="#/">Go home</a>
            </Empty>
          )}
        </main>
      </div>
      <Toasts />
    </div>
  );
}
