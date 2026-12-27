import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import { customerCookie, customerOf, customerSessionHash as sessionHash, endCustomerSession, httpError, startCustomerSession, tight } from './auth.js';
import { bookSlot } from './book.js';
import { db, withTenant } from './db.js';
import { depositOf, depositStatus, keepDeposit, releaseHold } from './deposits.js';
import { sendEmail } from './email.js';
import { date, id } from './entries.js';
import { createSale, refundPaid, SaleBody, shopToday, voidOpenSales } from './sales.js';
import { startOnlinePay, Tip } from './stripe.js';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const email = z.string().trim().toLowerCase().pipe(z.email());
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const MAX_TRIES = 5;
const CODES_AN_HOUR = 5; // per email, whatever address they're asked for from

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
  prepaid: boolean;
  prepay_total: string | null;
  tip_due: boolean;
  deposit: string;
  deposit_status: 'due' | 'paid' | 'kept' | 'refunded' | null;
  cancel_hours: number;
  refundable: boolean;
}>`
  select a.id, t.name as shop, t.slug, a.staff_id, s.name as barber, a.service_id, sv.name as service,
         to_char(a.starts_at at time zone t.timezone, 'YYYY-MM-DD') as date, to_char(a.starts_at at time zone t.timezone, 'HH24:MI') as time,
         a.status, a.starts_at > now() as upcoming,
         exists (select 1 from sales where appointment_id = a.id and kind = 'sale' and status <> 'void') as billed,
         p.total is not null as prepaid, p.total as prepay_total,
         -- A tip is offered for a week after a prepaid visit is done, until one is paid.
         (a.status = 'done' and p.total is not null and a.starts_at > now() - interval '7 days'
           and not exists (select 1 from sales where appointment_id = a.id and kind = 'tip' and status <> 'open')) as tip_due,
         a.deposit, a.cancel_hours, a.starts_at - make_interval(hours => a.cancel_hours) > now() as refundable,
         ${depositStatus} as deposit_status
  from appointments a join tenants t on t.id = a.tenant_id join staff s on s.id = a.staff_id join services sv on sv.id = a.service_id
  left join sales p on p.appointment_id = a.id and p.kind = 'prepay' and p.status = 'paid'
  where a.customer_id = ${customerId}`;

/** The customer's visit that they may still change: booked, not started, and not checked out by the shop. */
const changeable = (customerId: string, apptId: string) =>
  db
    .selectFrom('appointments')
    .select(['tenant_id', 'service_id', 'staff_id', 'customer_name', 'phone', 'email', 'text_ok', 'deposit', 'cancel_hours', 'hold_until'])
    .select(sql<boolean>`starts_at - make_interval(hours => cancel_hours) > now()`.as('refundable'))
    .where('id', '=', apptId)
    .where('customer_id', '=', customerId)
    .where('status', '=', 'booked')
    .where('starts_at', '>', sql<Date>`now()`)
    .where(({ not, exists, selectFrom }) =>
      not(exists(selectFrom('sales').select('id').whereRef('sales.appointment_id', '=', 'appointments.id').where('sales.kind', '=', 'sale').where('sales.status', '<>', 'void'))),
    ) // checked out: the bill stands; the shop can change it
    .executeTakeFirst();

/** The visit's prepayment, paid or under way. */
const prepayOf = (apptId: string) =>
  db.selectFrom('sales').select(['id', 'status', 'stripe_pi', 'stripe_account_id']).where('appointment_id', '=', apptId).where('kind', '=', 'prepay').where('status', 'in', ['open', 'paid']).executeTakeFirst();

export function customerRoutes(app: FastifyInstance) {
  // Emails a 6-digit sign-in code. Answers the same whether or not the email has an account.
  app.post('/customer/code', { config: { rateLimit: tight } }, async (req) => {
    const b = z.object({ email }).parse(req.body);
    const code = String(randomInt(1_000_000)).padStart(6, '0');
    const stale = sql<boolean>`customer_codes.window_start < now() - interval '1 hour'`;
    const saved = await db
      .insertInto('customer_codes')
      .values({ email: b.email, code_hash: sha256(code), expires_at: sql`now() + interval '10 minutes'` })
      .onConflict((oc) =>
        oc
          .column('email')
          .doUpdateSet({
            code_hash: sha256(code), // only the newest code works
            expires_at: sql`now() + interval '10 minutes'`,
            attempts: 0,
            sent: sql`case when ${stale} then 1 else customer_codes.sent + 1 end`,
            window_start: sql`case when ${stale} then now() else customer_codes.window_start end`,
          })
          .where(sql<boolean>`(${stale} or customer_codes.sent < ${CODES_AN_HOUR})`),
      )
      .returning('email')
      .executeTakeFirst();
    if (!saved) throw httpError(429, 'too many codes for this email; use the newest one, or try again in an hour');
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
        web: z.boolean().default(false), // the booking page: a cookie instead of a token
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
    const token = await startCustomerSession(c.id);
    if (!b.web) return { token };
    customerCookie(reply, token);
    return { ok: true };
  });

  app.post('/customer/logout', async (req, reply) => {
    await endCustomerSession(req);
    customerCookie(reply);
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
      .select(['sales.id', 'sales.date', 'sales.subtotal', 'sales.tax', 'sales.total', 'sales.deposit', 'sales.status', 'sales.kind', 'tenants.name as shop', 'staff.name as barber'])
      .select(sql<boolean>`sales.kept_entry_id is not null`.as('kept'))
      .where('sales.customer_id', '=', c)
      .where('sales.status', '<>', 'void')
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
      .select(['sales.id', 'sales.date', 'sales.subtotal', 'sales.tax', 'sales.tip', 'sales.total', 'sales.deposit', 'sales.status', 'sales.kind', 'sales.method', 'tenants.name as shop', 'tenants.gst_number', 'staff.name as barber'])
      .where('sales.id', '=', saleId)
      .where('sales.customer_id', '=', c)
      .executeTakeFirst();
    if (!sale) throw httpError(404, 'receipt not found');
    const lines = await db.selectFrom('sale_lines').select(['name', 'qty', 'amount']).where('sale_id', '=', saleId).orderBy('id').execute();
    return { ...sale, lines };
  });

  // Cancelling refunds a prepaid visit in full, and a deposit if there's still enough notice; after that the shop keeps it, which the
  // customer has to agree to (`keep`). An unfinished payment is called off at Stripe first.
  app.post('/customer/appointments/:id/cancel', async (req) => {
    const c = await signedIn(req);
    const { id: apptId } = z.object({ id }).parse(req.params);
    const appt = await changeable(c, apptId);
    if (!appt) throw httpError(404, 'visit not found, cancelled, started or already checked out');
    const { keep } = z.object({ keep: z.boolean().default(false) }).parse(req.body ?? {});
    const prepay = await prepayOf(apptId);
    const paid = prepay?.status === 'paid' ? prepay : await withTenant(appt.tenant_id, 'customer', (trx) => depositOf(trx, apptId));
    const late = paid && paid.id !== prepay?.id && !appt.refundable;
    if (late && !keep) throw httpError(409, `it's now less than ${appt.cancel_hours} hours before your visit, so the shop keeps the deposit if you cancel`);
    if (appt.hold_until) await releaseHold(appt.tenant_id, apptId);
    else if (!paid) await voidOpenSales(appt.tenant_id, 'customer', apptId);
    else if (!late) await refundPaid(appt.tenant_id, 'customer', paid.id);
    await withTenant(appt.tenant_id, 'customer', async (trx) => {
      const { numUpdatedRows } = await trx.updateTable('appointments').set({ status: 'cancelled' }).where('id', '=', apptId).where('status', '=', 'booked').executeTakeFirst();
      if (late && numUpdatedRows) await keepDeposit(trx, apptId);
    });
    return { cancelled: true, refunded: !!paid && !late, ...(late && { kept: true }) };
  });

  // Moves a visit to another time (and optionally barber): the old time is freed and the new one booked together, or neither.
  // A prepaid visit keeps its barber (the payment is booked to them) and carries its prepayment to the new time, as a deposit does.
  app.post('/customer/appointments/:id/move', async (req) => {
    const c = await signedIn(req);
    const { id: apptId } = z.object({ id }).parse(req.params);
    const b = z.object({ date, time, staff_id: id.optional() }).parse(req.body);
    const old = await changeable(c, apptId);
    if (!old) throw httpError(404, 'visit not found, cancelled, started or already checked out');
    const prepay = await prepayOf(apptId);
    if (prepay && b.staff_id && b.staff_id !== old.staff_id) throw httpError(400, 'a prepaid visit stays with the person you booked; cancel it for a refund and book again');
    if (old.hold_until) throw httpError(400, 'pay the deposit first, or cancel and pick another time');
    if (Number(old.deposit) > 0 && !old.refundable) throw httpError(400, `it's less than ${old.cancel_hours} hours before your visit; call the shop to move it`);
    return withTenant(old.tenant_id, 'public', async (trx) => {
      const freed = await trx.updateTable('appointments').set({ status: 'cancelled' }).where('id', '=', apptId).where('status', '=', 'booked').executeTakeFirst();
      if (!freed.numUpdatedRows) throw httpError(404, 'this visit was just moved or cancelled'); // two moves at once
      const slot = { ...b, staff_id: b.staff_id ?? old.staff_id, service_id: old.service_id, name: old.customer_name, phone: old.phone, email: old.email ?? '', text_ok: old.text_ok };
      const moved = await bookSlot(trx, slot, c, old); // on the terms they first booked
      await trx.updateTable('sales').set({ appointment_id: moved.id, staff_id: slot.staff_id }).where('appointment_id', '=', apptId).where('kind', '=', 'deposit').where('status', '=', 'paid').execute();
      if (prepay) await trx.updateTable('sales').set({ appointment_id: moved.id }).where('id', '=', prepay.id).execute();
      return moved;
    });
  });

  // Pays for an upcoming visit now (service and GST); the tip comes after the cut.
  app.post('/customer/appointments/:id/prepay', async (req) => {
    const c = await signedIn(req);
    const { id: apptId } = z.object({ id }).parse(req.params);
    const appt = await changeable(c, apptId);
    if (!appt) throw httpError(404, 'visit not found, cancelled, started or already checked out');
    if (Number(appt.deposit) > 0) throw httpError(400, appt.hold_until ? 'this visit needs its deposit first' : 'your deposit is paid; pay the rest at the shop');
    const saleId = await withTenant(appt.tenant_id, 'customer', async (trx) => {
      await trx.selectFrom('appointments').select('id').where('id', '=', apptId).forUpdate().execute(); // one prepayment per visit
      const prior = await trx.selectFrom('sales').select(['id', 'status']).where('appointment_id', '=', apptId).where('kind', '=', 'prepay').where('status', 'in', ['open', 'paid']).executeTakeFirst();
      if (prior?.status === 'paid') throw httpError(400, 'this visit is already paid');
      if (prior) return prior.id; // an earlier try they didn't finish
      const body = SaleBody.parse({ staff_id: appt.staff_id, items: [{ service_id: appt.service_id }], method: 'card', appointment_id: apptId });
      return (await createSale(trx, body, { role: 'owner', staffId: null }, 'prepay')).id;
    });
    return startOnlinePay(c, saleId, '0');
  });

  // Pays the deposit that holds a time. Unpaid, the time is let go (deposits.ts).
  app.post('/customer/appointments/:id/deposit', async (req) => {
    const c = await signedIn(req);
    const { id: apptId } = z.object({ id }).parse(req.params);
    const appt = await changeable(c, apptId);
    if (!appt) throw httpError(404, "this time wasn't paid for in time, or the visit has been cancelled; book again");
    const saleId = await withTenant(appt.tenant_id, 'customer', async (trx) => {
      // Locked against letting the time go, and against a second payment for it.
      const held = await trx.selectFrom('appointments').select(['staff_id', 'deposit', 'customer_name']).select(sql<boolean>`hold_until > now()`.as('held')).where('id', '=', apptId).where('status', '=', 'booked').where('hold_until', 'is not', null).forUpdate().executeTakeFirst();
      if (!held) throw httpError(400, 'there is no deposit to pay on this visit');
      if (!held.held) throw httpError(400, 'the time to pay this deposit has run out; book again');
      const open = await trx.selectFrom('sales').select('id').where('appointment_id', '=', apptId).where('kind', '=', 'deposit').where('status', '=', 'open').executeTakeFirst();
      if (open) return open.id; // an earlier try they didn't finish
      const sale = { subtotal: held.deposit, tax: '0', tip: '0', total: held.deposit, date: await shopToday(trx), staff_id: held.staff_id, customer: held.customer_name, method: 'card', appointment_id: apptId, customer_id: c, kind: 'deposit' };
      return (await trx.insertInto('sales').values(sale).returning('id').executeTakeFirstOrThrow()).id;
    });
    return startOnlinePay(c, saleId, '0');
  });

  // A tip after a prepaid visit, charged on its own.
  app.post('/customer/appointments/:id/tip', async (req) => {
    const c = await signedIn(req);
    const { id: apptId } = z.object({ id }).parse(req.params);
    const { tip } = Tip.parse(req.body);
    if (Number(tip) <= 0) throw httpError(400, 'enter a tip');
    const { rows } = await sql<{ tip_due: boolean; staff_id: string }>`${visits(c)} and a.id = ${apptId}`.execute(db);
    if (!rows[0]?.tip_due) throw httpError(404, 'no tip to add for this visit');
    const { tenant_id } = await db.selectFrom('appointments').select('tenant_id').where('id', '=', apptId).executeTakeFirstOrThrow();
    const saleId = await withTenant(tenant_id, 'customer', async (trx) => {
      await trx.selectFrom('appointments').select('id').where('id', '=', apptId).forUpdate().execute(); // one tip per visit
      const open = await trx.selectFrom('sales').select('id').where('appointment_id', '=', apptId).where('kind', '=', 'tip').where('status', '=', 'open').executeTakeFirst();
      if (open) return open.id;
      const sale = { subtotal: '0', tax: '0', tip, total: tip, date: await shopToday(trx), staff_id: rows[0].staff_id, method: 'card', appointment_id: apptId, customer_id: c, kind: 'tip' };
      return (await trx.insertInto('sales').values(sale).returning('id').executeTakeFirstOrThrow()).id;
    });
    return startOnlinePay(c, saleId, tip);
  });
}
