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
