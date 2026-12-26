import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { db } from '../src/db.js';
import { findSuggested, freeCode, SHOP_ACCOUNTS, SUGGESTED_ACCOUNTS, T2125_LINES } from '../src/shop/accounts.js';
import { caller, signup } from './helpers.js';

const app = buildApp();
afterAll(async () => {
  await app.close();
  await db.destroy();
});

describe('the suggestions', () => {
  it('each have their own code, clear of the accounts Ledger adds, and a real tax line', () => {
    const codes = [...Object.values(SHOP_ACCOUNTS), ...SUGGESTED_ACCOUNTS].map((a) => a.code);
    expect(new Set(codes).size).toBe(codes.length);
    for (const s of SUGGESTED_ACCOUNTS) {
      expect(s.type === 'expense', s.key).toBe(!!s.tax_line);
      if (s.tax_line) expect(T2125_LINES, s.key).toHaveProperty(s.tax_line);
    }
  });
  it('recognize the same account by another name, but not another kind', () => {
    const s = SUGGESTED_ACCOUNTS.find((x) => x.key === 'advertising')!;
    expect(findSuggested(s, [{ id: '1', code: '9', name: 'Advertising & Marketing', type: 'expense' }])?.id).toBe('1');
    expect(findSuggested(s, [{ id: '1', code: '9', name: 'Advertising', type: 'income' }])).toBeUndefined();
    expect(freeCode('6510', new Set(['6510', '6511']))).toBe('6512');
  });
});

type Row = { key: string; usual: boolean; account_id: string | null };
describe('choosing what the shop pays for', () => {
  it('adds the chosen accounts once, on their tax lines, around the ones the shop has', async () => {
    const { cookie } = await signup(app);
    const call = caller(app, cookie);
    const own = (await call('POST', '/accounts', { code: '6510', name: 'Telephone', type: 'expense' })).body; // also takes the code for utilities
    const list = (await call('GET', '/accounts/suggested')).body as Row[];
    expect(list.find((s) => s.key === 'phone')!.account_id).toBe(own.id);
    expect(list.find((s) => s.key === 'colour')).toBeUndefined(); // hair salons only

    const add = () => call('POST', '/accounts/suggested', { keys: ['utilities', 'phone', 'insurance', 'loan'] });
    const [a, b] = await Promise.all([add(), add()]);
    expect(a.status).toBe(200);
    expect(b.body).toEqual(a.body);
    expect(a.body.phone).toBe(own.id);
    const accounts = (await call('GET', '/accounts')).body as { id: string; code: string; name: string; tax_line: string | null }[];
    const got = (key: string) => accounts.find((x) => x.id === a.body[key])!;
    expect(got('utilities')).toMatchObject({ code: '6511', name: 'Utilities', tax_line: '9220' });
    expect(got('insurance')).toMatchObject({ code: '6530', tax_line: '8690' });
    expect(got('loan')).toMatchObject({ tax_line: null });
    expect(accounts.filter((x) => x.name === 'Insurance')).toHaveLength(1);
    expect((await call('POST', '/accounts/suggested', { keys: ['yacht'] })).status).toBe(400);
  });

  it('is for the owner', async () => {
    const { cookie } = await signup(app);
    const call = caller(app, cookie);
    const ana = (await call('POST', '/staff', { name: 'Ana', pay_type: 'commission', commission_pct: '50', hours: [] })).body.id;
    const email = `ana${Date.now()}@test.dev`;
    await call('POST', `/staff/${ana}/login`, { email, password: 'correct horse' });
    const res = await app.inject({ method: 'POST', url: '/login', payload: { email, password: 'correct horse' }, remoteAddress: '10.8.2.1' });
    const barber = caller(app, String(res.headers['set-cookie']).split(';')[0]);
    expect((await barber('GET', '/accounts/suggested')).status).toBe(403);
    expect((await barber('POST', '/accounts/suggested', { keys: ['insurance'] })).status).toBe(403);
  });
});
