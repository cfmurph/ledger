import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import { run } from './auth.js';
import { findSuggested, freeCode, SUGGESTED_ACCOUNTS } from './shop/accounts.js';

/** Common accounts for a shop like this one, and which it already has. */
export function suggestedRoutes(app: FastifyInstance) {
  app.get('/accounts/suggested', (req) =>
    run(req, async (trx) => {
      const { shop_type } = await trx.selectFrom('tenants').select('shop_type').executeTakeFirstOrThrow();
      const accounts = await trx.selectFrom('accounts').select(['id', 'code', 'name', 'type']).execute();
      return SUGGESTED_ACCOUNTS.filter((s) => !s.shopTypes || s.shopTypes.includes(shop_type)).map((s) => ({
        key: s.key,
        name: s.name,
        type: s.type,
        hint: s.hint,
        usual: !!s.usual,
        ask: !!s.ask,
        account_id: findSuggested(s, accounts)?.id ?? null,
      }));
    }),
  );

  // Adds the ones the shop doesn't have, already on their tax line. Safe to repeat; returns each key's account.
  app.post('/accounts/suggested', (req) => {
    const { keys } = z.object({ keys: z.array(z.string().refine((k) => SUGGESTED_ACCOUNTS.some((s) => s.key === k), 'not a suggested account')).min(1).max(50) }).parse(req.body);
    return run(req, async (trx) => {
      await sql`select pg_advisory_xact_lock(hashtext('accounts:' || app_tenant()))`.execute(trx); // two clicks at once don't add two
      const accounts = await trx.selectFrom('accounts').select(['id', 'code', 'name', 'type']).execute();
      const ids: Record<string, string> = {};
      for (const s of SUGGESTED_ACCOUNTS.filter((x) => keys.includes(x.key))) {
        let a = findSuggested(s, accounts);
        if (!a) {
          a = await trx
            .insertInto('accounts')
            .values({ code: freeCode(s.code, new Set(accounts.map((x) => x.code))), name: s.name, type: s.type, tax_line: s.tax_line ?? null })
            .returning(['id', 'code', 'name', 'type'])
            .executeTakeFirstOrThrow();
          accounts.push(a);
        }
        ids[s.key] = a.id;
      }
      return ids;
    });
  });
}
