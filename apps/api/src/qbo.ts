import { createHash, randomBytes } from 'node:crypto';
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import { httpError, run } from './auth.js';
import { db } from './db.js';
import { date, id } from './entries.js';
import { CLASSIFICATION, dayLines, journalEntry, newAccount, type DayTotal } from './shop/quickbooks-entry.js';
import { seal, unseal } from './totp.js';

/**
 * Sends a shop's books to QuickBooks Online: one summary journal entry for each finished day, one way.
 * Off until QBO_CLIENT_ID and QBO_CLIENT_SECRET (an Intuit developer app) are set.
 */
export const qboOn = () => !!(process.env.QBO_CLIENT_ID && process.env.QBO_CLIENT_SECRET);
const AUTHORIZE = 'https://appcenter.intuit.com/connect/oauth2';
const TOKEN = 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer';
const REVOKE = 'https://developer.api.intuit.com/v2/oauth2/tokens/revoke';
const apiBase = () => (process.env.QBO_ENV === 'production' ? 'https://quickbooks.api.intuit.com' : 'https://sandbox-quickbooks.api.intuit.com');
const appUrl = () => process.env.APP_URL ?? 'http://localhost:5173';
const redirectUri = () => `${appUrl()}/api/quickbooks/callback`; // must match the one in the Intuit app exactly
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const basic = () => `Basic ${Buffer.from(`${process.env.QBO_CLIENT_ID}:${process.env.QBO_CLIENT_SECRET}`).toString('base64')}`;
const RECONNECT = 'QuickBooks needs you to connect again';

async function askTokens(params: Record<string, string>) {
  const res = await fetch(TOKEN, { method: 'POST', headers: { authorization: basic(), accept: 'application/json' }, body: new URLSearchParams(params) });
  if (!res.ok) throw httpError(400, res.status === 400 ? RECONNECT : 'QuickBooks is not answering; try again later');
  const t = (await res.json()) as { access_token: string; refresh_token: string; expires_in: number };
  return { access_token: seal(t.access_token), refresh_token: seal(t.refresh_token), access_expires_at: new Date(Date.now() + t.expires_in * 1000) };
}

/** A working access token. The row is locked while refreshing: using a refresh token replaces it, so two at once would lose one. */
async function accessToken(tenantId: string) {
  return db.transaction().execute(async (trx) => {
    const c = await trx.selectFrom('qbo_connections').selectAll().where('tenant_id', '=', tenantId).forUpdate().executeTakeFirst();
    if (!c) throw httpError(400, 'connect QuickBooks first');
    if (c.access_expires_at.getTime() > Date.now() + 5 * 60000) return { realm: c.realm_id, token: unseal(c.access_token) };
    const t = await askTokens({ grant_type: 'refresh_token', refresh_token: unseal(c.refresh_token) });
    await trx.updateTable('qbo_connections').set(t).where('tenant_id', '=', tenantId).execute();
    return { realm: c.realm_id, token: unseal(t.access_token) };
  });
}

async function qbo<T>(tenantId: string, path: string, body?: object): Promise<T> {
  const { realm, token } = await accessToken(tenantId);
  const res = await fetch(`${apiBase()}/v3/company/${encodeURIComponent(realm)}/${path}${path.includes('?') ? '&' : '?'}minorversion=75`, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body && { 'content-type': 'application/json' }) },
    body: body && JSON.stringify(body),
  });
  if (res.status === 401) throw httpError(400, RECONNECT);
  const data = (await res.json().catch(() => ({}))) as { Fault?: { Error?: { Message?: string; Detail?: string }[] } };
  if (!res.ok || data.Fault) {
    const e = data.Fault?.Error?.[0];
    throw httpError(400, `QuickBooks said: ${e?.Detail || e?.Message || `error ${res.status}`}`.slice(0, 300));
  }
  return data as T;
}

type QboAccount = { Id: string; Name: string; Classification: string; AccountType: string; AccountSubType?: string };
/** Every active account, a page at a time. */
async function qboAccounts(tenantId: string) {
  const all: QboAccount[] = [];
  for (;;) {
    const q = encodeURIComponent(`select * from Account where Active = true startposition ${all.length + 1} maxresults 1000`);
    const page = (await qbo<{ QueryResponse: { Account?: QboAccount[] } }>(tenantId, `query?query=${q}`)).QueryResponse.Account ?? [];
    all.push(...page);
    if (page.length < 1000) return all;
  }
}
// Receivable and payable lines need a customer or vendor, and QuickBooks manages its own sales tax accounts.
const usable = (a: QboAccount) => !['Accounts Receivable', 'Accounts Payable'].includes(a.AccountType) && !/^GlobalTax|^SalesTaxPayable$/.test(a.AccountSubType ?? '');

const mapped = async (tenantId: string, realm: string) =>
  new Map((await db.selectFrom('qbo_accounts').select(['account_id', 'qbo_id']).where('tenant_id', '=', tenantId).where('realm_id', '=', realm).execute()).map((r) => [r.account_id, r.qbo_id]));
const saveMap = (tenantId: string, realm: string, accountId: string, qboId: string) =>
  db
    .insertInto('qbo_accounts')
    .values({ tenant_id: tenantId, realm_id: realm, account_id: accountId, qbo_id: qboId })
    .onConflict((oc) => oc.columns(['tenant_id', 'realm_id', 'account_id']).doUpdateSet({ qbo_id: qboId }))
    .execute();

/** Adds the accounts QuickBooks doesn't have yet. */
async function addMissing(tenantId: string, realm: string, accounts: Pick<DayTotal, 'account_id' | 'code' | 'name' | 'type'>[]) {
  const map = await mapped(tenantId, realm);
  const missing = accounts.filter((a) => !map.has(a.account_id));
  if (!missing.length) return map;
  const taken = new Set((await qboAccounts(tenantId)).map((a) => a.Name.toLowerCase()));
  for (const a of missing) {
    const body = newAccount(a, taken);
    const made = await qbo<{ Account: QboAccount }>(tenantId, `account?requestid=ledger-a${realm}-${a.account_id}`, body);
    taken.add(body.Name.toLowerCase());
    await saveMap(tenantId, realm, a.account_id, made.Account.Id);
    map.set(a.account_id, made.Account.Id);
  }
  return map;
}

/** Groups posted entries not sent to this company yet into a batch for each finished day. */
async function makeBatches(tenantId: string) {
  await db.transaction().execute(async (trx) => {
    const c = await trx.selectFrom('qbo_connections').select(['realm_id', 'start_date']).where('tenant_id', '=', tenantId).forUpdate().executeTakeFirst(); // one run at a time
    if (!c) return;
    const { rows } = await sql<{ id: string; date: string }>`
      select e.id, e.date from journal_entries e join tenants t on t.id = e.tenant_id
      where e.tenant_id = ${tenantId} and e.status = 'posted' and e.date >= ${c.start_date}::date and e.date < (now() at time zone t.timezone)::date
        and not exists (select 1 from qbo_batch_entries b where b.entry_id = e.id and b.realm_id = ${c.realm_id})
      order by e.date, e.id`.execute(trx);
    for (const [day, entries] of Map.groupBy(rows, (r) => r.date)) {
      const { id: batch } = await trx.insertInto('qbo_batches').values({ tenant_id: tenantId, realm_id: c.realm_id, date: day }).returning('id').executeTakeFirstOrThrow();
      // In parts: a first send can hold years of entries.
      for (let i = 0; i < entries.length; i += 1000)
        await trx
          .insertInto('qbo_batch_entries')
          .values(entries.slice(i, i + 1000).map((e) => ({ realm_id: c.realm_id, entry_id: e.id, batch_id: batch })))
          .execute();
    }
  });
}

/** Sends every finished day that hasn't gone yet. Returns how many went. Safe to repeat: QuickBooks ignores a requestid it has seen. */
export async function sendToQuickBooks(tenantId: string) {
  await makeBatches(tenantId);
  const c = await db.selectFrom('qbo_connections').select('realm_id').where('tenant_id', '=', tenantId).executeTakeFirstOrThrow();
  const waiting = await db.selectFrom('qbo_batches').select(['id', 'date']).where('tenant_id', '=', tenantId).where('realm_id', '=', c.realm_id).where('qbo_id', 'is', null).orderBy('date').orderBy('id').execute();
  let sent = 0;
  for (const b of waiting) {
    const { rows } = await sql<DayTotal>`
      select a.id as account_id, a.code, a.name, a.type, sum(l.amount)::text as amount
      from qbo_batch_entries q join journal_lines l on l.entry_id = q.entry_id join accounts a on a.id = l.account_id
      where q.batch_id = ${b.id} group by a.id order by a.code`.execute(db);
    const lines = rows.length ? dayLines(rows) : [];
    let qboId = ''; // a day that nets to nothing (say, a sale refunded the same day) isn't sent
    if (lines.length) {
      const map = await addMissing(tenantId, c.realm_id, lines);
      qboId = (await qbo<{ JournalEntry: { Id: string } }>(tenantId, `journalentry?requestid=ledger-b${b.id}`, journalEntry(b.date, b.id, lines, map))).JournalEntry.Id;
      sent++;
    }
    await db.updateTable('qbo_batches').set({ qbo_id: qboId }).where('id', '=', b.id).execute();
  }
  return sent;
}

/** Sends, and keeps the reason on the connection if it stops, so the owner sees it. */
async function sendAndRecord(tenantId: string) {
  try {
    const sent = await sendToQuickBooks(tenantId);
    await db.updateTable('qbo_connections').set({ error: null, last_sent_at: new Date() }).where('tenant_id', '=', tenantId).execute();
    return sent;
  } catch (err) {
    const known = (err as { statusCode?: number }).statusCode;
    await db
      .updateTable('qbo_connections')
      .set({ error: known ? (err as Error).message : 'something went wrong; Ledger will try again' })
      .where('tenant_id', '=', tenantId)
      .execute();
    throw err;
  }
}

/** Every connected shop, one after another; one shop's problem doesn't stop the rest. */
export async function sendAllToQuickBooks(log: FastifyBaseLogger) {
  if (!qboOn()) return;
  for (const { tenant_id } of await db.selectFrom('qbo_connections').select('tenant_id').where('active', '=', true).execute())
    await sendAndRecord(tenant_id).catch((err) => log.error(err, `QuickBooks send failed for shop ${tenant_id}`));
}

/** The shop, for a signed-in owner or admin; `owner` for steps only the owner may take. */
async function shopOf(req: FastifyRequest, owner = false) {
  await run(req, async () => {});
  if (owner && req.session!.role !== 'owner') throw httpError(403, 'only the shop owner can connect QuickBooks');
  if (!qboOn()) throw httpError(400, 'QuickBooks is not set up here yet');
  return req.session!.tenantId;
}

export function qboRoutes(app: FastifyInstance) {
  app.get('/quickbooks', async (req) => {
    await run(req, async () => {});
    if (!qboOn()) return { on: false };
    const c = await db
      .selectFrom('qbo_connections')
      .select(['active', 'error', 'last_sent_at', sql<string>`start_date::text`.as('start_date')])
      .where('tenant_id', '=', req.session!.tenantId)
      .executeTakeFirst();
    return { on: true, connection: c ?? null };
  });

  // Sends the owner to Intuit to choose a QuickBooks company. start_date: the first day to send.
  app.post('/quickbooks/connect', async (req) => {
    const tenantId = await shopOf(req, true);
    const { start_date } = z.object({ start_date: date }).parse(req.body);
    const state = randomBytes(32).toString('base64url');
    await db.deleteFrom('qbo_states').where((eb) => eb.or([eb('expires_at', '<', sql<Date>`now()`), eb('tenant_id', '=', tenantId)])).execute();
    await db.insertInto('qbo_states').values({ state_hash: sha256(state), tenant_id: tenantId, start_date, expires_at: sql`now() + interval '15 minutes'` }).execute();
    const q = new URLSearchParams({ client_id: process.env.QBO_CLIENT_ID!, response_type: 'code', scope: 'com.intuit.quickbooks.accounting', redirect_uri: redirectUri(), state });
    return { url: `${AUTHORIZE}?${q}` };
  });

  // Intuit sends the owner's browser back here. Always ends on the Reports page, which shows what happened.
  app.get('/quickbooks/callback', async (req, reply) => {
    const tenantId = await shopOf(req, true);
    const back = (result: string) => reply.redirect(`${appUrl()}/#/reports?quickbooks=${result}`);
    const q = z.object({ state: z.string(), code: z.string(), realmId: z.string().regex(/^\d+$/) }).safeParse(req.query);
    if (!q.success) return back('cancelled');
    // Used once, and only for the shop that asked.
    const s = await db.deleteFrom('qbo_states').where('state_hash', '=', sha256(q.data.state)).where('tenant_id', '=', tenantId).where('expires_at', '>', sql<Date>`now()`).returning(sql<string>`start_date::text`.as('start_date')).executeTakeFirst();
    if (!s) return back('expired');
    try {
      const row = { ...(await askTokens({ grant_type: 'authorization_code', code: q.data.code, redirect_uri: redirectUri() })), realm_id: q.data.realmId, start_date: s.start_date, active: false, error: null };
      await db
        .insertInto('qbo_connections')
        .values({ ...row, tenant_id: tenantId })
        .onConflict((oc) => oc.column('tenant_id').doUpdateSet(row))
        .execute();
    } catch (err) {
      req.log.error(err);
      return back('failed');
    }
    return back('connected');
  });

  // Where each Ledger account goes: what's chosen, or a same-named account as a suggestion, or null for a new one.
  app.get('/quickbooks/accounts', async (req) => {
    const tenantId = await shopOf(req);
    const theirs = (await qboAccounts(tenantId)).filter(usable);
    const { realm_id } = await db.selectFrom('qbo_connections').select('realm_id').where('tenant_id', '=', tenantId).executeTakeFirstOrThrow();
    const map = await mapped(tenantId, realm_id);
    const ours = await db.selectFrom('accounts').select(['id', 'code', 'name', 'type']).where('tenant_id', '=', tenantId).orderBy('code').execute();
    return ours.map((a) => {
      const options = theirs.filter((t) => t.Classification === CLASSIFICATION[a.type]).map((t) => ({ id: t.Id, name: t.Name }));
      const chosen = map.get(a.id);
      return { ...a, options, qbo_id: options.some((o) => o.id === chosen) ? chosen : (options.find((o) => o.name.toLowerCase() === a.name.toLowerCase())?.id ?? null) };
    });
  });

  // Saves where accounts go and starts sending. Accounts left out are added to QuickBooks the first time they're needed.
  app.post('/quickbooks/start', async (req) => {
    const tenantId = await shopOf(req);
    const { accounts } = z.object({ accounts: z.record(id, z.string().regex(/^\d+$/).nullable()) }).parse(req.body);
    const { realm_id } = await db.selectFrom('qbo_connections').select('realm_id').where('tenant_id', '=', tenantId).executeTakeFirstOrThrow(() => httpError(400, 'connect QuickBooks first'));
    const ok = new Set((await qboAccounts(tenantId)).filter(usable).map((a) => a.Id));
    const ours = new Set((await db.selectFrom('accounts').select('id').where('tenant_id', '=', tenantId).execute()).map((a) => a.id));
    for (const [account, qboId] of Object.entries(accounts)) {
      if (!ours.has(account) || (qboId && !ok.has(qboId))) throw httpError(400, 'one of those accounts is gone; reload and try again');
      if (qboId) await saveMap(tenantId, realm_id, account, qboId);
      else await db.deleteFrom('qbo_accounts').where('tenant_id', '=', tenantId).where('realm_id', '=', realm_id).where('account_id', '=', account).execute();
    }
    await db.updateTable('qbo_connections').set({ active: true }).where('tenant_id', '=', tenantId).execute();
    return { sent: await sendAndRecord(tenantId) };
  });

  app.post('/quickbooks/send', async (req) => {
    const tenantId = await shopOf(req);
    const c = await db.selectFrom('qbo_connections').select('active').where('tenant_id', '=', tenantId).executeTakeFirst();
    if (!c?.active) throw httpError(400, 'choose where your accounts go first');
    return { sent: await sendAndRecord(tenantId) };
  });

  // Stops sending. What's been sent stays in QuickBooks, and connecting the same company again carries on without repeats.
  app.post('/quickbooks/disconnect', async (req) => {
    const tenantId = await shopOf(req, true);
    const c = await db.deleteFrom('qbo_connections').where('tenant_id', '=', tenantId).returning('refresh_token').executeTakeFirst();
    if (c)
      await fetch(REVOKE, { method: 'POST', headers: { authorization: basic(), 'content-type': 'application/json' }, body: JSON.stringify({ token: unseal(c.refresh_token) }) }).catch((err) => req.log.error(err));
    return { disconnected: true };
  });
}
