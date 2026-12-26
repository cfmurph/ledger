import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
const BASE = 'http://localhost:8090';
mkdirSync('shots', { recursive: true });
const report = []; const note = (o) => { report.push(o); console.log(JSON.stringify(o)); };
let n = 0;
async function call(cookie, method, path, body) {
  const r = await fetch(`${BASE}/api${path}`, { method, headers: { ...(body && { 'content-type': 'application/json' }), cookie, 'x-forwarded-for': `10.0.1.${++n % 250}` }, body: body && JSON.stringify(body) });
  const d = await r.json(); if (!r.ok) note({ FAILED: `seed ${method} ${path}`, status: r.status, d: JSON.stringify(d) });
  return { d, cookie: (r.headers.get('set-cookie') ?? '').split(';')[0] };
}
const own = await call('', 'POST', '/signup', { shop: 'Bow River Barbers', email: 'cole@bowriver.test', password: 'tour-pass-1', timezone: 'America/Edmonton', shopType: 'barber' });
const o = own.cookie, c = (m, p, b) => call(o, m, p, b).then((r) => r.d);
await c('PUT', '/settings', { name: 'Bow River Barbers', timezone: 'America/Edmonton', salesTaxRate: '0.05', gstNumber: '123456789RT0001', gstPeriod: 'quarterly' });
const ben = (await c('POST', '/staff', { name: 'Ben Okafor', pay_type: 'booth_rent', rent_amount: '800' })).id;
await c('POST', '/staff', { name: 'Ana Kowalski', pay_type: 'commission', commission_pct: '50' });
const cut = (await c('POST', '/services', { name: 'Skin fade', minutes: 45, price: '48' })).id;
await c('POST', '/sales', { staff_id: ben, items: [{ service_id: cut }], tip: '10', method: 'cash' });
await c('POST', `/barbers/${ben}/rent/charge`, { month: '2026-10' });
const sup = (await c('GET', '/accounts')).find((a) => a.code === '6700').id;
await c('POST', '/expenses', { key: randomUUID(), account_id: sup, supplier: 'Barber Depot', amount: '240', gst: '12', paid_from: 'checking' });
const browser = await chromium.launch();
const sizes = { phone: [390, 844], desktop: [1280, 900] };
async function page(size) {
  const [width, height] = sizes[size];
  const x = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: size === 'phone' ? 2 : 1, locale: 'en-CA', timezoneId: 'America/Edmonton' });
  const [name, value] = o.split('='); await x.addCookies([{ name, value: value, url: BASE }]);
  const p = await x.newPage();
  p.on('pageerror', (e) => note({ pageerror: String(e) })); p.on('response', (r) => r.status() >= 400 && note({ status: r.status(), url: r.url() })); p.on('dialog', (d) => d.accept());
  p.shoot = async (name) => { await p.waitForLoadState('networkidle'); await p.waitForTimeout(400);
    const m = await p.evaluate(() => ({ pageWidth: document.documentElement.scrollWidth, viewport: innerWidth, alerts: [...document.querySelectorAll('[role=alert]')].map((e) => e.textContent).join('|') }));
    const axe = (await new AxeBuilder({ page: p }).analyze()).violations.map((v) => `${v.id}: ${v.nodes[0].html.slice(0, 140)}`);
    note({ name, size: [width], ...m, axe }); await p.screenshot({ path: `shots/${name}-${size}.png` }); };
  p.at = async (h) => { await p.goto(`${BASE}/#/${h}`); await p.reload(); await p.waitForLoadState('networkidle'); };
  return p;
}
const safe = async (name, fn) => { try { await fn(); } catch (e) { note({ FAILED: name, e: String(e).slice(0, 500) }); } };
// a photo-like image, larger than Ledger keeps
const maker = await page('phone');
const png = Buffer.from(await maker.evaluate(async () => { const k = Object.assign(document.createElement('canvas'), { width: 2400, height: 3200 }), g = k.getContext('2d'); g.fillStyle = '#8b7a66'; g.fillRect(0, 0, 2400, 3200); g.fillStyle = '#fff'; g.fillRect(450, 200, 1500, 2700); g.fillStyle = '#222'; g.font = '110px monospace'; ['BARBER DEPOT', '', 'Clipper blades', '  240.00', 'GST 5%  12.00', 'TOTAL  252.00', '', 'GST/HST No.', '100000009RT0001'].forEach((t, i) => g.fillText(t, 560, 480 + i * 240)); const b = await new Promise((r) => k.toBlob(r)); return [...new Uint8Array(await b.arrayBuffer())]; }));
const slip = { name: 'slip.png', mimeType: 'image/png', buffer: png };
for (const size of ['phone', 'desktop']) {
  const p = await page(size);
  await safe('pay', async () => { await p.at('pay'); await p.getByText('EI for chair renters').first().scrollIntoViewIfNeeded(); await p.shoot('ei-card'); });
  await safe('ei form', async () => {
    if (size === 'desktop') { await p.getByRole('button', { name: 'Previous month' }).click(); await p.waitForTimeout(500); }
    await p.getByRole('button', { name: 'Work out EI for Ben Okafor' }).click(); await p.shoot('ei-form');
    const d = p.locator('dialog[open]'); const weeks = await d.locator('.field select').count();
    for (let i = 1; i < weeks; i++) await d.locator('.field select').nth(i).selectOption('5');
    await d.locator('input[inputmode=decimal]').fill('5200'); await d.locator('.panel-footer').scrollIntoViewIfNeeded(); await p.shoot('ei-form-filled');
    if (size === 'phone') { await d.getByRole('button', { name: /^Record/ }).click(); await p.getByText('Recorded', { exact: true }).waitFor(); await p.getByText('EI for chair renters').first().scrollIntoViewIfNeeded(); await p.shoot('ei-recorded'); }
    else { await d.locator('select').first().selectOption('net'); await p.shoot('ei-form-net'); }
  });
  await safe('expense', async () => {
    await p.at('expense'); await p.locator('select[name=account]').selectOption({ label: 'Shop supplies' }); await p.locator('input[name=supplier]').fill('Prairie Supply'); await p.locator('input[inputmode=decimal]').first().fill('150'); await p.locator('input[type=file]').setInputFiles(slip);
    await p.locator('input[name=supplier_gst]').fill('10000 0009 rt0001'); await p.screenshot({ path: `shots/expense-full-${size}.png`, fullPage: true }); await p.shoot('expense');
    await p.getByRole('button', { name: 'Save' }).click(); await p.getByText('Receipt saved.').waitFor(); await p.shoot('expense-saved');
  });
  await safe('receipts', async () => {
    await p.at('books'); await p.shoot('books'); await p.at('receipts'); await p.shoot('receipts');
    if (size === 'phone') {
      await p.getByRole('button', { name: /Add to Barber Depot/ }).click(); await p.shoot('receipt-empty');
      await p.locator('dialog[open] input[type=file]').setInputFiles(slip); await p.locator('dialog[open] img').waitFor(); await p.waitForTimeout(500); await p.shoot('receipt-added'); await p.locator('dialog[open] input[name=supplier_gst]').fill('10000 0009 rt0001'); await p.getByRole('button', { name: 'Done' }).click(); await p.getByText('Nothing missing').waitFor(); await p.shoot('receipts-done');
      note({ stored: await c('GET', '/purchases?year=2026') });
    } else { await p.getByLabel('Show').selectOption('all'); await p.getByRole('button', { name: /Open|Add/ }).first().click(); await p.shoot('receipt-open'); }
  });
  await safe('tax', async () => { await p.at('reports/tax-pack'); await p.getByLabel('Year').selectOption('2026'); await p.waitForTimeout(500); await p.shoot('tax-top'); await p.getByText('T4 slips (chair renters)').scrollIntoViewIfNeeded(); await p.shoot('tax-renters'); });
  await safe('team', async () => { await p.at('team'); await p.getByRole('button', { name: 'Add barber' }).first().click(); await p.locator('dialog[open] select').first().selectOption('booth_rent'); await p.shoot('team'); });
}
writeFileSync('shots/report.json', JSON.stringify(report, null, 1));
await browser.close();
