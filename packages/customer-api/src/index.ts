// What the customer-facing API returns, and a small client for it. Shared by the booking page (apps/web) and the phone app (apps/mobile).

export type Customer = { id: string; email: string; name: string | null; phone: string | null };
export type Shop = { name: string; slug: string };
export type ShopInfo = {
  shop: { name: string; timezone: string; texts: boolean; cancel_hours: number }; // texts: the shop offers text reminders
  services: { id: string; name: string; minutes: number; price: string; deposit: string }[]; // deposit: '0' when none is asked for
  staff: { id: string; name: string }[];
};
export type Slot = { time: string; staff_id: string };
/** `deposit`: the time is only held, for that many minutes, until it's paid. */
export type Booked = { id: string; date: string; time: string; staff: string; service: string; deposit?: { amount: string; minutes: number; cancel_hours: number; refundable: boolean } };
export type Visit = {
  id: string;
  shop: string;
  slug: string;
  staff_id: string;
  barber: string;
  service_id: string;
  service: string;
  date: string;
  time: string;
  status: 'booked' | 'cancelled' | 'done' | 'no_show';
  upcoming: boolean;
  billed: boolean; // checked out: the shop has made the bill, so it can't be moved or cancelled
  prepaid: boolean; // paid in the app before the visit (service and GST)
  prepay_total: string | null;
  tip_due: boolean; // a prepaid visit that's done: the app offers a tip for a week
  deposit: string;
  deposit_status: 'due' | 'paid' | 'kept' | 'refunded' | null; // due: the time is held until it's paid
  cancel_hours: number;
  refundable: boolean; // still enough notice to cancel and get the deposit back
};
export type SaleRow = { id: string; date: string; subtotal: string; tax: string; total: string; deposit: string; status: 'open' | 'paid' | 'refunded'; kind: 'sale' | 'prepay' | 'tip' | 'deposit'; kept: boolean; shop: string; barber: string };
export type Receipt = Omit<SaleRow, 'kept'> & { tip: string; method: string; gst_number: string | null; lines: { name: string; qty: number; amount: string }[] };
export type PayStart = { sale_id: string; client_secret: string; customer: string; customer_session: string; publishable_key: string | null; stripe_account: string; total: string };
export type BookingDetails = { service_id: string; staff_id: string; date: string; time: string; name: string; phone: string; email?: string };

/** The shop in a booking link or its QR code (https://…/book.html?shop=bow-river-barbers; older links …/book.html#bow-river-barbers), or a bare slug. */
export function slugFrom(text: string) {
  const s = text.trim();
  const m = /[?&]shop=([a-z0-9-]+)/i.exec(s) ?? /#([a-z0-9-]+)/i.exec(s) ?? /^([a-z0-9-]+)$/i.exec(s);
  return m?.[1].toLowerCase();
}

/** A tip of `pct` percent of the price before GST, in dollars and cents (as the shop's own checkout does). */
export const tipFor = (subtotal: string, pct: number) => ((Number(subtotal) * pct) / 100).toFixed(2);

const hours = (n: number) => (n === 1 ? '1 hour' : n % 24 ? `${n} hours` : n === 24 ? '24 hours' : `${n / 24} days`);
/** What happens to a deposit, in the words customers agree to. `late`: the visit is already too close to cancel for a refund. */
export function depositTerms(cancelHours: number, late = false) {
  if (late) return `It comes off your bill. Your visit is less than ${hours(cancelHours)} away, so the shop keeps the deposit if you cancel or miss it.`;
  const free = cancelHours ? `at least ${hours(cancelHours)} before` : 'any time before it starts';
  return `It comes off your bill. Cancel ${free} and you get it back; ${cancelHours ? 'after that, or ' : ''}if you miss your visit, the shop keeps it.`;
}
/** What cancelling a visit does to money already paid, to show before they confirm. */
export const cancelNote = (v: Visit, money: (s: string) => string) =>
  v.prepaid ? `You'll get a full refund of ${money(v.prepay_total!)}.` : v.deposit_status !== 'paid' ? '' : v.refundable ? `You'll get your ${money(v.deposit)} deposit back.` : `It's less than ${hours(v.cancel_hours)} away, so the shop keeps your ${money(v.deposit)} deposit.`;
/** Cancelling now costs them the deposit, and they've been told so. */
export const losesDeposit = (v: Visit) => v.deposit_status === 'paid' && !v.refundable;

/** Calls the API as a signed-in customer. The web page signs in by cookie (token null); the app sends its token. */
export function customerApi(base: string, token: () => Promise<string | null>) {
  async function call<T>(path: string, body?: object, method = body ? 'POST' : 'GET'): Promise<T> {
    const t = await token();
    const res = await fetch(base + path, {
      method,
      headers: { ...(body && { 'content-type': 'application/json' }), ...(t && { authorization: `Bearer ${t}` }) },
      body: body && JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error ?? `request failed (${res.status})`), { status: res.status });
    return data as T;
  }
  return {
    sendCode: (email: string) => call('/customer/code', { email }),
    verify: (email: string, code: string) => call<{ token: string }>('/customer/verify', { email, code }),
    logout: () => call('/customer/logout', {}),
    me: () => call<Customer>('/customer/me'),
    updateMe: (b: { name: string; phone: string }) => call<Customer>('/customer/me', b, 'PUT'),
    deleteMe: () => call('/customer/me', undefined, 'DELETE'),
    shops: () => call<Shop[]>('/customer/shops'),
    addShop: (slug: string) => call<Shop>('/customer/shops', { slug }),
    shop: (slug: string) => call<ShopInfo>(`/public/${slug}`),
    slots: (slug: string, service: string, date: string, staff?: string) => call<Slot[]>(`/public/${slug}/slots?service=${service}&date=${date}${staff ? `&staff=${staff}` : ''}`),
    book: (slug: string, b: BookingDetails) => call<Booked>(`/public/${slug}/appointments`, b),
    visits: () => call<Visit[]>('/customer/appointments'),
    cancel: (id: string, keep = false) => call<{ cancelled: true; refunded: boolean; kept?: true }>(`/customer/appointments/${id}/cancel`, { keep }),
    deposit: (id: string) => call<PayStart>(`/customer/appointments/${id}/deposit`, {}),
    prepay: (id: string) => call<PayStart>(`/customer/appointments/${id}/prepay`, {}),
    tip: (id: string, tip: string) => call<PayStart>(`/customer/appointments/${id}/tip`, { tip }),
    move: (id: string, b: { date: string; time: string; staff_id?: string }) => call<Booked>(`/customer/appointments/${id}/move`, b),
    sales: () => call<SaleRow[]>('/customer/sales'),
    receipt: (id: string) => call<Receipt>(`/customer/sales/${id}`),
    pay: (id: string, tip: string) => call<PayStart>(`/customer/sales/${id}/pay`, { tip }),
    pushToken: (token: string, platform: 'ios' | 'android') => call('/customer/push-token', { token, platform }),
  };
}
export type CustomerApi = ReturnType<typeof customerApi>;
