import { expect, it, vi } from 'vitest';
import { customerApi, slugFrom, tipFor } from './index';

it('reads the shop from a booking link, its QR code, or a bare slug', () => {
  expect(slugFrom('https://ledger.example/book.html?shop=bow-river-barbers')).toBe('bow-river-barbers');
  expect(slugFrom('exp://127.0.0.1:8082/--/book.html?shop=bow-river-barbers&x=1')).toBe('bow-river-barbers');
  expect(slugFrom('https://ledger.example/book.html#bow-river-barbers')).toBe('bow-river-barbers'); // older links
  expect(slugFrom('  Bow-River-Barbers ')).toBe('bow-river-barbers');
  expect(slugFrom('https://ledger.example/book.html')).toBeUndefined();
  expect(slugFrom('not a link')).toBeUndefined();
});

it('works out tips on the price before GST, to the cent', () => {
  expect(tipFor('40.0000', 20)).toBe('8.00');
  expect(tipFor('33.3300', 15)).toBe('5.00');
  expect(tipFor('40', 0)).toBe('0.00');
});

it('sends the app token and turns API errors into messages', async () => {
  const fetch = vi.fn(async () => Response.json({ error: 'please sign in' }, { status: 401 }));
  vi.stubGlobal('fetch', fetch);
  const api = customerApi('http://api.test', async () => 'tok');
  await expect(api.visits()).rejects.toMatchObject({ message: 'please sign in', status: 401 });
  expect(fetch).toHaveBeenCalledWith('http://api.test/customer/appointments', { method: 'GET', headers: { authorization: 'Bearer tok' }, body: undefined });
  vi.unstubAllGlobals();
});

it('calls the right address for everything a customer can do', async () => {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => (calls.push(`${init.method} ${url}${init.body ? ` ${init.body}` : ''}`), Response.json({})));
  const api = customerApi('', async () => null);
  const slot = { date: '2026-12-01', time: '10:00', staff_id: 's1' };
  await api.sendCode('a@b.ca');
  await api.verify('a@b.ca', '123456');
  await api.logout();
  await api.me();
  await api.updateMe({ name: 'Pat', phone: '1' });
  await api.deleteMe();
  await api.shops();
  await api.addShop('bow');
  await api.shop('bow');
  await api.slots('bow', 'v1', '2026-12-01');
  await api.slots('bow', 'v1', '2026-12-01', 's1');
  await api.book('bow', { ...slot, service_id: 'v1', name: 'Pat', phone: '1' });
  await api.cancel('7');
  await api.prepay('7');
  await api.tip('7', '5');
  await api.move('7', slot);
  await api.sales();
  await api.receipt('9');
  await api.pay('9', '5');
  await api.pushToken('t', 'ios');
  vi.unstubAllGlobals();
  expect(calls).toEqual([
    'POST /customer/code {"email":"a@b.ca"}',
    'POST /customer/verify {"email":"a@b.ca","code":"123456"}',
    'POST /customer/logout {}',
    'GET /customer/me',
    'PUT /customer/me {"name":"Pat","phone":"1"}',
    'DELETE /customer/me',
    'GET /customer/shops',
    'POST /customer/shops {"slug":"bow"}',
    'GET /public/bow',
    'GET /public/bow/slots?service=v1&date=2026-12-01',
    'GET /public/bow/slots?service=v1&date=2026-12-01&staff=s1',
    'POST /public/bow/appointments {"date":"2026-12-01","time":"10:00","staff_id":"s1","service_id":"v1","name":"Pat","phone":"1"}',
    'POST /customer/appointments/7/cancel {}',
    'POST /customer/appointments/7/prepay {}',
    'POST /customer/appointments/7/tip {"tip":"5"}',
    'POST /customer/appointments/7/move {"date":"2026-12-01","time":"10:00","staff_id":"s1"}',
    'GET /customer/sales',
    'GET /customer/sales/9',
    'POST /customer/sales/9/pay {"tip":"5"}',
    'POST /customer/push-token {"token":"t","platform":"ios"}',
  ]);
});
