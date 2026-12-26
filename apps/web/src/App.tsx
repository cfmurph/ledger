import { useEffect, useState, type ReactNode } from 'react';
import { Accounts } from './Accounts';
import { api, type Company, type Me } from './api';
import { BarberPay } from './BarberPay';
import { BillForm, Books } from './Books';
import { BillingBanner } from './Billing';
import { Calendar } from './Calendar';
import { Products, Services } from './Catalog';
import { Checkout } from './Checkout';
import { Close } from './Close';
import { Inventory } from './Inventory';
import { Home } from './Home';
import { Import } from './import/Import';
import { JournalForm, JournalList } from './Journal';
import { Login } from './Login';
import { ReportList, ReportView } from './Reports';
import { Security } from './Security';
import { Expense, Gst, TaxPack } from './Tax';
import { Settings } from './Settings';
import { Team } from './Team';
import { ShopTypeContext, shopTypes } from './words';
import { closeMenu, Empty, Icon, Toasts } from './ui';

// Barbers see only the shop screens; the books are the owner's.
const nav = [
  { href: '#/', label: 'Home', icon: Icon.Home },
  { href: '#/calendar', label: 'Calendar', icon: Icon.Calendar, barber: true },
  { href: '#/checkout', label: 'Checkout', icon: Icon.Register, barber: true },
  { href: '#/pay', label: 'Staff pay', icon: Icon.Wallet, barber: true },
  { href: '#/close', label: 'Close the day', icon: Icon.Register },
  { href: '#/team', label: 'Team', icon: Icon.Team },
  { href: '#/services', label: 'Services', icon: Icon.Scissors, barber: true },
  { href: '#/products', label: 'Products', icon: Icon.Box, barber: true },
  { href: '#/books', label: 'Books', icon: Icon.Reports },
  { href: '#/journal', label: 'Journal', icon: Icon.Journal },
  { href: '#/reports', label: 'Reports', icon: Icon.Reports },
  { href: '#/accounts', label: 'Chart of accounts', icon: Icon.Accounts },
  { href: '#/import', label: 'Import data', icon: Icon.Import },
];

// Items without a backend yet stay visible but disabled, so the menu keeps its full shape.
const newMenu: { group: string; items: { label: string; href?: string }[] }[] = [
  { group: 'Customers', items: [{ label: 'Invoice' }, { label: 'Receive payment' }] },
  { group: 'Vendors', items: [{ label: 'Bill', href: '#/bill' }, { label: 'Expense', href: '#/expense' }] },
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
  const [me, setMe] = useState<Me | null>(); // undefined while loading, null when signed out
  const [companyRow, setCompanyRow] = useState<Company>();
  const hash = useHash();
  const [path, query] = hash.split('?');
  const params = new URLSearchParams(query);
  const [, section = '', sub] = path.split('/');
  const [search, setSearch] = useState(params.get('q') ?? '');
  const tenant = me?.tenantId ?? '';
  const company = companyRow?.name ?? '';

  const load = () =>
    api<Me>('/me').then(
      (m) => (setMe(m), api<Company>('/company').then(setCompanyRow)),
      () => setMe(null),
    );
  useEffect(() => {
    load();
    const out = () => setMe(null);
    addEventListener('signed-out', out);
    return () => removeEventListener('signed-out', out);
  }, []);

  // <details> menus don't close on outside clicks by themselves.
  useEffect(() => {
    const on = (e: Event) =>
      document.querySelectorAll('details.menu[open]').forEach((d) => d.contains(e.target as Node) || d.removeAttribute('open'));
    document.addEventListener('click', on);
    return () => document.removeEventListener('click', on);
  }, []);

  const screens: Record<string, ReactNode> = {
    '': me?.role === 'barber' && companyRow ? <Calendar me={me} company={companyRow} /> : <Home company={company} />,
    calendar: me && companyRow && <Calendar me={me} company={companyRow} date={params.get('date') ?? undefined} />,
    accounts: <Accounts />,
    journal:
      sub === 'new' ? (
        <JournalForm />
      ) : (
        <JournalList account={params.get('account')} q={params.get('q') ?? ''} />
      ),
    reports: sub === 'gst' ? companyRow && <Gst company={companyRow} /> : sub === 'tax-pack' ? <TaxPack /> : sub ? <ReportView name={sub} company={company} /> : me && <ReportList me={me} quickbooks={params.get('quickbooks') ?? undefined} />,
    books: <Books />,
    bill: companyRow && <BillForm company={companyRow} />,
    expense: companyRow && <Expense company={companyRow} />,
    import: <Import tenant={tenant} />,
    settings: companyRow && me && <Settings company={companyRow} me={me} onSaved={load} />,
    team: <Team />,
    pay: me && <BarberPay me={me} />,
    close: <Close />,
    security: <Security />,
    services: <Services readOnly={me?.role === 'barber'} />,
    products: me?.role !== 'barber' ? <Inventory /> : <Products readOnly />,
    checkout: me && companyRow && <Checkout me={me} company={companyRow} prefill={Object.fromEntries(params)} />,
  };

  const shopType = companyRow?.shop_type ?? 'barber';
  const worker = shopTypes[shopType].worker;

  if (me === undefined) return null;
  if (me === null) return <Login onDone={load} />;

  return (
    <div className="shell">
      <aside className="sidebar">
        <a className="brand" href="#/">
          <Icon.Logo /> Ledger
        </a>
        <nav aria-label="Main">
          {nav.filter((n) => me.role !== 'barber' || n.barber).map(({ href, label, icon: I }) => (
            <a key={href} href={href} aria-current={`#/${section}` === href ? 'page' : undefined}>
              <I /> {href === '#/pay' ? `${worker[0].toUpperCase()}${worker.slice(1)} pay` : label}
            </a>
          ))}
        </nav>
      </aside>

      <div className="main-col">
        <header className="topbar">
          <details className="menu">
            <summary className="company-switch">
              {company} <Icon.Chevron />
            </summary>
            <div className="menu-panel" onClick={closeMenu}>
              {me.role !== 'barber' && <a href="#/settings">Settings</a>}
              <a href="#/security">Password and two-step</a>
              <button className="link" onClick={() => api('/logout', {}).then(() => setMe(null))}>
                Sign out
              </button>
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
          {me.role !== 'barber' && <BillingBanner />}
          {section in screens ? (
            <div key={tenant + hash}>
              <ShopTypeContext value={shopType}>{screens[section]}</ShopTypeContext>
            </div>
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
