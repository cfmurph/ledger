import type { FastifyInstance } from 'fastify';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { httpError, run, type Session } from './auth.js';
import type { DB } from './db-types.js';
import { createEntry, date, id } from './entries.js';
import { withTenant } from './db.js';
import { SHOP_ACCOUNTS, type ShopAccount } from './shop/accounts.js';
import { amountDue, commissionFor, fromUnits, nonZero, priceSale, saleEntry, toUnits, type Method, type Pay } from './shop/post.js';
import type Stripe from 'stripe';
import { on, stripe } from './stripe-client.js';

type Trx = Transaction<DB>;
const price = z.string().regex(/^\d{1,15}(\.\d{1,4})?$/);
const IdParams = z.object({ id });

export const SaleBody = z.object({
  staff_id: id.optional(), // barbers always sell as themselves
  customer: z.string().trim().max(100).optional(),
  items: z
    .array(z.object({ service_id: id.optional(), product_id: id.optional(), qty: z.number().int().min(1).max(999).default(1) }))
    .min(1)
    .max(50)
    .refine((items) => items.every((i) => !!i.service_id !== !!i.product_id), 'each item is a service or a product'),
  tip: price.default('0'),
  method: z.enum(['cash', 'card', 'etransfer']), // cash and e-transfer are paid on the spot; card waits for Stripe
  appointment_id: id.optional(), // checking out a booking marks it done
  key: z.uuid().optional(), // one per sale: a retry after a lost reply gets the sale already made
});

/** The shop's account ids by role; adds any standard account the shop doesn't have yet (shops made before it existed). */
export async function shopAccounts(trx: Trx) {
  const all = Object.values(SHOP_ACCOUNTS);
  const find = () => trx.selectFrom('accounts').select(['id', 'code']).where('code', 'in', all.map((a) => a.code)).execute();
  let rows = await find();
  const missing = all.filter((a) => !rows.some((r) => r.code === a.code));
  if (missing.length) {
    // Two first requests at once: the second one's insert skips what the first just added.
    await trx.insertInto('accounts').values(missing).onConflict((oc) => oc.doNothing()).execute();
    rows = await find();
  }
  const byCode = new Map(rows.map((r) => [r.code, r.id]));
  return Object.fromEntries(Object.entries(SHOP_ACCOUNTS).map(([role, a]) => [role, byCode.get(a.code)!])) as Record<ShopAccount, string>;
}

/** Posted balance (debit +, credit −) of each account code, optionally for one barber and up to a date. */
export async function balances(trx: Trx, codes: string[], opts: { staffId?: string; asOf?: string } = {}) {
  const { rows } = await sql<{ code: string; balance: string }>`
    select a.code, sum(l.amount) as balance from journal_lines l
    join journal_entries e on e.id = l.entry_id and e.status = 'posted' join accounts a on a.id = l.account_id
    where a.code in (${sql.join(codes)})
      and (${opts.staffId ?? null}::bigint is null or l.staff_id = ${opts.staffId ?? null}::bigint)
      and (${opts.asOf ?? null}::date is null or e.date <= ${opts.asOf ?? null}::date)
    group by a.code`.execute(trx);
  return (code: string) => toUnits(String(rows.find((r) => r.code === code)?.balance ?? '0'));
}

/** Today in the shop's time zone (the server runs in UTC). */
export const shopToday = async (trx: Trx) =>
  (await sql<{ d: string }>`select (now() at time zone timezone)::date::text as d from tenants`.execute(trx)).rows[0].d;

/** Adds stock and moves the product's average cost: (on hand × avg + qty × cost) / (on hand + qty). */
async function addStock(trx: Trx, m: { productId: string; qty: number; unitCost: string; kind: 'receive' | 'refund'; date: string; saleId?: string; key?: string }) {
  const p = await trx.selectFrom('products').select('id').where('id', '=', m.productId).forUpdate().executeTakeFirst();
  if (!p) throw httpError(404, `product ${m.productId} not found`);
  // Negative stock (oversold) counts as zero so a later receipt isn't priced off a phantom.
  await sql`
    update products p set avg_cost = round((greatest(s.on_hand, 0) * p.avg_cost + ${m.qty} * ${m.unitCost}::numeric) / (greatest(s.on_hand, 0) + ${m.qty}), 4)
    from product_stock s where s.product_id = p.id and p.id = ${m.productId}`.execute(trx);
  return trx
    .insertInto('stock_moves')
    .values({ product_id: m.productId, qty: m.qty, unit_cost: m.unitCost, kind: m.kind, date: m.date, sale_id: m.saleId ?? null, key: m.key ?? null })
    .returning('id')
    .executeTakeFirstOrThrow();
}

/** Prices the items from the catalog and records an open sale. */
export async function createSale(trx: Trx, b: z.infer<typeof SaleBody>, s: Pick<Session, 'role' | 'staffId'>, kind: 'sale' | 'prepay' = 'sale') {
  const staffId = s.role === 'barber' ? s.staffId : b.staff_id;
  if (!staffId) throw httpError(400, s.role === 'barber' ? 'your sign-in is not linked to a barber' : 'choose a barber');
  const staff = await trx.selectFrom('staff').selectAll().where('id', '=', staffId).executeTakeFirst();
  if (!staff) throw httpError(404, `barber ${staffId} not found`);

  const ids = (k: 'service_id' | 'product_id') => b.items.flatMap((i) => (i[k] ? [i[k]] : []));
  const services = ids('service_id').length ? await trx.selectFrom('services').selectAll().where('id', 'in', ids('service_id')).where('active', '=', true).execute() : [];
  const products = ids('product_id').length ? await trx.selectFrom('products').selectAll().where('id', 'in', ids('product_id')).where('active', '=', true).execute() : [];

  const lines = b.items.map((i) => {
    const item = i.service_id ? services.find((x) => x.id === i.service_id) : products.find((x) => x.id === i.product_id);
    if (!item) throw httpError(400, `${i.service_id ? 'service' : 'product'} ${i.service_id ?? i.product_id} is not for sale`);
    return {
      service_id: i.service_id ?? null,
      product_id: i.product_id ?? null,
      name: item.name,
      qty: i.qty,
      unit_price: item.price,
      amount: fromUnits(toUnits(item.price) * BigInt(i.qty)),
      taxable: item.taxable,
      unit_cost: 'avg_cost' in item ? item.avg_cost : null,
    };
  });

  // Only a GST-registered shop may charge GST.
  const t = await trx.selectFrom('tenants').select(['gst_number', 'sales_tax_rate']).executeTakeFirstOrThrow();
  const totals = priceSale(lines, t.gst_number ? t.sales_tax_rate : '0', b.tip);
  if (toUnits(totals.total) <= 0n) throw httpError(400, 'nothing to charge');
  let customerId: string | null = null;
  if (b.appointment_id) {
    const booked = await trx
      .selectFrom('appointments')
      .select(['id', 'customer_id'])
      .where('id', '=', b.appointment_id)
      .where('staff_id', '=', staffId)
      .where('status', '=', 'booked')
      .executeTakeFirst();
    if (!booked) throw httpError(400, `appointment ${b.appointment_id} isn't an open booking for this barber`);
    const prepaid = await trx.selectFrom('sales').select('id').where('appointment_id', '=', booked.id).where('kind', '=', 'prepay').where('status', '=', 'paid').executeTakeFirst();
    if (prepaid) throw httpError(400, 'this visit is already prepaid in the app; mark it done on the calendar');
    customerId = booked.customer_id; // the receipt shows up in the customer's account
  }
  // A deposit paid when booking comes off this bill, unless the shop has already kept it.
  const held = b.appointment_id && kind === 'sale' ? await trx.selectFrom('sales').select(['id', 'total']).where('appointment_id', '=', b.appointment_id).where('kind', '=', 'deposit').where('status', '=', 'paid').where('kept_entry_id', 'is', null).executeTakeFirst() : undefined;
  if (held && toUnits(held.total) > toUnits(totals.total)) throw httpError(400, `this comes to less than the $${Number(held.total).toFixed(2)} deposit; refund the deposit on the calendar, then check out`);
  if (b.appointment_id) await trx.updateTable('appointments').set({ hold_until: null }).where('id', '=', b.appointment_id).execute(); // they came: don't let the time go

  const sale = await trx
    .insertInto('sales')
    .values({ ...totals, date: await shopToday(trx), staff_id: staffId, customer: b.customer || null, method: b.method, appointment_id: b.appointment_id ?? null, customer_id: customerId, kind, key: b.key ?? null, ...(held && { deposit: held.total, deposit_sale_id: held.id }) })
    .returningAll()
    .executeTakeFirstOrThrow();
  await trx.insertInto('sale_lines').values(lines.map((l) => ({ ...l, sale_id: sale.id }))).execute();
  return sale;
}

type OpenSale = { id: string; stripe_pi: string | null; stripe_account_id: string | null };
/** Calls off an unpaid sale, at Stripe first, so the customer can't still pay it. */
async function voidSale(tenantId: string, actor: string, s: OpenSale) {
  if (s.stripe_pi) {
    const { stripe_reader_id: reader } = await withTenant(tenantId, actor, (trx) => trx.selectFrom('tenants').select('stripe_reader_id').executeTakeFirstOrThrow());
    const options = on(s.stripe_account_id);
    try {
      // Clear the card reader too, if it's this sale it's asking for.
      const showing = reader && (await stripe().terminal.readers.retrieve(reader, {}, options));
      if (showing && !('deleted' in showing) && showing.action?.process_payment_intent?.payment_intent === s.stripe_pi && showing.action.status === 'in_progress')
        await stripe().terminal.readers.cancelAction(reader, {}, options);
      await stripe().paymentIntents.cancel(s.stripe_pi, {}, options);
    } catch {
      throw httpError(409, "the card payment couldn't be cancelled; it may be going through, so check again in a minute");
    }
  }
  const { numUpdatedRows } = await withTenant(tenantId, actor, (trx) =>
    trx.updateTable('sales').set({ status: 'void' }).where('id', '=', s.id).where('status', '=', 'open').where('stripe_pi', 'is not distinct from', s.stripe_pi).executeTakeFirst(),
  );
  // Paid, or a payment was started, since it was read: calling it off now would leave that payment live.
  if (!numUpdatedRows) throw httpError(409, 'the customer is paying this right now; check again in a minute');
}

/** Calls off a visit's unfinished payments, before it's rung up again or cancelled. `staffId`: only if the visit is theirs. */
export async function voidOpenSales(tenantId: string, actor: string, apptId: string, staffId?: string) {
  const open = await withTenant(tenantId, actor, (trx) =>
    trx
      .selectFrom('sales')
      .select(['id', 'stripe_pi', 'stripe_account_id'])
      .where('appointment_id', '=', apptId)
      .where('status', '=', 'open')
      .where('kind', '<>', 'tip')
      .$if(!!staffId, (qb) => qb.where('staff_id', '=', staffId!))
      .execute(),
  );
  for (const s of open) await voidSale(tenantId, actor, s);
}

/** A deposit has been paid: it's the customer's money until their visit, so there's no income or GST yet (Excise Tax Act, s. 168(9)). */
async function completeDeposit(trx: Trx, sale: { id: string; customer: string | null; total: string; appointment_id: string | null }) {
  const acct = await shopAccounts(trx);
  const today = await shopToday(trx);
  const entry = await createEntry(
    trx,
    { date: today, memo: `Deposit #${sale.id}${sale.customer ? ` · ${sale.customer}` : ''}`, externalId: `sale:${sale.id}`, source: 'shop', lines: [{ accountId: acct.stripe, amount: sale.total, description: 'Deposit (card)' }, { accountId: acct.deposits, amount: `-${sale.total}` }] },
    true,
  );
  await trx.updateTable('appointments').set({ hold_until: null }).where('id', '=', sale.appointment_id!).execute(); // the time is theirs
  return trx.updateTable('sales').set({ status: 'paid', date: today, entry_id: entry.id }).where('id', '=', sale.id).returningAll().executeTakeFirstOrThrow();
}

/** Marks an open sale paid, today: posts its journal entry and takes products out of stock. A paid sale is left alone. */
export async function completeSale(trx: Trx, saleId: string) {
  const sale = await trx.selectFrom('sales').selectAll().where('id', '=', saleId).forUpdate().executeTakeFirst();
  if (!sale) throw httpError(404, `sale ${saleId} not found`);
  if (sale.status !== 'open') return sale;
  if (sale.kind === 'deposit') return completeDeposit(trx, sale);
  const lines = await trx.selectFrom('sale_lines').selectAll().where('sale_id', '=', saleId).orderBy('id').execute();
  // Locking the barber: two of their sales paid at once can't both use the room left under the shop's cap.
  const staff = await trx.selectFrom('staff').selectAll().where('id', '=', sale.staff_id).forUpdate().executeTakeFirstOrThrow();
  const acct = await shopAccounts(trx);
  // A card sale can be paid days after it was rung up, when that day's books may be locked or its GST filed.
  const today = await shopToday(trx);
  const services = lines.filter((l) => l.service_id).reduce((t, l) => t + toUnits(l.amount), 0n);
  let commission: bigint | undefined;
  if (staff.pay_type === 'commission' && staff.commission_cap !== null) {
    // The shop's cut so far in the sale's month: services sold less commission, on this barber's paid sales.
    // shortcut: a refund lowers later months' totals only; commission already paid this month isn't recalculated.
    const { rows } = await sql<{ cut: string }>`
      select coalesce(sum(l.amount) filter (where l.service_id is not null), 0) - coalesce((select sum(commission) from sales
               where staff_id = ${staff.id} and status = 'paid' and date_trunc('month', date) = date_trunc('month', ${today}::date)), 0) as cut
      from sale_lines l join sales s on s.id = l.sale_id
      where s.staff_id = ${staff.id} and s.status = 'paid' and date_trunc('month', s.date) = date_trunc('month', ${today}::date)`.execute(trx);
    commission = commissionFor(services, staff.commission_pct, toUnits(staff.commission_cap), toUnits(String(rows[0].cut)));
  }

  const draft = saleEntry(
    sale,
    lines.map((l) => ({ kind: l.service_id ? 'service' : 'product', amount: l.amount, taxable: l.taxable, qty: l.qty, unitCost: l.unit_cost ?? undefined })),
    staff as Pay,
    sale.method as Method,
    commission,
  );
  const entry = await createEntry(
    trx,
    {
      date: today,
      memo: `Sale #${sale.id}${sale.customer ? ` · ${sale.customer}` : ''} · ${staff.name}`,
      externalId: `sale:${sale.id}`,
      source: 'shop',
      lines: draft.map((l) => ({ accountId: acct[l.account], amount: l.amount, description: l.description, staffId: l.staff ? sale.staff_id : undefined })),
    },
    true,
  );
  const sold = lines.filter((l) => l.product_id);
  if (sold.length)
    await trx
      .insertInto('stock_moves')
      .values(sold.map((l) => ({ product_id: l.product_id!, qty: -l.qty, unit_cost: l.unit_cost!, kind: 'sale', date: today, sale_id: sale.id })))
      .execute();
  // A prepay is paid before the cut, so the visit stays booked until the barber marks it done.
  // shortcut: a prepay's income, GST and commission are booked the day it's paid, not the day of the cut; use deferred revenue if the accountant asks.
  if (sale.appointment_id && sale.kind === 'sale')
    await trx.updateTable('appointments').set({ status: 'done', sale_id: sale.id }).where('id', '=', sale.appointment_id).where('status', '=', 'booked').execute();
  const paidCommission = draft.find((l) => l.account === 'commission')?.amount ?? '0';
  return trx.updateTable('sales').set({ status: 'paid', date: today, entry_id: entry.id, commission: paidCommission }).where('id', '=', saleId).returningAll().executeTakeFirstOrThrow();
}

/**
 * Refunds a card sale at Stripe. Interac debit can only be refunded with the customer's card on the reader, so that one is
 * started there and finishes later, by the charge.refunded webhook; returns true if so.
 */
async function refundAtStripe(sale: { id: string; tenant_id: string; stripe_pi: string; stripe_account_id: string | null }, readerId: string | null) {
  const options = on(sale.stripe_account_id);
  const charge = (await stripe().paymentIntents.retrieve(sale.stripe_pi, { expand: ['latest_charge'] }, options)).latest_charge as Stripe.Charge | string | null;
  const interac = charge && typeof charge === 'object' && charge.payment_method_details?.type === 'interac_present';
  if (!interac) {
    await stripe().refunds.create({ payment_intent: sale.stripe_pi }, { idempotencyKey: `refund:${sale.tenant_id}:${sale.id}`, ...options });
    return false;
  }
  if (!readerId) throw httpError(400, 'debit is refunded on the card reader, with the customer there; connect a reader in Settings first');
  await stripe().terminal.readers.refundPayment(readerId, { payment_intent: sale.stripe_pi }, options);
  return true;
}

/** Reverses a paid sale's entry and puts its products back in stock. */
export async function refundSale(trx: Trx, saleId: string) {
  const sale = await trx.selectFrom('sales').selectAll().where('id', '=', saleId).forUpdate().executeTakeFirst();
  if (!sale) throw httpError(404, `sale ${saleId} not found`);
  if (sale.status === 'refunded') return sale;
  if (sale.status !== 'paid' || !sale.entry_id) throw httpError(400, `sale ${saleId} isn't paid`);
  const today = await shopToday(trx);
  const { rows } = await sql<{ id: string }>`select reverse_entry(${sale.entry_id}, ${today}::date) as id`.execute(trx);
  // shortcut: a deposit refunded from Stripe's own dashboard after it went toward a bill leaves Customer deposits owing; fix that with a journal entry.
  if (sale.kept_entry_id) await sql`select reverse_entry(${sale.kept_entry_id}, ${today}::date)`.execute(trx); // a kept deposit, given back after all
  if (sale.kind === 'deposit') await trx.updateTable('appointments').set({ deposit: '0' }).where('id', '=', sale.appointment_id!).where('status', '=', 'booked').execute(); // the visit goes on without one
  const lines = await trx.selectFrom('sale_lines').selectAll().where('sale_id', '=', saleId).where('product_id', 'is not', null).execute();
  for (const l of lines) await addStock(trx, { productId: l.product_id!, qty: l.qty, unitCost: l.unit_cost!, kind: 'refund', date: today, saleId });
  return trx.updateTable('sales').set({ status: 'refunded', refund_entry_id: rows[0].id }).where('id', '=', saleId).returningAll().executeTakeFirstOrThrow();
}

/**
 * Refunds a paid sale: a card one at Stripe first (once, by idempotency key), then in the books. Stripe's charge.refunded webhook is then a no-op.
 * A deposit that went toward it goes back too. An Interac debit answers 'waiting', and finishes by webhook once the card is on the reader.
 */
export async function refundPaid(tenantId: string, actor: string, saleId: string): Promise<{ id: string; status: string }> {
  const { sale, reader } = await withTenant(tenantId, actor, async (trx) => ({
    sale: await trx.selectFrom('sales').select(['id', 'tenant_id', 'status', 'stripe_pi', 'stripe_account_id', 'deposit_sale_id']).where('id', '=', saleId).executeTakeFirst(),
    reader: (await trx.selectFrom('tenants').select('stripe_reader_id').executeTakeFirstOrThrow()).stripe_reader_id,
  }));
  if (sale?.status === 'paid' && sale.stripe_pi && (await refundAtStripe({ ...sale, stripe_pi: sale.stripe_pi }, reader))) return { id: saleId, status: 'waiting' };
  const done = await withTenant(tenantId, actor, (trx) => refundSale(trx, saleId));
  if (sale?.deposit_sale_id) await refundPaid(tenantId, actor, sale.deposit_sale_id);
  return done;
}

const saleWithLines = async (trx: Trx, sale: { id: string }) => ({
  ...sale,
  lines: await trx.selectFrom('sale_lines').selectAll().where('sale_id', '=', sale.id).orderBy('id').execute(),
});

export function salesRoutes(app: FastifyInstance) {
  // Cash sales are paid on the spot; card sales stay open until the card processor confirms.
  app.post('/sales', async (req, reply) => {
    const b = SaleBody.parse(req.body);
    const s = req.session!;
    const made = b.key && (await run(req, async (trx) => {
      const prior = await trx.selectFrom('sales').selectAll().where('key', '=', b.key!).executeTakeFirst();
      return prior && saleWithLines(trx, prior);
    }, ['owner', 'barber']));
    if (made) return reply.code(201).send(made);
    if (b.appointment_id) await voidOpenSales(s.tenantId, `user:${s.userId}`, b.appointment_id, s.role === 'barber' ? (s.staffId ?? '0') : undefined); // rung up again, or paid another way
    const sale = await run(
      req,
      async (trx) => {
        const made = await createSale(trx, b, s);
        return saleWithLines(trx, b.method !== 'card' || toUnits(amountDue(made)) === 0n ? await completeSale(trx, made.id) : made);
      },
      ['owner', 'barber'],
    );
    return reply.code(201).send(sale);
  });

  app.get('/sales', (req) => {
    const q = z.object({ date: date.optional() }).parse(req.query);
    const s = req.session!;
    return run(
      req,
      async (trx) => {
        const day = q.date ?? (await shopToday(trx));
        const sales = await trx
          .selectFrom('sales')
          .innerJoin('staff', 'staff.id', 'sales.staff_id')
          .selectAll('sales')
          .select('staff.name as staff_name')
          .where('sales.date', '=', day)
          .where('sales.status', '<>', 'void')
          .$if(s.role === 'barber', (qb) => qb.where('sales.staff_id', '=', s.staffId ?? '0'))
          .orderBy('sales.id', 'desc')
          .execute();
        return Promise.all(sales.map((x) => saleWithLines(trx, x)));
      },
      ['owner', 'barber'],
    );
  });

  // Cancels a sale that's still waiting for its card payment.
  app.post('/sales/:id/void', async (req) => {
    const { id: saleId } = IdParams.parse(req.params);
    const s = req.session!;
    const sale = await run(
      req,
      (trx) =>
        trx
          .selectFrom('sales')
          .select(['id', 'status', 'stripe_pi', 'stripe_account_id'])
          .where('id', '=', saleId)
          .$if(s.role === 'barber', (qb) => qb.where('staff_id', '=', s.staffId ?? '0'))
          .executeTakeFirst(),
      ['owner', 'barber'],
    );
    if (!sale) throw httpError(404, `sale ${saleId} not found`);
    if (sale.status !== 'open') throw httpError(400, `this sale is already ${sale.status}`);
    await voidSale(s.tenantId, `user:${s.userId}`, sale);
    return { id: saleId, status: 'void' };
  });

  app.post('/sales/:id/refund', async (req) => {
    const { id: saleId } = IdParams.parse(req.params);
    await run(req, async (trx) => {
      const used = await trx.selectFrom('sales').select('id').where('deposit_sale_id', '=', saleId).where('status', '=', 'paid').executeTakeFirst();
      if (used) throw httpError(400, `this deposit went toward sale #${used.id}; refund that sale instead`);
    });
    return refundPaid(req.session!.tenantId, `user:${req.session!.userId}`, saleId);
  });

  app.post('/products/:id/receive', async (req, reply) => {
    const { id: productId } = IdParams.parse(req.params);
    const b = z.object({ qty: z.number().int().min(1).max(100000), unit_cost: price, gst: price.default('0'), paid_from: z.enum(['checking', 'cash']), key: z.uuid().optional() }).parse(req.body); // key: one per delivery, so a retry is refused
    const result = await run(req, async (trx) => {
      const today = await shopToday(trx);
      if (b.key && (await trx.selectFrom('stock_moves').select('id').where('key', '=', b.key).executeTakeFirst())) throw httpError(409, 'this delivery is already recorded');
      const move = await addStock(trx, { productId, qty: b.qty, unitCost: b.unit_cost, kind: 'receive', date: today, key: b.key });
      const amount = fromUnits(toUnits(b.unit_cost) * BigInt(b.qty));
      const acct = await shopAccounts(trx);
      const paid = fromUnits(toUnits(amount) + toUnits(b.gst));
      if (toUnits(paid) !== 0n)
        await createEntry(
          trx,
          {
            date: today,
            memo: `Stock received: ${b.qty} × ${(await trx.selectFrom('products').select('name').where('id', '=', productId).executeTakeFirstOrThrow()).name}`,
            externalId: `stock:${move.id}`,
            source: 'shop',
            lines: nonZero([
              { accountId: acct.inventory, amount },
              { accountId: acct.itc, amount: b.gst },
              { accountId: acct[b.paid_from], amount: `-${paid}` },
            ]),
          },
          true,
        );
      return trx.selectFrom('products').selectAll().where('id', '=', productId).executeTakeFirstOrThrow();
    });
    return reply.code(201).send(result);
  });

  // A stock count: the difference from the books is shrinkage (or a found item), valued at average cost.
  app.post('/products/:id/count', async (req) => {
    const { id: productId } = IdParams.parse(req.params);
    const { counted } = z.object({ counted: z.number().int().min(0).max(1000000) }).parse(req.body);
    return run(req, async (trx) => {
      const p = await trx.selectFrom('products').selectAll().where('id', '=', productId).forUpdate().executeTakeFirst();
      if (!p) throw httpError(404, `product ${productId} not found`);
      const { on_hand } = await trx.selectFrom('product_stock').select('on_hand').where('product_id', '=', productId).executeTakeFirstOrThrow();
      const diff = counted - (on_hand ?? 0);
      if (diff === 0) return { ...p, on_hand, diff };
      const today = await shopToday(trx);
      const move = await trx
        .insertInto('stock_moves')
        .values({ product_id: productId, qty: diff, unit_cost: p.avg_cost, kind: 'count', date: today })
        .returning('id')
        .executeTakeFirstOrThrow();
      const value = toUnits(p.avg_cost) * BigInt(diff); // negative when items are missing
      if (value !== 0n) {
        const acct = await shopAccounts(trx);
        await createEntry(
          trx,
          {
            date: today,
            memo: `Stock count: ${p.name} ${diff > 0 ? '+' : ''}${diff}`,
            externalId: `stock:${move.id}`,
            source: 'shop',
            lines: [
              { accountId: acct.inventory, amount: fromUnits(value) },
              { accountId: acct.shrinkage, amount: fromUnits(-value) },
            ],
          },
          true,
        );
      }
      return { ...p, on_hand: counted, diff };
    });
  });
}
