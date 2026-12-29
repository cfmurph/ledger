import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { httpError, run } from './auth.js';
import type { DB } from './db-types.js';
import { createEntry, id } from './entries.js';
import { shopAccounts, shopToday } from './sales.js';
import { fromUnits, toUnits } from './shop/post.js';
import { EI_RATES, latestMonth, monthWeeks, renterEi } from './shop/renter-ei.js';

type Trx = Transaction<DB>;
const Month = z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/);
const cents = z.string().regex(/^\d{1,13}(\.\d{1,2})?$/);
const IdParams = z.object({ id });

/** The Saturday that ends a date's week. */
const saturday = (d: ReturnType<typeof sql>) => sql`(${d} + (6 - extract(dow from ${d})::int))`;

/** Insurable earnings already recorded for a renter in a year. */
async function insuredSoFar(trx: Trx, staffId: string, year: string) {
  const { rows } = await sql<{ total: string }>`
    select coalesce(sum(insurable), 0) as total from renter_ei_active where staff_id = ${staffId} and left(month, 4) = ${year}`.execute(trx);
  return toUnits(String(rows[0].total));
}

/** Renters' T4 amounts for a year, and the finished months they worked (or were charged rent) with no EI recorded. */
export async function renterT4s(trx: Trx, year: number) {
  const { rows } = await sql<Record<'name' | 'box83' | 'box24' | 'box18' | 'employer_ei', string>>`
    select s.name, sum(r.gross) as box83, sum(r.insurable) as box24, sum(r.premium) as box18, sum(r.employer_premium) as employer_ei
    from renter_ei_active r join staff s on s.id = r.staff_id where left(r.month, 4) = ${String(year)} group by s.id, s.name order by s.name`.execute(trx);
  const done = latestMonth(await shopToday(trx));
  const { rows: missing } = await sql<{ name: string; months: string[] }>`
    select s.name, array_agg(distinct m.month order by m.month) as months
    from staff s
    join (
      select staff_id, to_char(${saturday(sql`date`)}, 'YYYY-MM') as month from sales where status = 'paid' and kind <> 'deposit'
      union select split_part(external_id, ':', 2)::bigint, split_part(external_id, ':', 3) from journal_entries where external_id like 'rent:%'
    ) m on m.staff_id = s.id
    where s.pay_type = 'booth_rent' and s.ei_applies and left(m.month, 4) = ${String(year)} and m.month <= ${done}
      and not exists (select 1 from renter_ei_active r where r.staff_id = s.id and r.month = m.month)
    group by s.id, s.name order by s.name`.execute(trx);
  return { slips: rows.map((r) => ({ name: r.name, box83: fromUnits(toUnits(r.box83)), box24: fromUnits(toUnits(r.box24)), box18: fromUnits(toUnits(r.box18)), employer_ei: fromUnits(toUnits(r.employer_ei)) })), missing };
}

export function renterEiRoutes(app: FastifyInstance) {
  // A month's renters: days Ledger saw them work each week, their takings, and what's recorded. Without a month, the latest finished one.
  app.get('/renter-ei', (req) => {
    const q = z.object({ month: Month.optional() }).parse(req.query);
    return run(req, async (trx) => {
      const today = await shopToday(trx);
      const month = q.month ?? latestMonth(today);
      const weeks = monthWeeks(month);
      const [from, to] = [weeks[0].from, weeks.at(-1)!.to];
      const staff = await trx.selectFrom('staff').select(['id', 'name', 'active']).where('pay_type', '=', 'booth_rent').where('ei_applies', '=', true).orderBy('name').execute();
      const { rows: worked } = await sql<{ staff_id: string; week: string; days: number }>`
        select staff_id, ${saturday(sql`day`)}::text as week, count(distinct day)::int as days from (
          select staff_id, date as day from sales where status in ('paid', 'refunded') and kind <> 'deposit'
          union select a.staff_id, (a.starts_at at time zone t.timezone)::date from appointments a join tenants t on t.id = a.tenant_id where a.status = 'done'
        ) d where day between ${from} and ${to} group by 1, 2`.execute(trx);
      // Services, tips and deposits kept for no-shows are the renter's; products are the shop's to sell.
      const { rows: took } = await sql<{ staff_id: string; gross: string }>`
        select staff_id, sum(amount) as gross from (
          select s.staff_id, s.tip + coalesce((select sum(l.amount) from sale_lines l where l.sale_id = s.id and l.service_id is not null), 0) as amount
          from sales s where s.status = 'paid' and s.date between ${from} and ${to}
          union all
          select s.staff_id, s.subtotal from sales s join journal_entries e on e.id = s.kept_entry_id where s.status = 'paid' and e.date between ${from} and ${to}
        ) g group by staff_id`.execute(trx);
      const { rows: recorded } = await sql<{ id: string; staff_id: string; insurable: string; premium: string; employer_premium: string }>`
        select id, staff_id, insurable, premium, employer_premium from renter_ei_active where month = ${month}`.execute(trx);
      const renters = [];
      for (const s of staff) {
        const r = recorded.find((x) => x.staff_id === s.id);
        const days = weeks.map((w) => worked.find((x) => x.staff_id === s.id && x.week === w.to)?.days ?? 0);
        if (!s.active && !r && !days.some(Boolean)) continue; // left before this month
        renters.push({
          id: s.id,
          name: s.name,
          days,
          gross: fromUnits(toUnits(String(took.find((x) => x.staff_id === s.id)?.gross ?? '0'))),
          so_far: fromUnits(await insuredSoFar(trx, s.id, month.slice(0, 4))),
          recorded: r ? { id: r.id, insurable: r.insurable, premium: r.premium, employer_premium: r.employer_premium, total: fromUnits(toUnits(r.premium) + toUnits(r.employer_premium)) } : null,
        });
      }
      return { month, weeks, ready: to <= today, rates: EI_RATES[month.slice(0, 4)] ?? null, renters };
    });
  });

  // Works out a renter's EI for a month and books it: both shares are the shop's cost, owed to CRA with payroll deductions.
  app.post('/barbers/:id/ei', async (req, reply) => {
    const { id: staffId } = IdParams.parse(req.params);
    const b = z
      .intersection(
        z.object({ month: Month, gross: cents }),
        z.discriminatedUnion('basis', [z.object({ basis: z.literal('days'), days: z.array(z.number().int().min(0).max(7)).max(5) }), z.object({ basis: z.literal('net'), net: cents })]),
      )
      .parse(req.body);
    const row = await run(req, async (trx) => {
      // Locking the renter makes a double click record once, and keeps two months from both using the same room under the maximum.
      const staff = await trx.selectFrom('staff').select(['id', 'name', 'pay_type', 'ei_applies']).where('id', '=', staffId).forUpdate().executeTakeFirst();
      if (!staff) throw httpError(404, `barber ${staffId} not found`);
      if (staff.pay_type !== 'booth_rent') throw httpError(400, `${staff.name} is an employee; EI is part of their payroll`);
      if (!staff.ei_applies) throw httpError(400, `EI is turned off for ${staff.name} in Team`);
      const weeks = monthWeeks(b.month);
      const last = weeks.at(-1)!.to;
      const today = await shopToday(trx);
      if (last > today) throw httpError(400, `the last week of ${b.month} ends on ${last}; record it after that`);
      const rates = EI_RATES[b.month.slice(0, 4)];
      if (!rates) throw httpError(400, `Ledger doesn't have CRA's EI rates for ${b.month.slice(0, 4)}`);
      if (b.basis === 'days' && b.days.length !== weeks.length) throw httpError(400, `${b.month} has ${weeks.length} weeks`);
      if (b.basis === 'net' && toUnits(b.net) > toUnits(b.gross)) throw httpError(400, "earnings after expenses can't be more than the total earned");
      const { rows: dup } = await sql`select 1 from renter_ei_active where staff_id = ${staffId} and month = ${b.month}`.execute(trx);
      if (dup.length) throw httpError(409, `${staff.name}'s EI for ${b.month} is already recorded`);

      const ei = renterEi(b, rates, await insuredSoFar(trx, staffId, b.month.slice(0, 4)));
      let entryId: string | null = null; // nothing owed: no days worked, or past the yearly maximum
      if (ei.premium > 0n) {
        const acct = await shopAccounts(trx);
        // The cost belongs to the month worked, unless those books are locked.
        const lock = await trx.selectFrom('period_locks').select('locked_through').executeTakeFirst();
        const entry = await createEntry(trx, {
          date: lock && lock.locked_through >= last ? today : last,
          memo: `EI for chair renter ${b.month}: ${staff.name}`,
          externalId: `renterei:${staffId}:${b.month}:${randomUUID()}`,
          source: 'shop',
          lines: [
            { accountId: acct.employerTaxes, amount: fromUnits(ei.premium + ei.employer), description: `${staff.name}: EI, both shares`, staffId },
            { accountId: acct.eiPayable, amount: fromUnits(-(ei.premium + ei.employer)), staffId },
          ],
        }, true);
        entryId = entry.id;
      }
      return trx
        .insertInto('renter_ei')
        .values({
          staff_id: staffId, month: b.month, basis: b.basis, days: b.basis === 'days' ? b.days.reduce((t, d) => t + d, 0) : null, gross: b.gross,
          insurable: fromUnits(ei.insurable), premium: fromUnits(ei.premium), employer_premium: fromUnits(ei.employer), entry_id: entryId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    });
    return reply.code(201).send(row);
  });

  // Undoes a month recorded by mistake: its entry is reversed today, so filed periods don't change.
  app.post('/renter-ei/:id/undo', (req) => {
    const { id: rowId } = IdParams.parse(req.params);
    return run(req, async (trx) => {
      const row = await trx.selectFrom('renter_ei').select(['id', 'staff_id', 'entry_id']).where('id', '=', rowId).executeTakeFirst();
      if (!row) throw httpError(404, 'no EI record with that id');
      await trx.selectFrom('staff').select('id').where('id', '=', row.staff_id).forUpdate().execute(); // two clicks reverse it once
      const { rows: active } = await sql`select 1 from renter_ei_active where id = ${rowId}`.execute(trx);
      if (!active.length) throw httpError(409, 'this is already undone');
      if (row.entry_id) await sql`select reverse_entry(${row.entry_id}, ${await shopToday(trx)}::date)`.execute(trx);
      await trx.updateTable('renter_ei').set({ undone: true }).where('id', '=', rowId).execute();
      return { id: rowId, undone: true };
    });
  });
}
