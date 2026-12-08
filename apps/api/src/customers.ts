import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import { customerOf, customerSessionHash as sessionHash, endCustomerSession, httpError, startCustomerSession, tight } from './auth.js';
import { bookSlot } from './book.js';
import { db, withTenant } from './db.js';
import { sendEmail } from './email.js';
import { date, id } from './entries.js';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const email = z.string().trim().toLowerCase().pipe(z.email());
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const MAX_TRIES = 5;

async function signedIn(req: FastifyRequest) {
  const c = await customerOf(req);
  if (!c) throw httpError(401, 'please sign in');
  return c;
}

/** A customer's visits across every shop, in each shop's local time. */
const visits = (customerId: string) => sql<{
  id: string;
  shop: string;
  slug: string;
  staff_id: string;
  barber: string;
  service_id: string;
  service: string;
  date: string;
  time: string;
  status: string;
  upcoming: boolean;
  billed: boolean;
}>`
  select a.id, t.name as shop, t.slug, a.staff_id, s.name as barber, a.service_id, sv.name as service,
         to_char(a.starts_at at time zone t.timezone, 'YYYY-MM-DD') as date, to_char(a.starts_at at time zone t.timezone, 'HH24:MI') as time,
         a.status, a.starts_at > now() as upcoming, exists (select 1 from sales where appointment_id = a.id) as billed
  from appointments a join tenants t on t.id = a.tenant_id join staff s on s.id = a.staff_id join services sv on sv.id = a.service_id
  where a.customer_id = ${customerId}`;

export function customerRoutes(app: FastifyInstance) {
  // Emails a 6-digit sign-in code. Answers the same whether or not the email has an account.
  app.post('/customer/code', { config: { rateLimit: tight } }, async (req) => {
    const b = z.object({ email }).parse(req.body);
    const code = String(randomInt(1_000_000)).padStart(6, '0');
    await db
      .insertInto('customer_codes')
      .values({ email: b.email, code_hash: sha256(code), expires_at: sql`now() + interval '10 minutes'`, attempts: 0 })
      .onConflict((oc) => oc.column('email').doUpdateSet({ code_hash: sha256(code), expires_at: sql`now() + interval '10 minutes'`, attempts: 0 })) // only the newest code works
      .execute();
    // Not awaited: waiting on the mail service would reveal nothing here, but would make the reply slow.
    sendEmail(req.log, b.email, `Your sign-in code: ${code}`, `Your sign-in code is ${code}. It works for 10 minutes.\n\nIf you didn't ask for it, ignore this email.`).catch(
      (err) => req.log.error(err),
    );
    return { ok: true };
  });

  // Checks the code, makes the account on first sign-in, and signs in: a cookie on the web, a token for the app.
  app.post('/customer/verify', { config: { rateLimit: tight } }, async (req, reply) => {
    const b = z
      .object({
        email,
        code: z
          .string()
          .trim()
          .regex(/^\d{6}$/, 'enter the 6-digit code'),
      })
      .parse(req.body);
    // Counting the try first, in the same statement that checks the limit, so parallel guesses can't get past 5.
    const row = await db
      .updateTable('customer_codes')
      .set({ attempts: sql`attempts + 1` })
      .where('email', '=', b.email)
      .where('expires_at', '>', sql<Date>`now()`)
      .where('attempts', '<', MAX_TRIES)
      .returning('code_hash')
      .executeTakeFirst();
    if (!row) throw httpError(400, 'that code has expired or had too many tries; ask for a new one');
    if (!timingSafeEqual(Buffer.from(row.code_hash), Buffer.from(sha256(b.code)))) throw httpError(400, "that code isn't right");
    await db.deleteFrom('customer_codes').where('email', '=', b.email).execute();
    const c = await db
      .insertInto('customers')
      .values({ email: b.email })
      .onConflict((oc) => oc.column('email').doUpdateSet({ email: b.email }))
      .returning('id')
      .executeTakeFirstOrThrow();
    // Bookings made before with this email are theirs: the code proved they own it.
    await db
      .updateTable('appointments')
      .set({ customer_id: c.id })
      .where('customer_id', 'is', null)
      .where(sql<boolean>`lower(email) = ${b.email}`)
      .execute();
    await sql`insert into customer_shops (customer_id, tenant_id) select distinct ${c.id}::bigint, tenant_id from appointments where customer_id = ${c.id} on conflict do nothing`.execute(
      db,
    );
    return { token: await startCustomerSession(c.id) };
  });

  app.post('/customer/logout', async (req) => {
    await endCustomerSession(req);
    return { ok: true };
  });

  // The phone app registers its push token after sign-in; it's dropped when that session signs out.
  app.post('/customer/push-token', async (req) => {
    const c = await signedIn(req);
    const b = z.object({ token: z.string().regex(/^Expo(nent)?PushToken\[[\w-]+\]$/), platform: z.enum(['ios', 'android']) }).parse(req.body);
    const session = sessionHash(req)!;
    await db
      .insertInto('push_tokens')
      .values({ token: b.token, customer_id: c, session_hash: session, platform: b.platform })
      .onConflict((oc) => oc.column('token').doUpdateSet({ customer_id: c, session_hash: session, platform: b.platform, updated_at: sql`now()` }))
      .execute();
    return { ok: true };
  });

  app.get('/customer/me', async (req) => {
    const c = await signedIn(req);
    return db.selectFrom('customers').select(['id', 'email', 'name', 'phone']).where('id', '=', c).executeTakeFirstOrThrow();
  });

  app.put('/customer/me', async (req) => {
    const c = await signedIn(req);
    const b = z
      .object({
        name: z.string().trim().min(1).max(100),
        phone: z
          .string()
          .trim()
          .regex(/^[\d\s()+.-]{7,30}$/, 'enter a phone number'),
      })
      .parse(req.body);
    return db.updateTable('customers').set(b).where('id', '=', c).returning(['id', 'email', 'name', 'phone']).executeTakeFirstOrThrow();
  });

  // Deletes the account and signs out everywhere. Shops keep their bookings and sales (with the name as typed), unlinked.
  app.delete('/customer/me', async (req) => {
    const c = await signedIn(req);
    await db.deleteFrom('customers').where('id', '=', c).execute();
    return { deleted: true };
  });

  app.get('/customer/shops', async (req) => {
    const c = await signedIn(req);
    return db
      .selectFrom('customer_shops')
      .innerJoin('tenants', 'tenants.id', 'customer_shops.tenant_id')
      .select(['tenants.name', 'tenants.slug'])
      .where('customer_id', '=', c)
      .orderBy('tenants.name')
      .execute();
  });

  // Adds a shop from its booking link or QR code.
  app.post('/customer/shops', async (req, reply) => {
    const c = await signedIn(req);
    const { slug } = z.object({ slug: z.string().trim().max(100) }).parse(req.body);
    const t = await db.selectFrom('tenants').select(['id', 'name', 'slug']).where('slug', '=', slug).executeTakeFirst();
    if (!t) throw httpError(404, 'shop not found; check the link');
    await db
      .insertInto('customer_shops')
      .values({ customer_id: c, tenant_id: t.id })
      .onConflict((oc) => oc.doNothing())
      .execute();
    return reply.code(201).send({ name: t.name, slug: t.slug });
  });

  app.get('/customer/appointments', async (req) => {
    const c = await signedIn(req);
    const { rows } = await sql`${visits(c)} order by a.starts_at desc`.execute(db);
    return rows;
  });

  // Receipts at every shop: paid and refunded sales, plus open ones waiting for the customer to pay on their phone.
  app.get('/customer/sales', async (req) => {
    const c = await signedIn(req);
    return db
      .selectFrom('sales')
      .innerJoin('tenants', 'tenants.id', 'sales.tenant_id')
      .innerJoin('staff', 'staff.id', 'sales.staff_id')
      .select(['sales.id', 'sales.date', 'sales.subtotal', 'sales.tax', 'sales.total', 'sales.status', 'tenants.name as shop', 'staff.name as barber'])
      .where('sales.customer_id', '=', c)
      .orderBy('sales.id', 'desc')
      .execute();
  });

  app.get('/customer/sales/:id', async (req) => {
    const c = await signedIn(req);
    const { id: saleId } = z.object({ id }).parse(req.params);
    const sale = await db
      .selectFrom('sales')
      .innerJoin('tenants', 'tenants.id', 'sales.tenant_id')
      .innerJoin('staff', 'staff.id', 'sales.staff_id')
      .select(['sales.id', 'sales.date', 'sales.subtotal', 'sales.tax', 'sales.tip', 'sales.total', 'sales.status', 'sales.method', 'tenants.name as shop', 'tenants.gst_number', 'staff.name as barber'])
      .where('sales.id', '=', saleId)
      .where('sales.customer_id', '=', c)
      .executeTakeFirst();
    if (!sale) throw httpError(404, 'receipt not found');
    const lines = await db.selectFrom('sale_lines').select(['name', 'qty', 'amount']).where('sale_id', '=', saleId).orderBy('id').execute();
    return { ...sale, lines };
  });

  app.post('/customer/appointments/:id/cancel', async (req) => {
    const c = await signedIn(req);
    const { id: apptId } = z.object({ id }).parse(req.params);
    const row = await db
      .updateTable('appointments')
      .set({ status: 'cancelled' })
      .where('id', '=', apptId)
      .where('customer_id', '=', c)
      .where('status', '=', 'booked')
      .where('starts_at', '>', sql<Date>`now()`)
      .where(({ not, exists, selectFrom }) => not(exists(selectFrom('sales').select('id').whereRef('sales.appointment_id', '=', 'appointments.id')))) // checked out: the bill stands; the shop can change it
      .returning('id')
      .executeTakeFirst();
    if (!row) throw httpError(404, 'visit not found, cancelled, started or already checked out');
    return { cancelled: true };
  });

  // Moves a visit to another time (and optionally barber): the old time is freed and the new one booked together, or neither.
  app.post('/customer/appointments/:id/move', async (req) => {
    const c = await signedIn(req);
    const { id: apptId } = z.object({ id }).parse(req.params);
    const b = z.object({ date, time, staff_id: id.optional() }).parse(req.body);
    const old = await db
      .selectFrom('appointments')
      .select(['tenant_id', 'service_id', 'staff_id', 'customer_name', 'phone', 'email'])
      .where('id', '=', apptId)
      .where('customer_id', '=', c)
      .where('status', '=', 'booked')
      .where('starts_at', '>', sql<Date>`now()`)
      .where(({ not, exists, selectFrom }) => not(exists(selectFrom('sales').select('id').whereRef('sales.appointment_id', '=', 'appointments.id'))))
      .executeTakeFirst();
    if (!old) throw httpError(404, 'visit not found, cancelled, started or already checked out');
    return withTenant(old.tenant_id, 'public', async (trx) => {
      await trx.updateTable('appointments').set({ status: 'cancelled' }).where('id', '=', apptId).execute();
      const slot = { ...b, staff_id: b.staff_id ?? old.staff_id, service_id: old.service_id, name: old.customer_name, phone: old.phone, email: old.email ?? '' };
      return bookSlot(trx, slot, c);
    });
  });
}
