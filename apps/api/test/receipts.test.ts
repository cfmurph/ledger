import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { db } from '../src/db.js';
import { fileType, SupplierGst } from '../src/receipts.js';
import { caller, signup } from './helpers.js';

const app = buildApp();
afterAll(async () => {
  await app.close();
  await db.destroy();
});

const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('not much of a photo')]);
const file = (b: Buffer, name = 'till slip.jpg') => ({ name, data: b.toString('base64') });

describe('receipt files', () => {
  it('knows a file by its contents, not its name', () => {
    expect([jpeg, Buffer.from('%PDF-1.7'), Buffer.from('RIFF0000WEBPVP8 ')].map(fileType)).toEqual(['image/jpeg', 'application/pdf', 'image/webp']);
    expect([Buffer.from('<svg onload=alert(1)>'), Buffer.from('<html>'), Buffer.alloc(0)].map(fileType)).toEqual([null, null, null]);
  });

  it("tidies a supplier's GST number", () => {
    expect(SupplierGst.parse(' 12345 6789 rt0001 ')).toBe('123456789RT0001');
    expect(SupplierGst.parse('123456789')).toBe('123456789');
    expect(SupplierGst.safeParse('12345').success).toBe(false);
  });
});

describe('receipts', () => {
  it('lists what each purchase is missing, keeps its receipt, and says so in the tax pack', async () => {
    const s = await signup(app);
    const call = caller(app, s.cookie);
    const supplies = (await call('GET', '/accounts')).body.find((a: { code: string }) => a.code === '6700').id;
    const today = (await call('GET', '/close')).body.date as string;
    const year = today.slice(0, 4);
    const expense = async (more: object) => (await call('POST', '/expenses', { key: crypto.randomUUID(), account_id: supplies, paid_from: 'cash', date: `${year}-01-05`, ...more })).body;
    const big = await expense({ amount: '100', gst: '5', supplier: 'Barber Depot', memo: 'Clippers' });
    await expense({ amount: '20', gst: '1' });
    await expense({ amount: '300' }); // no GST to claim back
    const bill = (await call('POST', '/bills', { key: crypto.randomUUID(), vendor: 'Landlord', account_id: supplies, amount: '1000', gst: '50', bill_date: today, due_date: today, supplier_gst: '987654321 RT0001' })).body;
    const oops = (await call('POST', '/bills', { key: crypto.randomUUID(), vendor: 'Oops', account_id: supplies, amount: '10', bill_date: today, due_date: today })).body;
    await call('POST', `/bills/${oops.id}/void`);

    const list = async () => (await call('GET', `/purchases?year=${year}`)).body.map((p: Record<string, unknown>) => [p.memo, p.total, p.needs_receipt, p.needs_gst_number]);
    expect(await list()).toEqual([
      ['Bill: Landlord', '1050.0000', true, false],
      ['Shop supplies', '300.0000', true, false],
      ['Shop supplies', '21.0000', true, false],
      ['Barber Depot · Clippers', '105.0000', true, true],
    ]);
    const checks = async () => (await call('GET', `/reports/tax-pack?year=${year}`)).body.checks.filter((c: string) => c.includes('Books → Receipts'));
    expect((await checks()).map((c: string) => /: (\d+) \(/.exec(c)![1])).toEqual(['3', '1']);

    const added = await call('POST', `/entries/${big.id}/receipts`, file(jpeg));
    expect(added).toMatchObject({ status: 201, body: { type: 'image/jpeg', size: jpeg.length } });
    expect((await call('PUT', `/entries/${big.id}/supplier-gst`, { supplier_gst: '123456789rt0001' })).body).toEqual({ supplier_gst: '123456789RT0001' });
    expect((await list())[3]).toEqual(['Barber Depot · Clippers', '105.0000', false, false]);
    expect((await call('GET', `/entries/${big.id}/receipts`)).body).toMatchObject([{ id: added.body.id, name: 'till slip.jpg' }]);

    const got = await app.inject({ url: `/receipts/${added.body.id}/file`, headers: { cookie: s.cookie } });
    expect(got.rawPayload.equals(jpeg)).toBe(true);
    expect(got.headers).toMatchObject({ 'content-type': 'image/jpeg', 'x-content-type-options': 'nosniff', 'content-disposition': "inline; filename*=UTF-8''till%20slip.jpg" });
    const { rows } = await db.selectFrom('audit_log').select('data').where('tenant_id', '=', s.tenantId).where('entity', 'like', 'receipt%').execute().then((rows) => ({ rows }));
    expect(rows).toHaveLength(1); // the file itself never reaches the audit log

    // Locked books keep their receipts; open ones let a bad photo go, file and all.
    const wrong = (await call('POST', `/entries/${bill.entry_id}/receipts`, file(Buffer.from('%PDF-1.7 bill'), 'bill.pdf'))).body;
    await call('PUT', '/period-lock', { lockedThrough: `${year}-01-05` });
    expect((await call('DELETE', `/receipts/${added.body.id}`)).status).toBe(400);
    if (today > `${year}-01-05`) expect((await call('DELETE', `/receipts/${wrong.id}`)).status).toBe(200);
  });

  it("turns away other files, and other shops' purchases", async () => {
    const s = await signup(app);
    const call = caller(app, s.cookie);
    const supplies = (await call('GET', '/accounts')).body.find((a: { code: string }) => a.code === '6700').id;
    const e = (await call('POST', '/expenses', { key: crypto.randomUUID(), account_id: supplies, amount: '10', paid_from: 'cash' })).body;
    expect((await call('POST', `/entries/${e.id}/receipts`, file(Buffer.from('<html>'), 'receipt.jpg'))).body.error).toContain('photo');
    expect((await call('POST', `/entries/${e.id}/receipts`, file(Buffer.concat([jpeg, Buffer.alloc(5 * 1024 * 1024)])))).body.error).toBe('that file is over 5 MB');
    const r = (await call('POST', `/entries/${e.id}/receipts`, file(jpeg))).body;

    const other = caller(app, (await signup(app)).cookie);
    expect((await other('POST', `/entries/${e.id}/receipts`, file(jpeg))).status).toBe(404);
    expect((await other('GET', `/entries/${e.id}/receipts`)).body).toEqual([]);
    expect((await other('GET', `/receipts/${r.id}/file`)).status).toBe(404);
    expect((await other('DELETE', `/receipts/${r.id}`)).status).toBe(404);
    expect((await other('PUT', `/entries/${e.id}/supplier-gst`, { supplier_gst: '123456789' })).status).toBe(404);

    // A barber's sign-in never sees the books' receipts.
    const ana = (await call('POST', '/staff', { name: 'Ana', pay_type: 'commission', commission_pct: '50' })).body.id;
    const email = `ana-${crypto.randomUUID()}@test.dev`;
    await call('POST', `/staff/${ana}/login`, { email, password: 'correct horse' });
    const login = await app.inject({ method: 'POST', url: '/login', payload: { email, password: 'correct horse' } });
    const barber = caller(app, String(login.headers['set-cookie']).split(';')[0]);
    expect((await barber('GET', `/receipts/${r.id}/file`)).status).toBe(403);
  });
});
