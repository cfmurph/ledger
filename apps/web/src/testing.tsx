// Helpers for screen tests: the real screens, in a simulated browser, against the real API (scripts/with-api.mjs).
import { request } from 'node:http';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, expect, vi } from 'vitest';
import { App } from './App';

const API = process.env.API_URL!;
const newAddress = () => `10.${[0, 0, 0].map(() => Math.floor(Math.random() * 250)).join('.')}`;
let address = newAddress(); // a new one for each shop, so tests don't share its rate limits
let cookie = '';
let stubs: [RegExp, unknown][] = [];
let waiting = 0; // calls the page has made and not heard back from

/** '/api/…' at the test API, with the page's cookie. */
export async function server(url: string, init: RequestInit = {}) {
  // node:http, because the simulated browser's own fetch blocks other addresses and hides cookies
  return new Promise<Response>((done, fail) => {
    const req = request(API + url.replace(/^\/api/, ''), { method: init.method, headers: { ...(init.headers as object), cookie, 'x-forwarded-for': address } }, async (res) => {
      cookie = res.headers['set-cookie']?.[0].split(';')[0] ?? cookie;
      let text = '';
      for await (const part of res.setEncoding('utf8')) text += part;
      done(new Response(text, { status: res.statusCode, headers: { 'content-type': 'application/json' } }));
    });
    req.on('error', fail).end(init.body as string | undefined);
  });
}
globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
  const stub = stubs.find(([re]) => re.test(`${init.method ?? 'GET'} ${url}`));
  waiting++;
  try {
    if (!stub) return await server(url, init);
    return await (typeof stub[1] === 'function' ? stub[1](init.body && JSON.parse(String(init.body))) : Response.json(stub[1]));
  } finally {
    waiting--;
  }
}) as typeof fetch;

/** Answers calls like 'GET /api/billing' here instead, for what the test API can't do. `reply`: JSON, or a function of the body returning a Response. */
export const stub = (call: RegExp, reply: unknown) => void stubs.unshift([call, reply]);
export const refuse = (error: string, status = 400) => () => Response.json({ error }, { status });

export async function call<T = any>(method: string, path: string, body?: object): Promise<T> {
  const res = await server(`/api${path}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body && JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(data)}`);
  return data;
}

export const everyDay = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start_time: '00:00', end_time: '23:45' }));
let shops = 0;
export const newEmail = (who: string) => `${who}-${Date.now()}-${shops++}-${Math.random().toString(36).slice(2, 7)}@test.dev`;

/** Signs up a shop with a barber on commission (Ana), a chair renter (Bo), a $40 cut and a $22 pomade. */
export async function newShop(settings: object = {}) {
  cookie = '';
  address = newAddress();
  const email = newEmail('owner');
  await call('POST', '/signup', { shop: 'Bow River Barbers', email, password: 'correct horse', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  await call('PUT', '/settings', { name: 'Bow River Barbers', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, salesTaxRate: '0.05', gstNumber: '123456789RT0001', ...settings });
  const ana = (await call('POST', '/staff', { name: 'Ana', pay_type: 'commission', commission_pct: '50', hours: everyDay })).id as string;
  const bo = (await call('POST', '/staff', { name: 'Bo', pay_type: 'booth_rent', rent_amount: '500', hours: everyDay })).id as string;
  const cut = (await call('POST', '/services', { name: 'Skin fade', minutes: 30, price: '40' })).id as string;
  const pomade = (await call('POST', '/products', { name: 'Pomade', price: '22', reorder_at: 2 })).id as string;
  const { slug } = await call('GET', '/company');
  return { email, ana, bo, cut, pomade, slug: slug as string };
}
export const stripeSays = (slug: string, type: 'payment_intent.succeeded' | 'charge.refunded', debit = false) => call('POST', '/public/_test/stripe', { slug, type, debit });
export async function connectCards() {
  await call('POST', '/stripe/connect', {});
  await call('GET', '/stripe/status');
  await call('POST', '/stripe/reader', { registration_code: 'x', line1: '1 Main St', city: 'Calgary', postal_code: 'T2P 1J9' });
}
export const signOut = () => (cookie = '');
export const lastMail = async (to: string) => (await waitFor(async () => {
  const all = await call<{ text: string }[]>('GET', `/public/_test/mail?to=${encodeURIComponent(to)}`);
  expect(all.length).toBeGreaterThan(0);
  return all;
})).at(-1)!.text;

/** Opens the app on a screen, as a link to '#/checkout' does. */
export async function visit(hash: string) {
  cleanup();
  location.hash = `#${hash}`;
  render(<App />);
}

/** Signs in as another person, in the same page. */
export const signIn = async (email: string, password: string) => {
  cookie = '';
  await call('POST', '/login', { email, password });
};
/** A customer signed in to the booking page or app; `as` calls the API as them. */
export async function newCustomer(email = newEmail('pat')) {
  await call('POST', '/customer/code', { email });
  const code = /(\d{6})/.exec(await lastMail(email))![1];
  const { token } = await call('POST', '/customer/verify', { email, code });
  const as = async (method: string, path: string, body?: object) => {
    const res = await server(`/api${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
    if (!res.ok) throw new Error(`${path}: ${await res.text()}`);
    return res.json();
  };
  return { email, as };
}
export const dayFrom = (n: number) => new Date(Date.now() + n * 86400000).toLocaleDateString('en-CA');
/** Books a visit tomorrow and returns it. */
export async function newVisit(s: { ana: string; cut: string }, who: object = {}, time = '10:00') {
  return call<{ id: string }>('POST', '/appointments', { service_id: s.cut, staff_id: s.ana, date: dayFrom(1), time, name: 'Pat Lee', phone: '403-555-0142', ...who });
}

const shown = (el: Element) => !el.closest('dialog:not([open])');
const match = (text: string | null, name: string | RegExp) => (typeof name === 'string' ? text?.replace(/\s+/g, ' ').trim() === name : name.test(text ?? ''));
const wait = <T,>(fn: () => T) => waitFor(fn, { timeout: 4000, interval: 20 });

/** The words a person sees: not closed dialogs, or the choices in lists. */
export const page = () => {
  const copy = document.body.cloneNode(true) as HTMLElement;
  copy.querySelectorAll('dialog:not([open]), option').forEach((d) => d.remove());
  return (copy.textContent ?? '').replace(/\s+/g, ' ');
};
export const see = (text: string | RegExp) => wait(() => (typeof text === 'string' ? expect(page()).toContain(text) : expect(page()).toMatch(text)));
export const gone = (text: string | RegExp) => wait(() => (typeof text === 'string' ? expect(page()).not.toContain(text) : expect(page()).not.toMatch(text)));

/** A button or link, by its label. */
export const button = (name: string | RegExp) =>
  wait(() => {
    const all = [...document.querySelectorAll<HTMLButtonElement>('button, a, summary')].filter(shown);
    const el = all.find((b) => match(b.getAttribute('aria-label') ?? b.textContent, name));
    if (!el) throw new Error(`no button ${name} in: ${all.map((b) => b.getAttribute('aria-label') ?? b.textContent).join(' | ')}\n${page()}`);
    return el;
  });
export async function press(name: string | RegExp) {
  await wait(async () => expect((await button(name)).disabled, `${name} is disabled`).toBeFalsy());
  fireEvent.click(await button(name));
}
/** A box, list or tick, by the start of its label. */
export const field = (name: string, nth = 0) =>
  wait(() => {
    const labels = [...document.querySelectorAll('label')].filter((l) => shown(l) && l.textContent!.trim().startsWith(name)).map((l) => l.querySelector('input, select, textarea'));
    const named = [...document.querySelectorAll('[aria-label]')].filter((e) => shown(e) && /INPUT|SELECT/.test(e.tagName) && e.getAttribute('aria-label') === name);
    const el = [...labels, ...named].filter(Boolean)[nth] as HTMLInputElement | undefined;
    if (!el) throw new Error(`no field ${name} in: ${page()}`);
    return el;
  });
/** Types in a box, or picks from a list by its value or its words. */
export async function fill(name: string, value: string, nth = 0) {
  const pick = async () => {
    const el = await field(name, nth);
    if (el.tagName !== 'SELECT') return value;
    const o = [...(el as unknown as HTMLSelectElement).options].find((o) => o.value === value || match(o.textContent, value));
    if (!o) throw new Error(`no choice ${value} in ${name}: ${el.textContent}`);
    return o.value;
  };
  fireEvent.change(await field(name, nth), { target: { value: await wait(pick) } });
}
export const tick = async (name: string) => void fireEvent.click(await field(name));
export async function choose(name: string, file: File) {
  const el = await field(name);
  const picked = new DataTransfer();
  picked.items.add(file);
  el.files = picked.files;
  fireEvent.change(el);
}

afterEach(async () => {
  cleanup();
  // The page's last calls finish as its own shop, not the next test's.
  for (let quiet = 0; quiet < 3; quiet = waiting ? 0 : quiet + 1) await new Promise((r) => setTimeout(r, 5));
  stubs = [];
  localStorage.clear();
});

// What the simulated browser doesn't have. `asked`: the last text shown in a prompt.
export const browser = { asked: '', copied: '', printed: 0, saved: [] as { name: string; text: Promise<string> }[] };
vi.stubGlobal('confirm', () => true);
vi.stubGlobal('prompt', (_: string, text: string) => void (browser.asked = text));
vi.stubGlobal('print', () => browser.printed++);
Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t: string) => void (browser.copied = t) } });
Element.prototype.scrollIntoView = () => {};
let blob: Blob;
URL.createObjectURL = (b) => ((blob = b as Blob), 'blob:file');
URL.revokeObjectURL = () => {};
const clickLink = HTMLAnchorElement.prototype.click;
HTMLAnchorElement.prototype.click = function () {
  this.download ? browser.saved.push({ name: this.download, text: blob.text() }) : clickLink.call(this);
};
