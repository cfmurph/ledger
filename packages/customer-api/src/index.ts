// What the customer-facing API returns, and a small client for it. Shared by the booking page (apps/web) and the phone app (apps/mobile).

export type Customer = { id: string; email: string; name: string | null; phone: string | null };
export type Shop = { name: string; slug: string };
export type ShopInfo = {
  shop: { name: string; timezone: string; texts: boolean }; // texts: the shop offers text reminders
  services: { id: string; name: string; minutes: number; price: string }[];
  staff: { id: string; name: string }[];
};
export type Slot = { time: string; staff_id: string };
export type Booked = { id: string; date: string; time: string; staff: string; service: string };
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
};
export type SaleRow = { id: string; date: string; subtotal: string; tax: string; total: string; status: 'open' | 'paid' | 'refunded'; kind: 'sale' | 'prepay' | 'tip'; shop: string; barber: string };
export type Receipt = SaleRow & { tip: string; method: string; gst_number: string | null; lines: { name: string; qty: number; amount: string }[] };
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
    cancel: (id: string) => call<{ cancelled: true; refunded: boolean }>(`/customer/appointments/${id}/cancel`, {}),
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
