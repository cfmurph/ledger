import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { Accounts } from './Accounts';
import { api, type Company, type Me } from './api';
import { BarberPay } from './BarberPay';
import { BillForm, Books } from './Books';
import { BillingBanner } from './Billing';
import { Calendar } from './Calendar';
import { Products, Services } from './Catalog';
import { Checkout } from './Checkout';
import { Close } from './Close';
import { Costs } from './Costs';
import { Inventory } from './Inventory';
import { Home } from './Home';
import { Import } from './import/Import';
import { JournalForm, JournalList } from './Journal';
import { Login } from './Login';
import { Receipts } from './Receipts';
import { ReportList, ReportView } from './Reports';
import { Security } from './Security';
import { Expense, Gst, TaxPack } from './Tax';
import { Settings } from './Settings';
import { Team } from './Team';
import { ShopTypeContext } from './words';
import { closeMenu, Empty, Icon, Toasts } from './ui';

// Barbers see only the shop screens; the books are the owner's. `tab`: also in the bar along the bottom on phones.
type NavItem = { href: string; label: string; icon: () => ReactNode; barber?: boolean; tab?: boolean };
const nav: { title?: string; items: NavItem[] }[] = [
  {
    items: [
      { href: '#/', label: 'Home', icon: Icon.Home, tab: true },
      { href: '#/calendar', label: 'Calendar', icon: Icon.Calendar, barber: true, tab: true },
      { href: '#/checkout', label: 'Checkout', icon: Icon.Register, barber: true, tab: true },
      { href: '#/pay', label: 'Pay', icon: Icon.Wallet, barber: true, tab: true },
      { href: '#/close', label: 'Close the day', icon: Icon.Lock },
    ],
  },
  {
    title: 'Shop',
    items: [
      { href: '#/team', label: 'Team', icon: Icon.Team },
      { href: '#/services', label: 'Services', icon: Icon.Scissors, barber: true },
      { href: '#/products', label: 'Products', icon: Icon.Box, barber: true },
      { href: '#/settings', label: 'Settings', icon: Icon.Gear },
    ],
  },
  {
    title: 'Money',
    items: [
      { href: '#/books', label: 'Books', icon: Icon.Journal },
      { href: '#/reports', label: 'Reports', icon: Icon.Reports },
    ],
  },
];
// Bookkeeping tools most owners rarely open.
const accounting: NavItem[] = [
  { href: '#/journal', label: 'Journal', icon: Icon.Journal },
  { href: '#/accounts', label: 'Chart of accounts', icon: Icon.Accounts },
  { href: '#/import', label: 'Import data', icon: Icon.Import },
];
const barberScreens = ['', 'calendar', 'checkout', 'pay', 'services', 'products', 'security'];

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
    '': me?.role === 'barber' ? companyRow && <Calendar me={me} company={companyRow} /> : <Home company={company} />,
    calendar: me && companyRow && <Calendar me={me} company={companyRow} date={params.get('date') ?? undefined} />,
    accounts: <Accounts />,
    costs: <Costs />,
    journal:
      sub === 'new' ? (
        <JournalForm />
      ) : (
        <JournalList account={params.get('account')} q={params.get('q') ?? ''} />
      ),
    reports: sub === 'gst' ? companyRow && <Gst company={companyRow} /> : sub === 'tax-pack' ? <TaxPack /> : sub ? <ReportView name={sub} company={company} /> : me && <ReportList me={me} quickbooks={params.get('quickbooks') ?? undefined} />,
    books: <Books />,
    receipts: <Receipts />,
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

  if (me === undefined) return null;
  if (me === null) return <Login onDone={load} />;

  const barber = me.role === 'barber';
  const groups = nav.map((g) => ({ ...g, items: g.items.filter((n) => !barber || n.barber) })).filter((g) => g.items.length);
  const tabs = groups.flatMap((g) => g.items).filter((n) => n.tab || barber);
  const current = `#/${{ bill: 'books', expense: 'books', receipts: 'books', costs: 'accounts', '': barber ? 'calendar' : '' }[section] ?? section}`;
  const link = ({ href, label, icon: I }: NavItem) => (
    <a key={href} href={href} aria-current={current === href ? 'page' : undefined}>
      <I /> <span>{label}</span>
    </a>
  );

  return (
    <div className="shell">
      <aside className="sidebar">
        <a className="brand" href="#/">
          <Icon.Logo /> Ledger
        </a>
        <nav aria-label="Main">
          {groups.map((g) => (
            <Fragment key={g.title ?? 'day'}>
              {g.title && !barber && <h2 className="nav-title">{g.title}</h2>}
              {g.items.map(link)}
            </Fragment>
          ))}
          {!barber && (
            <details className="nav-more" open={accounting.some((n) => n.href === current)}>
              <summary>
                For your accountant <Icon.Chevron />
              </summary>
              {accounting.map(link)}
            </details>
          )}
        </nav>
      </aside>
      <nav className="tab-bar" aria-label="Main, on phones">
        {tabs.map(link)}
        {!barber && (
          <details className="menu">
            <summary aria-current={tabs.some((n) => n.href === current) ? undefined : 'page'}>
              <Icon.More /> More
            </summary>
            <div className="menu-panel" onClick={closeMenu}>
              {[...groups.flatMap((g) => g.items).filter((n) => !n.tab), ...accounting].map(link)}
            </div>
          </details>
        )}
      </nav>

      <div className="main-col">
        <header className="topbar">
          <details className="menu">
            <summary className="company-switch">
              {company} <Icon.Chevron />
            </summary>
            <div className="menu-panel" onClick={closeMenu}>
              <a href="#/security">Password and two-step</a>
              <button className="link" onClick={() => api('/logout', {}).then(() => setMe(null))}>
                Sign out
              </button>
            </div>
          </details>
          {!barber && (
            <>
              <form
                className={`search${section === 'journal' ? ' here' : ''}`}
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
                <div className="menu-panel right" onClick={closeMenu}>
                  <a href="#/expense">Expense</a>
                  <a href="#/bill">Bill to pay</a>
                  <a href="#/journal/new">Journal entry</a>
                </div>
              </details>
            </>
          )}
        </header>

        <main>
          {me.role !== 'barber' && <BillingBanner />}
          {barber && section in screens && !barberScreens.includes(section) ? (
            <Empty title="This page is for the shop owner">
              <a href="#/calendar">Go to your calendar</a>
            </Empty>
          ) : section in screens ? (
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
