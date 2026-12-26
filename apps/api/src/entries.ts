import { sql, type Transaction } from 'kysely';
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

type Line = z.infer<typeof EntryBody>['lines'][number] & { staffId?: string };
type NewEntry = Omit<z.infer<typeof EntryBody>, 'lines'> & { lines: Line[]; externalId?: string; source?: string };

/** SQL: the entry `alias` hasn't been reversed in the journal. */
export const inForce = (alias: string) => sql<boolean>`not exists (select 1 from journal_entries v where v.reverses_entry_id = ${sql.ref(`${alias}.id`)})`;

/**
 * The external id for something recorded once (a pay period, a month's rent, a GST return), or null if it's already recorded.
 * A reversed entry keeps its id, so recording it again adds a number; two clicks get the same one, and the second fails.
 */
export async function onceId(trx: Transaction<DB>, key: string) {
  const rows = await trx
    .selectFrom('journal_entries as e')
    .select(inForce('e').as('active'))
    .where((eb) => eb.or([eb('external_id', '=', key), eb('external_id', 'like', `${key}:%`)]))
    .execute();
  if (rows.some((r) => r.active)) return null;
  return rows.length ? `${key}:${rows.length + 1}` : key;
}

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
      b.lines.map((l) => ({ entry_id: e.id, account_id: l.accountId, amount: l.amount, description: l.description || null, staff_id: l.staffId ?? null })),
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

