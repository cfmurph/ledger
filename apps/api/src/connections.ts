import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import { httpError, run } from './auth.js';
import { db } from './db.js';
import { date, id } from './entries.js';
import { icsFeed } from './shop/ics.js';
import { QB_HEADER, quickbooksFiles, type ExportEntry } from './shop/quickbooks.js';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** What a shop connects to other apps: calendar feeds and accounting exports. */
export function connectionRoutes(app: FastifyInstance) {
  // Makes a private calendar address for one person's bookings; any earlier one stops working. Barbers can make only their own.
  app.post('/staff/:id/calendar', async (req) => {
    const { id: staffId } = z.object({ id }).parse(req.params);
    const s = req.session!;
    if (s.role === 'barber' && staffId !== s.staffId) throw httpError(403, 'you can only link your own calendar');
    const token = randomBytes(24).toString('base64url');
    const row = await run(req, (trx) => trx.updateTable('staff').set({ calendar_token_hash: sha256(token) }).where('id', '=', staffId).returning('id').executeTakeFirst(), ['owner', 'barber']);
    if (!row) throw httpError(404, `staff ${staffId} not found`);
    return { url: `${process.env.APP_URL ?? 'http://localhost:5173'}/api/public/calendar/${token}.ics` };
  });

  // The feed itself. The address is the only key, so it carries first names and services, never phone numbers or emails.
  app.get('/public/calendar/:file', async (req, reply) => {
    const { file } = z.object({ file: z.string().regex(/^[\w-]{20,60}\.ics$/) }).parse(req.params);
    const who = await db
      .selectFrom('staff')
      .innerJoin('tenants', 'tenants.id', 'staff.tenant_id')
      .select(['staff.id', 'staff.name', 'tenants.name as shop'])
      .where('calendar_token_hash', '=', sha256(file.slice(0, -4)))
      .where('staff.active', '=', true)
      .executeTakeFirst();
    if (!who) throw httpError(404, 'this calendar link no longer works; make a new one in Ledger');
    const visits = await db
      .selectFrom('appointments')
      .innerJoin('services', 'services.id', 'appointments.service_id')
      .select(['appointments.id', 'starts_at', 'ends_at', 'customer_name', 'services.name as service'])
      .where('appointments.staff_id', '=', who.id)
      .where('status', 'in', ['booked', 'done'])
      .where('starts_at', '>', sql<Date>`now() - interval '7 days'`)
      .orderBy('starts_at')
      .execute();
    const events = visits.map((v) => ({ uid: `visit-${v.id}@ledger`, start: v.starts_at, end: v.ends_at, title: `${v.service}: ${v.customer_name.split(/\s+/)[0]}`, location: who.shop }));
    return reply.type('text/calendar; charset=utf-8').header('cache-control', 'private, max-age=300').send(icsFeed(`${who.name} · ${who.shop}`, events));
  });

  // Posted entries as rows for QuickBooks Online's journal import, in files small enough for it.
  app.get('/export/quickbooks', async (req) => {
    const q = z.object({ from: date, to: date }).refine((p) => p.from <= p.to, 'from must be on or before to').parse(req.query);
    const entries = await run(req, async (trx) => {
      // amount as text: JSON would turn it into a float.
      const { rows } = await sql<ExportEntry>`
        select e.id::text as id, e.date::text as date, e.memo,
               json_agg(json_build_object('account', case when p.id is null then a.name else p.name || ':' || a.name end, 'amount', l.amount::text, 'description', l.description) order by l.id) as lines
        from journal_entries e join journal_lines l on l.entry_id = e.id join accounts a on a.id = l.account_id left join accounts p on p.id = a.parent_id
        where e.status = 'posted' and e.date between ${q.from}::date and ${q.to}::date
        group by e.id order by e.date, e.id`.execute(trx);
      return rows;
    });
    return { header: QB_HEADER, files: quickbooksFiles(entries) };
  });
}
