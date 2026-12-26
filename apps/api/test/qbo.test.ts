import { sql } from 'kysely';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { db } from '../src/db.js';
import { sendAllToQuickBooks } from '../src/qbo.js';
import { dayLines, newAccount, type DayTotal } from '../src/shop/quickbooks-entry.js';
import { caller, signup } from './helpers.js';

const app = buildApp();
afterAll(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await app.close();
  await db.destroy();
});

// A stand-in for Intuit: companies with accounts and journal entries, and refresh tokens that work once.
type Je = { TxnDate: string; Line: { Amount: number; Description: string; JournalEntryLineDetail: { PostingType: string; AccountRef: { value: string } } }[] };
type Acct = { Id: string; Name: string; Classification: string; AccountType: string; AccountSubType?: string };
const companies = new Map<string, { accounts: Acct[]; entries: Je[]; seen: Map<string, object> }>();
const company = (realm: string) => companies.get(realm)!;
let refresh = '';
let n = 0;
let down = '';
const classOf: Record<string, string> = { Bank: 'Asset', 'Other Current Asset': 'Asset', 'Other Current Liability': 'Liability', Equity: 'Equity', Income: 'Revenue', Expense: 'Expense', 'Cost of Goods Sold': 'Expense' };
async function intuit(url: string, init: RequestInit = {}) {
  if (url.includes('tokens/bearer')) {
    const p = init.body as URLSearchParams;
    if (p.get('grant_type') === 'refresh_token' && p.get('refresh_token') !== refresh) return Response.json({ error: 'invalid_grant' }, { status: 400 });
    refresh = `refresh-${n++}`;
    return Response.json({ access_token: `access-${n}`, refresh_token: refresh, expires_in: 3600 });
  }
  if (url.includes('tokens/revoke')) return Response.json({});
  const u = new URL(url);
  expect(u.host).toBe('sandbox-quickbooks.api.intuit.com');
  const [, realm, what] = /company\/(\d+)\/(\w+)/.exec(u.pathname)!;
  const c = company(realm);
  if (what === 'query') return Response.json({ QueryResponse: { Account: c.accounts } });
  const key = u.searchParams.get('requestid')!;
  if (c.seen.has(key)) return Response.json(c.seen.get(key)!);
  if (down) return Response.json({ Fault: { Error: [{ Message: 'Bad', Detail: down }] } }, { status: 400 });
  const body = JSON.parse(String(init.body));
  let out: object;
  if (what === 'account') {
    const a = { ...body, Id: String(100 + c.accounts.length), Classification: classOf[body.AccountType] };
    c.accounts.push(a);
    out = { Account: a };
  } else {
    c.entries.push(body);
    out = { JournalEntry: { Id: String(c.entries.length) } };
  }
  c.seen.set(key, out);
  return Response.json(out);
}
beforeEach(() => {
  down = '';
  vi.stubEnv('SECRET_KEY', 'test-secret');
  vi.stubEnv('QBO_CLIENT_ID', 'id');
  vi.stubEnv('QBO_CLIENT_SECRET', 'secret');
  vi.stubGlobal('fetch', vi.fn(intuit));
});

const day = (d: number) => new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);
let realms = 1000;
async function shop() {
  const s = await signup(app);
  const call = caller(app, s.cookie);
  await call('PUT', '/settings', { name: 'QB Co', timezone: 'UTC', salesTaxRate: '0.05', gstNumber: '123456789RT0001' });
  const accts = (await call('GET', '/accounts')).body as { id: string; code: string }[];
  const acct = (code: string) => accts.find((a) => a.code === code)!.id;
  const post = async (date: string, amount: string) => {
    const e = (await call('POST', '/entries', { date, memo: 'Sale', lines: [{ accountId: acct('1010'), amount }, { accountId: acct('4000'), amount: `-${amount}` }] })).body;
    expect((await call('POST', `/entries/${e.id}/post`, {})).status).toBe(200);
  };
  const newCompany = () => {
    const realm = String(realms++);
    companies.set(realm, {
      accounts: [
        { Id: '1', Name: 'Cash drawer', Classification: 'Asset', AccountType: 'Bank' },
        { Id: '2', Name: 'Sales', Classification: 'Revenue', AccountType: 'Income' },
        { Id: '3', Name: 'Accounts Payable', Classification: 'Liability', AccountType: 'Accounts Payable' },
        { Id: '4', Name: 'Service income', Classification: 'Expense', AccountType: 'Expense' }, // the same name, but another kind
      ],
      entries: [],
      seen: new Map(),
    });
    return realm;
  };
  const start = async (from = day(-10)) => new URL((await call('POST', '/quickbooks/connect', { start_date: from })).body.url).searchParams.get('state')!;
  const back = async (state: string, realm: string, cookie = s.cookie) => (await app.inject({ method: 'GET', url: `/quickbooks/callback?code=c&state=${state}&realmId=${realm}`, headers: { cookie } })).headers.location as string;
  return { ...s, call, acct, post, newCompany, start, back };
}

describe('the day in QuickBooks', () => {
  const t = (name: string, amount: string): DayTotal => ({ account_id: name, code: '9', name, type: 'asset', amount });
  it('balances in whole cents and drops accounts that net to nothing', () => {
    expect(dayLines([t('a', '10.0000'), t('b', '-3.3350'), t('c', '-6.6650'), t('d', '0.0000')]).map((l) => [l.name, Number(l.cents)])).toEqual([['a', 1001], ['b', -334], ['c', -667]]);
  });
  it('names new accounts so QuickBooks takes them', () => {
    expect(newAccount({ code: '1000', name: 'Checking', type: 'asset' }, new Set(['checking', 'checking (ledger)']))).toEqual({ Name: 'Checking (Ledger 2)', AccountType: 'Bank' });
    expect(newAccount({ code: '9', name: 'Rent: "main"', type: 'expense' }, new Set())).toEqual({ Name: 'Rent   main', AccountType: 'Expense' });
  });
});

describe('connecting QuickBooks', () => {
  it('sends one summary for each finished day, once, after the owner checks the accounts', async () => {
    const s = await shop();
    await s.post(day(-20), '999'); // before the start date
    await s.post(day(-2), '40');
    await s.post(day(-2), '60');
    await s.post(day(-1), '25.50');
    await s.post(day(0), '7'); // today isn't over
    expect((await s.call('GET', '/quickbooks')).body).toEqual({ on: true, connection: null });

    const realm = s.newCompany();
    expect(await s.back(await s.start(), realm)).toMatch(/#\/reports\?quickbooks=connected$/);
    const saved = await db.selectFrom('qbo_connections').selectAll().where('tenant_id', '=', s.tenantId).executeTakeFirstOrThrow();
    expect(saved.refresh_token).not.toContain('refresh-'); // sealed
    await sendAllToQuickBooks(app.log);
    expect(company(realm).entries).toHaveLength(0); // not until the accounts are checked
    expect((await s.call('POST', '/quickbooks/send', {})).status).toBe(400);

    const list = (await s.call('GET', '/quickbooks/accounts')).body as { id: string; code: string; qbo_id: string | null; options: { name: string }[] }[];
    const of = (code: string) => list.find((a) => a.code === code)!;
    expect(of('1010').qbo_id).toBe('1'); // the same name and kind
    expect(of('4000')).toMatchObject({ qbo_id: null, options: [{ name: 'Sales' }] });
    expect(of('2050').options).toEqual([]); // payables need a vendor, so they aren't offered
    expect((await s.call('POST', '/quickbooks/start', { accounts: { [s.acct('1010')]: '3' } })).status).toBe(400);
    expect((await s.call('POST', '/quickbooks/start', { accounts: { [s.acct('1010')]: '1', [s.acct('4000')]: null } })).body).toEqual({ sent: 2 });

    const { entries, accounts } = company(realm);
    expect(accounts.at(-1)).toMatchObject({ Name: 'Service income (Ledger)', AccountType: 'Income' });
    expect(entries.map((e) => [e.TxnDate, e.Line.map((l) => [l.JournalEntryLineDetail.PostingType, l.Amount, l.JournalEntryLineDetail.AccountRef.value])])).toEqual([
      [day(-2), [['Debit', 100, '1'], ['Credit', 100, accounts.at(-1)!.Id]]],
      [day(-1), [['Debit', 25.5, '1'], ['Credit', 25.5, accounts.at(-1)!.Id]]],
    ]);
    await Promise.all([sendAllToQuickBooks(app.log), sendAllToQuickBooks(app.log)]);
    expect(entries).toHaveLength(2);

    await s.post(day(-2), '5'); // posted late, into a day already sent
    expect((await s.call('POST', '/quickbooks/send', {})).body).toEqual({ sent: 1 });
    expect(entries.at(-1)).toMatchObject({ TxnDate: day(-2), Line: [{ Amount: 5 }, { Amount: 5 }] });

    // Disconnect and connect the same company again: nothing goes twice. A different company starts from the beginning.
    await s.call('POST', '/quickbooks/disconnect', {});
    await s.back(await s.start(), realm);
    expect((await s.call('POST', '/quickbooks/start', { accounts: {} })).body).toEqual({ sent: 0 });
    const other = s.newCompany();
    await s.back(await s.start(), other);
    expect((await s.call('POST', '/quickbooks/start', { accounts: {} })).body).toEqual({ sent: 2 });
  });

  it("doesn't repeat an entry when Ledger missed QuickBooks's answer, and shows what went wrong", async () => {
    const s = await shop();
    await s.post(day(-1), '10');
    const realm = s.newCompany();
    await s.back(await s.start(), realm);
    down = 'The books are closed';
    expect((await s.call('POST', '/quickbooks/start', { accounts: {} })).body.error).toBe('QuickBooks said: The books are closed');
    expect((await s.call('GET', '/quickbooks')).body.connection).toMatchObject({ active: true, error: 'QuickBooks said: The books are closed' });
    down = '';
    expect((await s.call('POST', '/quickbooks/send', {})).body).toEqual({ sent: 1 });
    expect((await s.call('GET', '/quickbooks')).body.connection.error).toBeNull();
    await sql`update qbo_batches set qbo_id = null where tenant_id = ${s.tenantId}`.execute(db); // as if the answer was lost
    await s.call('POST', '/quickbooks/send', {});
    expect(company(realm).entries).toHaveLength(1);
  });

  it('refreshes its sign-in, keeping the newest token, and asks to reconnect when that fails', async () => {
    const s = await shop();
    const realm = s.newCompany();
    await s.back(await s.start(), realm);
    const expire = () => db.updateTable('qbo_connections').set({ access_expires_at: new Date() }).where('tenant_id', '=', s.tenantId).execute();
    await expire();
    expect((await s.call('POST', '/quickbooks/start', { accounts: {} })).status).toBe(200);
    await expire();
    expect((await s.call('POST', '/quickbooks/send', {})).status).toBe(200);
    await s.post(day(-1), '10');
    await expire();
    refresh = 'revoked in QuickBooks';
    expect((await s.call('POST', '/quickbooks/send', {})).body.error).toMatch(/connect again/);
  });

  it('only connects the shop that asked, for its owner', async () => {
    const [a, b] = [await shop(), await shop()];
    const realm = a.newCompany();
    const state = await a.start();
    expect(await b.back(state, realm)).toMatch(/expired$/); // someone else's link
    expect(await a.back(state, realm)).toMatch(/connected$/);
    expect(await a.back(state, realm)).toMatch(/expired$/); // used
    const email = `qb${Date.now()}@test.dev`;
    await a.call('POST', '/users', { email, password: 'correct horse' });
    const res = await app.inject({ method: 'POST', url: '/login', payload: { email, password: 'correct horse' }, remoteAddress: '10.8.1.1' });
    const admin = caller(app, String(res.headers['set-cookie']).split(';')[0]);
    expect((await admin('GET', '/quickbooks/accounts')).status).toBe(200);
    expect((await admin('POST', '/quickbooks/connect', { start_date: day(0) })).status).toBe(403);
    expect((await admin('POST', '/quickbooks/disconnect', {})).status).toBe(403);
    vi.stubEnv('QBO_CLIENT_ID', '');
    expect((await a.call('GET', '/quickbooks')).body).toEqual({ on: false });
  });
});
