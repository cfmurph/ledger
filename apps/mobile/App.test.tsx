// The real app against the real API (scripts/with-api.mjs). Only the phone itself (storage, camera, notifications) and Stripe's payment sheet are faked.
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { request } from 'node:http';
import { Alert, type AlertButton } from 'react-native';

process.env.EXPO_PUBLIC_API_URL = 'http://api.test';
const mockPhone = {
  saved: new Map<string, string>(),
  url: null as string | null,
  camera: true,
  push: 'granted',
  project: undefined as string | undefined,
  sheet: {} as { error?: { code: string; message: string } },
  onSheet: async () => {},
  onTap: () => {},
};
jest.mock('react-native-safe-area-context', () => jest.requireActual('react-native-safe-area-context/jest/mock').default);
jest.mock('expo-secure-store', () => ({
  getItemAsync: async (k: string) => mockPhone.saved.get(k) ?? null,
  setItemAsync: async (k: string, v: string) => void mockPhone.saved.set(k, v),
  deleteItemAsync: async (k: string) => void mockPhone.saved.delete(k),
}));
jest.mock('expo-linking', () => ({ useLinkingURL: () => mockPhone.url }));
jest.mock('expo-constants', () => ({ __esModule: true, default: { get easConfig() { return { projectId: mockPhone.project }; } } }));
jest.mock('expo-notifications', () => ({
  setNotificationHandler: (h: { handleNotification: () => unknown }) => h.handleNotification(),
  getPermissionsAsync: async () => ({ status: 'undetermined' }),
  requestPermissionsAsync: async () => ({ status: mockPhone.push }),
  getExpoPushTokenAsync: async () => ({ data: 'ExponentPushToken[abc-123]' }),
  addNotificationResponseReceivedListener: (fn: () => void) => ((mockPhone.onTap = fn), { remove() {} }),
}));
jest.mock('expo-camera', () => ({ CameraView: 'CameraView', useCameraPermissions: () => [null, async () => ({ granted: mockPhone.camera })] }));
jest.mock('@stripe/stripe-react-native', () => ({
  initStripe: async () => {},
  initPaymentSheet: async () => ({}),
  presentPaymentSheet: async () => (mockPhone.sheet.error || (await mockPhone.onSheet()), mockPhone.sheet),
}));

const address = `10.9.${Date.now() % 250}.${Math.floor(Math.random() * 250)}`; // its own, for the API's rate limits
let failing: RegExp | undefined; // calls that get no answer
globalThis.fetch = ((url: string, init: RequestInit = {}) =>
  new Promise((done, fail) => {
    const path = url.replace('http://api.test', '');
    if (failing?.test(path)) return fail(new Error('no connection'));
    const req = request(process.env.API_URL + path, { method: init.method, headers: { ...(init.headers as object), 'x-forwarded-for': address } }, async (res) => {
      let text = '';
      for await (const part of res.setEncoding('utf8')) text += part;
      const status = res.statusCode!;
      done({ ok: status < 400, status, json: async () => JSON.parse(text), cookie: res.headers['set-cookie']?.[0].split(';')[0] });
    });
    req.on('error', fail).end(init.body as string | undefined);
  })) as never;

const App = (require('./App') as typeof import('./App')).default;

let cookie = '';
async function call(method: string, path: string, body?: object) {
  const res = (await fetch(`http://api.test${path}`, { method, headers: { cookie, ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) })) as Response & { cookie?: string };
  if (res.cookie) cookie = res.cookie;
  const data = await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${JSON.stringify(data)}`);
  return data;
}
const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const dayFrom = (n: number) => new Date(Date.now() + n * 86400000).toLocaleDateString('en-CA');

/** A shop that takes cards, with Ana cutting hair all day, every day. */
async function newShop() {
  cookie = '';
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  await call('POST', '/signup', { shop: 'Bow River Barbers', email: `owner-${unique()}@test.dev`, password: 'correct horse', timezone });
  await call('PUT', '/settings', { name: 'Bow River Barbers', timezone, salesTaxRate: '0.05', gstNumber: '123456789RT0001' });
  const hours = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start_time: '00:00', end_time: '23:45' }));
  const ana = (await call('POST', '/staff', { name: 'Ana', pay_type: 'commission', commission_pct: '50', hours })).id;
  const cut = (await call('POST', '/services', { name: 'Skin fade', minutes: 30, price: '40' })).id;
  await call('POST', '/stripe/connect', {});
  await call('GET', '/stripe/status');
  return { ana, cut, slug: (await call('GET', '/company')).slug as string };
}
const paid = (slug: string) => call('POST', '/public/_test/stripe', { slug, type: 'payment_intent.succeeded' });

const see = (text: string | RegExp) => screen.findByText(text, {}, { timeout: 4000 });
const press = async (text: string | RegExp) => fireEvent.press((await screen.findAllByText(text, {}, { timeout: 4000 }))[0]);
const type = async (label: string, value: string) => fireEvent.changeText((await screen.findAllByLabelText(label)).at(-1)!, value);

/** Opens the app and signs in with the emailed code. */
async function signIn(email = `pat-${unique()}@test.dev`) {
  await render(<App />);
  await type('Email', email);
  await press('Email me a code');
  await see(/We sent a 6-digit code/);
  const mail = await waitFor(async () => {
    const all = await call('GET', `/public/_test/mail?to=${email}`);
    expect(all.length).toBeGreaterThan(0);
    return all;
  });
  const code = /(\d{6})/.exec(mail.at(-1).text)![1];
  await type('Code', code);
  await fireEvent.press((await screen.findAllByText('Sign in')).at(-1)!);
  await see('No upcoming visits.');
  return email;
}
async function addShop(slug: string) {
  await press('Book');
  await type('Or paste its booking link', `https://ledger.test/book.html?shop=${slug}`);
  await press('Add');
  await see('Skin fade');
}
/** From a shop's services to the details form, for tomorrow at `time`. */
async function pickTime(time: string) {
  await press('Skin fade');
  await press('Ana');
  await press(new Date(`${dayFrom(1)}T12:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }));
  await press(time);
}

let answer = -1; // which button of an alert is pressed
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false }); // real replies arrive when they arrive
  Object.assign(mockPhone, { url: null, camera: true, push: 'granted', project: undefined, sheet: {}, onSheet: async () => {} });
  mockPhone.saved.clear();
  failing = undefined;
  answer = -1;
  jest.spyOn(Alert, 'alert').mockImplementation((_title, _text, buttons) => (buttons as AlertButton[]).at(answer)!.onPress?.());
});

it('signs in, adds a shop, books, moves and cancels', async () => {
  const s = await newShop();
  await signIn();
  await press('Book');
  await see('Add your shop to book with them.');
  await type('Or paste its booking link', 'not a link');
  await press('Add');
  await see(/That isn't a shop's booking link/);
  await addShop(s.slug);
  await press('← Back');
  await press('Bow River Barbers');
  await press('Skin fade');
  await press('← Back');
  await press('Skin fade');
  await press('Anyone');
  await press('← Back');
  await press('← Back');
  await pickTime('10:00');
  await press('← Back');
  await press('10:00');
  await type('Name', 'Pat Lee');
  await type('Phone', '403-555-0142');
  await call('POST', '/appointments', { service_id: s.cut, staff_id: s.ana, date: dayFrom(1), time: '10:00', name: 'Quick', phone: '403-555-0199' });
  await press('Book, and pay after your visit');
  await see(/taken|free|available/i); // someone else got it first
  await press('11:00');
  await press('Book, and pay after your visit');
  await see("You're booked");
  await press('See my visits');
  await press('Move');
  await see('Move: Skin fade');
  await press('← Keep my current time');
  await press('Move');
  await press('12:00');
  await see('Moved');
  await press('See my visits');
  await see(/at 12:00/);
  answer = 0;
  await press('Cancel');
  await see(/at 12:00/); // kept
  answer = 1;
  await press('Cancel');
  await see('No upcoming visits.');
});

it('pays while booking, or later if the payment sheet is closed, then tips after the visit', async () => {
  const s = await newShop();
  await signIn();
  await addShop(s.slug);
  await pickTime('10:00');
  await type('Name', 'Pat Lee');
  await type('Phone', '403-555-0142');
  mockPhone.sheet = { error: { code: 'Canceled', message: 'closed' } };
  await press(/^Book and pay now/);
  await see(/^Not paid yet/);
  await press('See my visits');
  mockPhone.sheet = { error: { code: 'Failed', message: 'Your card was declined.' } };
  await press('Pay now');
  await see('Your card was declined.');
  mockPhone.sheet = {};
  mockPhone.onSheet = () => paid(s.slug);
  await press('Pay now');
  await see(/^Prepaid \$42\.00/);
  const [visit] = (await call('GET', `/appointments?date=${dayFrom(1)}`)).appointments;
  await call('POST', `/appointments/${visit.id}/status`, { status: 'done' });
  await press('My visits');
  await press('Add a tip for Ana');
  await press('10%');
  await press('Pay $4.20');
  await waitFor(() => expect(screen.queryByText('How was your visit?')).toBeNull());
  await see('Past visits');
  await press('Prices');
  await see(/· prepaid$/);
  await press(/· tip$/);
  await see('Tip');
  await see('GST (123456789RT0001)');

  await press('Book');
  await press('Bow River Barbers');
  await pickTime('14:00');
  await type('Name', 'Pat Lee');
  await type('Phone', '403-555-0142');
  await press(/^Book and pay now/);
  await see('Paid. Add a tip after your visit, if you like.');
  const later = (await call('GET', `/appointments?date=${dayFrom(1)}`)).appointments.find((a: { start: string }) => a.start === '14:00');
  await call('POST', `/appointments/${later.id}/status`, { status: 'done' });
  await press('See my visits');
  await press('No thanks');
  await waitFor(() => expect(screen.queryByText('How was your visit?')).toBeNull());
});

it('pays a bill the shop sent, with a tip', async () => {
  const s = await newShop();
  const email = await signIn();
  const visit = await call('POST', '/appointments', { service_id: s.cut, staff_id: s.ana, date: dayFrom(1), time: '10:00', name: 'Pat', phone: '403-555-0142', email });
  await call('POST', '/sales', { staff_id: s.ana, items: [{ service_id: s.cut, qty: 2 }], method: 'card', appointment_id: visit.id });
  await press('My visits');
  await see('Your bill at Bow River Barbers');
  await press('Add a tip and pay');
  await type('Tip', '5');
  failing = /\/pay$/;
  await press('Pay $89.00');
  await see('no connection');
  failing = undefined;
  mockPhone.onSheet = () => paid(s.slug);
  await press('Pay $89.00');
  await waitFor(() => expect(screen.queryByText('Your bill at Bow River Barbers')).toBeNull());
  await press('Prices');
  await press(/\$89\.00$/);
  await see('Skin fade × 2');
  await press(/· \$89\.00$/);
  await waitFor(() => expect(screen.queryByText('Skin fade × 2')).toBeNull());
});

it('saves details, signs out, and deletes the account', async () => {
  const email = await signIn();
  await press('Account');
  await see(`Signed in as ${email}`);
  await type('Name', 'Pat Lee');
  await type('Phone', 'call me!!');
  await press('Save');
  await see(/invalid|phone/i);
  await type('Phone', '403-555-0142');
  await press('Save');
  await see('Saved');
  await press('Sign out');
  await see(/No password/);
  expect(mockPhone.saved.size).toBe(0);
  await screen.unmount();
  await signIn(email);
  await press('Account');
  failing = /customer\/me$/;
  await press('Delete my account');
  await see('no connection');
  failing = undefined;
  await press('Delete my account');
  await see(/No password/);
});

it('opens a shop from its link or QR code, and My visits from a notification', async () => {
  const s = await newShop();
  mockPhone.project = 'project-1';
  mockPhone.url = `https://ledger.test/book.html?shop=${s.slug}`;
  await render(<App />);
  await type('Email', 'nobody');
  await type('Email', `kim-${unique()}@test.dev`);
  await press('Email me a code');
  await press('Use a different email');
  await screen.unmount();
  mockPhone.url = null;
  await signIn();
  mockPhone.camera = false;
  await press('Book');
  await press("Scan the shop's QR code");
  await see('Allow the camera in Settings to scan.');
  mockPhone.camera = true;
  await press("Scan the shop's QR code");
  await press('Cancel');
  await press("Scan the shop's QR code");
  await fireEvent(await screen.findByLabelText(/^Camera/), 'barcodeScanned', { data: `https://ledger.test/book.html?shop=${s.slug}` });
  await see('Skin fade');
  mockPhone.url = `https://ledger.test/book.html?shop=${s.slug}`;
  await press('Account');
  await see('Skin fade'); // the link opened the shop
  await waitFor(() => mockPhone.onTap());
  await see('No upcoming visits.');
});

it('says so when there is no connection', async () => {
  await newShop();
  await signIn();
  failing = /customer|public/;
  await press('Prices');
  await see('no connection');
  await press('Book');
  await see('no connection');
});

it('pays a deposit to book, and is told what cancelling costs', async () => {
  const s = await newShop();
  await call('PUT', '/settings', { name: 'Bow River Barbers', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, salesTaxRate: '0.05', cancelHours: 72 });
  await call('PUT', `/services/${s.cut}`, { name: 'Skin fade', minutes: 30, price: '40', deposit: '20' });
  await signIn();
  await addShop(s.slug);
  await see(/\$20\.00 deposit/);
  await pickTime('10:00');
  await type('Name', 'Pat Lee');
  await type('Phone', '403-555-0142');
  mockPhone.sheet = { error: { code: 'Canceled', message: 'closed' } };
  await press('Continue to deposit');
  await see('Pay your deposit to book');
  await see("We're holding this time for 30 minutes.");
  mockPhone.sheet = { error: { code: 'Failed', message: 'Your card was declined.' } };
  await press('Pay the $20.00 deposit');
  await see('Your card was declined.');
  await press('See my visits');
  await see('Not booked until you pay the $20.00 deposit.');
  mockPhone.sheet = {};
  mockPhone.onSheet = () => paid(s.slug);
  await press('Pay deposit');
  await see(/deposit paid · it comes off your bill/);
  await press('Cancel');
  await see('No upcoming visits.');
  expect((Alert.alert as jest.Mock).mock.lastCall[1]).toContain('so the shop keeps your $20.00 deposit');
  await press('Prices');
  await press(/deposit, kept by the shop$/);
  await see('$19.05');

  await press('Book');
  await press('Bow River Barbers');
  await pickTime('11:00');
  await type('Name', 'Pat Lee');
  await type('Phone', '403-555-0142');
  await press('Continue to deposit');
  await see('Deposit paid. It comes off your bill.');
});
