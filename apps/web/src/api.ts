import type { ShopType } from './words';

/** Calls the ledger API through Vite's /api proxy with the session cookie. Throws with the server's error message. */
export async function api<T>(path: string, body?: unknown, method = body ? 'POST' : 'GET'): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (res.status === 401 && path !== '/login') dispatchEvent(new Event('signed-out')); // session expired: App shows sign-in
  if (!res.ok) throw Object.assign(new Error(data.error ?? res.statusText), { data, status: res.status }); // data: the full reply, e.g. { twoStep: true }
  return data;
}

/** A one-time key (UUID) for something that must be recorded once. crypto.randomUUID is missing on plain http, as on a phone testing over Wi-Fi. */
export const newKey = () => '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) => (+c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (+c / 4)))).toString(16));

export type AccountType = 'asset' | 'liability' | 'equity' | 'income' | 'expense';
export type Suggested = { key: string; name: string; type: AccountType; hint: string; usual: boolean; ask: boolean; account_id: string | null };
export type Account = { id: string; code: string; name: string; type: AccountType };
export type Line = { id: string; account_id: string; amount: string; description: string | null };
export type Entry = {
  id: string;
  date: string;
  memo: string | null;
  status: 'draft' | 'posted';
  reverses_entry_id: string | null;
  reversed: boolean;
  lines: Line[];
};
export type TrialRow = { account_id: string; code: string; name: string; type: AccountType; debit: string; credit: string };
export type ReportRow = { account_id: string | null; code: string | null; name: string; type: AccountType; amount: string };
export type Me = { userId: string; tenantId: string; role: 'owner' | 'admin' | 'barber'; staffId: string | null };
export type Company = {
  id: string;
  name: string;
  slug: string;
  shop_type: ShopType;
  timezone: string;
  sales_tax_rate: string;
  gst_number: string | null;
  gst_period: 'monthly' | 'quarterly' | 'annual';
  locked_through: string | null; // no entries on or before this date
  text_reminders: boolean;
  cancel_hours: number; // cancelling this long before a visit gives the deposit back
  texts_available: boolean; // Twilio is set up on this deployment
  pay_period_start: string | null; // staff are paid every 2 weeks from this day; null: no schedule
};
export type Bill = {
  id: string;
  vendor: string;
  memo: string | null;
  account: string;
  amount: string;
  gst: string;
  total: string;
  bill_date: string;
  due_date: string;
  status: 'open' | 'paid' | 'void';
  paid_on: string | null;
  overdue: boolean;
};
type MonthTotals = { month: string; income: string; expenses: string; net: string };
/** The owner's overview from GET /books. */
export type Books = {
  this_month: MonthTotals;
  last_month: MonthTotals;
  cash: string;
  on_the_way: string;
  owes: { bills: string; gst: string; staff: string; deposits: string; payroll: string; total: string };
  left: string;
};
/** What the shop pays for Ledger, from GET /billing. Off until the platform has set up its plans. */
export type Billing =
  | { on: false }
  | {
      on: true;
      state: 'exempt' | 'paid' | 'trial' | 'grace' | 'read_only';
      plan: 'solo' | 'shop' | null;
      subscribed: boolean;
      trial_ends_at: string;
      read_only_on: string | null;
      plans: { plan: 'solo' | 'shop'; label: string; staff: number; amount: string; currency: string }[];
    };
/** Card payments: `account` is the shop's own Stripe account, which must be ready before a reader or the app can charge. */
export type CardStatus = { configured: boolean; testMode: boolean; account: 'none' | 'pending' | 'ready'; reader: string | null };
export type PayType = 'commission' | 'booth_rent' | 'hourly';
export type Hours = { weekday: number; start_time: string; end_time: string };
export type Staff = { id: string; name: string; pay_type: PayType; commission_pct: string; commission_cap: string | null; rent_amount: string; hourly_rate: string; ei_applies: boolean; active: boolean; hours: Hours[] };
export type Service = { id: string; name: string; minutes: number; price: string; deposit: string; taxable: boolean; active: boolean };
export type Product = { id: string; sku: string | null; name: string; price: string; taxable: boolean; avg_cost: string; reorder_at: number; active: boolean; on_hand: number };
type SaleLine = { id: string; name: string; qty: number; amount: string; service_id: string | null; product_id: string | null };
export type Sale = {
  id: string;
  date: string;
  staff_id: string;
  staff_name?: string;
  customer: string | null;
  subtotal: string;
  tax: string;
  tip: string;
  total: string;
  deposit: string; // paid when booking, and part of the total
  kind: 'sale' | 'prepay' | 'tip' | 'deposit';
  deposit_sale_id: string | null;
  kept_entry_id: string | null; // a deposit the shop is keeping
  method: 'cash' | 'card' | 'etransfer';
  status: 'open' | 'paid' | 'refunded';
  created_at: string;
  lines: SaleLine[];
};
export type Appointment = {
  id: string;
  staff_id: string;
  service_id: string;
  service: string;
  status: 'booked' | 'done' | 'no_show';
  customer_name: string;
  phone: string;
  email: string | null;
  sale_id: string | null;
  prepaid: boolean; // paid in the app before the visit: mark it done instead of checking it out
  deposit: string;
  deposit_status: 'due' | 'paid' | 'kept' | 'refunded' | null; // due: the time is held until it's paid
  deposit_sale_id: string | null;
  start: string; // shop-local 'HH:MM'
  end: string;
};
