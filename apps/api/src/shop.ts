import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { hashPassword, httpError, run } from './auth.js';
import { checkStaffLimit } from './billing.js';
import { db } from './db.js';
import { id } from './entries.js';

const price = z.string().regex(/^\d{1,15}(\.\d{1,4})?$/); // non-negative money string
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const IdParams = z.object({ id });
const everyone = ['owner', 'barber'] as const;

const StaffBody = z.object({
  name: z.string().trim().min(1).max(100),
  pay_type: z.enum(['commission', 'booth_rent', 'hourly']),
  commission_pct: z.string().regex(/^\d{1,3}(\.\d{1,2})?$/).default('0'),
  commission_cap: price.nullable().default(null), // the shop's most per month from a commission barber; null: no cap
  rent_amount: price.default('0'),
  hourly_rate: price.default('0'),
  ei_applies: z.boolean().default(true), // a chair renter who does hair: the shop pays their EI
  active: z.boolean().default(true),
  hours: z.array(z.object({ weekday: z.number().int().min(0).max(6), start_time: time, end_time: time })).max(7).default([]),
});
const ServiceBody = z.object({
  name: z.string().trim().min(1).max(100),
  minutes: z.number().int().min(5).max(600),
  price,
  taxable: z.boolean().default(true), // haircuts carry GST
  deposit: z.string().regex(/^(\d{1,6}(\.\d{1,2})?)?$/, 'enter the deposit in dollars and cents').default('0').transform((s) => s || '0'), // to book online
  active: z.boolean().default(true),
});
const ProductBody = z.object({
  sku: z.string().trim().max(50).transform((s) => s || null).nullable().default(null),
  name: z.string().trim().min(1).max(100),
  price,
  taxable: z.boolean().default(true),
  reorder_at: z.number().int().min(0).default(0),
  active: z.boolean().default(true),
});

export function shopRoutes(app: FastifyInstance) {
  app.get('/staff', (req) =>
    run(
      req,
      async (trx) => {
        const staff = await trx.selectFrom('staff').selectAll().orderBy('name').execute();
        const hours = await trx.selectFrom('staff_hours').selectAll().orderBy('weekday').execute();
        const me = req.session!;
        // Barbers see colleagues' names and hours for the calendar, but only their own pay.
        const shown = me.role === 'barber' ? staff.map((s) => (s.id === me.staffId ? s : { id: s.id, name: s.name, active: s.active })) : staff;
        return shown.map((s) => ({ ...s, hours: hours.filter((h) => h.staff_id === s.id) }));
      },
      [...everyone],
    ),
  );

  // Create (no id) or update (id): the row and its weekly hours, replaced together.
  const saveStaff = (staffId?: string) => async (req: Parameters<typeof run>[0]) => {
    const { hours, ...b } = StaffBody.parse(req.body);
    if (new Set(hours.map((h) => h.weekday)).size < hours.length) throw httpError(400, 'one shift per weekday');
    return run(req, async (trx) => {
      const before = staffId && (await trx.selectFrom('staff').select('active').where('id', '=', staffId).executeTakeFirst());
      const row = staffId
        ? await trx.updateTable('staff').set(b).where('id', '=', staffId).returningAll().executeTakeFirst()
        : await trx.insertInto('staff').values(b).returningAll().executeTakeFirstOrThrow();
      if (!row) throw httpError(404, `staff ${staffId} not found`);
      if (row.active && !(before && before.active)) await checkStaffLimit(trx);
      await trx.deleteFrom('staff_hours').where('staff_id', '=', row.id).execute();
      if (hours.length) await trx.insertInto('staff_hours').values(hours.map((h) => ({ ...h, staff_id: row.id }))).execute();
      return { ...row, hours };
    });
  };
  app.post('/staff', async (req, reply) => reply.code(201).send(await saveStaff()(req)));
  app.put('/staff/:id', (req) => saveStaff(IdParams.parse(req.params).id)(req));

  // Gives a barber their own sign-in. Users aren't visible to ledger_app, so the staff row is checked through RLS first.
  app.post('/staff/:id/login', async (req, reply) => {
    const { id: staffId } = IdParams.parse(req.params);
    const b = z.object({ email: z.string().trim().toLowerCase().pipe(z.email()), password: z.string().min(8).max(200) }).parse(req.body);
    const staff = await run(req, (trx) => trx.selectFrom('staff').select(['id', 'tenant_id']).where('id', '=', staffId).executeTakeFirst());
    if (!staff) throw httpError(404, `staff ${staffId} not found`);
    if (await db.selectFrom('users').select('id').where('email', '=', b.email).executeTakeFirst()) throw httpError(409, 'that email already has a login');
    await db
      .insertInto('users')
      .values({ tenant_id: staff.tenant_id, staff_id: staff.id, email: b.email, password_hash: await hashPassword(b.password), role: 'barber' })
      .execute();
    return reply.code(201).send({ email: b.email });
  });

  /** Stripe won't charge under 50 cents, and a deposit can't come to more than the visit. */
  const checkDeposit = (b: { price: string; deposit?: string }) => {
    const d = Number(b.deposit ?? 0);
    if (d && (d < 1 || d > Number(b.price))) throw httpError(400, 'a deposit is at least $1, and no more than the price');
  };
  for (const [path, Body] of [
    ['services', ServiceBody],
    ['products', ProductBody],
  ] as const) {
    // One table name for Kysely's types; both tables share this route shape.
    const table = path as 'services';
    if (path === 'services') app.get(`/${path}`, (req) => run(req, (trx) => trx.selectFrom(table).selectAll().orderBy('name').execute(), [...everyone]));
    app.post(`/${path}`, async (req, reply) => {
      const b = Body.parse(req.body) as z.infer<typeof ServiceBody>;
      checkDeposit(b);
      return reply.code(201).send(await run(req, (trx) => trx.insertInto(table).values(b).returningAll().executeTakeFirstOrThrow()));
    });
    app.put(`/${path}/:id`, async (req, reply) => {
      const { id: rowId } = IdParams.parse(req.params);
      const b = Body.parse(req.body) as z.infer<typeof ServiceBody>;
      checkDeposit(b);
      const row = await run(req, (trx) => trx.updateTable(table).set(b).where('id', '=', rowId).returningAll().executeTakeFirst());
      return row ?? reply.code(404).send({ error: `${path.slice(0, -1)} ${rowId} not found` });
    });
  }

  // Products with stock on hand (from stock_moves).
  app.get('/products', (req) =>
    run(
      req,
      (trx) =>
        trx
          .selectFrom('products')
          .innerJoin('product_stock', 'product_stock.product_id', 'products.id')
          .selectAll('products')
          .select('product_stock.on_hand')
          .orderBy('name')
          .execute(),
      [...everyone],
    ),
  );
}
