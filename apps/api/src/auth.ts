import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { db, withTenant } from './db.js';
import type { DB } from './db-types.js';
import { SHOP_ACCOUNTS } from './shop/accounts.js';

export type Role = 'owner' | 'barber';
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
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  reply.header('set-cookie', `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${DAYS * 86400}${secure}`);
}

const tokenOf = (req: FastifyRequest) => /(?:^|;\s*)sid=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];

export async function sessionOf(req: FastifyRequest): Promise<Session | undefined> {
  const token = tokenOf(req);
  if (!token) return;
  const row = await db
    .selectFrom('sessions')
    .innerJoin('users', 'users.id', 'sessions.user_id')
    .select(['users.id as userId', 'users.tenant_id as tenantId', 'users.role', 'users.staff_id as staffId'])
    .where('sessions.token_hash', '=', sha256(token))
    .where('sessions.expires_at', '>', sql<Date>`now()`)
    .executeTakeFirst();
  return row && { ...row, role: row.role as Role };
}

/** Runs fn in the session's tenant as ledger_app. Owner-only unless the route lists other roles. */
export function run<T>(req: FastifyRequest, fn: (trx: Transaction<DB>) => Promise<T>, roles: Role[] = ['owner']) {
  const s = req.session;
  if (!s) throw httpError(401, 'please sign in');
  if (!roles.includes(s.role)) throw httpError(403, 'only the shop owner can do that');
  return withTenant(s.tenantId, `user:${s.userId}`, fn);
}

const email = z.string().trim().toLowerCase().pipe(z.email());
const password = z.string().min(8).max(200);
const Signup = z.object({ shop: z.string().trim().min(1).max(100), email, password, timezone: z.string().min(1).max(64) });
const Login = z.object({ email, password: z.string() });

const slugify = (s: string) =>
  `${s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'shop'}-${randomBytes(2).toString('hex')}`;

export function authRoutes(app: FastifyInstance) {
  // Creates the shop, its owner login and the shop's chart of accounts in one transaction.
  app.post('/signup', async (req, reply) => {
    const b = Signup.parse(req.body);
    if (!validZone(b.timezone)) throw httpError(400, 'unknown timezone');
    const hash = await hashPassword(b.password);
    const taken = await db.selectFrom('users').select('id').where('email', '=', b.email).executeTakeFirst();
    if (taken) throw httpError(409, 'that email already has an account; sign in instead');
    const user = await db.transaction().execute(async (trx) => {
      const t = await trx
        .insertInto('tenants')
        .values({ name: b.shop, slug: slugify(b.shop), timezone: b.timezone, sales_tax_rate: '0.05' }) // Alberta: 5% GST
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

  app.post('/login', async (req, reply) => {
    const b = Login.parse(req.body);
    const user = await db.selectFrom('users').selectAll().where('email', '=', b.email).executeTakeFirst();
    const ok = await checkPassword(b.password, user?.password_hash ?? (await dummyHash));
    if (!user || !ok) throw httpError(401, 'wrong email or password');
    await startSession(reply, user.id);
    return { tenantId: user.tenant_id, role: user.role };
  });

  app.post('/logout', async (req, reply) => {
    const token = tokenOf(req);
    if (token) await db.deleteFrom('sessions').where('token_hash', '=', sha256(token)).execute();
    reply.header('set-cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
    return { ok: true };
  });
}
