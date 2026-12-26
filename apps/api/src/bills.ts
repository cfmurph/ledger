import type { FastifyInstance } from 'fastify';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { httpError, run } from './auth.js';
import type { DB } from './db-types.js';
import { createEntry, date, id } from './entries.js';
import { saveSupplierGst, SupplierGst } from './receipts.js';
import { balances, shopAccounts, shopToday } from './sales.js';
import { BOOKS_CODES, booksSummary } from './shop/books.js';
import { fromUnits, nonZero, toUnits } from './shop/post.js';

type Trx = Transaction<DB>;
const cents = z.string().regex(/^\d{1,13}(\.\d{1,2})?$/);
const IdParams = z.object({ id });

const BillBody = z
  .object({
    vendor: z.string().trim().min(1).max(100),
    memo: z.string().trim().max(200).optional(),
    account_id: id,
    amount: cents,
    gst: cents.default('0'),
    supplier_gst: SupplierGst.optional(),
    bill_date: date,
    due_date: date,
    key: z.uuid(), // one key per bill, so a double click or retry records it once
  })
  .refine((b) => b.due_date >= b.bill_date, 'the due date is before the bill date');

/** The bill, locked so two clicks can't pay or void it twice, if it's still open. */
async function openBill(trx: Trx, billId: string) {
  const bill = await trx.selectFrom('bills').selectAll().where('id', '=', billId).forUpdate().executeTakeFirst();
  if (!bill) throw httpError(404, `bill ${billId} not found`);
  const { status } = await trx.selectFrom('bill_status').select('status').where('bill_id', '=', billId).executeTakeFirstOrThrow();
  if (status !== 'open') throw httpError(400, `this bill is already ${status}`);
  return bill;
}

export function billRoutes(app: FastifyInstance) {
  // Open bills, soonest due first, then the latest 50 paid or voided ones.
  app.get('/bills', (req) =>
    run(req, async (trx) => {
      const today = await shopToday(trx);
      const list = (open: boolean) =>
        sql`
          select b.id, b.vendor, b.memo, a.name as account, b.amount, b.gst, b.amount + b.gst as total, b.bill_date, b.due_date,
                 s.status, s.paid_on, s.status = 'open' and b.due_date < ${today}::date as overdue
          from bills b join bill_status s on s.bill_id = b.id join accounts a on a.id = b.account_id
          where (s.status = 'open') = ${open}
          order by ${open ? sql`b.due_date, b.id` : sql`b.id desc`} ${open ? sql`` : sql`limit 50`}`.execute(trx);
      return [...(await list(true)).rows, ...(await list(false)).rows];
    }),
  );

  // A bill to pay later: the cost and its GST count from the bill's date; the money leaves when it's paid.
  app.post('/bills', async (req, reply) => {
    const b = BillBody.parse(req.body);
    if (toUnits(b.amount) <= 0n) throw httpError(400, 'enter an amount');
    const bill = await run(req, async (trx) => {
      if (b.bill_date > (await shopToday(trx))) throw httpError(400, "the bill date can't be in the future");
      const account = await trx.selectFrom('accounts').select(['id', 'type']).where('id', '=', b.account_id).executeTakeFirst();
      if (account?.type !== 'expense') throw httpError(400, 'choose an expense account');
      const externalId = `bill:${b.key}`;
      if (await trx.selectFrom('journal_entries').select('id').where('external_id', '=', externalId).executeTakeFirst()) throw httpError(409, 'this bill is already recorded');
      const acct = await shopAccounts(trx);
      const lines = nonZero([
        { accountId: account.id, amount: b.amount },
        { accountId: acct.itc, amount: b.gst, description: 'GST paid' },
        { accountId: acct.payable, amount: fromUnits(-(toUnits(b.amount) + toUnits(b.gst))), description: `Owed to ${b.vendor}` },
      ]);
      const entry = await createEntry(trx, { date: b.bill_date, memo: `Bill: ${b.vendor}${b.memo ? ` · ${b.memo}` : ''}`, externalId, source: 'shop', lines }, true);
      if (b.supplier_gst) await saveSupplierGst(trx, entry.id, b.supplier_gst);
      const { key: _, supplier_gst: __, memo, ...row } = b;
      return trx.insertInto('bills').values({ ...row, memo: memo || null, entry_id: entry.id }).returningAll().executeTakeFirstOrThrow();
    });
    return reply.code(201).send(bill);
  });

  // Pays a bill in full, today, from the bank or the cash drawer.
  app.post('/bills/:id/pay', (req) => {
    const { id: billId } = IdParams.parse(req.params);
    const b = z.object({ paid_from: z.enum(['checking', 'cash']) }).parse(req.body);
    return run(req, async (trx) => {
      const bill = await openBill(trx, billId);
      const acct = await shopAccounts(trx);
      const total = toUnits(bill.amount) + toUnits(bill.gst);
      const lines = [
        { accountId: acct.payable, amount: fromUnits(total), description: `Paid ${bill.vendor}` },
        { accountId: acct[b.paid_from], amount: fromUnits(-total) },
      ];
      const entry = await createEntry(trx, { date: await shopToday(trx), memo: `Paid bill: ${bill.vendor}`, source: 'shop', lines }, true);
      await trx.updateTable('bills').set({ paid_entry_id: entry.id }).where('id', '=', billId).execute();
      return { id: billId, status: 'paid' };
    });
  });

  // Voids an unpaid bill entered by mistake: its entry is reversed today, so filed periods don't change.
  app.post('/bills/:id/void', (req) => {
    const { id: billId } = IdParams.parse(req.params);
    return run(req, async (trx) => {
      const bill = await openBill(trx, billId);
      await sql`select reverse_entry(${bill.entry_id}, ${await shopToday(trx)}::date)`.execute(trx);
      return { id: billId, status: 'void' };
    });
  });

  // The owner's overview: this month against last, and what's left of the cash after everything owed.
  app.get('/books', (req) =>
    run(req, async (trx) => {
      const today = await shopToday(trx);
      const { rows } = await sql<{ month: string; income: string; expenses: string; net: string }>`
        select to_char(m.start, 'YYYY-MM') as month,
               coalesce(sum(p.amount) filter (where p.type = 'income'), 0.0000) as income,
               coalesce(sum(p.amount) filter (where p.type = 'expense'), 0.0000) as expenses,
               coalesce(sum(case when p.type = 'income' then p.amount else -p.amount end), 0.0000) as net
        from (values (date_trunc('month', ${today}::date)::date), ((date_trunc('month', ${today}::date) - interval '1 month')::date)) as m (start)
        left join lateral profit_and_loss(m.start, (m.start + interval '1 month - 1 day')::date) p on true
        group by m.start order by m.start desc`.execute(trx);
      return { this_month: rows[0], last_month: rows[1], ...booksSummary(await balances(trx, BOOKS_CODES)) };
    }),
  );
}
