// End-to-end check of a deployment: a new shop sets up, a customer uses the app's client, the barber checks them out.
// Usage: docker compose up --build -d && node scripts/smoke.mts   (reads sign-in codes from the app's log, so it needs a deployment with no RESEND_API_KEY)
import { customerApi } from '../packages/customer-api/src/index.ts';
import { execSync } from 'node:child_process';
import assert from 'node:assert/strict';

const BASE = process.env.BASE ?? 'http://localhost:8090';
const step = (s: string) => console.log('ok:', s);
const staffCall = async (cookie: string, method: string, path: string, body?: object) => {
  const r = await fetch(`${BASE}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie }, body: body && JSON.stringify(body) });
  const data = await r.json();
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${data.error}`);
  return { data, cookie: (r.headers.get('set-cookie') ?? '').split(';')[0] };
};
const latestCode = (email: string) =>
  execSync('docker compose logs app --no-log-prefix', { cwd: new URL('..', import.meta.url) })
    .toString()
    .split('\n')
    .filter((l) => l.includes(`"to":"${email}"`))
    .map((l) => /sign-in code: (\d{6})/.exec(l)?.[1])
    .filter(Boolean)
    .pop();

// The shop
const stamp = Date.now();
const owner = (await staffCall('', 'POST', '/signup', { shop: `Deploy Test ${stamp}`, email: `owner-${stamp}@test.dev`, password: 'deploy-test-1', timezone: 'America/Edmonton' }))
  .cookie;
assert.ok(owner, 'owner got a session cookie');
const hours = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start_time: '00:00', end_time: '23:45' }));
const ana = (await staffCall(owner, 'POST', '/staff', { name: 'Ana', pay_type: 'commission', commission_pct: '40', hours })).data.id;
const cut = (await staffCall(owner, 'POST', '/services', { name: 'Skin fade', minutes: 15, price: '40' })).data.id;
const { slug } = (await staffCall(owner, 'GET', '/company')).data;
step(`shop set up: ${slug}`);

// Customers book only in the app; staff book phone-ins, and an email links them to the customer's account later.
const email = `pat-${stamp}@test.dev`;
const today = (await staffCall(owner, 'GET', '/close')).data.date;
const day = (n: number) => new Date(Date.parse(today) + n * 86400000).toISOString().slice(0, 10);
const signedOut = await fetch(`${BASE}/api/public/${slug}/appointments`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ service_id: cut, staff_id: ana, date: day(2), time: '10:00', name: 'X', phone: '403-555-0000' }),
});
assert.equal(signedOut.status, 401);
const phoneIn = (await staffCall(owner, 'POST', '/appointments', { service_id: cut, staff_id: ana, date: day(2), time: '10:00', name: 'Pat Deploy', phone: '403-555-0142', email }))
  .data;
step('signed-out booking refused; staff booked a phone-in');

// The customer, through the phone app's client
let token: string | null = null;
const api = customerApi(`${BASE}/api`, async () => token);
await api.sendCode(email);
await new Promise((r) => setTimeout(r, 500));
const code = latestCode(email);
assert.ok(code, 'sign-in code in the logs');
token = (await api.verify(email, code)).token;
await api.updateMe({ name: 'Pat Deploy', phone: '403-555-0142' });
assert.ok(
  (await api.visits()).some((v) => v.id === phoneIn.id),
  'the phone-in shows in their app',
);
step('customer signed in by emailed code, and sees the phone-in');

await api.addShop(slug);
const tomorrow = day(1);
const slots = await api.slots(slug, cut, tomorrow, ana);
const booked = await api.book(slug, { service_id: cut, staff_id: ana, date: tomorrow, time: slots[0].time, name: 'Pat Deploy', phone: '403-555-0142' });
const moved = await api.move(booked.id, { date: tomorrow, time: slots[1].time, staff_id: ana });
await api.cancel(moved.id);
assert.deepEqual((await api.visits()).map((v) => v.status).sort(), ['booked', 'cancelled', 'cancelled']);
step(`booked ${slots[0].time}, moved to ${slots[1].time}, cancelled`);

// Today's visit, checked out by the barber
const now = await api.slots(slug, cut, today, ana);
if (now.length) {
  const visit = await api.book(slug, { service_id: cut, staff_id: ana, date: today, time: now[0].time, name: 'Pat Deploy', phone: '403-555-0142' });
  const cash = (await staffCall(owner, 'POST', '/sales', { staff_id: ana, items: [{ service_id: cut }], tip: '8', method: 'cash', appointment_id: visit.id })).data;
  const receipt = await api.receipt(cash.id);
  assert.equal(receipt.total, cash.total);
  step(`checked out: receipt ${receipt.total} (GST ${receipt.tax}, tip ${receipt.tip}) shows in the customer's history`);
} else console.log('skip: no times left today for the checkout check');

// Other customers can't see Pat's things
let other: string | null = null;
const otherApi = customerApi(`${BASE}/api`, async () => other);
await otherApi.sendCode(`sam-${stamp}@test.dev`);
await new Promise((r) => setTimeout(r, 500));
other = (await otherApi.verify(`sam-${stamp}@test.dev`, latestCode(`sam-${stamp}@test.dev`)!)).token;
assert.equal((await otherApi.visits()).length, 0);
await assert.rejects(otherApi.cancel(booked.id));
step("another customer sees none of Pat's visits and can't cancel them");

await api.logout();
await assert.rejects(api.visits());
step('sign out');
console.log('ALL PASSED');
