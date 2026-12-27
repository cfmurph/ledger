import type { ReactElement } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Company, Me } from './api';

// The screens read the page address and saved preferences while drawing; tests run outside a browser.
vi.hoisted(() => {
  const saved = new Map<string, string>();
  Object.assign(globalThis, {
    location: { hash: '', origin: 'http://shop.test', pathname: '/' },
    localStorage: { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v) },
  });
});

const { Accounts } = await import('./Accounts');
const { BarberPay } = await import('./BarberPay');
const { BillForm, Books } = await import('./Books');
const { Calendar } = await import('./Calendar');
const { Products, Services } = await import('./Catalog');
const { Checkout } = await import('./Checkout');
const { Close } = await import('./Close');
const { Costs } = await import('./Costs');
const { Home } = await import('./Home');
const { Inventory } = await import('./Inventory');
const { JournalForm, JournalList } = await import('./Journal');
const { Login } = await import('./Login');
const { ReceiptFields, Receipts } = await import('./Receipts');
const { RenterEi, eiPreview } = await import('./RenterEi');
const { ReportList, ReportView } = await import('./Reports');
const { Security } = await import('./Security');
const { Settings } = await import('./Settings');
const { Expense, Gst, TaxPack } = await import('./Tax');
const { Team, hoursText } = await import('./Team');
const { Book } = await import('./book/Book');
const { Import } = await import('./import/Import');
const { ShopTypeContext } = await import('./words');

const company: Company = { id: '1', name: 'Bow River Barbers', slug: 'bow-river', shop_type: 'barber', timezone: 'America/Edmonton', sales_tax_rate: '0.05000', gst_number: null, gst_period: 'quarterly', locked_through: null, pay_period_start: null, text_reminders: false, cancel_hours: 24, texts_available: true };
const owner: Me = { userId: '1', tenantId: '1', role: 'owner', staffId: null };
const barber: Me = { userId: '2', tenantId: '1', role: 'barber', staffId: '7' };

// Each screen's first draw, before its data loads. Catches screens that crash on open.
const screens: Record<string, ReactElement> = {
  accounts: <Accounts />,
  'barber pay (owner)': <BarberPay me={owner} />,
  'barber pay (barber)': <BarberPay me={barber} />,
  books: <Books />,
  'new bill': <BillForm company={company} />,
  calendar: <Calendar me={owner} company={company} date="2026-12-08" />,
  services: <Services />,
  'services (read only)': <Services readOnly />,
  products: <Products readOnly />,
  checkout: <Checkout me={owner} company={company} prefill={{}} />,
  close: <Close />,
  costs: <Costs />,
  home: <Home company="Bow River Barbers" />,
  inventory: <Inventory />,
  'new journal entry': <JournalForm />,
  journal: <JournalList account={null} q="" />,
  login: <Login onDone={() => {}} />,
  receipts: <Receipts />,
  'EI for renters': <RenterEi onChange={() => {}} />,
  reports: <ReportList me={owner} />,
  'profit and loss': <ReportView name="pnl" company="Bow River Barbers" />,
  security: <Security />,
  settings: <Settings company={company} me={owner} onSaved={() => {}} />,
  'GST return': <Gst company={company} />,
  expense: <Expense company={company} />,
  'tax pack': <TaxPack />,
  team: <Team />,
  'booking link page': <Book />,
  import: <Import tenant="1" />,
};

describe('every screen draws', () => {
  for (const [name, el] of Object.entries(screens)) it(name, () => expect(() => renderToString(el)).not.toThrow());

  it('says barber in a barber shop and stylist in a hair salon', () => {
    for (const name of ['team', 'settings', 'checkout', 'barber pay (owner)', 'calendar']) {
      expect(renderToString(screens[name]), name).toMatch(/barber/i);
      const salon = renderToString(<ShopTypeContext value="hair_salon">{screens[name]}</ShopTypeContext>);
      expect(salon, name).toMatch(/stylist/i);
      expect(salon.replaceAll('Bow River Barbers', '').replace('Barber shop', '').replace('value="barber"', ''), name).not.toMatch(/barber/i); // the shop's name and the "Kind of shop" option aside
    }
  });

  it("asks for the supplier's GST number only once the CRA wants it: $100 or more, with GST", () => {
    const asks = (amount: string, gst: string) => renderToString(<ReceiptFields amount={amount} gst={gst} />).includes('GST number');
    expect([asks('95.23', '4.76'), asks('95.24', '4.76'), asks('500', ''), asks('', '')]).toEqual([false, true, false, false]);
  });

  it("shows the same renter EI the API records", () => {
    const y = { rate: '1.63', max: '68900' };
    expect(eiPreview({ days: [5, 3, 0, 7] }, y, '0')).toEqual({ insurable: '2296.0000', theirs: '37.4200', yours: '52.3900', total: '89.8100' });
    expect(eiPreview({ net: '1000' }, y, '68400')).toMatchObject({ insurable: '500.0000', theirs: '8.1500', yours: '11.4100' });
    expect(eiPreview({ net: '1000' }, y, '68900').total).toBe('0.0000');
  });

  it('groups days with the same hours', () => {
    const h = (weekday: number, start_time = '09:00:00', end_time = '18:00:00') => ({ weekday, start_time, end_time });
    const nine = hoursText([h(3)]).replace('Wed ', '');
    expect(hoursText([0, 1, 2, 3, 4, 5, 6].map((d) => h(d)))).toBe(`Every day ${nine}`);
    expect(hoursText([h(1), h(2), h(4)])).toBe(`Mon–Tue ${nine} · Thu ${nine}`);
    expect(hoursText([])).toBe('No booking hours');
  });

  it('shows the sign-in form, and the lock date in settings', () => {
    expect(renderToString(screens.login)).toContain('Forgot your password?');
    expect(renderToString(screens['booking link page'])).toContain('Book a visit');
    expect(renderToString(<Settings company={{ ...company, locked_through: '2026-09-30' }} me={owner} onSaved={() => {}} />)).toContain('value="2026-09-30"');
  });
});
