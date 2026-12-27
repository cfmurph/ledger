import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import type { IncomingMessage } from 'node:http';
import { sql } from 'kysely';
import { z, ZodError } from 'zod';
import { authRoutes, httpError, run, sessionOf, ShopType, validZone } from './auth.js';
import { connectionRoutes } from './connections.js';
import { createEntry, date, EntryBody, id, inForce } from './entries.js';
import { billingRoutes, checkNotReadOnly } from './billing.js';
import { billRoutes } from './bills.js';
import { bookingRoutes } from './book.js';
import { customerRoutes } from './customers.js';
import { payRoutes } from './pay.js';
import { qboRoutes } from './qbo.js';
import { renterEiRoutes } from './renter-ei.js';
import { suggestedRoutes } from './suggested.js';
import { taxRoutes } from './tax.js';
import { salesRoutes, shopToday } from './sales.js';
import { shopRoutes } from './shop.js';
import { stripeRoutes } from './stripe.js';
import { receiptRoutes } from './receipts.js';
import { textsOn } from './text.js';

const AccountBody = z.object({
  code: z.string().min(1),
  name: z.string().min(1),
  type: z.enum(['asset', 'liability', 'equity', 'income', 'expense']),
  parentId: id.optional(),
});
const IdParams = z.object({ id });
const ImportAccountsBody = z.object({
  accounts: z
    .array(AccountBody.omit({ parentId: true }))
    .min(1)
    .max(2000),
});
const ImportEntriesBody = z.object({
  source: z.enum(['csv', 'xlsx', 'ofx', 'iif', 'sage50']),
  entries: z
    .array(EntryBody.extend({ externalId: z.string().min(1).max(200).optional(), post: z.boolean().default(true) }))
    .min(1)
    .max(2000),
});

// Postgres error code → HTTP status. Ledger rules raise check_violation (23514).
const pgStatus: Record<string, number> = { P0002: 404, '23505': 409, '42501': 403 };

/**
 * `web`: in production, also serve the built web app (apps/web/dist) on the same domain: /api/* is the API, as Vite's dev
 * proxy has it, and every other path a file. One domain keeps cookies, booking links and the app-link files simple.
 * `trustProxy`: behind a proxy, so rate limits see each client's address, not the proxy's. Give the
 * proxy's addresses (10.0.0.0/23): `true` also believes an address the client made up, when the proxy passes it along (Amazon's does).
 */
export function buildApp(opts: { logger?: boolean; web?: string; trustProxy?: boolean | string } = {}) {
  const { web, ...fastifyOpts } = opts;
  const app = Fastify({
    ...fastifyOpts,
    bodyLimit: 10 * 1024 * 1024, // import batches run to a few MB
    ...(web && { rewriteUrl: (req: IncomingMessage) => (/^\/api(\/|$)/.test(req.url!) ? req.url!.slice(4) || '/' : `/_web${req.url}`) }),
  });
  if (web) app.register(fastifyStatic, { root: web, prefix: '/_web/', dotfiles: 'allow' }); // .well-known

  // JSON bodies only: text/plain is a type a cross-site form may send without a CORS preflight.
  app.removeContentTypeParser('text/plain');

  // Every route but these needs a signed-in session; run() then scopes the request to its tenant.
  // Customer routes check their own (customer) session.
  const open = /^\/($|\?|_web\/|signup|login|logout|password\/(forgot|reset)|public\/|webhooks\/|customer\/)/;
  app.addHook('onRequest', async (req) => {
    if (open.test(req.url)) return;
    req.session = await sessionOf(req);
    if (!req.session) throw httpError(401, 'please sign in');
    await checkNotReadOnly(req);
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) return reply.code(400).send({ error: 'invalid request', issues: err.issues });
    const { code = '', message, statusCode, constraint } = err as { code?: string; message: string; statusCode?: number; constraint?: string };
    const status = pgStatus[code] ?? (/^(23|22)/.test(code) ? 400 : statusCode && statusCode < 500 ? statusCode : undefined);
    // Postgres's own constraint and data errors name tables and columns; the ledger's rules raise plain sentences.
    if (status && (constraint || code.startsWith('22') || code === '42501'))
      return reply.code(status).send({ error: status === 409 ? 'that already exists' : status === 403 ? 'not allowed' : 'invalid value' });
    if (status) return reply.code(status).send({ error: message });
    req.log.error(err);
    return reply.code(500).send({ error: 'something went wrong' });
  });

  // shortcut: limits count per process (one copy on AWS); add a shared store before running more than one.
  app.register(rateLimit, { max: 300, timeWindow: '1 minute' });
  // Routes load after the limiter so it sees every one of them.
  app.register(async (app) => {
    app.get('/', () => ({ status: 'ok', note: 'API only; sign in with POST /login, then call the routes in the README' }));
    authRoutes(app);
    shopRoutes(app);
    salesRoutes(app);
    bookingRoutes(app);
    customerRoutes(app);
    stripeRoutes(app);
    payRoutes(app);
    renterEiRoutes(app);
    taxRoutes(app);
    billRoutes(app);
    billingRoutes(app);
    suggestedRoutes(app);
    connectionRoutes(app);
    receiptRoutes(app);
    qboRoutes(app);

    app.get('/me', (req) => ({ ...req.session }));

    app.put('/settings', (req) => {
      const b = z
        .object({
          name: z.string().trim().min(1).max(100),
          timezone: z.string().min(1),
          salesTaxRate: z.string().regex(/^0(\.\d{1,5})?$/),
          gstNumber: z
            .string()
            .trim()
            .toUpperCase()
            .regex(/^\d{9}RT\d{4}$/, 'GST number looks like 123456789RT0001')
            .or(z.literal(''))
            .optional(),
          gstPeriod: z.enum(['monthly', 'quarterly', 'annual']).optional(),
          payPeriodStart: z.iso.date().or(z.literal('')).optional(), // bi-weekly barber pay from this day; '' turns it off
          shopType: ShopType.optional(),
          textReminders: z.boolean().optional(),
          cancelHours: z.number().int().min(0).max(336).optional(), // cancelling this long before a visit gives the deposit back
        })
        .parse(req.body);
      if (!validZone(b.timezone)) throw httpError(400, 'unknown timezone');
      return run(req, (trx) =>
        trx
          .updateTable('tenants')
          .set({
            name: b.name,
            timezone: b.timezone,
            sales_tax_rate: b.salesTaxRate,
            ...(b.gstNumber !== undefined && { gst_number: b.gstNumber || null }),
            ...(b.gstPeriod && { gst_period: b.gstPeriod }),
            ...(b.payPeriodStart !== undefined && { pay_period_start: b.payPeriodStart || null }),
            ...(b.shopType && { shop_type: b.shopType }),
            ...(b.textReminders !== undefined && { text_reminders: b.textReminders }),
            ...(b.cancelHours !== undefined && { cancel_hours: b.cancelHours }),
          })
          .returningAll()
          .executeTakeFirstOrThrow(),
      );
    });

    // Row-level security narrows tenants to the caller's own row.
    app.get('/company', async (req, reply) => {
      const row = await run(
        req,
        (trx) =>
          trx
            .selectFrom('tenants')
            .selectAll()
            .select(sql<string | null>`(select locked_through::text from period_locks)`.as('locked_through'))
            .executeTakeFirst(),
        ['owner', 'barber'],
      );
      return row ? { ...row, texts_available: textsOn() } : reply.code(404).send({ error: 'company not found' });
    });

    app.get('/accounts', (req) => run(req, (trx) => trx.selectFrom('accounts').selectAll().orderBy('code').execute()));

    app.post('/accounts', async (req, reply) => {
      const b = AccountBody.parse(req.body);
      const row = await run(req, (trx) =>
        trx
          .insertInto('accounts')
          .values({ code: b.code, name: b.name, type: b.type, parent_id: b.parentId ?? null })
          .returningAll()
          .executeTakeFirstOrThrow(),
      );
      return reply.code(201).send(row);
    });

    // Newest first, 100 at a time. q matches the memo, a line's description or account, or an exact amount ("1250.5", "$1,250.50").
    app.get('/entries', (req) => {
      const f = z
        .object({ account: id.optional(), status: z.enum(['draft', 'posted']).optional(), q: z.string().trim().toLowerCase().max(200).default(''), offset: z.coerce.number().int().min(0).default(0) })
        .parse(req.query);
      const amount = /^-?(\d{1,15}(\.\d{1,4})?)$/.exec(f.q.replace(/[$,]/g, ''))?.[1] ?? null;
      return run(req, async (trx) => {
        const entries = await trx
          .selectFrom('journal_entries as e')
          .selectAll('e')
          .select(sql<boolean>`not ${inForce('e')}`.as('reversed'))
          .$if(!!f.status, (qb) => qb.where('e.status', '=', f.status!))
          .$if(!!f.account, (qb) => qb.where(sql<boolean>`exists (select 1 from journal_lines l where l.entry_id = e.id and l.account_id = ${f.account})`))
          .$if(!!f.q, (qb) =>
            qb.where(sql<boolean>`(strpos(lower(e.memo), ${f.q}) > 0 or exists (
              select 1 from journal_lines l join accounts a on a.id = l.account_id
              where l.entry_id = e.id and (strpos(lower(l.description), ${f.q}) > 0 or strpos(lower(a.name), ${f.q}) > 0 or abs(l.amount) = ${amount}::numeric)))`),
          )
          .orderBy('e.date', 'desc')
          .orderBy('e.id', 'desc')
          .limit(100)
          .offset(f.offset)
          .execute();
        if (!entries.length) return [];
        // A second query, not json_agg: JSON would turn numeric amounts into floats.
        const lines = await trx
          .selectFrom('journal_lines')
          .selectAll()
          .where(
            'entry_id',
            'in',
            entries.map((e) => e.id),
          )
          .orderBy('id')
          .execute();
        return entries.map((e) => ({ ...e, lines: lines.filter((l) => l.entry_id === e.id) }));
      });
    });

    app.post('/entries', async (req, reply) => {
      const b = EntryBody.parse(req.body);
      return reply.code(201).send(await run(req, (trx) => createEntry(trx, b)));
    });

    app.post('/import/accounts', async (req) => {
      const { accounts } = ImportAccountsBody.parse(req.body);
      const created = await run(req, (trx) =>
        trx
          .insertInto('accounts')
          .values(accounts)
          .onConflict((oc) => oc.columns(['tenant_id', 'code']).doNothing())
          .returning('id')
          .execute(),
      );
      return { created: created.length, skipped: accounts.length - created.length };
    });

    // All or nothing: one bad entry rolls back the batch, and the error names it. Known external ids are skipped.
    app.post('/import/entries', async (req) => {
      const b = ImportEntriesBody.parse(req.body);
      return run(req, async (trx) => {
        const ids = b.entries.flatMap((e) => (e.externalId ? [e.externalId] : []));
        const seen = new Set(ids.length ? (await trx.selectFrom('journal_entries').select('external_id').where('external_id', 'in', ids).execute()).map((r) => r.external_id) : []);
        let created = 0;
        for (const [i, e] of b.entries.entries()) {
          if (e.externalId && seen.has(e.externalId)) continue;
          if (e.externalId) seen.add(e.externalId);
          try {
            await createEntry(trx, { ...e, source: b.source }, e.post);
          } catch (err) {
            throw Object.assign(err as Error, { message: `Entry ${i + 1} (${e.date}${e.memo ? `, ${e.memo}` : ''}): ${(err as Error).message}` });
          }
          created++;
        }
        return { created, skipped: b.entries.length - created };
      });
    });

    app.post('/entries/:id/post', async (req, reply) => {
      const { id: entryId } = IdParams.parse(req.params);
      const row = await run(req, (trx) => trx.updateTable('journal_entries').set({ status: 'posted' }).where('id', '=', entryId).returningAll().executeTakeFirst());
      return row ?? reply.code(404).send({ error: `entry ${entryId} not found` });
    });

    app.post('/entries/:id/reverse', async (req, reply) => {
      const { id: entryId } = IdParams.parse(req.params);
      // Date is required: the DB's current_date is UTC, which is already "tomorrow" in the evening in the Americas.
      const b = z.object({ date }).parse(req.body);
      const { rows } = await run(req, async (trx) => {
        // Reversing only the entry would leave the sale paid, the customer not refunded and the stock wrong.
        const sale = await trx.selectFrom('sales').select('id').where((eb) => eb.or([eb('entry_id', '=', entryId), eb('kept_entry_id', '=', entryId)])).executeTakeFirst();
        if (sale) throw httpError(400, `this entry is sale #${sale.id}; refund it in Checkout instead`);
        return sql<{ id: string }>`select reverse_entry(${entryId}, ${b.date}::date) as id`.execute(trx);
      });
      return reply.code(201).send(rows[0]);
    });

    app.put('/period-lock', (req) => {
      const b = z.object({ lockedThrough: date }).parse(req.body);
      return run(req, async (trx) => {
        if (b.lockedThrough >= (await shopToday(trx))) throw httpError(400, "lock only days before today; today's sales still need booking");
        return trx
          .insertInto('period_locks')
          .values({ locked_through: b.lockedThrough })
          .onConflict((oc) => oc.column('tenant_id').doUpdateSet({ locked_through: b.lockedThrough }))
          .returningAll()
          .executeTakeFirstOrThrow();
      });
    });

    app.get('/reports/trial-balance', (req) => run(req, (trx) => trx.selectFrom('trial_balance').selectAll().execute()));

    app.get('/reports/pnl', (req) => {
      const q = z.object({ from: date, to: date }).parse(req.query);
      return run(req, async (trx) => {
        const rows = (await sql`select * from profit_and_loss(${q.from}, ${q.to})`.execute(trx)).rows;
        const [totals] = (
          await sql<{ net_income: string }>`
          select coalesce(sum(case when type = 'income' then amount else -amount end), 0.0000) as net_income
          from profit_and_loss(${q.from}, ${q.to})`.execute(trx)
        ).rows;
        return { rows, netIncome: totals.net_income };
      });
    });

    // Income and expenses per calendar month of one year, for the dashboard chart. Months with no activity are omitted.
    app.get('/reports/monthly', (req) => {
      const { year } = z.object({ year: z.coerce.number().int().min(1900).max(9999) }).parse(req.query);
      return run(
        req,
        async (trx) =>
          (
            await sql<{ month: number; income: string; expenses: string }>`
          select extract(month from e.date)::int as month,
                 coalesce(-sum(l.amount) filter (where a.type = 'income'), 0.0000) as income,
                 coalesce(sum(l.amount) filter (where a.type = 'expense'), 0.0000) as expenses
          from journal_lines l
          join journal_entries e on e.id = l.entry_id and e.status = 'posted'
          join accounts a on a.id = l.account_id
          where a.type in ('income', 'expense')
            and e.date >= make_date(${year}, 1, 1) and e.date < make_date(${year} + 1, 1, 1)
          group by 1
          order by 1`.execute(trx)
          ).rows,
      );
    });

    app.get('/reports/balance-sheet', (req) => {
      const q = z.object({ asOf: date }).parse(req.query);
      return run(req, async (trx) => {
        const rows = (await sql`select * from balance_sheet(${q.asOf})`.execute(trx)).rows;
        const [totals] = (
          await sql<{ assets: string; liabilities_and_equity: string }>`
          select coalesce(sum(amount) filter (where type = 'asset'), 0.0000) as assets,
                 coalesce(sum(amount) filter (where type <> 'asset'), 0.0000) as liabilities_and_equity
          from balance_sheet(${q.asOf})`.execute(trx)
        ).rows;
        return { rows, assets: totals.assets, liabilitiesAndEquity: totals.liabilities_and_equity };
      });
    });
  });

  return app;
}
