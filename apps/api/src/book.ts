import type { FastifyInstance } from 'fastify';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { customerOf, httpError, run } from './auth.js';
import { isReadOnly } from './billing.js';
import { db, withTenant } from './db.js';
import type { DB } from './db-types.js';
import { depositStatus, HOLD_MINUTES, keepDeposit, releaseHold, returnDeposit, unkeepDeposit } from './deposits.js';
import { date, id } from './entries.js';
import { notifyTip } from './notify.js';
import { voidOpenSales } from './sales.js';
import { onlinePayOn } from './stripe-client.js';
import { textsOn } from './text.js';
import { fromMinutes, slots, toMinutes } from './shop/slots.js';

type Trx = Transaction<DB>;
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const BOOK_DAYS_AHEAD = 60;

/** Runs fn as the shop behind a public booking slug. RLS still scopes every query to that shop. */
async function asShop<T>(slug: string, fn: (trx: Trx) => Promise<T>) {
  const t = await db.selectFrom('tenants').select('id').where('slug', '=', slug).executeTakeFirst();
  if (!t) throw httpError(404, 'shop not found');
  return withTenant(t.id, 'public', fn);
}

/** The shop's today and current minute, in its own time zone. */
async function shopNow(trx: Trx) {
  const { rows } = await sql<{ today: string; minute: number }>`
    select (now() at time zone timezone)::date::text as today,
           (extract(hour from now() at time zone timezone) * 60 + extract(minute from now() at time zone timezone))::int as minute
    from tenants`.execute(trx);
  return rows[0];
}

/** Free start times on `day` for each barber, for a service of `minutes`. */
async function freeSlots(trx: Trx, staffIds: string[], day: string, minutes: number) {
  if (!staffIds.length) return new Map<string, number[]>();
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  const hours = await trx.selectFrom('staff_hours').selectAll().where('staff_id', 'in', staffIds).where('weekday', '=', weekday).execute();
  // Bookings as wall-clock minutes after the shop's local midnight on `day`.
  const { rows: booked } = await sql<{ staff_id: string; s: number; e: number }>`
    select a.staff_id,
           (extract(epoch from (a.starts_at at time zone t.timezone) - ${day}::timestamp) / 60)::int as s,
           (extract(epoch from (a.ends_at at time zone t.timezone) - ${day}::timestamp) / 60)::int as e
    from appointments a cross join tenants t
    where a.staff_id in (${sql.join(staffIds)}) and a.status in ('booked', 'done')
      and a.starts_at < (${day}::date + 1)::timestamp at time zone t.timezone
      and a.ends_at > ${day}::timestamp at time zone t.timezone`.execute(trx);
  const now = await shopNow(trx);
  const after = day === now.today ? now.minute : 0;
  return new Map(
    staffIds.map((sid) => {
      const h = hours.find((x) => x.staff_id === sid);
      const mine = booked.filter((b) => b.staff_id === sid).map((b) => [b.s, b.e] as [number, number]);
      return [sid, slots(h && { start: toMinutes(h.start_time), end: toMinutes(h.end_time) }, mine, minutes, { after })];
    }),
  );
}

async function checkDay(trx: Trx, day: string) {
  const { today } = await shopNow(trx);
  const last = new Date(`${today}T00:00:00Z`);
  last.setUTCDate(last.getUTCDate() + BOOK_DAYS_AHEAD);
  if (day < today || day > last.toISOString().slice(0, 10)) throw httpError(400, `book between today and ${BOOK_DAYS_AHEAD} days ahead`);
}

const activeService = (trx: Trx, serviceId: string) =>
  trx.selectFrom('services').selectAll().where('id', '=', serviceId).where('active', '=', true).executeTakeFirst();

const Booking = z.object({
  service_id: id,
  staff_id: id,
  date,
  time,
  name: z.string().trim().min(1).max(100),
  phone: z.string().trim().regex(/^[\d\s()+.-]{7,30}$/, 'enter a phone number'),
  email: z.union([z.literal(''), z.string().trim().toLowerCase().pipe(z.email())]).optional(),
  text_ok: z.boolean().default(false), // agreed to a text reminder
});
type Slot = z.infer<typeof Booking>;

/** Shops can ask for a deposit once Stripe has approved them to take cards; until then their services book without one. */
const asksDeposits = (t: { stripe_ready: boolean }) => t.stripe_ready && onlinePayOn();

/** The deposit a visit carries, and how many hours before it a customer can still cancel and get it back. */
type Terms = { deposit: string; cancel_hours: number };

/**
 * Books a free time for a barber, inside the shop's transaction: customers in the app, staff for phone-ins, and moved visits.
 * `terms`: 'ask' holds the time until the service's deposit is paid; a moved visit brings its own, already paid.
 */
export async function bookSlot(trx: Trx, b: Slot, customerId: string | null, terms?: 'ask' | Terms) {
  await checkDay(trx, b.date);
  // Locking the barber serializes bookings for them: two customers racing for one slot can't both get it.
  const staff = await trx.selectFrom('staff').select(['id', 'name']).where('id', '=', b.staff_id).where('active', '=', true).forUpdate().executeTakeFirst();
  const service = await activeService(trx, b.service_id);
  if (!staff || !service) throw httpError(404, 'barber or service not found');
  const free = (await freeSlots(trx, [staff.id], b.date, service.minutes)).get(staff.id)!;
  if (!free.includes(toMinutes(b.time))) throw httpError(409, 'that time was just taken; pick another');
  let deposit: Terms = { deposit: '0', cancel_hours: 0 };
  if (terms === 'ask') {
    const t = await trx.selectFrom('tenants').select(['stripe_ready', 'cancel_hours']).executeTakeFirstOrThrow();
    if (asksDeposits(t)) deposit = { deposit: service.deposit, cancel_hours: t.cancel_hours };
  } else if (terms) deposit = { deposit: terms.deposit, cancel_hours: terms.cancel_hours };
  const hold = terms === 'ask' && Number(deposit.deposit) > 0;
  const start = sql<string>`((${b.date}::date + ${b.time}::time) at time zone (select timezone from tenants))`;
  const row = await trx
    .insertInto('appointments')
    .values({
      staff_id: staff.id,
      service_id: service.id,
      starts_at: start,
      ends_at: sql<string>`${start} + make_interval(mins => ${service.minutes})`,
      customer_name: b.name,
      phone: b.phone,
      email: b.email || null,
      customer_id: customerId,
      text_ok: b.text_ok,
      ...(Number(deposit.deposit) > 0 && deposit),
      ...(hold && { hold_until: sql<string>`now() + make_interval(mins => ${HOLD_MINUTES})` }),
    })
    .returning(['id', 'starts_at'])
    .returning(sql<boolean>`starts_at - make_interval(hours => cancel_hours) > now()`.as('refundable'))
    .executeTakeFirstOrThrow();
  const { refundable, ...made } = row;
  return { ...made, ...(hold && { deposit: { amount: deposit.deposit, minutes: HOLD_MINUTES, cancel_hours: deposit.cancel_hours, refundable } }), date: b.date, time: b.time, staff: staff.name, service: service.name };
}

export function bookingRoutes(app: FastifyInstance) {
  app.get('/public/:slug', (req) => {
    const { slug } = z.object({ slug: z.string() }).parse(req.params);
    return asShop(slug, async (trx) => {
      const deposits = asksDeposits(await trx.selectFrom('tenants').select('stripe_ready').executeTakeFirstOrThrow());
      return {
        shop: await trx
          .selectFrom('tenants')
          .select(['name', 'timezone', 'text_reminders', 'cancel_hours'])
          .executeTakeFirstOrThrow()
          .then(({ text_reminders, ...t }) => ({ ...t, texts: text_reminders && textsOn() })),
        services: (await trx.selectFrom('services').select(['id', 'name', 'minutes', 'price', 'deposit']).where('active', '=', true).orderBy('name').execute()).map((s) => ({ ...s, deposit: deposits ? s.deposit : '0' })),
        staff: await trx
          .selectFrom('staff')
          .select(['id', 'name'])
          .where('active', '=', true)
          .where('id', 'in', (qb) => qb.selectFrom('staff_hours').select('staff_id'))
          .orderBy('name')
          .execute(),
      };
    });
  });

  // Without a barber: each time goes to the first barber free then ("anyone").
  app.get('/public/:slug/slots', (req) => {
    const { slug } = z.object({ slug: z.string() }).parse(req.params);
    const q = z.object({ service: id, staff: id.optional(), date }).parse(req.query);
    return asShop(slug, async (trx) => {
      await checkDay(trx, q.date);
      const service = await activeService(trx, q.service);
      if (!service) throw httpError(404, 'service not found');
      const staff = await trx.selectFrom('staff').select('id').where('active', '=', true).$if(!!q.staff, (qb) => qb.where('id', '=', q.staff!)).orderBy('name').execute();
      const free = await freeSlots(trx, staff.map((s) => s.id), q.date, service.minutes);
      const first = new Map<number, string>();
      for (const [sid, times] of free) for (const t of times) if (!first.has(t)) first.set(t, sid);
      return [...first].sort(([a], [b]) => a - b).map(([t, sid]) => ({ time: fromMinutes(t), staff_id: sid }));
    });
  });

  // Customers book in the app or on the booking page, signed in; the emailed code proved a person, and the visit goes on their account.
  app.post('/public/:slug/appointments', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { slug } = z.object({ slug: z.string() }).parse(req.params);
    const b = Booking.parse(req.body);
    const customerId = await customerOf(req);
    if (!customerId) throw httpError(401, 'please sign in to book');
    b.email ||= (await db.selectFrom('customers').select('email').where('id', '=', customerId).executeTakeFirstOrThrow()).email;
    const shop = await db.selectFrom('tenants').select('id').where('slug', '=', slug).executeTakeFirst();
    if (shop && (await isReadOnly(shop.id))) throw httpError(400, "this shop isn't taking bookings online right now; call them to book");
    // They went back to change something: let go of the time they were about to pay a deposit for, unless that's going through.
    if (shop) {
      const unpaid = await db.selectFrom('appointments').select('id').where('tenant_id', '=', shop.id).where('customer_id', '=', customerId).where('status', '=', 'booked').where('hold_until', 'is not', null).execute();
      for (const a of unpaid) await releaseHold(shop.id, a.id).catch((err) => req.log.error(err));
    }
    const appt = await asShop(slug, (trx) => bookSlot(trx, b, customerId, 'ask'));
    await db
      .updateTable('customers')
      .set({ name: sql`coalesce(name, ${b.name})`, phone: sql`coalesce(phone, ${b.phone})` })
      .where('id', '=', customerId)
      .execute();
    await sql`insert into customer_shops (customer_id, tenant_id) select ${customerId}, id from tenants where slug = ${slug} on conflict do nothing`.execute(db);
    return reply.code(201).send(appt);
  });

  // Staff book phone-ins and walk-ins. An email links the visit to the customer's account: now if they have one (they
  // proved the email is theirs to get it), or else when they first sign in.
  app.post('/appointments', async (req, reply) => {
    const b = Booking.parse(req.body);
    const s = req.session!;
    if (s.role === 'barber' && b.staff_id !== s.staffId) throw httpError(403, 'barbers book only themselves');
    const customer = b.email ? await db.selectFrom('customers').select('id').where('email', '=', b.email).executeTakeFirst() : undefined;
    const appt = await run(req, (trx) => bookSlot(trx, b, customer?.id ?? null), ['owner', 'barber']);
    if (customer) await db.insertInto('customer_shops').values({ customer_id: customer.id, tenant_id: s.tenantId }).onConflict((oc) => oc.doNothing()).execute();
    return reply.code(201).send(appt);
  });

  // Staff calendar: one day of bookings in shop-local times. Barbers see their own.
  app.get('/appointments', (req) => {
    const q = z.object({ date: date.optional() }).parse(req.query);
    const s = req.session!;
    return run(
      req,
      async (trx) => {
        const day = q.date ?? (await shopNow(trx)).today;
        const { rows } = await sql`
          select a.id, a.staff_id, a.service_id, a.status, a.customer_name, a.phone, a.email, a.sale_id,
                 exists (select 1 from sales where appointment_id = a.id and kind = 'prepay' and status = 'paid') as prepaid,
                 a.deposit,
                 ${depositStatus} as deposit_status,
                 (select max(d.id) from sales d where d.appointment_id = a.id and d.kind = 'deposit' and d.status = 'paid') as deposit_sale_id,
                 sv.name as service, to_char(a.starts_at at time zone t.timezone, 'HH24:MI') as start,
                 to_char(a.ends_at at time zone t.timezone, 'HH24:MI') as end
          from appointments a join services sv on sv.id = a.service_id cross join tenants t
          where a.starts_at >= ${day}::timestamp at time zone t.timezone
            and a.starts_at < (${day}::date + 1)::timestamp at time zone t.timezone
            and a.status <> 'cancelled'
            and (${s.role} <> 'barber' or a.staff_id = ${s.staffId ?? '0'})
          order by a.starts_at`.execute(trx);
        return { date: day, appointments: rows };
      },
      ['owner', 'barber'],
    );
  });

  // Staff mark no-shows (and undo them), which keeps the deposit; cancel, which gives it back, as it's the shop's doing;
  // or mark a visit prepaid in the app done. Other visits are done by checking them out.
  app.post('/appointments/:id/status', async (req) => {
    const { id: apptId } = z.object({ id }).parse(req.params);
    const { status } = z.object({ status: z.enum(['no_show', 'cancelled', 'booked', 'done']) }).parse(req.body);
    const s = req.session!;
    if (status === 'cancelled' || status === 'no_show') {
      const theirs = await run(req, (trx) => trx.selectFrom('appointments').select('id').where('id', '=', apptId).where('status', '<>', 'done').$if(s.role === 'barber', (qb) => qb.where('staff_id', '=', s.staffId ?? '0')).executeTakeFirst(), ['owner', 'barber']);
      if (!theirs) throw httpError(404, `appointment ${apptId} not found or already checked out`);
      await voidOpenSales(s.tenantId, `user:${s.userId}`, apptId);
      if (status === 'cancelled') await returnDeposit(s.tenantId, `user:${s.userId}`, apptId);
    }
    const row = await run(
      req,
      async (trx) => {
        const prepay = await trx.selectFrom('sales').select('id').where('appointment_id', '=', apptId).where('kind', '=', 'prepay').where('status', '=', 'paid').executeTakeFirst();
        if (status === 'done' && !prepay) throw httpError(400, 'check this visit out to finish it');
        if (status === 'cancelled' && prepay) throw httpError(400, 'this visit is prepaid; refund the sale first, or the customer can cancel it in the app for a refund');
        const row = await trx
          .updateTable('appointments')
          .set({ status, hold_until: null, ...(status === 'done' && { sale_id: prepay!.id }) })
          .where('id', '=', apptId)
          .where('status', '<>', 'done')
          .$if(s.role === 'barber', (qb) => qb.where('staff_id', '=', s.staffId ?? '0'))
          .returning(['id', 'status', 'customer_id'])
          .executeTakeFirst();
        if (!row) throw httpError(404, `appointment ${apptId} not found or already checked out`);
        if (status === 'no_show') await keepDeposit(trx, apptId);
        if (status === 'booked') await unkeepDeposit(trx, apptId);
        return row;
      },
      ['owner', 'barber'],
    );
    if (row.status === 'done' && row.customer_id) notifyTip(req.log, row.customer_id, apptId).catch((err) => req.log.error(err));
    return { id: row.id, status: row.status };
  });
}
