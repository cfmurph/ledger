import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { httpError, run } from './auth.js';
import type { DB } from './db-types.js';
import { createEntry, date, id, inForce, onceId } from './entries.js';
import { balances, shopAccounts, shopToday } from './sales.js';
import { SHOP_ACCOUNTS } from './shop/accounts.js';
import { fromUnits, mulToCents, nonZero, toUnits } from './shop/post.js';

type Trx = Transaction<DB>;
const IdParams = z.object({ id });
const price = z.string().regex(/^\d{1,15}(\.\d{1,4})?$/);
const { tips, dueToBarbers, rentReceivable, cash } = SHOP_ACCOUNTS;

// Entries that settle what a barber is owed: payouts, rent kept back from their earnings, and reversals of either.
const settled = sql`exists (select 1 from journal_entries p where p.id in (e.id, e.reverses_entry_id) and p.external_id similar to '(barberpay|rentpaid|payroll):%')`;

const DAY = 86400000;
const ms = (d: string) => Date.parse(`${d}T00:00:00Z`);
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
/** The latest bi-weekly pay period that has ended by `today` (the first one, until one has). Payday is the day after. */
export function payPeriod(start: string, today: string, offset = 0) {
  const k = Math.max(Math.floor((ms(today) - ms(start)) / DAY / 14) - 1, 0) + offset;
  const from = ms(start) + k * 14 * DAY;
  return { from: iso(from), to: iso(from + 13 * DAY), payday: iso(from + 14 * DAY) };
}

/**
 * What the shop owes a barber per account for earnings up to `through` (all of it without one), less every payout
 * whatever its date: paying an earlier period late can't make the next period pay the same earnings again.
 */
async function owedThrough(trx: Trx, staffId: string, through?: string) {
  const { rows } = await sql<{ code: string; balance: string }>`
    select a.code, coalesce(sum(l.amount), 0) as balance
    from journal_lines l
    join journal_entries e on e.id = l.entry_id and e.status = 'posted'
    join accounts a on a.id = l.account_id
    where l.staff_id = ${staffId} and a.code in (${tips.code}, ${dueToBarbers.code})
      and (${through ?? null}::date is null or ${settled} or e.date <= ${through ?? null}::date)
    group by a.code`.execute(trx);
  return (code: string) => toUnits(String(rows.find((r) => r.code === code)?.balance ?? '0'));
}


/** Per barber, from ledger lines tagged with them: what they earned and were paid in the period, and what's owed as of `to`. */
async function statement(trx: Trx, from: string, to: string, staffId?: string) {
  const { rows } = await sql<{ staff_id: string; code: string; earned: string; paid: string; balance: string }>`
    select l.staff_id, a.code,
           coalesce(sum(l.amount) filter (where e.date between ${from} and ${to} and not ${settled}), 0) as earned,
           coalesce(sum(l.amount) filter (where e.date between ${from} and ${to} and ${settled}), 0) as paid,
           coalesce(sum(l.amount) filter (where e.date <= ${to} or ${settled}), 0) as balance
    from journal_lines l
    join journal_entries e on e.id = l.entry_id and e.status = 'posted'
    join accounts a on a.id = l.account_id
    where l.staff_id is not null and a.code in (${tips.code}, ${dueToBarbers.code}, ${rentReceivable.code})
      and (${staffId ?? null}::bigint is null or l.staff_id = ${staffId ?? null}::bigint)
    group by l.staff_id, a.code`.execute(trx);
  const staff = await trx
    .selectFrom('staff')
    .select(['id', 'name', 'pay_type', 'hourly_rate', 'commission_cap'])
    .$if(!!staffId, (qb) => qb.where('id', '=', staffId!))
    .orderBy('name')
    .execute();
  // Takings by how customers paid, and the shop's cut so far in the month of `to` (services less commission).
  const { rows: takings } = await sql<{ staff_id: string; method: string; total: string }>`
    select staff_id, method, sum(total - deposit) as total from sales where status = 'paid' and date between ${from} and ${to} group by staff_id, method`.execute(trx);
  const { rows: cuts } = await sql<{ staff_id: string; cut: string }>`
    select s.staff_id, sum(coalesce((select sum(amount) from sale_lines where sale_id = s.id and service_id is not null), 0) - s.commission) as cut
    from sales s where s.status = 'paid' and date_trunc('month', s.date) = date_trunc('month', ${to}::date) group by s.staff_id`.execute(trx);
  const paidFor = await trx
    .selectFrom('journal_entries as e')
    .select('external_id')
    .where(sql<boolean>`external_id similar to ${`(barberpay|payroll):[0-9]+:period:${to}(:[0-9]+)?`}`)
    .where(inForce('e'))
    .execute();
  const taken = (sid: string, method: string) => fromUnits(toUnits(String(takings.find((t) => t.staff_id === sid && t.method === method)?.total ?? '0')));
  const pick = (sid: string, code: string, k: 'earned' | 'paid' | 'balance') => toUnits(String(rows.find((r) => r.staff_id === sid && r.code === code)?.[k] ?? '0'));
  // Liabilities are credits (negative), so negate them to show what the shop owes.
  return staff.map((s) => ({
    ...s,
    tips: fromUnits(-pick(s.id, tips.code, 'earned')),
    earnings: fromUnits(-pick(s.id, dueToBarbers.code, 'earned')),
    paid: fromUnits(pick(s.id, tips.code, 'paid') + pick(s.id, dueToBarbers.code, 'paid')),
    owed: fromUnits(-(pick(s.id, tips.code, 'balance') + pick(s.id, dueToBarbers.code, 'balance'))),
    rent_due: fromUnits(pick(s.id, rentReceivable.code, 'balance')),
    by_method: { cash: taken(s.id, 'cash'), etransfer: taken(s.id, 'etransfer'), card: taken(s.id, 'card') },
    shop_cut_month: fromUnits(toUnits(String(cuts.find((c) => c.staff_id === s.id)?.cut ?? '0'))),
    paid_for_period: paidFor.some((e) => e.external_id?.split(':')[1] === s.id),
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

type Line = { accountId: string; amount: string; description?: string; staffId?: string };
const post = (trx: Trx, memo: string, externalId: string, day: string, lines: Line[]) =>
  createEntry(trx, { date: day, memo, externalId, source: 'shop', lines }, true);

type Acct = Awaited<ReturnType<typeof shopAccounts>>;

/** Lines that clear everything the shop owes a barber (tips and commission or booth-renter sales). */
async function clearOwed(trx: Trx, staffId: string, name: string, acct: Acct, through?: string): Promise<Line[]> {
  const balance = await owedThrough(trx, staffId, through);
  return nonZero([
    { accountId: acct.tips, amount: fromUnits(-balance(tips.code)), description: `${name}: tips`, staffId },
    { accountId: acct.dueToBarbers, amount: fromUnits(-balance(dueToBarbers.code)), description: `${name}: earnings`, staffId },
  ]);
}
const { cppPayable, eiPayable, taxWithheld } = SHOP_ACCOUNTS;

export function payRoutes(app: FastifyInstance) {
  app.get('/barbers/statement', (req) => {
    const q = z.object({ from: date, to: date }).parse(req.query);
    const s = req.session!;
    return run(req, (trx) => statement(trx, q.from, q.to, s.role === 'barber' ? (s.staffId ?? '0') : undefined), ['owner', 'barber']);
  });

  // The pay period to show: the latest that has ended (offset moves by whole periods). Null when the shop has no schedule.
  app.get('/barbers/pay-period', (req) => {
    const { offset } = z.object({ offset: z.coerce.number().int().min(-260).max(260).default(0) }).parse(req.query);
    return run(
      req,
      async (trx) => {
        const { pay_period_start } = await trx.selectFrom('tenants').select('pay_period_start').executeTakeFirstOrThrow();
        return pay_period_start ? payPeriod(pay_period_start, await shopToday(trx), offset) : null;
      },
      ['owner', 'barber'],
    );
  });

  // Pays a barber everything owed (tips + commission or booth-renter sales) as of today.
  app.post('/barbers/:id/pay', async (req, reply) => {
    const { id: staffId } = IdParams.parse(req.params);
    const { paid_from, through } = z.object({ paid_from: z.enum(['cash', 'checking']), through: date.optional() }).parse(req.body); // through: a pay period's last day
    const entry = await run(req, async (trx) => {
      // Locking the barber makes a double click pay once: the second sees nothing owed.
      const staff = await trx.selectFrom('staff').select(['id', 'name', 'pay_type']).where('id', '=', staffId).forUpdate().executeTakeFirst();
      if (!staff) throw httpError(404, `barber ${staffId} not found`);
      // Employees are paid through payroll, so CPP, EI and income tax are withheld.
      if (staff.pay_type !== 'booth_rent') throw httpError(400, `${staff.name} is an employee; run payroll instead`);
      const externalId = await onceId(trx, `barberpay:${staffId}:${through ? `period:${through}` : randomUUID()}`);
      if (!externalId) throw httpError(409, `${staff.name} is already paid for the period ending ${through}`);
      const acct = await shopAccounts(trx);
      const cleared = await clearOwed(trx, staffId, staff.name, acct, through);
      const owed = cleared.reduce((t, l) => t + toUnits(l.amount), 0n);
      if (owed <= 0n) throw httpError(400, `nothing owed to ${staff.name}`);
      const lines = [...cleared, { accountId: acct[paid_from], amount: fromUnits(-owed), description: `Paid to ${staff.name}` }];
      return post(trx, `Barber pay: ${staff.name}${through ? ` (through ${through})` : ''}`, externalId, await shopToday(trx), lines);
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
      const externalId = await onceId(trx, `rent:${staffId}:${month}`);
      if (!externalId) throw httpError(409, `${staff.name}'s rent for ${month} is already charged`);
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
      // Locked, as in Pay above: a double click or a retry sees the rent already paid.
      const staff = await trx.selectFrom('staff').select(['id', 'name']).where('id', '=', staffId).forUpdate().executeTakeFirst();
      if (!staff) throw httpError(404, `barber ${staffId} not found`);
      const acct = await shopAccounts(trx);
      const amount = toUnits(b.amount);
      const balance = await balances(trx, [rentReceivable.code, tips.code, dueToBarbers.code], { staffId });
      if (amount > balance(rentReceivable.code)) throw httpError(409, `${staff.name} doesn't owe that much rent; check whether it's already recorded`);
      let debits: { accountId: string; amount: string; description?: string; staffId?: string }[] = [{ accountId: acct[b.from === 'earnings' ? 'cash' : b.from], amount: b.amount }];
      if (b.from === 'earnings') {
        // Kept back from what the shop owes them: from their sales/commission first, then their tips.
        const owed = (code: string) => (balance(code) < 0n ? -balance(code) : 0n);
        if (amount > owed(dueToBarbers.code) + owed(tips.code)) throw httpError(400, `${staff.name} isn't owed that much`);
        const fromDue = amount < owed(dueToBarbers.code) ? amount : owed(dueToBarbers.code);
        debits = nonZero([
          { accountId: acct.dueToBarbers, amount: fromUnits(fromDue), description: 'Rent kept from earnings', staffId },
          { accountId: acct.tips, amount: fromUnits(amount - fromDue), description: 'Rent kept from tips', staffId },
        ]);
      }
      return post(trx, `Booth rent received: ${staff.name}`, `rentpaid:${staffId}:${randomUUID()}`, await shopToday(trx), [
        ...debits,
        { accountId: acct.rentReceivable, amount: fromUnits(-amount), staffId },
      ]);
    });
    return reply.code(201).send(entry);
  });

  // Pays an employee: what they're owed (commission, tips) plus hours × rate, less the CPP, EI and income tax
  // the owner looked up in CRA's Payroll Deductions Online Calculator. The shop's own CPP and EI share is added on top.
  app.post('/barbers/:id/payroll', async (req, reply) => {
    const { id: staffId } = IdParams.parse(req.params);
    const b = z
      .object({
        paid_from: z.enum(['cash', 'checking']),
        hours: z.string().regex(/^\d{1,4}(\.\d{1,2})?$/).default('0'),
        cpp: price.default('0'),
        cpp2: price.default('0'),
        ei: price.default('0'),
        tax: price.default('0'),
        key: z.uuid(),
        through: date.optional(), // a pay period's last day: pays earnings up to it, once
      })
      .parse(req.body);
    // The caller sends one key per pay (required), so a retry or double click pays once; a pay period is paid once whatever the key.
    const result = await run(req, async (trx) => {
      const staff = await trx.selectFrom('staff').selectAll().where('id', '=', staffId).forUpdate().executeTakeFirst();
      if (!staff) throw httpError(404, `barber ${staffId} not found`);
      const externalId = await onceId(trx, `payroll:${staffId}:${b.through ? `period:${b.through}` : b.key}`);
      if (!externalId) throw httpError(409, b.through ? `${staff.name} is already paid for the period ending ${b.through}` : `${staff.name} was already paid`);
      if (staff.pay_type === 'booth_rent') throw httpError(400, `${staff.name} rents a booth; they aren't on payroll`);
      const acct = await shopAccounts(trx);
      const cleared = await clearOwed(trx, staffId, staff.name, acct, b.through);
      const earnings = cleared.reduce((t, l) => t + toUnits(l.amount), 0n);
      const wages = mulToCents(toUnits(staff.hourly_rate), b.hours);
      const gross = earnings + wages;
      if (gross <= 0n) throw httpError(400, `nothing to pay ${staff.name}`);
      const [cpp, cpp2, ei, tax] = [b.cpp, b.cpp2, b.ei, b.tax].map(toUnits);
      const net = gross - cpp - cpp2 - ei - tax;
      if (net < 0n) throw httpError(400, 'deductions are more than the pay');
      // shortcut: employer CPP = employee CPP (and CPP2), employer EI = 1.4 × employee EI; check CRA's rates each January.
      const employerCpp = cpp + cpp2;
      const employerEi = mulToCents(ei, '1.4');
      const today = await shopToday(trx);
      const entry = await post(trx, `Payroll: ${staff.name}`, externalId, today, nonZero([
        ...cleared,
        { accountId: acct.wages, amount: fromUnits(wages), description: `${staff.name}: ${b.hours} h`, staffId },
        { accountId: acct.employerTaxes, amount: fromUnits(employerCpp + employerEi), description: `${staff.name}: employer CPP and EI`, staffId },
        { accountId: acct[b.paid_from], amount: fromUnits(-net), description: `Net pay to ${staff.name}` },
        { accountId: acct.cppPayable, amount: fromUnits(-(cpp + cpp2 + employerCpp)), staffId },
        { accountId: acct.eiPayable, amount: fromUnits(-(ei + employerEi)), staffId },
        { accountId: acct.taxWithheld, amount: fromUnits(-tax), staffId },
      ]));
      return trx
        .insertInto('pay_runs')
        .values({
          staff_id: staffId, date: today, hours: b.hours, wages: fromUnits(wages), earnings: fromUnits(earnings), gross: fromUnits(gross),
          cpp: b.cpp, cpp2: b.cpp2, ei: b.ei, tax: b.tax, employer_cpp: fromUnits(employerCpp), employer_ei: fromUnits(employerEi), net: fromUnits(net), entry_id: entry.id,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    });
    return reply.code(201).send(result);
  });

  // What the shop owes CRA in payroll deductions (employee and employer share), as of today.
  const owing = async (trx: Trx) => {
    const balance = await balances(trx, [cppPayable.code, eiPayable.code, taxWithheld.code]);
    const [cpp, ei, tax] = [-balance(cppPayable.code), -balance(eiPayable.code), -balance(taxWithheld.code)];
    return { cpp: fromUnits(cpp), ei: fromUnits(ei), tax: fromUnits(tax), total: fromUnits(cpp + ei + tax) };
  };
  app.get('/payroll/remittance', (req) => run(req, owing));

  // Records sending CRA everything owing (by the 15th of the next month for most small employers).
  app.post('/payroll/remittance', async (req, reply) => {
    const entry = await run(req, async (trx) => {
      const o = await owing(trx);
      if (toUnits(o.total) <= 0n) throw httpError(400, 'nothing owing to CRA');
      const acct = await shopAccounts(trx);
      return post(trx, 'Payroll remittance to CRA', `remit:${randomUUID()}`, await shopToday(trx), nonZero([
        { accountId: acct.cppPayable, amount: o.cpp },
        { accountId: acct.eiPayable, amount: o.ei },
        { accountId: acct.taxWithheld, amount: o.tax },
        { accountId: acct.checking, amount: fromUnits(-toUnits(o.total)) },
      ]));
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
