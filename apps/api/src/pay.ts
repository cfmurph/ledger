import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { httpError, run } from './auth.js';
import type { DB } from './db-types.js';
import { createEntry, date, id } from './entries.js';
import { shopAccounts, shopToday } from './sales.js';
import { SHOP_ACCOUNTS } from './shop/accounts.js';
import { fromUnits, mulToCents, toUnits } from './shop/post.js';

type Trx = Transaction<DB>;
const IdParams = z.object({ id });
const price = z.string().regex(/^\d{1,15}(\.\d{1,4})?$/);
const { tips, dueToBarbers, rentReceivable, cash } = SHOP_ACCOUNTS;

// Entries that settle what a barber is owed: payouts, and rent kept back from their earnings.
const settled = sql`coalesce(e.external_id, '') similar to '(barberpay|rentpaid):%'`;

/** Per barber, from ledger lines tagged with them: what they earned and were paid in the period, and what's owed as of `to`. */
async function statement(trx: Trx, from: string, to: string, staffId?: string) {
  const { rows } = await sql<{ staff_id: string; code: string; earned: string; paid: string; balance: string }>`
    select l.staff_id, a.code,
           coalesce(sum(l.amount) filter (where e.date between ${from} and ${to} and not ${settled}), 0) as earned,
           coalesce(sum(l.amount) filter (where e.date between ${from} and ${to} and ${settled}), 0) as paid,
           coalesce(sum(l.amount) filter (where e.date <= ${to}), 0) as balance
    from journal_lines l
    join journal_entries e on e.id = l.entry_id and e.status = 'posted'
    join accounts a on a.id = l.account_id
    where l.staff_id is not null and a.code in (${tips.code}, ${dueToBarbers.code}, ${rentReceivable.code})
      and (${staffId ?? null}::bigint is null or l.staff_id = ${staffId ?? null}::bigint)
    group by l.staff_id, a.code`.execute(trx);
  const staff = await trx.selectFrom('staff').select(['id', 'name', 'pay_type']).$if(!!staffId, (qb) => qb.where('id', '=', staffId!)).orderBy('name').execute();
  const pick = (sid: string, code: string, k: 'earned' | 'paid' | 'balance') => toUnits(String(rows.find((r) => r.staff_id === sid && r.code === code)?.[k] ?? '0'));
  // Liabilities are credits (negative), so negate them to show what the shop owes.
  return staff.map((s) => ({
    ...s,
    tips: fromUnits(-pick(s.id, tips.code, 'earned')),
    earnings: fromUnits(-pick(s.id, dueToBarbers.code, 'earned')),
    paid: fromUnits(pick(s.id, tips.code, 'paid') + pick(s.id, dueToBarbers.code, 'paid')),
    owed: fromUnits(-(pick(s.id, tips.code, 'balance') + pick(s.id, dueToBarbers.code, 'balance'))),
    rent_due: fromUnits(pick(s.id, rentReceivable.code, 'balance')),
  }));
}

/** Cash drawer: balance before the day, movement during it, and whether the day was already closed. */
async function drawer(trx: Trx, day: string) {
  const { rows } = await sql<{ opening: string; cash_in: string; cash_out: string }>`
    select coalesce(sum(l.amount) filter (where e.date < ${day}), 0) as opening,
           coalesce(sum(l.amount) filter (where e.date = ${day} and l.amount > 0 and e.external_id is distinct from ${`close:${day}`}), 0) as cash_in,
           coalesce(-sum(l.amount) filter (where e.date = ${day} and l.amount < 0 and e.external_id is distinct from ${`close:${day}`}), 0) as cash_out
    from journal_lines l
    join journal_entries e on e.id = l.entry_id and e.status = 'posted'
    join accounts a on a.id = l.account_id
    where a.code = ${cash.code} and e.date <= ${day}`.execute(trx);
  const r = rows[0];
  const closed = await trx.selectFrom('journal_entries').select('id').where('external_id', '=', `close:${day}`).executeTakeFirst();
  const expected = fromUnits(toUnits(String(r.opening)) + toUnits(String(r.cash_in)) - toUnits(String(r.cash_out)));
  return { date: day, opening: fromUnits(toUnits(String(r.opening))), cash_in: fromUnits(toUnits(String(r.cash_in))), cash_out: fromUnits(toUnits(String(r.cash_out))), expected, closed: !!closed };
}

const post = (trx: Trx, memo: string, externalId: string, day: string, lines: { accountId: string; amount: string; description?: string; staffId?: string }[]) =>
  createEntry(trx, { date: day, memo, externalId, source: 'shop', lines }, true);

export function payRoutes(app: FastifyInstance) {
  app.get('/barbers/statement', (req) => {
    const q = z.object({ from: date, to: date }).parse(req.query);
    const s = req.session!;
    return run(req, (trx) => statement(trx, q.from, q.to, s.role === 'barber' ? (s.staffId ?? '0') : undefined), ['owner', 'barber']);
  });

  // Pays a barber everything owed (tips + commission or booth-renter sales) as of today.
  app.post('/barbers/:id/pay', async (req, reply) => {
    const { id: staffId } = IdParams.parse(req.params);
    const { paid_from } = z.object({ paid_from: z.enum(['cash', 'checking']) }).parse(req.body);
    const entry = await run(req, async (trx) => {
      // Locking the barber makes a double click pay once: the second sees nothing owed.
      const staff = await trx.selectFrom('staff').select(['id', 'name']).where('id', '=', staffId).forUpdate().executeTakeFirst();
      if (!staff) throw httpError(404, `barber ${staffId} not found`);
      const today = await shopToday(trx);
      const [st] = await statement(trx, today, today, staffId);
      if (toUnits(st.owed) <= 0n) throw httpError(400, `nothing owed to ${staff.name}`);
      const { rows } = await sql<{ code: string; balance: string }>`
        select a.code, sum(l.amount) as balance from journal_lines l
        join journal_entries e on e.id = l.entry_id and e.status = 'posted' join accounts a on a.id = l.account_id
        where l.staff_id = ${staffId} and a.code in (${tips.code}, ${dueToBarbers.code}) group by a.code`.execute(trx);
      const acct = await shopAccounts(trx);
      const lines: { accountId: string; amount: string; description: string; staffId?: string }[] = rows
        .filter((r) => toUnits(String(r.balance)) !== 0n)
        .map((r) => ({ accountId: r.code === tips.code ? acct.tips : acct.dueToBarbers, amount: fromUnits(-toUnits(String(r.balance))), description: `${staff.name}: ${r.code === tips.code ? 'tips' : 'earnings'}`, staffId }));
      lines.push({ accountId: acct[paid_from], amount: fromUnits(-toUnits(st.owed)), description: `Paid to ${staff.name}` });
      return post(trx, `Barber pay: ${staff.name}`, `barberpay:${staffId}:${randomUUID()}`, today, lines);
    });
    return reply.code(201).send(entry);
  });

  // Charges a booth renter one month's rent, once per month.
  app.post('/barbers/:id/rent/charge', async (req, reply) => {
    const { id: staffId } = IdParams.parse(req.params);
    const { month } = z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) }).parse(req.body);
    const entry = await run(req, async (trx) => {
      const staff = await trx.selectFrom('staff').selectAll().where('id', '=', staffId).executeTakeFirst();
      if (!staff) throw httpError(404, `barber ${staffId} not found`);
      if (staff.pay_type !== 'booth_rent' || toUnits(staff.rent_amount) <= 0n) throw httpError(400, `${staff.name} doesn't pay booth rent`);
      const externalId = `rent:${staffId}:${month}`;
      if (await trx.selectFrom('journal_entries').select('id').where('external_id', '=', externalId).executeTakeFirst()) throw httpError(409, `${staff.name}'s rent for ${month} is already charged`);
      const acct = await shopAccounts(trx);
      // A GST-registered shop charges GST on booth rent.
      const t = await trx.selectFrom('tenants').select(['gst_number', 'sales_tax_rate']).executeTakeFirstOrThrow();
      const rent = toUnits(staff.rent_amount);
      const gst = t.gst_number ? mulToCents(rent, t.sales_tax_rate) : 0n;
      return post(trx, `Booth rent ${month}: ${staff.name}`, externalId, `${month}-01`, [
        { accountId: acct.rentReceivable, amount: fromUnits(rent + gst), staffId },
        { accountId: acct.rent, amount: fromUnits(-rent) },
        ...(gst ? [{ accountId: acct.salesTax, amount: fromUnits(-gst), description: 'GST on booth rent' }] : []),
      ]);
    });
    return reply.code(201).send(entry);
  });

  // Records rent received in cash, by bank transfer, or kept back from what the shop owes them.
  app.post('/barbers/:id/rent/receive', async (req, reply) => {
    const { id: staffId } = IdParams.parse(req.params);
    const b = z.object({ amount: price, from: z.enum(['cash', 'checking', 'earnings']) }).parse(req.body);
    if (toUnits(b.amount) <= 0n) throw httpError(400, 'enter an amount');
    const entry = await run(req, async (trx) => {
      const staff = await trx.selectFrom('staff').select(['id', 'name']).where('id', '=', staffId).executeTakeFirst();
      if (!staff) throw httpError(404, `barber ${staffId} not found`);
      const acct = await shopAccounts(trx);
      const amount = toUnits(b.amount);
      let debits: { accountId: string; amount: string; description?: string; staffId?: string }[] = [{ accountId: acct[b.from === 'earnings' ? 'cash' : b.from], amount: b.amount }];
      if (b.from === 'earnings') {
        // Kept back from what the shop owes them: from their sales/commission first, then their tips.
        const { rows } = await sql<{ code: string; owed: string }>`
          select a.code, -sum(l.amount) as owed from journal_lines l
          join journal_entries e on e.id = l.entry_id and e.status = 'posted' join accounts a on a.id = l.account_id
          where l.staff_id = ${staffId} and a.code in (${tips.code}, ${dueToBarbers.code}) group by a.code`.execute(trx);
        const owed = (code: string) => {
          const u = toUnits(String(rows.find((r) => r.code === code)?.owed ?? '0'));
          return u > 0n ? u : 0n;
        };
        if (amount > owed(dueToBarbers.code) + owed(tips.code)) throw httpError(400, `${staff.name} isn't owed that much`);
        const fromDue = amount < owed(dueToBarbers.code) ? amount : owed(dueToBarbers.code);
        debits = [
          { accountId: acct.dueToBarbers, amount: fromUnits(fromDue), description: 'Rent kept from earnings', staffId },
          { accountId: acct.tips, amount: fromUnits(amount - fromDue), description: 'Rent kept from tips', staffId },
        ].filter((d) => d.amount !== '0.0000');
      }
      return post(trx, `Booth rent received: ${staff.name}`, `rentpaid:${staffId}:${randomUUID()}`, await shopToday(trx), [
        ...debits,
        { accountId: acct.rentReceivable, amount: fromUnits(-amount), staffId },
      ]);
    });
    return reply.code(201).send(entry);
  });

  app.get('/close', (req) => {
    const q = z.object({ date: date.optional() }).parse(req.query);
    return run(req, async (trx) => drawer(trx, q.date ?? (await shopToday(trx))));
  });

  // Closes a day's cash drawer: the counted cash against what the books expect; the gap goes to Cash over/short.
  app.post('/close', async (req, reply) => {
    const b = z.object({ date, counted: price }).parse(req.body);
    const result = await run(req, async (trx) => {
      const d = await drawer(trx, b.date);
      if (d.closed) throw httpError(409, `${b.date} is already closed`);
      const diff = toUnits(b.counted) - toUnits(d.expected); // positive = more cash than expected
      const acct = await shopAccounts(trx);
      // An entry needs two non-zero lines, so a drawer that matches records nothing but the count.
      if (diff !== 0n)
        await post(trx, `Cash count ${b.date}: counted ${b.counted}, expected ${d.expected.replace(/(\.\d\d)00$/, '$1')}`, `close:${b.date}`, b.date, [
          { accountId: acct.cash, amount: fromUnits(diff) },
          { accountId: acct.overShort, amount: fromUnits(-diff) },
        ]);
      return { ...d, counted: fromUnits(toUnits(b.counted)), difference: fromUnits(diff), closed: diff !== 0n };
    });
    return reply.code(201).send(result);
  });
}
