import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { db, withTenant } from './db.js';
import type { DB } from './db-types.js';
import { sendEmail } from './email.js';
import { SHOP_ACCOUNTS } from './shop/accounts.js';
import QRCode from 'qrcode';
import { hashBackupCode, newBackupCodes, newSecret, seal, unseal, verifyTotp } from './totp.js';

export type Role = 'owner' | 'admin' | 'barber';
export type Session = { userId: string; tenantId: string; role: Role; staffId: string | null };

declare module 'fastify' {
  interface FastifyRequest {
    session?: Session;
  }
}

const scryptAsync = promisify(scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const DAYS = 30;

/** True for any IANA zone name, aliases included (Intl.supportedValuesOf lists canonical names only, e.g. not Asia/Kolkata). */
export function validZone(tz: string) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const httpError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

export async function hashPassword(pw: string) {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await scryptAsync(pw, salt, 32)).toString('hex')}`;
}

async function checkPassword(pw: string, stored: string) {
  const [salt, hash] = stored.split(':');
  return timingSafeEqual(await scryptAsync(pw, Buffer.from(salt, 'hex'), 32), Buffer.from(hash, 'hex'));
}
// Compared against for unknown emails, so a wrong email takes as long as a wrong password.
const dummyHash = hashPassword('not a real password');

async function startSession(reply: FastifyReply, userId: string) {
  const token = randomBytes(32).toString('base64url');
  await db
    .insertInto('sessions')
    .values({ token_hash: sha256(token), user_id: userId, expires_at: sql`now() + make_interval(days => ${DAYS})` })
    .execute();
  const secure = process.env.NODE_ENV === 'development' ? '' : '; Secure'; // https-only everywhere but local dev
  reply.header('set-cookie', `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${DAYS * 86400}${secure}`);
}

const cookieOf = (req: FastifyRequest, name: string) => new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(req.headers.cookie ?? '')?.[1];
const tokenOf = (req: FastifyRequest) => cookieOf(req, 'sid');

// Customers have their own sessions: the phone app sends a Bearer token, the booking page has a `cid` cookie scripts can't read.
const CUSTOMER_DAYS = 90;
const customerToken = (req: FastifyRequest) => /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? cookieOf(req, 'cid');
/** Sets the booking page's session cookie, or clears it (no token). */
export function customerCookie(reply: FastifyReply, token = '') {
  const secure = process.env.NODE_ENV === 'development' ? '' : '; Secure';
  reply.header('set-cookie', `cid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${token ? CUSTOMER_DAYS * 86400 : 0}${secure}`);
}

/** Starts a customer session: the app keeps the token in the phone's secure storage, the web page in its cookie. */
export async function startCustomerSession(customerId: string) {
  const token = randomBytes(32).toString('base64url');
  await db
    .insertInto('customer_sessions')
    .values({ token_hash: sha256(token), customer_id: customerId, expires_at: sql`now() + make_interval(days => ${CUSTOMER_DAYS})` })
    .execute();
  return token;
}

export async function endCustomerSession(req: FastifyRequest) {
  const token = customerToken(req);
  if (token) await db.deleteFrom('customer_sessions').where('token_hash', '=', sha256(token)).execute();
}

export const customerSessionHash = (req: FastifyRequest) => {
  const token = customerToken(req);
  return token && sha256(token);
};

/** The signed-in customer's id, if any. */
export async function customerOf(req: FastifyRequest) {
  const token = customerToken(req);
  if (!token) return;
  const row = await db
    .selectFrom('customer_sessions')
    .select('customer_id')
    .where('token_hash', '=', sha256(token))
    .where('expires_at', '>', sql<Date>`now()`)
    .executeTakeFirst();
  return row?.customer_id;
}

export async function sessionOf(req: FastifyRequest): Promise<Session | undefined> {
  const token = tokenOf(req);
  if (!token) return;
  const row = await db
    .selectFrom('sessions')
    .innerJoin('users', 'users.id', 'sessions.user_id')
    .leftJoin('staff', 'staff.id', 'users.staff_id')
    .select(['users.id as userId', 'users.tenant_id as tenantId', 'users.role', 'users.staff_id as staffId'])
    .where('sessions.token_hash', '=', sha256(token))
    .where((eb) => eb.or([eb('users.staff_id', 'is', null), eb('staff.active', '=', true)])) // a deactivated barber is signed out
    .where('sessions.expires_at', '>', sql<Date>`now()`)
    .executeTakeFirst();
  return row && { ...row, role: row.role as Role };
}

const twoStepOff = { totp_secret: null, totp_pending: null, totp_last_step: null, backup_codes: [] };

/** Checks an authenticator code (each one works once) or uses up a backup code. False if neither matches. */
async function secondStep(userId: string, code: string) {
  const u = await db.selectFrom('users').select('totp_secret').where('id', '=', userId).executeTakeFirstOrThrow();
  if (!u.totp_secret) return false;
  const step = verifyTotp(unseal(u.totp_secret), code);
  // Both updates are conditional, so two requests racing with the same code can't both get in.
  const r = await (step !== null
    ? db
        .updateTable('users')
        .set({ totp_last_step: String(step) })
        .where('id', '=', userId)
        .where((eb) => eb.or([eb('totp_last_step', 'is', null), eb('totp_last_step', '<', String(step))]))
    : db
        .updateTable('users')
        .set({ backup_codes: sql`array_remove(backup_codes, ${hashBackupCode(code)})` })
        .where('id', '=', userId)
        .where(sql<boolean>`${hashBackupCode(code)} = any(backup_codes)`)
  ).executeTakeFirst();
  return r.numUpdatedRows > 0n;
}

function signedIn(req: FastifyRequest) {
  if (!req.session) throw httpError(401, 'please sign in');
  return req.session;
}

/** The signed-in session, if it may manage the shop (the owner or an admin). */
function manager(req: FastifyRequest) {
  const s = signedIn(req);
  if (s.role === 'barber') throw httpError(403, 'only the shop owner or an admin can do that');
  return s;
}

/** Runs fn in the session's tenant as ledger_app. Owner (and admin) only unless the route lists other roles. */
export function run<T>(req: FastifyRequest, fn: (trx: Transaction<DB>) => Promise<T>, roles: Role[] = ['owner']) {
  const s = req.session;
  if (!s) throw httpError(401, 'please sign in');
  if (!roles.includes(s.role === 'admin' ? 'owner' : s.role)) manager(req); // admins can do whatever the owner can
  return withTenant(s.tenantId, `user:${s.userId}`, fn);
}

const email = z.string().trim().toLowerCase().pipe(z.email());
const password = z.string().min(8).max(200);
/** Kinds of shop. The staff app's words for each are in apps/web/src/words.ts. */
export const ShopType = z.enum(['barber', 'hair_salon']);
const Signup = z.object({ shop: z.string().trim().min(1).max(100), email, password, timezone: z.string().min(1).max(64), shopType: ShopType.default('barber') });
const Login = z.object({ email, password: z.string(), code: z.string().trim().max(20).optional() });
const code = z.object({ code: z.string().trim().max(20) });

const slugify = (s: string) =>
  `${s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'shop'}-${randomBytes(4).toString('hex')}`;

// Password guessing and scrypt-heavy floods: a few tries a minute per IP.
export const tight = { max: 10, timeWindow: '1 minute' };

export function authRoutes(app: FastifyInstance) {
  // Creates the shop, its owner login and the shop's chart of accounts in one transaction.
  app.post('/signup', { config: { rateLimit: tight } }, async (req, reply) => {
    const b = Signup.parse(req.body);
    if (!validZone(b.timezone)) throw httpError(400, 'unknown timezone');
    const hash = await hashPassword(b.password);
    const taken = await db.selectFrom('users').select('id').where('email', '=', b.email).executeTakeFirst();
    if (taken) throw httpError(409, 'that email already has an account; sign in instead');
    const user = await db.transaction().execute(async (trx) => {
      const t = await trx
        .insertInto('tenants')
        .values({ name: b.shop, slug: slugify(b.shop), timezone: b.timezone, shop_type: b.shopType, sales_tax_rate: '0.05' }) // Alberta: 5% GST
        .returning('id')
        .executeTakeFirstOrThrow();
      await sql`select set_config('app.tenant_id', ${t.id}, true), set_config('app.actor', 'signup', true)`.execute(trx);
      await trx.insertInto('accounts').values(Object.values(SHOP_ACCOUNTS)).execute();
      return trx
        .insertInto('users')
        .values({ tenant_id: t.id, email: b.email, password_hash: hash, role: 'owner' })
        .returning(['id', 'tenant_id'])
        .executeTakeFirstOrThrow();
    });
    await startSession(reply, user.id);
    return reply.code(201).send({ tenantId: user.tenant_id, role: 'owner' });
  });

  app.post('/login', { config: { rateLimit: tight } }, async (req, reply) => {
    const b = Login.parse(req.body);
    const user = await db.selectFrom('users').leftJoin('staff', 'staff.id', 'users.staff_id').selectAll('users').select('staff.active').where('email', '=', b.email).executeTakeFirst();
    const ok = await checkPassword(b.password, user?.password_hash ?? (await dummyHash));
    if (!user || !ok) throw httpError(401, 'wrong email or password');
    if (user.active === false) throw httpError(401, 'this sign-in has been turned off; ask the shop owner');
    if (user.totp_secret) {
      // Two-step sign-in: the password was right; now the code from their authenticator app.
      if (!b.code) return reply.code(401).send({ error: 'enter the 6-digit code from your authenticator app, or a backup code', twoStep: true });
      if (!(await secondStep(user.id, b.code))) return reply.code(401).send({ error: "that code didn't work; try the next one", twoStep: true });
    }
    await startSession(reply, user.id);
    return { tenantId: user.tenant_id, role: user.role };
  });

  app.post('/logout', async (req, reply) => {
    const token = tokenOf(req);
    if (token) await db.deleteFrom('sessions').where('token_hash', '=', sha256(token)).execute();
    reply.header('set-cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
    return { ok: true };
  });

  // Emails a one-time link to set a new password. Answers the same whether or not the email has an account.
  app.post('/password/forgot', { config: { rateLimit: tight } }, async (req) => {
    const b = z.object({ email }).parse(req.body);
    const user = await db.selectFrom('users').select(['id', 'email']).where('email', '=', b.email).executeTakeFirst();
    if (user) {
      const token = randomBytes(32).toString('base64url');
      await db.deleteFrom('password_resets').where('user_id', '=', user.id).execute(); // only the newest link works
      await db.insertInto('password_resets').values({ token_hash: sha256(token), user_id: user.id, expires_at: sql`now() + interval '1 hour'` }).execute();
      const link = `${process.env.APP_URL ?? 'http://localhost:5173'}/#/reset/${token}`; // never the request's Host header, which a caller controls
      // Not awaited: waiting on the mail service would reveal which emails have accounts.
      sendEmail(req.log, user.email, 'Reset your Ledger password', `Set a new password here (the link works for one hour):\n\n${link}\n\nIf you didn't ask for this, ignore this email.`).catch((err) => req.log.error(err));
    }
    return { ok: true };
  });

  // Sets a new password from an emailed link, then signs the user out everywhere. Two-step sign-in stays on.
  app.post('/password/reset', { config: { rateLimit: tight } }, async (req) => {
    const b = z.object({ token: z.string().min(20).max(100), password }).parse(req.body);
    const reset = await db.selectFrom('password_resets').selectAll().where('token_hash', '=', sha256(b.token)).where('expires_at', '>', sql<Date>`now()`).executeTakeFirst();
    if (!reset) throw httpError(400, 'this link has expired or was already used; ask for a new one');
    const hash = await hashPassword(b.password);
    await db.transaction().execute(async (trx) => {
      await trx.updateTable('users').set({ password_hash: hash }).where('id', '=', reset.user_id).execute();
      await trx.deleteFrom('sessions').where('user_id', '=', reset.user_id).execute();
      await trx.deleteFrom('password_resets').where('user_id', '=', reset.user_id).execute();
    });
    return { ok: true };
  });

  // Changes the signed-in user's password and signs out their other sessions.
  app.post('/password/change', { config: { rateLimit: tight } }, async (req) => {
    const s = signedIn(req);
    const b = z.object({ current: z.string(), password }).parse(req.body);
    const u = await db.selectFrom('users').select('password_hash').where('id', '=', s.userId).executeTakeFirstOrThrow();
    if (!(await checkPassword(b.current, u.password_hash))) throw httpError(400, 'your current password is wrong');
    const hash = await hashPassword(b.password);
    await db.transaction().execute(async (trx) => {
      await trx.updateTable('users').set({ password_hash: hash }).where('id', '=', s.userId).execute();
      await trx.deleteFrom('sessions').where('user_id', '=', s.userId).where('token_hash', '<>', sha256(tokenOf(req)!)).execute();
    });
    return { ok: true };
  });

  // Two-step sign-in for the signed-in user: setup gives a key for their authenticator app; enable confirms one code.
  app.get('/2fa', async (req) => {
    const s = signedIn(req);
    const u = await db.selectFrom('users').select(['totp_secret', 'backup_codes']).where('id', '=', s.userId).executeTakeFirstOrThrow();
    return { enabled: !!u.totp_secret, backupCodesLeft: u.backup_codes.length };
  });

  app.post('/2fa/setup', async (req) => {
    const s = signedIn(req);
    const u = await db.selectFrom('users').select(['email', 'totp_secret']).where('id', '=', s.userId).executeTakeFirstOrThrow();
    if (u.totp_secret) throw httpError(400, 'two-step sign-in is already on');
    const secret = newSecret();
    await db.updateTable('users').set({ totp_pending: seal(secret) }).where('id', '=', s.userId).execute();
    const uri = `otpauth://totp/Ledger:${encodeURIComponent(u.email)}?secret=${secret}&issuer=Ledger`;
    return { secret, uri, qr: await QRCode.toDataURL(uri) };
  });

  app.post('/2fa/enable', async (req) => {
    const s = signedIn(req);
    const b = code.parse(req.body);
    const u = await db.selectFrom('users').select('totp_pending').where('id', '=', s.userId).executeTakeFirstOrThrow();
    const step = u.totp_pending ? verifyTotp(unseal(u.totp_pending), b.code) : null;
    if (step === null) throw httpError(400, "that code didn't match; check the time on your phone and try again");
    const backupCodes = newBackupCodes();
    await db
      .updateTable('users')
      .set({ totp_secret: u.totp_pending, totp_pending: null, totp_last_step: String(step), backup_codes: backupCodes.map(hashBackupCode) })
      .where('id', '=', s.userId)
      .execute();
    return { enabled: true, backupCodes }; // shown once; only their hashes are kept
  });

  app.post('/2fa/disable', { config: { rateLimit: tight } }, async (req) => {
    const s = signedIn(req);
    const b = code.parse(req.body);
    if (!(await secondStep(s.userId, b.code))) throw httpError(400, "that code didn't work");
    await db.updateTable('users').set(twoStepOff).where('id', '=', s.userId).execute();
    return { enabled: false };
  });

  // A fresh set of backup codes; the old ones stop working.
  app.post('/2fa/backup-codes', { config: { rateLimit: tight } }, async (req) => {
    const s = signedIn(req);
    const b = code.parse(req.body);
    if (!(await secondStep(s.userId, b.code))) throw httpError(400, "that code didn't work");
    const backupCodes = newBackupCodes();
    await db.updateTable('users').set({ backup_codes: backupCodes.map(hashBackupCode) }).where('id', '=', s.userId).execute();
    return { backupCodes };
  });

  // Who can sign in to this shop. Users live outside row-level security, so every query names the tenant.
  app.get('/users', (req) => {
    const s = manager(req);
    return db
      .selectFrom('users')
      .leftJoin('staff', 'staff.id', 'users.staff_id')
      .select(['users.id', 'users.email', 'users.role', 'users.staff_id', 'staff.name as staff_name'])
      .select(sql<boolean>`users.totp_secret is not null`.as('two_step'))
      .where('users.tenant_id', '=', s.tenantId)
      .orderBy('users.id')
      .execute();
  });

  // Adds an admin: someone who manages the shop (a manager or bookkeeper) without being a barber.
  app.post('/users', async (req, reply) => {
    const s = manager(req);
    const b = z.object({ email, password }).parse(req.body);
    if (await db.selectFrom('users').select('id').where('email', '=', b.email).executeTakeFirst()) throw httpError(409, 'that email already has a login');
    const user = await db
      .insertInto('users')
      .values({ tenant_id: s.tenantId, email: b.email, password_hash: await hashPassword(b.password), role: 'admin' })
      .returning(['id', 'email', 'role', 'staff_id'])
      .executeTakeFirstOrThrow();
    return reply.code(201).send(user);
  });

  // Makes a login an admin, or back to a barber who sees only their own work. The owner's login can't be changed.
  app.put('/users/:id', async (req) => {
    const s = manager(req);
    const { id: userId } = z.object({ id: z.string().regex(/^\d+$/) }).parse(req.params);
    const { role } = z.object({ role: z.enum(['admin', 'barber']) }).parse(req.body);
    const user = await db.selectFrom('users').selectAll().where('id', '=', userId).where('tenant_id', '=', s.tenantId).executeTakeFirst();
    if (!user) throw httpError(404, 'no such login');
    if (user.role === 'owner') throw httpError(400, "the owner's login can't be changed");
    if (role === 'barber' && !user.staff_id) throw httpError(400, 'only a login linked to a barber can be a barber');
    return db.updateTable('users').set({ role }).where('id', '=', userId).returning(['id', 'email', 'role', 'staff_id']).executeTakeFirstOrThrow();
  });

  // Turns off two-step sign-in for someone who lost their phone. The owner's can only be turned off by the owner.
  app.delete('/users/:id/2fa', async (req) => {
    const s = manager(req);
    const { id: userId } = z.object({ id: z.string().regex(/^\d+$/) }).parse(req.params);
    const user = await db.selectFrom('users').select(['id', 'role']).where('id', '=', userId).where('tenant_id', '=', s.tenantId).executeTakeFirst();
    if (!user) throw httpError(404, 'no such login');
    if (user.role === 'owner') throw httpError(400, "the owner's two-step sign-in can only be turned off by the owner");
    await db.updateTable('users').set(twoStepOff).where('id', '=', userId).execute();
    await db.deleteFrom('sessions').where('user_id', '=', userId).execute();
    return { enabled: false };
  });

  // Removes a login and signs it out everywhere (sessions go with it).
  app.delete('/users/:id', async (req) => {
    const s = manager(req);
    const { id: userId } = z.object({ id: z.string().regex(/^\d+$/) }).parse(req.params);
    const user = await db.selectFrom('users').select(['id', 'role']).where('id', '=', userId).where('tenant_id', '=', s.tenantId).executeTakeFirst();
    if (!user) throw httpError(404, 'no such login');
    if (user.role === 'owner') throw httpError(400, "the owner's login can't be removed");
    if (user.id === s.userId) throw httpError(400, "you can't remove your own login");
    await db.deleteFrom('users').where('id', '=', userId).execute();
    return { removed: userId };
  });
}
