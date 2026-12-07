import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely';
import pg from 'pg';
import type { DB } from './db-types.js';

// Keep SQL dates as 'YYYY-MM-DD' strings; pg's default Date parsing shifts them by timezone.
pg.types.setTypeParser(pg.types.builtins.DATE, (v) => v);

export const db = new Kysely<DB>({
  dialect: new PostgresDialect({
    pool: new pg.Pool({
      connectionString: process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5435/postgres',
      // shortcut: PGlite (dev/tests) is one shared session, so it gets 1 connection and requests queue; real Postgres uses 10.
      max: Number(process.env.DB_POOL_MAX ?? 10),
    }),
  }),
});

// Each tenant request runs in one transaction as ledger_app, so row-level security scopes every query.
export function withTenant<T>(tenantId: string, actor: string, fn: (trx: Transaction<DB>) => Promise<T>) {
  return db.transaction().execute(async (trx) => {
    await sql`set local role ledger_app`.execute(trx);
    await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.actor', ${actor}, true)`.execute(trx);
    return fn(trx);
  });
}
