// Deposits to book online: held for the customer, then put toward their bill, given back, or kept for a no-show or late cancellation.
import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { sql, type Transaction } from 'kysely';
import { httpError } from './auth.js';
import { db, withTenant } from './db.js';
import type { DB } from './db-types.js';
import { createEntry } from './entries.js';
import { refundPaid, shopAccounts, shopToday, voidOpenSales } from './sales.js';
import { fromUnits, keptDeposit, nonZero, toUnits } from './shop/post.js';

type Trx = Transaction<DB>;

/** How long a time is held for the customer to pay their deposit. */
export const HOLD_MINUTES = 30;

/** SQL: how the deposit on visit `a` stands. Null if none was asked for. */
export const depositStatus = sql<'due' | 'paid' | 'kept' | 'refunded' | null>`case when a.hold_until is not null then 'due' else
  (select case when d.status = 'refunded' then 'refunded' when d.kept_entry_id is not null then 'kept' else 'paid' end
   from sales d where d.appointment_id = a.id and d.kind = 'deposit' and d.status in ('paid', 'refunded') order by d.id desc limit 1) end`;

/** The visit's paid deposit, wherever it stands: held, kept, or gone toward a bill (`used_by`, that sale). */
export async function depositOf(trx: Trx, apptId: string) {
  return trx
    .selectFrom('sales as d')
    .select(['d.id', 'd.total', 'd.kept_entry_id'])
    .select((eb) => eb.selectFrom('sales as s').select('s.id').whereRef('s.deposit_sale_id', '=', 'd.id').where('s.status', '=', 'paid').as('used_by'))
    .where('d.appointment_id', '=', apptId)
    .where('d.kind', '=', 'deposit')
    .where('d.status', '=', 'paid')
    .forUpdate('d')
    .executeTakeFirst();
}

/**
 * Keeps a visit's deposit for the shop: a no-show or a late cancellation. It counts as a taxable sale with the GST inside it
 * (Excise Tax Act, s. 182), and belongs to a chair renter if the visit was theirs.
 * shortcut: a commission barber gets no share of it; add one with a journal entry.
 */
export async function keepDeposit(trx: Trx, apptId: string) {
  const d = await depositOf(trx, apptId);
  if (!d || d.kept_entry_id || d.used_by) return;
  const a = await trx
    .selectFrom('appointments as a')
    .innerJoin('staff as s', 's.id', 'a.staff_id')
    .innerJoin('services as v', 'v.id', 'a.service_id')
    .innerJoin('tenants as t', 't.id', 'a.tenant_id')
    .select(['a.customer_name', 'a.staff_id', 's.pay_type', 's.name', 'v.taxable', 't.gst_number', 't.sales_tax_rate'])
    .where('a.id', '=', apptId)
    .executeTakeFirstOrThrow();
  const { net, tax } = keptDeposit(d.total, a.gst_number && a.taxable ? a.sales_tax_rate : '0');
  const acct = await shopAccounts(trx);
  const renter = a.pay_type === 'booth_rent';
  const entry = await createEntry(
    trx,
    {
      date: await shopToday(trx),
      memo: `Deposit kept: ${a.customer_name} · ${a.name}`,
      externalId: `deposit-kept:${d.id}:${randomUUID()}`, // it can be undone and kept again
      source: 'shop',
      lines: nonZero([
        { accountId: acct.deposits, amount: d.total },
        { accountId: renter ? acct.dueToBarbers : acct.noShows, amount: fromUnits(-net), description: renter ? `Deposit kept for ${a.name} (booth rent)` : 'Deposit kept', staffId: renter ? a.staff_id : undefined },
        { accountId: acct.salesTax, amount: fromUnits(-tax), description: 'GST inside the deposit' },
      ]),
    },
    true,
  );
  await trx.updateTable('sales').set({ kept_entry_id: entry.id, subtotal: fromUnits(net), tax: fromUnits(tax), staff_id: a.staff_id }).where('id', '=', d.id).execute();
}

/** Undoes keeping it: the deposit is the customer's again. */
export async function unkeepDeposit(trx: Trx, apptId: string) {
  const d = await depositOf(trx, apptId);
  if (!d?.kept_entry_id) return;
  await sql`select reverse_entry(${d.kept_entry_id}, ${await shopToday(trx)}::date)`.execute(trx);
  await trx.updateTable('sales').set({ kept_entry_id: null, subtotal: d.total, tax: '0' }).where('id', '=', d.id).execute();
}

/** Gives a visit's deposit back to the card that paid it. True if there was one. */
export async function returnDeposit(tenantId: string, actor: string, apptId: string) {
  const d = await withTenant(tenantId, actor, (trx) => depositOf(trx, apptId));
  if (!d) return false;
  if (d.used_by) throw httpError(400, `this deposit went toward sale #${d.used_by}; refund that sale instead`);
  await refundPaid(tenantId, actor, d.id);
  return true;
}

/** Lets go of a time whose deposit wasn't paid. The payment is called off at Stripe first, so nobody pays for a time they've lost. */
export async function releaseHold(tenantId: string, apptId: string) {
  // From here the customer can't start a new payment for it; the next sweep finishes this if it's cut short.
  await db.updateTable('appointments').set({ hold_until: sql`least(hold_until, now())` }).where('id', '=', apptId).where('hold_until', 'is not', null).execute();
  await voidOpenSales(tenantId, 'hold', apptId);
  await db.updateTable('appointments').set({ status: 'cancelled' }).where('id', '=', apptId).where('status', '=', 'booked').where('hold_until', 'is not', null).execute();
}

/** Every minute: lets go of times whose deposit is overdue. One that's being paid right now is left for the next minute. */
export async function releaseOverdue(log: FastifyBaseLogger) {
  const due = await db.selectFrom('appointments').select(['id', 'tenant_id']).where('status', '=', 'booked').where('hold_until', '<', sql<Date>`now()`).execute();
  for (const a of due) await releaseHold(a.tenant_id, a.id).catch((err) => log.error(err, `visit ${a.id}: hold not released`));
}
