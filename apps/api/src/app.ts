import Fastify, { type FastifyRequest } from 'fastify';
import { sql, type Transaction } from 'kysely';
import { z, ZodError } from 'zod';
import { withTenant } from './db.js';
import type { DB } from './db-types.js';

const id = z.string().regex(/^\d+$/); // bigint ids stay strings end to end
const money = z.string().regex(/^-?\d{1,15}(\.\d{1,4})?$/); // numeric(19,4) as a string, never a JS float
const date = z.iso.date();

const AccountBody = z.object({
  code: z.string().min(1),
  name: z.string().min(1),
  type: z.enum(['asset', 'liability', 'equity', 'income', 'expense']),
  parentId: id.optional(),
});
const EntryBody = z.object({
  date,
  memo: z.string().optional(),
  lines: z.array(z.object({ accountId: id, amount: money, description: z.string().optional() })).min(1),
});
const IdParams = z.object({ id });
const ImportAccountsBody = z.object({ accounts: z.array(AccountBody.omit({ parentId: true })).min(1).max(2000) });
const ImportEntriesBody = z.object({
  source: z.enum(['csv', 'xlsx', 'ofx', 'iif', 'sage50']),
  entries: z
    .array(EntryBody.extend({ externalId: z.string().min(1).max(200).optional(), post: z.boolean().default(true) }))
    .min(1)
    .max(2000),
});

type NewEntry = z.infer<typeof EntryBody> & { externalId?: string; source?: string };

/** The one path that writes journal entries; the database triggers check balance, locks and tenancy. */
async function createEntry(trx: Transaction<DB>, b: NewEntry, post = false) {
  const e = await trx
    .insertInto('journal_entries')
    .values({ date: b.date, memo: b.memo ?? null, external_id: b.externalId ?? null, source: b.source ?? 'manual' })
    .returningAll()
    .executeTakeFirstOrThrow();
  const lines = await trx
    .insertInto('journal_lines')
    .values(
      b.lines.map((l) => ({ entry_id: e.id, account_id: l.accountId, amount: l.amount, description: l.description || null })),
    )
    .returningAll()
    .execute();
  if (!post) return { ...e, lines };
  const posted = await trx
    .updateTable('journal_entries')
    .set({ status: 'posted' })
    .where('id', '=', e.id)
    .returningAll()
    .executeTakeFirstOrThrow();
  return { ...posted, lines };
}

// Postgres error code → HTTP status. Ledger rules raise check_violation (23514).
const pgStatus: Record<string, number> = { P0002: 404, '23505': 409, '42501': 403 };

export function buildApp(opts: { logger?: boolean } = {}) {
  const app = Fastify({ ...opts, bodyLimit: 10 * 1024 * 1024 }); // import batches run to a few MB

  // shortcut: tenant comes from a header with no auth; replace with real sessions in phase 2.
  const run = <T>(req: FastifyRequest, fn: (trx: Transaction<DB>) => Promise<T>) =>
    withTenant(id.parse(req.headers['x-tenant-id']), 'api', fn);

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) return reply.code(400).send({ error: 'invalid request', issues: err.issues });
    const { code = '', message } = err as { code?: string; message: string };
    const status = pgStatus[code] ?? (/^(23|22)/.test(code) ? 400 : undefined);
    if (status) return reply.code(status).send({ error: message });
    return reply.send(err);
  });

  app.get('/', () => ({ status: 'ok', note: 'API only; send an x-tenant-id header to the routes in the README' }));

  // Row-level security narrows tenants to the caller's own row.
  app.get('/company', async (req, reply) => {
    const row = await run(req, (trx) => trx.selectFrom('tenants').selectAll().executeTakeFirst());
    return row ?? reply.code(404).send({ error: 'company not found' });
  });

  app.get('/accounts', (req) =>
    run(req, (trx) => trx.selectFrom('accounts').selectAll().orderBy('code').execute()),
  );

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

  // shortcut: newest 100 entries only; add paging when a company outgrows it.
  app.get('/entries', (req) =>
    run(req, async (trx) => {
      const entries = await trx
        .selectFrom('journal_entries')
        .selectAll()
        .orderBy('date', 'desc')
        .orderBy('id', 'desc')
        .limit(100)
        .execute();
      if (!entries.length) return [];
      // A second query, not json_agg: JSON would turn numeric amounts into floats.
      const lines = await trx
        .selectFrom('journal_lines')
        .selectAll()
        .where('entry_id', 'in', entries.map((e) => e.id))
        .orderBy('id')
        .execute();
      return entries.map((e) => ({ ...e, lines: lines.filter((l) => l.entry_id === e.id) }));
    }),
  );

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
      const seen = new Set(
        ids.length
          ? (await trx.selectFrom('journal_entries').select('external_id').where('external_id', 'in', ids).execute()).map((r) => r.external_id)
          : [],
      );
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
    const row = await run(req, (trx) =>
      trx
        .updateTable('journal_entries')
        .set({ status: 'posted' })
        .where('id', '=', entryId)
        .returningAll()
        .executeTakeFirst(),
    );
    return row ?? reply.code(404).send({ error: `entry ${entryId} not found` });
  });

  app.post('/entries/:id/reverse', async (req, reply) => {
    const { id: entryId } = IdParams.parse(req.params);
    // Date is required: the DB's current_date is UTC, which is already "tomorrow" in the evening in the Americas.
    const b = z.object({ date }).parse(req.body);
    const { rows } = await run(req, (trx) =>
      sql<{ id: string }>`select reverse_entry(${entryId}, ${b.date}::date) as id`.execute(trx),
    );
    return reply.code(201).send(rows[0]);
  });

  app.put('/period-lock', (req) => {
    const b = z.object({ lockedThrough: date }).parse(req.body);
    return run(req, (trx) =>
      trx
        .insertInto('period_locks')
        .values({ locked_through: b.lockedThrough })
        .onConflict((oc) => oc.column('tenant_id').doUpdateSet({ locked_through: b.lockedThrough }))
        .returningAll()
        .executeTakeFirstOrThrow(),
    );
  });

  app.get('/reports/trial-balance', (req) =>
    run(req, (trx) => trx.selectFrom('trial_balance').selectAll().execute()),
  );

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
    return run(req, async (trx) =>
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

  return app;
}
