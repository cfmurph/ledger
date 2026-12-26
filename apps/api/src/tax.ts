import type { FastifyInstance } from 'fastify';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { httpError, run } from './auth.js';
import type { DB } from './db-types.js';
import { createEntry, date, id } from './entries.js';
import { purchases, saveSupplierGst, SupplierGst } from './receipts.js';
import { renterT4s } from './renter-ei.js';
import { balances, shopAccounts, shopToday } from './sales.js';
import { SHOP_ACCOUNTS, T2125_LINES } from './shop/accounts.js';
import { fromUnits, mulToCents, nonZero, toUnits } from './shop/post.js';

type Trx = Transaction<DB>;
const price = z.string().regex(/^\d{1,15}(\.\d{1,4})?$/);
const Period = z.object({ from: date, to: date }).refine((p) => p.from <= p.to, 'from must be on or before to');

/** GST returns recorded and not since reversed in the journal. */
const gstFilings = async (trx: Trx) =>
  (
    await sql<{ id: string; date: string; external_id: string }>`
      select e.id, e.date, e.external_id from journal_entries e
      where e.external_id like 'gst:%' and not exists (select 1 from journal_entries v where v.reverses_entry_id = e.id) order by e.external_id`.execute(trx)
  ).rows.map((e) => {
    const [, from, to] = e.external_id.split(':');
    return { id: e.id, date: e.date, from, to };
  });

/**
 * GST return (GST34) lines for a period, from posted entries; GST payments themselves (and their reversals) are left out.
 * 101 sales and other revenue, 105 GST collected, 108 input tax credits, 109 net tax (negative = refund).
 */
async function gstReturn(trx: Trx, from: string, to: string) {
  const { rows } = await sql<{ l101: string; l105: string; l108: string }>`
    select coalesce(-sum(l.amount) filter (where a.type = 'income'), 0) as l101,
           coalesce(-sum(l.amount) filter (where a.code = ${SHOP_ACCOUNTS.salesTax.code}), 0) as l105,
           coalesce(sum(l.amount) filter (where a.code = ${SHOP_ACCOUNTS.itc.code}), 0) as l108
    from journal_lines l
    join journal_entries e on e.id = l.entry_id and e.status = 'posted'
    join accounts a on a.id = l.account_id
    where e.date between ${from} and ${to} and coalesce(e.external_id, '') not like 'gst:%'
      and not exists (select 1 from journal_entries g where g.id = e.reverses_entry_id and g.external_id like 'gst:%')`.execute(trx);
  const [l101, l105, l108] = [rows[0].l101, rows[0].l105, rows[0].l108].map((v) => toUnits(String(v)));
  const paid = (await gstFilings(trx)).find((f) => f.from === from && f.to === to);
  return { from, to, line101: fromUnits(l101), line105: fromUnits(l105), line108: fromUnits(l108), line109: fromUnits(l105 - l108), paid: paid ? { id: paid.id, date: paid.date } : null };
}

type Share = { name: string; share: string };

/** Income lines (8000, 8230) take income accounts; every other line takes expense accounts. */
const lineType = (line: string) => (line < '8300' ? 'income' : 'expense');

/** Splits an amount by percent shares, rounded half-up to the cent; the last partner takes the rounding left over. */
export function splitByShares(amount: bigint, shares: Share[]) {
  let left = amount;
  return shares.map((p, i) => {
    const part = i === shares.length - 1 ? left : mulToCents(amount, p.share, 100n);
    left -= part;
    return { name: p.name, amount: part };
  });
}

/** Everything the accountant needs for one calendar year: T2125, partner split, T4s, GST, booth renters, and loose ends. */
async function taxPack(trx: Trx, year: number) {
  const from = `${year}-01-01`;
  const to = `${year}-12-31`;
  const n = (v: unknown) => toUnits(String(v ?? '0'));

  // T2125: each income and expense account's total for the year, on its mapped line.
  const { rows: accts } = await sql<{ id: string; code: string; name: string; type: 'income' | 'expense'; tax_line: string | null; amount: string }>`
    select a.id, a.code, a.name, a.type, a.tax_line, coalesce(sum(l.amount), 0) as amount
    from accounts a
    left join journal_lines l on l.account_id = a.id
      and exists (select 1 from journal_entries e where e.id = l.entry_id and e.status = 'posted' and e.date between ${from} and ${to})
    where a.type in ('income', 'expense') group by a.id order by a.code`.execute(trx);
  const lines = new Map<string, bigint>();
  for (const a of accts) {
    const line = a.tax_line ?? (a.type === 'income' ? '8230' : '9270'); // unmapped: other income / other expenses
    lines.set(line, (lines.get(line) ?? 0n) + (a.type === 'income' ? -n(a.amount) : n(a.amount)));
  }
  const get = (line: string) => lines.get(line) ?? 0n;
  const { rows: inv } = await sql<{ opening: string; closing: string }>`
    select coalesce(sum(l.amount) filter (where e.date < ${from}), 0) as opening, coalesce(sum(l.amount), 0) as closing
    from journal_lines l join journal_entries e on e.id = l.entry_id and e.status = 'posted' join accounts a on a.id = l.account_id
    where a.code = ${SHOP_ACCOUNTS.inventory.code} and e.date <= ${to}`.execute(trx);
  const [opening, closing] = [n(inv[0].opening), n(inv[0].closing)];
  const gross = get('8000') + get('8230');
  const cogs = get('8518');
  const expenses = [...lines].filter(([l, v]) => l >= '8521' && v !== 0n).sort(([a], [b]) => a.localeCompare(b));
  const totalExpenses = expenses.reduce((t, [, v]) => t + v, 0n);
  const net = gross - cogs - totalExpenses;
  const t2125 = {
    income: [['8000', get('8000')], ['8230', get('8230')], ['8299', gross]],
    // Part 4: purchases are what makes opening + purchases − closing equal the cost of goods sold booked.
    cogs: [['8300', opening], ['8320', cogs + closing - opening], ['8500', closing], ['8518', cogs], ['8519', gross - cogs]],
    expenses: [...expenses, ['9368', totalExpenses]],
    net: fromUnits(net),
  };
  const fmtLines = (ls: (string | bigint)[][]) => ls.map(([line, v]) => ({ line: line as string, amount: fromUnits(v as bigint) }));

  // Partner split: net income day by day, shared by whichever share set applied that day.
  const sets = await trx.selectFrom('partner_shares').selectAll().where('effective_from', '<=', to).orderBy('effective_from').orderBy('name').execute();
  const { rows: daily } = await sql<{ date: string; net: string }>`
    select e.date::text as date, -sum(l.amount) as net
    from journal_lines l join journal_entries e on e.id = l.entry_id and e.status = 'posted' join accounts a on a.id = l.account_id
    where a.type in ('income', 'expense') and e.date between ${from} and ${to} group by e.date`.execute(trx);
  let unassigned = false; // profit on days before any shares were set
  const sharesOn = (day: string) => {
    const d = sets.filter((x) => String(x.effective_from) <= day).at(-1)?.effective_from;
    if (d === undefined) unassigned = true;
    return d === undefined ? [{ name: 'Owner', share: '100' }] : sets.filter((x) => x.effective_from === d);
  };
  const byPartner = new Map<string, bigint>();
  const bySet = Map.groupBy(daily, (r) => JSON.stringify(sharesOn(r.date).map((x) => [x.name, x.share])));
  for (const [key, days] of bySet) {
    const shares = (JSON.parse(key) as [string, string][]).map(([name, share]) => ({ name, share }));
    for (const p of splitByShares(days.reduce((t, r) => t + n(r.net), 0n), shares)) byPartner.set(p.name, (byPartner.get(p.name) ?? 0n) + p.amount);
  }

  // T4: per employee, from the pay runs. shortcut: insurable/pensionable = gross; cap at CRA's yearly maximums by hand.
  const { rows: t4 } = await sql<Record<string, string>>`
    select s.name, sum(p.gross) as box14, sum(p.cpp) as box16, sum(p.cpp2) as box16a, sum(p.ei) as box18, sum(p.tax) as box22,
           sum(p.gross) as box24, sum(p.gross) as box26, sum(p.employer_cpp) as employer_cpp, sum(p.employer_ei) as employer_ei
    from pay_runs p join staff s on s.id = p.staff_id where p.date between ${from} and ${to}
      and not exists (select 1 from journal_entries v where v.reverses_entry_id = p.entry_id) group by s.id, s.name order by s.name`.execute(trx);

  // GST returns recorded for periods in the year, and GST still on the books at year end.
  const gst = (await gstFilings(trx)).filter((f) => f.from.startsWith(`${year}-`)).map((f) => ({ from: f.from, to: f.to, filed: f.date }));
  const balance = await balances(trx, ['2100', '1410', '2410', '2420', '2430'], { asOf: to });
  const gstUnfiled = -balance('2100') - balance('1410');

  // Booth renters: rent charged (with GST) and what the shop paid out to them from their sales and tips.
  const { rows: renters } = await sql<{ name: string; rent_charged: string; paid_out: string }>`
    select s.name,
           coalesce(sum(l.amount) filter (where a.code = '1300' and e.external_id like 'rent:%'), 0) as rent_charged,
           coalesce(sum(l.amount) filter (where a.code in ('2200', '2300') and e.external_id like 'barberpay:%'), 0) as paid_out
    from staff s
    left join journal_lines l on l.staff_id = s.id
    left join journal_entries e on e.id = l.entry_id and e.status = 'posted' and e.date between ${from} and ${to}
    left join accounts a on a.id = l.account_id and e.id is not null
    where s.pay_type = 'booth_rent' group by s.id, s.name order by s.name`.execute(trx);

  const renterEi = await renterT4s(trx, year);

  const cents = (u: bigint) => fromUnits(u).replace(/(\.\d\d)00$/, '$1');
  const checks: string[] = [];
  const payrollOwing = -(balance('2410') + balance('2420') + balance('2430'));
  if (payrollOwing) checks.push(`$${cents(payrollOwing)} of payroll deductions was still owing to CRA at year end.`);
  for (const m of renterEi.missing) checks.push(`${m.name} rents a chair, but their EI isn't recorded for ${m.months.join(', ')} (Pay → EI for chair renters).`);
  if (gstUnfiled) checks.push(gstUnfiled > 0n ? `$${cents(gstUnfiled)} of GST you owe isn't in a recorded GST return.` : `$${cents(-gstUnfiled)} of GST you can claim back isn't in a recorded GST return.`);
  const claimed = (await purchases(trx, year)).filter((p) => toUnits(p.gst) > 0n);
  const [noReceipt, noNumber] = [claimed.filter((p) => p.needs_receipt).length, claimed.filter((p) => p.needs_gst_number).length];
  if (noReceipt) checks.push(`Purchases with GST claimed back but no receipt saved here: ${noReceipt} (Books → Receipts). Paper copies count too, if you've kept them.`);
  if (noNumber) checks.push(`Purchases of $100 or more missing the supplier's GST number: ${noNumber} (Books → Receipts).`);
  const unmapped = accts.filter((a) => !a.tax_line && n(a.amount) !== 0n);
  for (const a of unmapped) checks.push(`${a.code} ${a.name} has no T2125 line, so it's counted as other ${a.type === 'income' ? 'income' : 'expenses'}.`);
  const counted = await trx.selectFrom('stock_moves').select('id').where('kind', '=', 'count').where('date', '>=', `${year}-12-01`).where('date', '<=', to).executeTakeFirst();
  if (closing && !counted) checks.push('No stock count in December: count stock so closing inventory is right.');
  if (unassigned && sets.length) checks.push(`Profit before ${sets[0].effective_from} went to "Owner" because no shares were set before then; set shares from ${from}.`);
  if (byPartner.size > 1) checks.push('This is a partnership: each partner reports their share on their own T2125. A T5013 return is needed only above CRA\'s size thresholds.');

  return {
    year,
    lines: T2125_LINES,
    t2125: { income: fmtLines(t2125.income), cogs: fmtLines(t2125.cogs), expenses: fmtLines(t2125.expenses), net: t2125.net },
    partners: [...byPartner].map(([name, amount]) => ({ name, amount: fromUnits(amount) })),
    t4: t4.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, k === 'name' ? v : fromUnits(n(v))]))),
    renter_t4: renterEi.slips,
    gst,
    renters: renters.map((r) => ({ name: r.name, rent_charged: fromUnits(n(r.rent_charged)), paid_out: fromUnits(n(r.paid_out)) })),
    accounts: accts.map((a) => ({ id: a.id, code: a.code, name: a.name, type: a.type, tax_line: a.tax_line })),
    checks,
  };
}

export function taxRoutes(app: FastifyInstance) {
  app.get('/reports/tax-pack', (req) => {
    const { year } = z.object({ year: z.coerce.number().int().min(2000).max(2100) }).parse(req.query);
    return run(req, (trx) => taxPack(trx, year));
  });

  app.put('/accounts/:id/tax-line', (req) => {
    const { id: accountId } = z.object({ id }).parse(req.params);
    const { tax_line } = z.object({ tax_line: z.string().refine((l) => l in T2125_LINES, 'not a T2125 line').nullable() }).parse(req.body);
    return run(req, async (trx) => {
      const a = await trx.selectFrom('accounts').select('type').where('id', '=', accountId).where('type', 'in', ['income', 'expense']).executeTakeFirst();
      if (!a) throw httpError(404, 'no income or expense account with that id');
      if (tax_line && a.type !== lineType(tax_line)) throw httpError(400, `an ${a.type} account can't go on an ${lineType(tax_line)} line`);
      return trx.updateTable('accounts').set({ tax_line }).where('id', '=', accountId).returningAll().executeTakeFirstOrThrow();
    });
  });

  app.get('/partners', (req) => run(req, (trx) => trx.selectFrom('partner_shares').selectAll().orderBy('effective_from').orderBy('name').execute()));

  // Sets who owns the business, and in what shares, from a date on (replacing any set already on that date).
  app.put('/partners', (req) => {
    const b = z
      .object({ effective_from: date, partners: z.array(z.object({ name: z.string().trim().min(1).max(100), share: z.string().regex(/^\d{1,3}(\.\d{1,2})?$/) })).min(1).max(20) })
      .parse(req.body);
    if (b.partners.reduce((t, p) => t + toUnits(p.share), 0n) !== toUnits('100')) throw httpError(400, 'shares must add up to 100%');
    if (new Set(b.partners.map((p) => p.name)).size !== b.partners.length) throw httpError(400, 'each partner needs a different name');
    return run(req, async (trx) => {
      await trx.deleteFrom('partner_shares').where('effective_from', '=', b.effective_from).execute();
      return trx.insertInto('partner_shares').values(b.partners.map((p) => ({ ...p, effective_from: b.effective_from }))).returningAll().execute();
    });
  });

  app.get('/reports/gst', (req) => {
    const p = Period.parse(req.query);
    return run(req, (trx) => gstReturn(trx, p.from, p.to));
  });

  // Records the GST return as filed: clears the period's GST collected and credits, and pays (or receives) the net.
  app.post('/reports/gst/pay', async (req, reply) => {
    const p = Period.parse(req.body);
    const entry = await run(req, async (trx) => {
      const r = await gstReturn(trx, p.from, p.to);
      const clash = (await gstFilings(trx)).find((f) => f.from <= p.to && f.to >= p.from);
      if (clash) throw httpError(409, `this overlaps the GST return already recorded for ${clash.from} to ${clash.to}`);
      // A reversed return keeps its id, so recording the period again numbers the new one; two clicks still get the same number, and one fails.
      const key = `gst:${p.from}:${p.to}`;
      const before = await trx.selectFrom('journal_entries').select('id').where('external_id', 'like', `${key}%`).execute();
      if (toUnits(r.line105) === 0n && toUnits(r.line108) === 0n) throw httpError(400, 'no GST in this period');
      const acct = await shopAccounts(trx);
      const lines = nonZero([
        { accountId: acct.salesTax, amount: r.line105, description: 'GST collected (line 105)' },
        { accountId: acct.itc, amount: fromUnits(-toUnits(r.line108)), description: 'Input tax credits (line 108)' },
        // shortcut: a refund lands in checking the day it's recorded, not when CRA pays; use a CRA receivable if the gap matters.
        { accountId: acct.checking, amount: fromUnits(-toUnits(r.line109)), description: 'Net tax (line 109)' },
      ]);
      return createEntry(trx, { date: await shopToday(trx), memo: `GST return ${p.from} to ${p.to}`, externalId: before.length ? `${key}:${before.length + 1}` : key, source: 'shop', lines }, true);
    });
    return reply.code(201).send(entry);
  });

  // A bill paid on the spot (rent, supplies…), with the GST on it claimed back as an input tax credit.
  app.post('/expenses', async (req, reply) => {
    const b = z
      .object({ account_id: id, amount: price, gst: price.default('0'), paid_from: z.enum(['cash', 'checking']), memo: z.string().trim().max(200).optional(), supplier: z.string().trim().max(100).optional(), supplier_gst: SupplierGst.optional(), date: date.optional(), key: z.uuid() })
      .parse(req.body);
    const externalId = `expense:${b.key}`; // the caller sends one key per expense (required), so a retry records it once
    if (toUnits(b.amount) <= 0n) throw httpError(400, 'enter an amount');
    const entry = await run(req, async (trx) => {
      const account = await trx.selectFrom('accounts').select(['id', 'name', 'type']).where('id', '=', b.account_id).executeTakeFirst();
      if (account?.type !== 'expense') throw httpError(400, 'choose an expense account');
      if (await trx.selectFrom('journal_entries').select('id').where('external_id', '=', externalId).executeTakeFirst()) throw httpError(409, 'this expense is already recorded');
      const acct = await shopAccounts(trx);
      const total = toUnits(b.amount) + toUnits(b.gst);
      const lines = nonZero([
        { accountId: account.id, amount: b.amount },
        { accountId: acct.itc, amount: b.gst, description: 'GST paid' },
        { accountId: acct[b.paid_from], amount: fromUnits(-total) },
      ]);
      const memo = [b.supplier, b.memo || account.name].filter(Boolean).join(' · ');
      const e = await createEntry(trx, { date: b.date ?? (await shopToday(trx)), memo, externalId, source: 'shop', lines }, true);
      if (b.supplier_gst) await saveSupplierGst(trx, e.id, b.supplier_gst);
      return e;
    });
    return reply.code(201).send(entry);
  });
}
