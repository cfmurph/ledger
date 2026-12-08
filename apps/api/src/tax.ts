import type { FastifyInstance } from 'fastify';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { httpError, run } from './auth.js';
import type { DB } from './db-types.js';
import { createEntry, date, id } from './entries.js';
import { shopAccounts, shopToday } from './sales.js';
import { SHOP_ACCOUNTS } from './shop/accounts.js';
import { fromUnits, toUnits } from './shop/post.js';

type Trx = Transaction<DB>;
const price = z.string().regex(/^\d{1,15}(\.\d{1,4})?$/);
const Period = z.object({ from: date, to: date }).refine((p) => p.from <= p.to, 'from must be on or before to');

/**
 * GST return (GST34) lines for a period, from posted entries; GST payments themselves are left out.
 * 101 sales and other revenue, 105 GST collected, 108 input tax credits, 109 net tax (negative = refund).
 */
export async function gstReturn(trx: Trx, from: string, to: string) {
  const { rows } = await sql<{ l101: string; l105: string; l108: string }>`
    select coalesce(-sum(l.amount) filter (where a.type = 'income'), 0) as l101,
           coalesce(-sum(l.amount) filter (where a.code = ${SHOP_ACCOUNTS.salesTax.code}), 0) as l105,
           coalesce(sum(l.amount) filter (where a.code = ${SHOP_ACCOUNTS.itc.code}), 0) as l108
    from journal_lines l
    join journal_entries e on e.id = l.entry_id and e.status = 'posted'
    join accounts a on a.id = l.account_id
    where e.date between ${from} and ${to} and coalesce(e.external_id, '') not like 'gst:%'`.execute(trx);
  const [l101, l105, l108] = [rows[0].l101, rows[0].l105, rows[0].l108].map((v) => toUnits(String(v)));
  const paid = await trx.selectFrom('journal_entries').select(['id', 'date']).where('external_id', '=', `gst:${from}:${to}`).executeTakeFirst();
  return { from, to, line101: fromUnits(l101), line105: fromUnits(l105), line108: fromUnits(l108), line109: fromUnits(l105 - l108), paid: paid ?? null };
}

export function taxRoutes(app: FastifyInstance) {
  app.get('/reports/gst', (req) => {
    const p = Period.parse(req.query);
    return run(req, (trx) => gstReturn(trx, p.from, p.to));
  });

  // Records the GST return as filed: clears the period's GST collected and credits, and pays (or receives) the net.
  app.post('/reports/gst/pay', async (req, reply) => {
    const p = Period.parse(req.body);
    const entry = await run(req, async (trx) => {
      const r = await gstReturn(trx, p.from, p.to);
      if (r.paid) throw httpError(409, `the GST return for ${p.from} to ${p.to} is already recorded`);
      if (toUnits(r.line105) === 0n && toUnits(r.line108) === 0n) throw httpError(400, 'no GST in this period');
      const acct = await shopAccounts(trx);
      const lines = [
        { accountId: acct.salesTax, amount: r.line105, description: 'GST collected (line 105)' },
        { accountId: acct.itc, amount: fromUnits(-toUnits(r.line108)), description: 'Input tax credits (line 108)' },
        // shortcut: a refund lands in checking the day it's recorded, not when CRA pays; use a CRA receivable if the gap matters.
        { accountId: acct.checking, amount: fromUnits(-toUnits(r.line109)), description: 'Net tax (line 109)' },
      ].filter((l) => toUnits(l.amount) !== 0n);
      return createEntry(trx, { date: await shopToday(trx), memo: `GST return ${p.from} to ${p.to}`, externalId: `gst:${p.from}:${p.to}`, source: 'shop', lines }, true);
    });
    return reply.code(201).send(entry);
  });

  // A bill paid on the spot (rent, supplies…), with the GST on it claimed back as an input tax credit.
  app.post('/expenses', async (req, reply) => {
    const b = z
      .object({ account_id: id, amount: price, gst: price.default('0'), paid_from: z.enum(['cash', 'checking']), memo: z.string().trim().max(200).optional(), date: date.optional() })
      .parse(req.body);
    if (toUnits(b.amount) <= 0n) throw httpError(400, 'enter an amount');
    const entry = await run(req, async (trx) => {
      const account = await trx.selectFrom('accounts').select(['id', 'name', 'type']).where('id', '=', b.account_id).executeTakeFirst();
      if (account?.type !== 'expense') throw httpError(400, 'choose an expense account');
      const acct = await shopAccounts(trx);
      const total = toUnits(b.amount) + toUnits(b.gst);
      const lines = [
        { accountId: account.id, amount: b.amount },
        { accountId: acct.itc, amount: b.gst, description: 'GST paid' },
        { accountId: acct[b.paid_from], amount: fromUnits(-total) },
      ].filter((l) => toUnits(l.amount) !== 0n);
      return createEntry(trx, { date: b.date ?? (await shopToday(trx)), memo: b.memo || account.name, source: 'shop', lines }, true);
    });
    return reply.code(201).send(entry);
  });
}
