import type { FastifyInstance } from 'fastify';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { httpError, run } from './auth.js';
import type { DB } from './db-types.js';
import { id } from './entries.js';
import { SHOP_ACCOUNTS } from './shop/accounts.js';
import { fromUnits, toUnits } from './shop/post.js';

type Trx = Transaction<DB>;
const IdParams = z.object({ id });
const MAX_BYTES = 5 * 1024 * 1024; // the app shrinks photos to well under this
const MAX_FILES = 10; // per purchase

/** A supplier's GST number, however it's typed: '12345 6789 rt0001' → '123456789RT0001'. The RT part is optional. */
export const SupplierGst = z
  .string()
  .transform((s) => s.replace(/[\s-]/g, '').toUpperCase())
  .pipe(z.string().regex(/^\d{9}(RT\d{4})?$/, 'a GST number is 9 digits, often followed by RT0001'));

/** What a file really is, from its first bytes: the name and type a browser sends can say anything. */
export function fileType(b: Buffer) {
  if (b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (b.toString('latin1', 0, 5) === '%PDF-') return 'application/pdf';
  return null;
}

export const saveSupplierGst = (trx: Trx, entryId: string, supplier_gst: string) =>
  trx.insertInto('purchase_details').values({ entry_id: entryId, supplier_gst }).onConflict((oc) => oc.column('entry_id').doUpdateSet({ supplier_gst })).execute();

/**
 * A year's purchases (expenses, bills, stock, and anything else with GST to claim back) and what each is missing.
 * The CRA wants the supplier's GST number once the total is $100 or more: Input Tax Credit Information (GST/HST) Regulations, s. 3.
 */
export async function purchases(trx: Trx, year: number) {
  const { rows } = await sql<{ id: string; date: string; memo: string | null; total: string; gst: string; receipts: number; supplier_gst: string | null }>`
    select e.id, e.date::text as date, e.memo, m.total, m.gst, (select count(*) from receipts r where r.entry_id = e.id)::int as receipts, d.supplier_gst
    from journal_entries e
    join lateral (
      select coalesce(sum(l.amount) filter (where l.amount > 0), 0) as total, coalesce(sum(l.amount) filter (where a.code = ${SHOP_ACCOUNTS.itc.code}), 0) as gst
      from journal_lines l join accounts a on a.id = l.account_id where l.entry_id = e.id
    ) m on true
    left join purchase_details d on d.entry_id = e.id
    where e.status = 'posted' and e.date between ${`${year}-01-01`} and ${`${year}-12-31`}
      and e.reverses_entry_id is null and not exists (select 1 from journal_entries v where v.reverses_entry_id = e.id)
      and coalesce(e.external_id, '') not like 'gst:%' and (e.external_id like 'expense:%' or e.external_id like 'bill:%' or m.gst > 0)
    order by e.date desc, e.id desc`.execute(trx);
  return rows.map((r) => {
    const [total, gst] = [toUnits(String(r.total)), toUnits(String(r.gst))];
    return { ...r, total: fromUnits(total), gst: fromUnits(gst), needs_receipt: r.receipts === 0, needs_gst_number: gst > 0n && total >= toUnits('100') && !r.supplier_gst };
  });
}

export function receiptRoutes(app: FastifyInstance) {
  app.get('/purchases', (req) => {
    const { year } = z.object({ year: z.coerce.number().int().min(2000).max(2100) }).parse(req.query);
    return run(req, (trx) => purchases(trx, year));
  });

  app.get('/entries/:id/receipts', (req) => {
    const { id: entryId } = IdParams.parse(req.params);
    return run(req, (trx) => trx.selectFrom('receipts').select(['id', 'name', 'type', 'size', 'created_at']).where('entry_id', '=', entryId).orderBy('id').execute());
  });

  // The file arrives as base64 in JSON, like every other request, so a page on another site can't send one.
  app.post('/entries/:id/receipts', async (req, reply) => {
    const { id: entryId } = IdParams.parse(req.params);
    const b = z.object({ name: z.string().trim().min(1).max(200), data: z.base64() }).parse(req.body);
    const data = Buffer.from(b.data, 'base64');
    if (data.length > MAX_BYTES) throw httpError(400, 'that file is over 5 MB');
    const type = fileType(data);
    if (!type) throw httpError(400, 'a receipt must be a photo (JPEG, PNG or WebP) or a PDF');
    const row = await run(req, async (trx) => {
      const entry = await trx.selectFrom('journal_entries').select('status').where('id', '=', entryId).executeTakeFirst();
      if (entry?.status !== 'posted') throw httpError(404, 'no purchase with that id');
      const { n } = await trx.selectFrom('receipts').select((eb) => eb.fn.countAll<string>().as('n')).where('entry_id', '=', entryId).executeTakeFirstOrThrow();
      if (Number(n) >= MAX_FILES) throw httpError(400, `a purchase can have ${MAX_FILES} files`);
      const r = await trx.insertInto('receipts').values({ entry_id: entryId, name: b.name, type, size: data.length }).returningAll().executeTakeFirstOrThrow();
      // shortcut: files live in the database, so they're backed up and kept apart by shop like everything else; move them to S3 if they outgrow it.
      await trx.insertInto('receipt_files').values({ receipt_id: r.id, data }).execute();
      return r;
    });
    return reply.code(201).send(row);
  });

  app.get('/receipts/:id/file', async (req, reply) => {
    const { id: receiptId } = IdParams.parse(req.params);
    const r = await run(req, (trx) =>
      trx.selectFrom('receipts as r').innerJoin('receipt_files as f', 'f.receipt_id', 'r.id').select(['r.name', 'r.type', 'f.data']).where('r.id', '=', receiptId).executeTakeFirst(),
    );
    if (!r) throw httpError(404, 'no receipt with that id');
    return reply
      .type(r.type)
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, no-store')
      .header('content-disposition', `inline; filename*=UTF-8''${encodeURIComponent(r.name).replace(/['()*]/g, '')}`)
      .send(r.data);
  });

  // For a wrong or blurry photo. Not once the books are locked: the CRA can ask for that year's receipts for six years.
  app.delete('/receipts/:id', (req) => {
    const { id: receiptId } = IdParams.parse(req.params);
    return run(req, async (trx) => {
      const r = await trx.selectFrom('receipts as r').innerJoin('journal_entries as e', 'e.id', 'r.entry_id').select('e.date').where('r.id', '=', receiptId).executeTakeFirst();
      if (!r) throw httpError(404, 'no receipt with that id');
      const lock = await trx.selectFrom('period_locks').select('locked_through').executeTakeFirst();
      if (lock && r.date <= lock.locked_through) throw httpError(400, `the books are locked through ${lock.locked_through}, so this receipt has to stay`);
      await trx.deleteFrom('receipts').where('id', '=', receiptId).execute();
      return { id: receiptId, removed: true };
    });
  });

  app.put('/entries/:id/supplier-gst', (req) => {
    const { id: entryId } = IdParams.parse(req.params);
    const { supplier_gst } = z.object({ supplier_gst: SupplierGst.or(z.literal('')) }).parse(req.body);
    return run(req, async (trx) => {
      const entry = await trx.selectFrom('journal_entries').select('status').where('id', '=', entryId).executeTakeFirst();
      if (entry?.status !== 'posted') throw httpError(404, 'no purchase with that id');
      if (supplier_gst) await saveSupplierGst(trx, entryId, supplier_gst);
      else await trx.deleteFrom('purchase_details').where('entry_id', '=', entryId).execute();
      return { supplier_gst: supplier_gst || null };
    });
  });
}
