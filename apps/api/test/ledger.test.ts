import { sql } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { db } from '../src/db.js';
import { signup } from './helpers.js';

const app = buildApp();
afterAll(async () => {
  await app.close();
  await db.destroy();
});

/** `tenant` is the session cookie of a signed-in owner. */
async function call(tenant: string, method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) {
  const res = await app.inject({ method, url, payload, headers: { cookie: tenant } });
  return { status: res.statusCode, body: res.json() };
}

// A fresh signed-in shop plus a small test chart of accounts; returns its cookie, id and account ids by name.
async function newTenant() {
  const { cookie: tenant, tenantId } = await signup(app);
  const chart = { cash: 'asset', equity: 'equity', revenue: 'income', rent: 'expense' } as const;
  const acct: Record<keyof typeof chart, string> = { cash: '', equity: '', revenue: '', rent: '' };
  let code = 9000;
  for (const [name, type] of Object.entries(chart) as [keyof typeof chart, string][]) {
    const res = await call(tenant, 'POST', '/accounts', { code: String(code++), name, type });
    expect(res.status).toBe(201);
    acct[name] = res.body.id;
  }
  return { tenant, tenantId, acct };
}

async function entry(tenant: string, date: string, lines: [string, string][], post = true) {
  const res = await call(tenant, 'POST', '/entries', {
    date,
    lines: lines.map(([accountId, amount]) => ({ accountId, amount })),
  });
  expect(res.status).toBe(201);
  const posted = post ? await call(tenant, 'POST', `/entries/${res.body.id}/post`) : undefined;
  return { id: res.body.id as string, posted };
}

describe('sign-in', () => {
  it('signs up a shop with its chart of accounts, and signs in and out', async () => {
    const { cookie, email } = await signup(app);
    const codes = (await call(cookie, 'GET', '/accounts')).body.map((a: { code: string }) => a.code);
    expect(codes).toEqual(expect.arrayContaining(['1010', '2200', '4000', '5000']));
    expect((await call(cookie, 'GET', '/me')).body.role).toBe('owner');

    const login = (password: string) => app.inject({ method: 'POST', url: '/login', payload: { email: email.toUpperCase(), password } });
    expect((await login('wrong password')).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/login', payload: { email: 'nobody@test.dev', password: 'x' } })).statusCode).toBe(401);
    const ok = await login('correct horse');
    expect(ok.statusCode).toBe(200);
    const second = String(ok.headers['set-cookie']).split(';')[0];

    await app.inject({ method: 'POST', url: '/logout', headers: { cookie: second } });
    expect((await call(second, 'GET', '/me')).status).toBe(401);
    expect((await call(cookie, 'GET', '/me')).status).toBe(200); // other sessions stay signed in
    expect((await app.inject({ method: 'POST', url: '/signup', payload: { shop: 'x', email, password: 'another one', timezone: 'UTC' } })).statusCode).toBe(409);
  });

  it('refuses plain-text bodies, so a cross-site form cannot post', async () => {
    const { cookie } = await signup(app);
    const res = await app.inject({ method: 'POST', url: '/accounts', headers: { cookie, 'content-type': 'text/plain' }, payload: '{"code":"1","name":"x","type":"asset"}' });
    expect(res.statusCode).toBe(415);
  });

  it('lets the owner change shop settings', async () => {
    const { cookie } = await signup(app);
    const res = await call(cookie, 'PUT', '/settings', { name: 'Fade Co', timezone: 'America/Denver', salesTaxRate: '0.0825', gstNumber: '123456789RT0001' });
    expect(res.body).toMatchObject({ name: 'Fade Co', timezone: 'America/Denver', sales_tax_rate: '0.08250' });
    expect(res.body.shop_type).toBe('barber'); // the default
    const salon = { name: 'Fade Co', timezone: 'America/Denver', salesTaxRate: '0.0825', gstNumber: '123456789RT0001', shopType: 'hair_salon' };
    expect((await call(cookie, 'PUT', '/settings', salon)).body.shop_type).toBe('hair_salon');
    expect((await call(cookie, 'PUT', '/settings', { ...salon, shopType: undefined })).body.shop_type).toBe('hair_salon'); // left out: unchanged
    expect((await call(cookie, 'PUT', '/settings', { ...salon, shopType: 'bakery' })).status).toBe(400);
    expect((await call(cookie, 'PUT', '/settings', { name: 'x', timezone: 'Mars/Base', salesTaxRate: '0' })).status).toBe(400);
  });
});

describe('ledger', () => {
  it('rejects an unbalanced entry and posts a balanced one exactly', async () => {
    const { tenant, acct } = await newTenant();
    const bad = await entry(tenant, '2026-03-01', [[acct.cash, '100'], [acct.revenue, '-90']]);
    expect(bad.posted?.status).toBe(400);
    expect(bad.posted?.body.error).toMatch(/unbalanced by 10/);

    // 0.1 + 0.2 - 0.3 is not 0 in floating point; in numeric it is.
    const good = await entry(tenant, '2026-03-01', [[acct.cash, '0.1'], [acct.cash, '0.2'], [acct.revenue, '-0.3']]);
    expect(good.posted?.status).toBe(200);
    expect(good.posted?.body.status).toBe('posted');

    const single = await entry(tenant, '2026-03-01', [[acct.cash, '5']]);
    expect(single.posted?.body.error).toMatch(/at least two lines/);
  });

  it('never changes a posted entry or its lines', async () => {
    const { tenant, tenantId, acct } = await newTenant();
    const { id } = await entry(tenant, '2026-03-01', [[acct.cash, '50'], [acct.revenue, '-50']]);
    await expect(sql`update journal_entries set memo = 'x' where id = ${id}`.execute(db)).rejects.toThrow(/posted/);
    await expect(sql`delete from journal_entries where id = ${id}`.execute(db)).rejects.toThrow(/posted/);
    await expect(sql`update journal_lines set amount = 1 where entry_id = ${id}`.execute(db)).rejects.toThrow(/posted/);
    await expect(
      sql`insert into journal_lines (tenant_id, entry_id, account_id, amount) values (${tenantId}, ${id}, ${acct.cash}, 1)`.execute(db),
    ).rejects.toThrow(/posted/);
    await expect(sql`delete from audit_log`.execute(db)).rejects.toThrow(/append-only/);
  });

  it('reverses a posted entry so it nets to zero, once', async () => {
    const { tenant, acct } = await newTenant();
    const { id } = await entry(tenant, '2026-03-01', [[acct.cash, '75.5'], [acct.revenue, '-75.5']]);
    const rev = await call(tenant, 'POST', `/entries/${id}/reverse`, { date: '2026-03-02' });
    expect(rev.status).toBe(201);

    const { rows } = await sql<{ net: string }>`
      select sum(amount) as net from journal_lines where entry_id in (${id}, ${rev.body.id}) group by account_id`.execute(db);
    expect(rows.map((r) => r.net)).toEqual(['0.0000', '0.0000']);

    expect((await call(tenant, 'POST', `/entries/${id}/reverse`, { date: '2026-03-02' })).status).toBe(409);
    const draft = await entry(tenant, '2026-03-01', [[acct.cash, '1'], [acct.revenue, '-1']], false);
    expect((await call(tenant, 'POST', `/entries/${draft.id}/reverse`, { date: '2026-03-02' })).status).toBe(400);
    const other = await entry(tenant, '2026-03-01', [[acct.cash, '2'], [acct.revenue, '-2']]);
    expect((await call(tenant, 'POST', `/entries/${other.id}/reverse`)).status).toBe(400); // no date: refused
  });

  it('refuses to post into a locked period', async () => {
    const { tenant, acct } = await newTenant();
    expect((await call(tenant, 'PUT', '/period-lock', { lockedThrough: '2999-01-01' })).status).toBe(400); // would block today's sales
    expect((await call(tenant, 'PUT', '/period-lock', { lockedThrough: '2026-01-31' })).status).toBe(200);
    expect((await call(tenant, 'GET', '/company')).body.locked_through).toBe('2026-01-31');
    const locked = await entry(tenant, '2026-01-31', [[acct.cash, '10'], [acct.revenue, '-10']]);
    expect(locked.posted?.status).toBe(400);
    expect(locked.posted?.body.error).toMatch(/locked through 2026-01-31/);
    const open = await entry(tenant, '2026-02-01', [[acct.cash, '10'], [acct.revenue, '-10']]);
    expect(open.posted?.status).toBe(200);
  });

  it("keeps each tenant's data invisible to the others", async () => {
    const a = await newTenant();
    const b = await newTenant();
    const { id } = await entry(a.tenant, '2026-03-01', [[a.acct.cash, '20'], [a.acct.revenue, '-20']], false);

    const bAccounts = await call(b.tenant, 'GET', '/accounts');
    expect(bAccounts.body.map((r: { id: string }) => r.id)).not.toContain(a.acct.cash);
    expect((await call(b.tenant, 'POST', `/entries/${id}/post`)).status).toBe(404);
    // B can't book a line against A's account.
    const cross = await call(b.tenant, 'POST', '/entries', {
      date: '2026-03-01',
      lines: [{ accountId: a.acct.cash, amount: '1' }, { accountId: b.acct.revenue, amount: '-1' }],
    });
    expect(cross.status).toBe(400);
    expect((await call('sid=forged', 'GET', '/accounts')).status).toBe(401);
    expect((await call('', 'GET', '/accounts')).status).toBe(401);
  });

  it('lists entries newest first with their lines', async () => {
    const { tenant, acct } = await newTenant();
    const older = await entry(tenant, '2026-03-01', [[acct.cash, '12.34'], [acct.revenue, '-12.34']]);
    const newer = await entry(tenant, '2026-03-05', [[acct.rent, '5'], [acct.cash, '-5']], false);
    const res = await call(tenant, 'GET', '/entries');
    expect(res.body.map((e: { id: string; status: string }) => [e.id, e.status])).toEqual([
      [newer.id, 'draft'],
      [older.id, 'posted'],
    ]);
    expect(res.body[1].lines.map((l: { amount: string }) => l.amount)).toEqual(['12.3400', '-12.3400']);
    expect((await call((await newTenant()).tenant, 'GET', '/entries')).body).toEqual([]);

    const described = await call(tenant, 'POST', '/entries', {
      date: '2026-03-06',
      lines: [
        { accountId: acct.rent, amount: '7', description: 'March rent' },
        { accountId: acct.cash, amount: '-7' },
      ],
    });
    expect(described.body.lines.map((l: { description: string | null }) => l.description)).toEqual(['March rent', null]);
  });

  it('searches every entry, not just the newest 100, and marks reversed ones', async () => {
    const { tenant, acct } = await newTenant();
    const old = await call(tenant, 'POST', '/entries', { date: '2026-01-02', memo: 'Chair 100% deposit', lines: [{ accountId: acct.rent, amount: '1250.5', description: 'Oak chair' }, { accountId: acct.cash, amount: '-1250.5' }] });
    await call(tenant, 'POST', `/entries/${old.body.id}/post`);
    const entries = Array.from({ length: 100 }, (_, i) => ({ date: '2026-02-01', memo: `Sale ${i}`, lines: [{ accountId: acct.cash, amount: '3' }, { accountId: acct.revenue, amount: '-3' }] }));
    await call(tenant, 'POST', '/import/entries', { source: 'csv', entries });
    const ids = async (query: string) => (await call(tenant, 'GET', `/entries?${new URLSearchParams(query)}`)).body.map((e: { id: string }) => e.id);
    expect(await ids('')).not.toContain(old.body.id);
    for (const q of ['offset=100', 'q=chair 100%', 'q=OAK', 'q=$1,250.50', `account=${acct.rent}`]) expect(await ids(q)).toEqual([old.body.id]);
    expect(await ids('status=draft')).toEqual([]);
    await call(tenant, 'POST', `/entries/${old.body.id}/reverse`, { date: '2026-01-03' });
    expect((await call(tenant, 'GET', `/entries?account=${acct.rent}`)).body.map((e: { reversed: boolean }) => e.reversed)).toEqual([false, true]);
  });

  it("returns only the caller's company", async () => {
    const { tenant, tenantId } = await newTenant();
    expect((await call(tenant, 'GET', '/company')).body).toMatchObject({ id: tenantId, name: 'test', timezone: 'America/Chicago' });
  });

  it('imports accounts, skipping codes that already exist', async () => {
    const { tenant } = await newTenant(); // already has codes 9000-9003
    const res = await call(tenant, 'POST', '/import/accounts', {
      accounts: [
        { code: '9000', name: 'dup of cash', type: 'asset' },
        { code: '2000', name: 'Credit card', type: 'liability' },
        { code: '2000', name: 'same code twice in one file', type: 'liability' },
      ],
    });
    expect(res.body).toEqual({ created: 1, skipped: 2 });
    const names = (await call(tenant, 'GET', '/accounts')).body.map((a: { name: string }) => a.name);
    expect(names).toContain('Credit card');
    expect(names).not.toContain('dup of cash');
  });

  it('imports entries all-or-nothing and skips known external ids on re-import', async () => {
    const { tenant, acct } = await newTenant();
    const batch = {
      source: 'ofx',
      entries: [
        { date: '2026-04-01', memo: 'Coffee', externalId: 'ofx:1:A', lines: [{ accountId: acct.rent, amount: '4.5' }, { accountId: acct.cash, amount: '-4.5' }] },
        { date: '2026-04-02', memo: 'Deposit', externalId: 'ofx:1:B', lines: [{ accountId: acct.cash, amount: '100' }, { accountId: acct.revenue, amount: '-100' }] },
        { date: '2026-04-02', memo: 'Same id twice', externalId: 'ofx:1:B', lines: [{ accountId: acct.cash, amount: '100' }, { accountId: acct.revenue, amount: '-100' }] },
      ],
    };
    expect((await call(tenant, 'POST', '/import/entries', batch)).body).toEqual({ created: 2, skipped: 1 });
    expect((await call(tenant, 'POST', '/import/entries', batch)).body).toEqual({ created: 0, skipped: 3 });
    const entries = (await call(tenant, 'GET', '/entries')).body;
    expect(entries.map((e: { status: string; source: string }) => [e.status, e.source])).toEqual([['posted', 'ofx'], ['posted', 'ofx']]);

    // One unbalanced entry rolls back the whole batch and names the row.
    const bad = await call(tenant, 'POST', '/import/entries', {
      source: 'csv',
      entries: [
        { date: '2026-04-03', lines: [{ accountId: acct.cash, amount: '5' }, { accountId: acct.revenue, amount: '-5' }] },
        { date: '2026-04-04', memo: 'Broken', lines: [{ accountId: acct.cash, amount: '5' }, { accountId: acct.revenue, amount: '-4' }] },
      ],
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/^Entry 2 \(2026-04-04, Broken\): .*unbalanced/);
    expect((await call(tenant, 'GET', '/entries')).body).toHaveLength(2);
  });

  it('rejects imports into a locked period or against another company', async () => {
    const a = await newTenant();
    const b = await newTenant();
    await call(a.tenant, 'PUT', '/period-lock', { lockedThrough: '2026-01-31' });
    const line = (t: typeof a, amt: string) => [{ accountId: t.acct.cash, amount: amt }, { accountId: t.acct.revenue, amount: `-${amt}` }];
    const locked = await call(a.tenant, 'POST', '/import/entries', { source: 'csv', entries: [{ date: '2026-01-15', lines: line(a, '1') }] });
    expect(locked.status).toBe(400);
    expect(locked.body.error).toMatch(/locked through/);
    const cross = await call(b.tenant, 'POST', '/import/entries', { source: 'csv', entries: [{ date: '2026-03-01', lines: line(a, '1') }] });
    expect(cross.status).toBe(400);
    expect((await call(b.tenant, 'GET', '/entries')).body).toEqual([]);
  });

  it('totals income and expenses by month, posted entries only', async () => {
    const { tenant, acct } = await newTenant();
    await entry(tenant, '2026-01-31', [[acct.cash, '100'], [acct.revenue, '-100']]);
    await entry(tenant, '2026-02-01', [[acct.rent, '40'], [acct.cash, '-40']]);
    await entry(tenant, '2026-02-15', [[acct.cash, '25.5'], [acct.revenue, '-25.5']]);
    await entry(tenant, '2026-02-20', [[acct.rent, '999'], [acct.cash, '-999']], false); // draft: excluded
    await entry(tenant, '2025-12-31', [[acct.cash, '7'], [acct.revenue, '-7']]); // other year: excluded
    const res = await call(tenant, 'GET', '/reports/monthly?year=2026');
    expect(res.body).toEqual([
      { month: 1, income: '100.0000', expenses: '0.0000' },
      { month: 2, income: '25.5000', expenses: '40.0000' },
    ]);
    expect((await call(tenant, 'GET', '/reports/monthly?year=abc')).status).toBe(400);
  });

  it('produces the expected P&L, balance sheet and trial balance', async () => {
    const { tenant, acct } = await newTenant();
    await entry(tenant, '2026-01-05', [[acct.cash, '1000'], [acct.equity, '-1000']]); // owner invests
    await entry(tenant, '2026-02-10', [[acct.cash, '500'], [acct.revenue, '-500']]); // sale
    await entry(tenant, '2026-02-15', [[acct.rent, '200'], [acct.cash, '-200']]); // rent
    await entry(tenant, '2026-02-20', [[acct.cash, '999'], [acct.revenue, '-999']], false); // draft: excluded

    const pnl = await call(tenant, 'GET', '/reports/pnl?from=2026-01-01&to=2026-02-28');
    expect(pnl.body.rows.map((r: { name: string; amount: string }) => [r.name, r.amount])).toEqual([
      ['revenue', '500.0000'],
      ['rent', '200.0000'],
    ]);
    expect(pnl.body.netIncome).toBe('300.0000');
    expect((await call(tenant, 'GET', '/reports/pnl?from=2026-02-11&to=2026-02-28')).body.netIncome).toBe('-200.0000');

    const bs = await call(tenant, 'GET', '/reports/balance-sheet?asOf=2026-02-28');
    expect(bs.body.rows.map((r: { name: string; amount: string }) => [r.name, r.amount])).toEqual([
      ['cash', '1300.0000'],
      ['equity', '1000.0000'],
      ['Retained earnings', '300.0000'],
    ]);
    expect(bs.body.assets).toBe('1300.0000');
    expect(bs.body.liabilitiesAndEquity).toBe('1300.0000');
    expect((await call(tenant, 'GET', '/reports/balance-sheet?asOf=2026-01-31')).body.assets).toBe('1000.0000');

    const tb = await call(tenant, 'GET', '/reports/trial-balance');
    const cash = tb.body.find((r: { name: string }) => r.name === 'cash');
    expect([cash.debit, cash.credit]).toEqual(['1500.0000', '200.0000']);
    const sum = (k: 'debit' | 'credit') => tb.body.reduce((s: number, r: Record<string, string>) => s + Number(r[k]), 0);
    expect(sum('debit')).toBe(sum('credit'));
  });
});
