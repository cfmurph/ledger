import { afterAll, describe, expect, it, vi } from 'vitest';
import { totp } from '../src/totp.js';
import { buildApp } from '../src/app.js';
import { db } from '../src/db.js';
import { caller, signup } from './helpers.js';

const app = buildApp();
afterAll(async () => {
  await app.close();
  await db.destroy();
});

let ips = 0;
async function login(email: string, password: string) {
  const res = await app.inject({ method: 'POST', url: '/login', payload: { email, password }, remoteAddress: `10.2.0.${++ips}` });
  return { status: res.statusCode, body: res.json(), call: caller(app, String(res.headers['set-cookie']).split(';')[0]) };
}

async function shop() {
  const s = await signup(app);
  const owner = caller(app, s.cookie);
  const ana = (await owner('POST', '/staff', { name: 'Ana', pay_type: 'commission', commission_pct: '45' })).body.id;
  const bo = (await owner('POST', '/staff', { name: 'Bo', pay_type: 'booth_rent', rent_amount: '900' })).body.id;
  const anaEmail = `ana${Date.now()}${ips}@test.dev`;
  await owner('POST', `/staff/${ana}/login`, { email: anaEmail, password: 'ana-pass-1' });
  return { ...s, owner, ana, bo, anaEmail };
}

describe('security', () => {
  it('slows down password guessing: the 11th try in a minute from one address is refused', async () => {
    const tries = [];
    for (let i = 0; i < 11; i++) tries.push((await app.inject({ method: 'POST', url: '/login', payload: { email: 'nobody@test.dev', password: 'guess' }, remoteAddress: '10.9.9.9' })).statusCode);
    expect(tries.slice(0, 10).every((t) => t === 401)).toBe(true);
    expect(tries[10]).toBe(429);
  });

  it('lets an admin run the shop like the owner, but not change or remove the owner', async () => {
    const s = await shop();
    const email = `admin${Date.now()}@test.dev`;
    expect((await s.owner('POST', '/users', { email, password: 'admin-pass-1' })).body).toMatchObject({ role: 'admin', staff_id: null });
    const admin = await login(email, 'admin-pass-1');
    expect(admin.status).toBe(200);
    expect((await admin.call('GET', '/reports/tax-pack?year=2026')).status).toBe(200); // owner-only before
    const users = (await admin.call('GET', '/users')).body as { id: string; role: string; email: string }[];
    const owner = users.find((u) => u.role === 'owner')!;
    const me = users.find((u) => u.email === email)!;
    expect((await admin.call('PUT', `/users/${owner.id}`, { role: 'admin' })).status).toBe(400);
    expect((await admin.call('DELETE', `/users/${owner.id}`)).status).toBe(400);
    expect((await admin.call('DELETE', `/users/${me.id}`)).status).toBe(400);
    expect((await admin.call('PUT', `/users/${me.id}`, { role: 'barber' })).status).toBe(400); // not linked to a barber

    // Promote Ana to admin and back; then remove her sign-in, which signs her out.
    const ana = users.find((u) => u.email === s.anaEmail)!;
    expect((await admin.call('PUT', `/users/${ana.id}`, { role: 'admin' })).body.role).toBe('admin');
    expect((await admin.call('PUT', `/users/${ana.id}`, { role: 'barber' })).body.role).toBe('barber');
    const anaSession = await login(s.anaEmail, 'ana-pass-1');
    expect((await admin.call('DELETE', `/users/${ana.id}`)).status).toBe(200);
    expect((await anaSession.call('GET', '/me')).status).toBe(401);
  });

  it("keeps a barber to their own data, and to other shops' users not at all", async () => {
    const s = await shop();
    const ana = await login(s.anaEmail, 'ana-pass-1');
    const staff = (await ana.call('GET', '/staff')).body as Record<string, unknown>[];
    expect(staff.find((x) => x.name === 'Ana')).toMatchObject({ commission_pct: '45.00' }); // her own pay
    expect(staff.find((x) => x.name === 'Bo')).not.toHaveProperty('rent_amount'); // not a colleague's
    for (const [method, url] of [['GET', '/users'], ['POST', '/users'], ['GET', '/reports/tax-pack?year=2026'], ['GET', '/payroll/remittance']] as const)
      expect((await ana.call(method, url, method === 'POST' ? { email: 'x@test.dev', password: 'whatever-1' } : undefined)).status).toBe(403);

    // Bo's open card sale can't be charged from Ana's sign-in.
    const cut = (await s.owner('POST', '/services', { name: 'Cut', minutes: 30, price: '40' })).body.id;
    const sale = (await s.owner('POST', '/sales', { staff_id: s.bo, items: [{ service_id: cut }], method: 'card' })).body;
    expect((await ana.call('POST', `/sales/${sale.id}/charge`)).status).toBe(404);

    // Another shop's admin can't see or touch this shop's logins.
    const other = caller(app, (await signup(app)).cookie);
    expect(((await other('GET', '/users')).body as unknown[]).length).toBe(1);
    const anaUser = ((await s.owner('GET', '/users')).body as { id: string; email: string }[]).find((u) => u.email === s.anaEmail)!;
    expect((await other('DELETE', `/users/${anaUser.id}`)).status).toBe(404);
  });

  it('signs out a barber who is made inactive, and refuses their sign-in', async () => {
    const s = await shop();
    const ana = await login(s.anaEmail, 'ana-pass-1');
    expect((await ana.call('GET', '/me')).status).toBe(200);
    await s.owner('PUT', `/staff/${s.ana}`, { name: 'Ana', pay_type: 'commission', commission_pct: '45', active: false });
    expect((await ana.call('GET', '/me')).status).toBe(401);
    expect((await login(s.anaEmail, 'ana-pass-1')).body.error).toBe('this sign-in has been turned off; ask the shop owner');
  });

  it("doesn't show the database's own error text", async () => {
    const owner = caller(app, (await signup(app)).cookie);
    await owner('POST', '/accounts', { code: '9100', name: 'Dup', type: 'expense' });
    expect((await owner('POST', '/accounts', { code: '9100', name: 'Dup', type: 'expense' })).body).toEqual({ error: 'that already exists' });
  });

  it('resets a forgotten password by an emailed one-time link, and signs out old sessions', async () => {
    const s = await shop();
    const sent: { to: string; text: string }[] = [];
    vi.stubEnv('RESEND_API_KEY', 'test-key');
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => (sent.push(JSON.parse(String(init.body))), Response.json({ id: 'email-1' }))));
    try {
      const forgot = (email: string) => app.inject({ method: 'POST', url: '/password/forgot', payload: { email }, remoteAddress: `10.3.0.${++ips}` });
      expect((await forgot('nobody-here@test.dev')).json()).toEqual({ ok: true }); // same answer: no hint whether the email exists
      expect((await forgot(s.email)).json()).toEqual({ ok: true });
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(sent[0].to).toBe(s.email);
      const token = /#\/reset\/([\w-]+)/.exec(sent[0].text)![1];

      const reset = (password: string) => app.inject({ method: 'POST', url: '/password/reset', payload: { token, password }, remoteAddress: `10.3.0.${++ips}` });
      expect((await reset('new-password-1')).statusCode).toBe(200);
      expect((await reset('another-password-1')).json().error).toBe('this link has expired or was already used; ask for a new one');
      expect((await s.owner('GET', '/me')).status).toBe(401); // the old session is gone
      expect((await login(s.email, 'correct horse')).status).toBe(401);
      expect((await login(s.email, 'new-password-1')).status).toBe(200);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it('asks for an authenticator code after the password, once two-step sign-in is on', async () => {
    const s = await shop();
    const anaLogin = await login(s.anaEmail, 'ana-pass-1');
    const ana = anaLogin.call;
    const { secret, uri } = (await ana('POST', '/2fa/setup')).body;
    expect(uri).toContain(`secret=${secret}`);
    const step = Math.floor(Date.now() / 30_000);
    expect((await ana('POST', '/2fa/enable', { code: '000000' === totp(secret, step) ? '111111' : '000000' })).status).toBe(400);
    const enabled = (await ana('POST', '/2fa/enable', { code: totp(secret, step) })).body;
    expect(enabled.enabled).toBe(true);
    expect(enabled.backupCodes).toHaveLength(10);
    const stored = await db.selectFrom('users').select(['totp_secret', 'backup_codes']).where('email', '=', s.anaEmail).executeTakeFirstOrThrow();
    expect(stored.totp_secret).not.toContain(secret); // encrypted at rest
    expect(stored.backup_codes).not.toContain(enabled.backupCodes[0]); // hashed

    expect((await login(s.anaEmail, 'ana-pass-1')).body).toEqual({ error: 'enter the 6-digit code from your authenticator app, or a backup code', twoStep: true });
    const withCode = (code: string) => app.inject({ method: 'POST', url: '/login', payload: { email: s.anaEmail, password: 'ana-pass-1', code }, remoteAddress: `10.4.0.${++ips}` });
    expect((await withCode(totp(secret, step))).statusCode).toBe(401); // already used to turn it on: no replays
    expect((await withCode(totp(secret, step + 1))).statusCode).toBe(200);
    expect((await withCode(totp(secret, step + 1))).statusCode).toBe(401);
    // Lost phone, with a backup code: works once, in any case and spacing.
    expect((await withCode(enabled.backupCodes[0].toUpperCase().replace('-', ' '))).statusCode).toBe(200);
    expect((await withCode(enabled.backupCodes[0])).statusCode).toBe(401);
    expect((await ana('GET', '/2fa')).body).toEqual({ enabled: true, backupCodesLeft: 9 });
    const fresh = (await ana('POST', '/2fa/backup-codes', { code: enabled.backupCodes[1] })).body.backupCodes;
    expect((await withCode(enabled.backupCodes[2])).statusCode).toBe(401); // old set replaced
    expect((await withCode(fresh[0])).statusCode).toBe(200);

    // Lost phone: an admin or the owner turns it off; nobody but the owner can turn off the owner's.
    const users = (await s.owner('GET', '/users')).body as { id: string; email: string; role: string; two_step: boolean }[];
    const anaUser = users.find((u) => u.email === s.anaEmail)!;
    expect(anaUser.two_step).toBe(true);
    expect((await s.owner('DELETE', `/users/${anaUser.id}/2fa`)).status).toBe(200);
    expect((await login(s.anaEmail, 'ana-pass-1')).status).toBe(200);
    expect((await s.owner('DELETE', `/users/${users.find((u) => u.role === 'owner')!.id}/2fa`)).status).toBe(400);

    // Turning it off yourself takes a working code.
    const again = (await login(s.anaEmail, 'ana-pass-1')).call;
    const s2 = (await again('POST', '/2fa/setup')).body.secret;
    const now = Math.floor(Date.now() / 30_000);
    await again('POST', '/2fa/enable', { code: totp(s2, now) });
    expect((await again('POST', '/2fa/disable', { code: totp(s2, now) })).status).toBe(400); // already used
    expect((await again('POST', '/2fa/disable', { code: totp(s2, now + 1) })).body).toEqual({ enabled: false });
    expect((await again('GET', '/2fa')).body).toEqual({ enabled: false, backupCodesLeft: 0 });
  });

  it('changes the password with the current one, signing out other sessions but not this one', async () => {
    const s = await shop();
    const other = await login(s.email, 'correct horse');
    const change = (current: string, password: string) => s.owner('POST', '/password/change', { current, password });
    expect((await change('wrong', 'new-password-2')).body.error).toBe('your current password is wrong');
    expect((await change('correct horse', 'new-password-2')).status).toBe(200);
    expect((await s.owner('GET', '/me')).status).toBe(200);
    expect((await other.call('GET', '/me')).status).toBe(401);
    expect((await login(s.email, 'new-password-2')).status).toBe(200);
  });
});
