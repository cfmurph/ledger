import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { customerOf, httpError, run } from './auth.js';
import { db, withTenant } from './db.js';
import type { DB } from './db-types.js';
import { date, id } from './entries.js';
import { fromMinutes, slots, toMinutes } from './shop/slots.js';

type Trx = Transaction<DB>;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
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
  'cf-turnstile-response': z.string().max(4096).optional(), // the captcha widget adds this to the form
});

/** Cloudflare Turnstile: checks a person, not a script, filled in the booking form. Off when TURNSTILE_SECRET_KEY isn't set (local dev). */
async function checkCaptcha(token: string | undefined, ip: string) {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) return;
  if (!token) throw httpError(400, "please tick the box to show you're not a robot");
  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: new URLSearchParams({ secret, response: token, remoteip: ip }) });
  const { success } = (await res.json()) as { success: boolean };
  if (!success) throw httpError(400, 'the robot check expired; please try again');
}

type Slot = Pick<z.infer<typeof Booking>, 'service_id' | 'staff_id' | 'date' | 'time' | 'name' | 'phone' | 'email'>;

/** Books a free time for a barber, inside the shop's transaction. Used by the booking page and by a customer moving a visit. */
export async function bookSlot(trx: Trx, b: Slot, customerId: string | null, token: string) {
  await checkDay(trx, b.date);
  // Locking the barber serializes bookings for them: two customers racing for one slot can't both get it.
  const staff = await trx.selectFrom('staff').select(['id', 'name']).where('id', '=', b.staff_id).where('active', '=', true).forUpdate().executeTakeFirst();
  const service = await activeService(trx, b.service_id);
  if (!staff || !service) throw httpError(404, 'barber or service not found');
  const free = (await freeSlots(trx, [staff.id], b.date, service.minutes)).get(staff.id)!;
  if (!free.includes(toMinutes(b.time))) throw httpError(409, 'that time was just taken; pick another');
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
      cancel_token_hash: sha256(token),
      customer_id: customerId,
    })
    .returning(['id', 'starts_at'])
    .executeTakeFirstOrThrow();
  return { ...row, date: b.date, time: b.time, staff: staff.name, service: service.name };
}

export function bookingRoutes(app: FastifyInstance) {
  app.get('/public/:slug', (req) => {
    const { slug } = z.object({ slug: z.string() }).parse(req.params);
    return asShop(slug, async (trx) => ({
      shop: await trx.selectFrom('tenants').select(['name', 'timezone']).executeTakeFirstOrThrow(),
      captcha: process.env.TURNSTILE_SITE_KEY ?? null, // public by design: the widget needs it
      services: await trx.selectFrom('services').select(['id', 'name', 'minutes', 'price']).where('active', '=', true).orderBy('name').execute(),
      staff: await trx
        .selectFrom('staff')
        .select(['id', 'name'])
        .where('active', '=', true)
        .where('id', 'in', (qb) => qb.selectFrom('staff_hours').select('staff_id'))
        .orderBy('name')
        .execute(),
    }));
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

  app.post('/public/:slug/appointments', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { slug } = z.object({ slug: z.string() }).parse(req.params);
    const b = Booking.parse(req.body);
    const customerId = await customerOf(req);
    if (customerId) {
      // Signed in: the emailed code already proved a person, and the booking goes on their account.
      const c = await db.selectFrom('customers').select('email').where('id', '=', customerId).executeTakeFirstOrThrow();
      b.email ||= c.email;
    } else await checkCaptcha(b['cf-turnstile-response'], req.ip);
    const token = randomBytes(24).toString('base64url');
    const appt = await asShop(slug, (trx) => bookSlot(trx, b, customerId ?? null, token));
    if (customerId) {
      await db
        .updateTable('customers')
        .set({ name: sql`coalesce(name, ${b.name})`, phone: sql`coalesce(phone, ${b.phone})` })
        .where('id', '=', customerId)
        .execute();
      await sql`insert into customer_shops (customer_id, tenant_id) select ${customerId}, id from tenants where slug = ${slug} on conflict do nothing`.execute(db);
    }
    return reply.code(201).send({ ...appt, cancel_token: token });
  });

  // The cancel link carries a secret token, so this needs no shop or sign-in. Only future bookings can be cancelled.
  app.post('/public/appointments/cancel', async (req) => {
    const { token } = z.object({ token: z.string().min(10).max(100) }).parse(req.body);
    const row = await db
      .updateTable('appointments')
      .set({ status: 'cancelled' })
      .where('cancel_token_hash', '=', sha256(token))
      .where('status', '=', 'booked')
      .where('starts_at', '>', sql<Date>`now()`)
      .returning('id')
      .executeTakeFirst();
    if (!row) throw httpError(404, 'booking not found, already cancelled or already started');
    return { cancelled: true };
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

  app.post('/appointments/:id/status', async (req) => {
    const { id: apptId } = z.object({ id }).parse(req.params);
    const { status } = z.object({ status: z.enum(['no_show', 'cancelled', 'booked']) }).parse(req.body);
    const s = req.session!;
    return run(
      req,
      async (trx) => {
        const row = await trx
          .updateTable('appointments')
          .set({ status })
          .where('id', '=', apptId)
          .where('status', '<>', 'done')
          .$if(s.role === 'barber', (qb) => qb.where('staff_id', '=', s.staffId ?? '0'))
          .returning(['id', 'status'])
          .executeTakeFirst();
        if (!row) throw httpError(404, `appointment ${apptId} not found or already checked out`);
        return row;
      },
      ['owner', 'barber'],
    );
  });
}
