import type { Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from './db-types.js';

export const id = z.string().regex(/^\d+$/); // bigint ids stay strings end to end
export const money = z.string().regex(/^-?\d{1,15}(\.\d{1,4})?$/); // numeric(19,4) as a string, never a JS float
export const date = z.iso.date();

export const EntryBody = z.object({
  date,
  memo: z.string().optional(),
  lines: z.array(z.object({ accountId: id, amount: money, description: z.string().optional() })).min(1),
});

export type NewEntry = z.infer<typeof EntryBody> & { externalId?: string; source?: string };

/** The one path that writes journal entries; the database triggers check balance, locks and tenancy. */
export async function createEntry(trx: Transaction<DB>, b: NewEntry, post = false) {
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

