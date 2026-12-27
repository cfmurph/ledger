import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
const BASE = 'http://127.0.0.1:5173';
mkdirSync('shots', { recursive: true });
const report = []; const note = (o) => { report.push(o); console.log(JSON.stringify(o)); };
async function call(cookie, method, path, body) {
  const r = await fetch(`${BASE}/api${path}`, { method, headers: { ...(body && { 'content-type': 'application/json' }), cookie }, body: body && JSON.stringify(body) });
  const d = await r.json(); if (!r.ok) note({ FAILED: `${method} ${path}`, status: r.status, d: JSON.stringify(d) });
  return { d, cookie: (r.headers.get('set-cookie') ?? '').split(';')[0] };
}
for (let i = 0; i < 60; i++) { if (await fetch(BASE).then((r) => r.ok, () => false)) break; await new Promise((r) => setTimeout(r, 1000)); }
const o = (await call('', 'POST', '/signup', { shop: 'Bow River Barbers', email: 'cole@bowriver.test', password: 'tour-pass-1', timezone: 'America/Edmonton', shopType: 'barber' })).cookie;
const c = (m, p, b) => call(o, m, p, b).then((r) => r.d);
await c('PUT', '/settings', { name: 'Bow River Barbers', timezone: 'America/Edmonton', salesTaxRate: '0.05', gstNumber: '123456789RT0001', cancelHours: 48 });
const hours = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start_time: '09:00', end_time: '18:00' }));
await c('POST', '/staff', { name: 'Ana Kowalski', pay_type: 'commission', commission_pct: '50', hours });
await c('POST', '/services', { name: 'Skin fade', minutes: 45, price: '48', deposit: '20' });
await c('POST', '/services', { name: 'Beard trim', minutes: 30, price: '25' });
const browser = await chromium.launch();
const { slug } = await c('GET', '/company');
const day = (n) => new Date(Date.now() + n * 86400000).toLocaleDateString('en-CA', { timeZone: 'America/Edmonton' });
async function page(size, cookie) {
  const [width, height] = size === 'phone' ? [390, 844] : [1280, 900];
  const x = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: size === 'phone' ? 2 : 1, locale: 'en-CA', timezoneId: 'America/Edmonton' });
  if (cookie) { const [name, value] = cookie.split('='); await x.addCookies([{ name, value, url: BASE }]); }
  // A stand-in for Stripe's card form; paying tells the test API, as Stripe's webhook would.
  await x.route('https://js.stripe.com/**', (r) => r.fulfill({ contentType: 'text/javascript', body: `window.Stripe=()=>({elements:()=>({create:()=>({mount(el){el.innerHTML='<div style="border:1px solid #d5d7dd;border-radius:8px;padding:14px;color:#6b7280">Card number, from Stripe</div>'}})}),confirmPayment:async()=>{await fetch('/api/public/_test/stripe',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({slug:'${slug}',type:'payment_intent.succeeded'})});return {}}})` }));
  const p = await x.newPage();
  p.on('pageerror', (e) => note({ pageerror: String(e) })); p.on('response', (r) => r.status() >= 400 && note({ status: r.status(), url: r.url() }));
  p.on('dialog', (d) => (note({ asked: d.message() }), d.accept()));
  p.shoot = async (name) => { await p.waitForLoadState('networkidle'); await p.waitForTimeout(400);
    const m = await p.evaluate(() => ({ pageWidth: document.documentElement.scrollWidth, viewport: innerWidth, alerts: [...document.querySelectorAll('[role=alert]')].map((e) => e.textContent).join('|') }));
    const axe = (await new AxeBuilder({ page: p }).analyze()).violations.map((v) => `${v.id}: ${v.nodes[0].html.slice(0, 140)}`);
    note({ name, size, ...m, axe }); await p.screenshot({ path: `shots/${name}-${size}.png` }); };
  p.at = async (h) => { await p.goto(`${BASE}/#/${h}`); await p.reload(); await p.waitForLoadState('networkidle'); };
  p.tap = (name) => p.getByRole('button', { name }).first().click();
  return p;
}
const safe = async (name, fn) => { try { await fn(); } catch (e) { note({ FAILED: name, e: String(e).slice(0, 400) }); } };
for (const size of ['phone', 'desktop']) {
  const p = await page(size, o), who = `pat-${size}@test.dev`, t = size === 'phone' ? ['10:00', '1:00'] : ['11:00', '2:00'];
  await safe('services before stripe', async () => { if (size === 'phone') { await p.at('services'); await p.shoot('services-no-stripe'); await c('POST', '/stripe/connect', {}); await c('GET', '/stripe/status'); await c('POST', '/stripe/reader', { registration_code: 'x', line1: '1 Main St', city: 'Calgary', postal_code: 'T2P 1J9' }); } });
  await safe('services', async () => { await p.at('services'); await p.shoot('services'); await p.getByLabel('Actions for Skin fade').click(); await p.tap('Edit'); await p.shoot('service-edit'); });
  await safe('settings', async () => { await p.at('settings'); await p.getByLabel(/Give deposits back/).scrollIntoViewIfNeeded(); await p.shoot('settings'); });
  const q = await page(size);
  const pick = async (n, time) => { await q.goto(`${BASE}/book.html?shop=${slug}&x=${Math.random()}`); await q.shoot('book-services'); await q.tap(/^Skin fade/); await q.tap(/^Ana/); await q.getByLabel('Or pick a later day').fill(day(n)); await q.getByRole('button', { name: new RegExp(`^${time}`) }).click(); };
  await safe('book', async () => {
    await pick(5, t[0]); await q.getByLabel('Name').fill('Pat Lee'); await q.getByLabel('Phone').fill('403-555-0142'); await q.shoot('book-details'); await q.tap('Continue');
    await q.getByLabel('Email').fill(who); await q.tap('Email me a code'); await q.getByLabel('Code').waitFor();
    const mail = await c('GET', `/public/_test/mail?to=${who}`); await q.getByLabel('Code').fill(/(\d{6})/.exec(mail.at(-1).text)[1]); await q.tap('Confirm');
    await q.getByText('Pay your deposit to book').waitFor(); await q.getByRole('button', { name: /^Pay \$/ }).waitFor(); await q.shoot('book-deposit');
    await p.at(`calendar?date=${day(5)}`); await p.shoot('calendar-due');
    await q.getByRole('button', { name: /^Pay \$/ }).click(); await q.getByText("You're booked").waitFor(); await q.shoot('book-done');
    await pick(1, t[1]); await q.tap('Continue to deposit'); await q.getByRole('button', { name: /^Pay \$/ }).waitFor(); await q.shoot('book-deposit-late'); await q.tap('My visits'); await q.shoot('visits-due'); await q.tap('Pay deposit'); await q.getByRole('button', { name: /^Pay \$/ }).click(); await q.getByText('not booked until').waitFor({ state: 'detached' }); await q.shoot('visits-paid');
  });
  await safe('calendar', async () => {
    await p.at(`calendar?date=${day(5)}`); await p.shoot('calendar-paid'); await p.getByRole('button', { name: /Pat Lee/ }).last().click(); await p.shoot('visit-paid');
    await p.getByRole('link', { name: 'Check out' }).click(); await p.getByText('Left to pay').waitFor(); await p.getByText('Left to pay').scrollIntoViewIfNeeded(); await p.shoot('checkout');
    await p.at(`calendar?date=${day(1)}`); await p.getByRole('button', { name: /Pat Lee/ }).last().click(); await p.tap(/^Mark as a no-show/); await p.waitForTimeout(600); await p.shoot('no-show-toast'); await p.getByRole('button', { name: /Pat Lee/ }).last().click(); await p.shoot('visit-kept');
    await p.at('books'); await p.shoot('books');
  });
  await safe('cancel', async () => { await q.goto(`${BASE}/book.html?shop=${slug}&visits=1`); await q.shoot('visits-after'); await q.tap('Cancel'); await q.getByText('No upcoming visits.').waitFor(); await q.shoot('visits-cancelled'); });
}
writeFileSync('shots/report.json', JSON.stringify(report, null, 1));
await browser.close();
process.exit(0);
