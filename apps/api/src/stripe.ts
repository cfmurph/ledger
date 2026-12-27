import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import Stripe from 'stripe';
import { z } from 'zod';
import { customerOf, httpError, run } from './auth.js';
import { db, withTenant } from './db.js';
import { createEntry, id } from './entries.js';
import { notifyBill } from './notify.js';
import { completeSale, refundPaid, refundSale, shopAccounts } from './sales.js';
import { amountDue, fromUnits, toUnits } from './shop/post.js';
import { fromCents, on, onlinePayOn, stripe, testMode, toCents } from './stripe-client.js';

const IdParams = z.object({ id });

/**
 * Runs fn in the shop that owns the card sale behind a PaymentIntent. The event must come from the Stripe account the
 * payment was made in, so one shop's account can't change another's sales. Payments that aren't ours are ignored.
 */
async function withSaleOf<T>(pi: string, account: string | null, fn: (trx: Parameters<Parameters<typeof withTenant>[2]>[0], saleId: string) => Promise<T>) {
  const sale = await db.selectFrom('sales').select(['id', 'tenant_id']).where('stripe_pi', '=', pi).where('stripe_account_id', 'is not distinct from', account).executeTakeFirst();
  return sale && withTenant(sale.tenant_id, 'stripe', (trx) => fn(trx, sale.id));
}

export type PayoutTxn = { pi: string; amount: number; fee: number };

/** The shop's own Stripe account, once Stripe has approved it to charge cards. */
async function shopAccount(tenantId: string) {
  const t = await db.selectFrom('tenants').select(['stripe_account_id', 'stripe_ready']).where('id', '=', tenantId).executeTakeFirstOrThrow();
  return t.stripe_ready ? t.stripe_account_id : null;
}

/** Records whether Stripe lets the account charge cards. Returns it. */
async function saveReady(account: Pick<Stripe.Account, 'id' | 'charges_enabled'>) {
  await db.updateTable('tenants').set({ stripe_ready: account.charges_enabled }).where('stripe_account_id', '=', account.id).execute();
  return account.charges_enabled;
}

/** The customer in this shop's Stripe account, made on their first payment there. */
async function stripeCustomerIn(account: string, customerId: string) {
  const known = await db.selectFrom('customer_stripe').select('stripe_customer_id').where('customer_id', '=', customerId).where('stripe_account_id', '=', account).executeTakeFirst();
  if (known) return known.stripe_customer_id;
  const { email } = await db.selectFrom('customers').select('email').where('id', '=', customerId).executeTakeFirstOrThrow();
  const made = await stripe().customers.create({ email }, { idempotencyKey: `customer:${account}:${customerId}`, ...on(account) });
  await db
    .insertInto('customer_stripe')
    .values({ customer_id: customerId, stripe_account_id: account, stripe_customer_id: made.id })
    .onConflict((oc) => oc.doNothing())
    .execute();
  return made.id;
}

/**
 * Books a Stripe payout into each shop whose card sales it pays out:
 * Dr Checking (net), Dr Card fees, Cr Stripe clearing (gross). Refunds count as negative gross.
 * shortcut: Stripe charges not tied to a sale (reader fees, disputes) aren't booked; book those by hand.
 */
export async function postPayout(payoutId: string, arrivalUnix: number, txns: PayoutTxn[], account: string | null = null) {
  const pis = [...new Set(txns.map((t) => t.pi))];
  if (!pis.length) return [];
  const sales = await db.selectFrom('sales').select(['tenant_id', 'stripe_pi']).where('stripe_pi', 'in', pis).where('stripe_account_id', 'is not distinct from', account).execute();
  const shopOf = new Map(sales.map((s) => [s.stripe_pi!, s.tenant_id]));
  const byShop = Map.groupBy(
    txns.filter((t) => shopOf.has(t.pi)),
    (t) => shopOf.get(t.pi)!,
  );
  const posted = [];
  for (const [tenantId, ts] of byShop) {
    const gross = ts.reduce((s, t) => s + t.amount, 0);
    const fee = ts.reduce((s, t) => s + t.fee, 0);
    const entry = await withTenant(tenantId, 'stripe', async (trx) => {
      if (await trx.selectFrom('journal_entries').select('id').where('external_id', '=', `payout:${payoutId}`).executeTakeFirst()) return;
      const acct = await shopAccounts(trx);
      const { rows } = await sql<{ d: string }>`select (to_timestamp(${arrivalUnix}) at time zone timezone)::date::text as d from tenants`.execute(trx);
      const lines = [
        { accountId: acct.checking, amount: fromCents(gross - fee), description: 'Stripe payout' },
        { accountId: acct.cardFees, amount: fromCents(fee), description: 'Stripe fees' },
        { accountId: acct.stripe, amount: fromCents(-gross), description: 'Card sales paid out' },
      ].filter((l) => l.amount !== '0.00');
      return createEntry(trx, { date: rows[0].d, memo: `Stripe payout ${payoutId}`, externalId: `payout:${payoutId}`, source: 'stripe', lines }, true);
    });
    if (entry) posted.push({ tenantId, entryId: entry.id });
  }
  return posted;
}

/** The payout's balance transactions that came from card sales (charges and their refunds). */
async function payoutTxns(payoutId: string, account: string | null) {
  const out: PayoutTxn[] = [];
  for await (const t of stripe().balanceTransactions.list({ payout: payoutId, limit: 100, expand: ['data.source'] }, on(account))) {
    const source = t.source as Stripe.Charge | Stripe.Refund | string | null;
    const pi = source && typeof source === 'object' && 'payment_intent' in source ? source.payment_intent : null;
    if (pi) out.push({ pi: typeof pi === 'string' ? pi : pi.id, amount: t.amount, fee: t.fee });
  }
  return out;
}

export const Tip = z.object({ tip: z.string().regex(/^\d{1,6}(\.\d{1,2})?$/, 'enter the tip in dollars and cents') });

/**
 * Sets the tip on the customer's open card sale and returns what the app's PaymentSheet needs.
 * The existing payment_intent.succeeded webhook completes the sale.
 */
export async function startOnlinePay(customerId: string, saleId: string, tip: string) {
  if (!onlinePayOn()) throw httpError(400, "this shop can't take payments online yet; pay at the shop");
  const sale = await db.selectFrom('sales').selectAll().where('id', '=', saleId).where('customer_id', '=', customerId).executeTakeFirst();
  if (!sale) throw httpError(404, 'bill not found');
  if (sale.status !== 'open' || sale.method !== 'card') throw httpError(400, 'this bill is already paid');
  const account = await shopAccount(sale.tenant_id);
  if (!account) throw httpError(400, "this shop can't take payments online yet; pay at the shop");
  // Started in another account (the shop has since changed theirs): it can't be finished in this one.
  if (sale.stripe_pi && sale.stripe_account_id !== account) throw httpError(400, "this bill can't be paid online any more; pay at the shop");
  const existing = sale.stripe_pi ? await stripe().paymentIntents.retrieve(sale.stripe_pi, {}, on(account)) : undefined;
  if (existing?.payment_method_types.includes('card_present')) throw httpError(400, 'this bill is being paid on the card reader at the shop');
  // Paid, but the webhook isn't here yet: changing the total now would make it refuse the payment.
  if (existing && ['processing', 'succeeded'].includes(existing.status)) throw httpError(400, 'this bill is already paid');
  if (['prepay', 'deposit'].includes(sale.kind) && !(await db.selectFrom('appointments').select('id').where('id', '=', sale.appointment_id!).where('status', '=', 'booked').executeTakeFirst()))
    throw httpError(400, 'this visit has already happened or been cancelled');

  const total = fromUnits(toUnits(sale.subtotal) + toUnits(sale.tax) + toUnits(tip));
  const due = amountDue({ total, deposit: sale.deposit });
  if (toUnits(due) <= 0n) throw httpError(400, 'nothing to pay');
  // Only while still open: a payment landing between the read and here keeps the total it was paid at.
  const updated = await db.updateTable('sales').set({ tip, total }).where('id', '=', saleId).where('status', '=', 'open').executeTakeFirst();
  if (!updated.numUpdatedRows) throw httpError(400, 'this bill is already paid');

  const stripeCustomer = await stripeCustomerIn(account, customerId);

  const amount = toCents(due);
  const pi = existing
    ? await stripe().paymentIntents.update(existing.id, { amount }, on(account)) // the tip changed
    : await stripe().paymentIntents.create(
        {
          amount,
          currency: process.env.STRIPE_CURRENCY ?? 'cad',
          customer: stripeCustomer,
          automatic_payment_methods: { enabled: true }, // cards, Apple Pay, Google Pay
          setup_future_usage: 'off_session', // saves the card for next time
          metadata: { tenant_id: sale.tenant_id, sale_id: sale.id },
        },
        { idempotencyKey: `online:${sale.tenant_id}:${sale.id}`, ...on(account) },
      );
  if (!existing) {
    const saved = await db.updateTable('sales').set({ stripe_pi: pi.id, stripe_account_id: account }).where('id', '=', saleId).where('status', '=', 'open').executeTakeFirst();
    if (!saved.numUpdatedRows) {
      await stripe().paymentIntents.cancel(pi.id, {}, on(account)); // called off while Stripe was answering
      throw httpError(409, 'this payment was just called off');
    }
  }
  // The app's PaymentSheet shows (and can save) the customer's cards through a customer session.
  const session = await stripe().customerSessions.create(
    {
      customer: stripeCustomer,
      components: { mobile_payment_element: { enabled: true, features: { payment_method_save: 'enabled', payment_method_redisplay: 'enabled', payment_method_remove: 'enabled' } } },
    },
    on(account),
  );
  return { sale_id: sale.id, client_secret: pi.client_secret, customer: stripeCustomer, customer_session: session.client_secret, publishable_key: process.env.STRIPE_PUBLISHABLE_KEY ?? null, stripe_account: account, total: due };
}

export async function handleEvent(event: Stripe.Event) {
  const account = event.account ?? null; // the shop's Stripe account; none on the platform's own events
  switch (event.type) {
    case 'payment_intent.succeeded': {
      const pi = event.data.object;
      return withSaleOf(pi.id, account, async (trx, saleId) => {
        const sale = await trx.selectFrom('sales').select(['total', 'deposit']).where('id', '=', saleId).executeTakeFirstOrThrow();
        const due = amountDue(sale);
        if (pi.amount_received !== toCents(due)) throw new Error(`sale ${saleId}: Stripe received ${pi.amount_received} cents, expected ${due}`);
        return completeSale(trx, saleId);
      });
    }
    case 'charge.refunded': {
      const charge = event.data.object;
      // shortcut: full refunds only; a partial refund is left for the owner to book by hand.
      if (!charge.payment_intent || charge.amount_refunded < charge.amount) return;
      const pi = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent.id;
      const sale = await withSaleOf(pi, account, (trx, saleId) => refundSale(trx, saleId));
      // Interac is refunded only from our own Refund button, on the reader; now that it's through, the deposit follows.
      if (sale?.deposit_sale_id && charge.payment_method_details?.type === 'interac_present') await refundPaid(sale.tenant_id, 'stripe', sale.deposit_sale_id);
      return sale;
    }
    case 'payout.paid': {
      const payout = event.data.object;
      return postPayout(payout.id, payout.arrival_date, await payoutTxns(payout.id, account), account);
    }
    case 'account.updated':
      return saveReady(event.data.object);
    // The shop disconnected us in its Stripe dashboard.
    case 'account.application.deauthorized': {
      if (!account) return;
      const off = { stripe_account_id: null, stripe_ready: false, stripe_location_id: null, stripe_reader_id: null };
      return db.updateTable('tenants').set(off).where('stripe_account_id', '=', account).execute();
    }
  }
}

export function stripeRoutes(app: FastifyInstance) {
  // Stripe signs the exact bytes it sends, so this route reads the body raw.
  app.register(async (scope) => {
    scope.removeContentTypeParser('application/json');
    scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    scope.post('/webhooks/stripe', { config: { rateLimit: false } }, async (req, reply) => {
      const secret = process.env.STRIPE_WEBHOOK_SECRET;
      if (!secret) throw httpError(400, 'STRIPE_WEBHOOK_SECRET is not set');
      let event: Stripe.Event;
      try {
        event = Stripe.webhooks.constructEvent(req.body as Buffer, String(req.headers['stripe-signature'] ?? ''), secret);
      } catch {
        return reply.code(400).send({ error: 'bad signature' });
      }
      // A live endpoint for connected accounts is also sent their test events.
      if (event.livemode === testMode()) return { received: true };
      await handleEvent(event); // throws → 500 → Stripe retries; every handler is safe to repeat
      return { received: true };
    });
  });

  app.get('/stripe/status', async (req) => {
    const shop = await run(req, (trx) => trx.selectFrom('tenants').select(['stripe_account_id', 'stripe_ready', 'stripe_reader_id']).executeTakeFirstOrThrow(), ['owner', 'barber']);
    // Back from Stripe's sign-up, the owner lands here, often before the account.updated webhook does.
    let ready = shop.stripe_ready;
    if (!ready && shop.stripe_account_id)
      try {
        ready = await saveReady(await stripe().accounts.retrieve(shop.stripe_account_id));
      } catch (err) {
        req.log.error(err); // still pending; the webhook will say when it's ready
      }
    return {
      configured: !!process.env.STRIPE_SECRET_KEY,
      testMode: testMode(),
      account: ready ? 'ready' : shop.stripe_account_id ? 'pending' : 'none',
      reader: shop.stripe_reader_id,
    };
  });

  // Sends the owner to Stripe to set up (or finish setting up) the account their card money goes to.
  // The owner only, not admins: this decides whose bank account the shop is paid into.
  app.post('/stripe/connect', async (req) => {
    const shop = await run(req, (trx) => trx.selectFrom('tenants').select(['id', 'name', 'stripe_account_id']).executeTakeFirstOrThrow());
    if (req.session!.role !== 'owner') throw httpError(403, 'only the shop owner can connect Stripe');
    let account = shop.stripe_account_id;
    if (!account) {
      const { email } = await db.selectFrom('users').select('email').where('id', '=', req.session!.userId).executeTakeFirstOrThrow();
      const made = await stripe().accounts.create(
        {
          country: 'CA', // shortcut: Canadian shops only, like STRIPE_CURRENCY
          email,
          business_profile: { name: shop.name },
          // The shop has the full Stripe dashboard and pays Stripe's fees; Stripe checks who they are and covers unpaid balances.
          controller: { stripe_dashboard: { type: 'full' }, fees: { payer: 'account' }, losses: { payments: 'stripe' }, requirement_collection: 'stripe' },
          capabilities: { card_payments: { requested: true }, transfers: { requested: true } },
          metadata: { tenant_id: shop.id },
        },
        { idempotencyKey: `account:${shop.id}` },
      );
      account = made.id;
      await run(req, (trx) => trx.updateTable('tenants').set({ stripe_account_id: made.id }).execute());
    }
    const settings = `${process.env.APP_URL ?? 'http://localhost:5173'}/#/settings`;
    const link = await stripe().accountLinks.create({ account, type: 'account_onboarding', refresh_url: settings, return_url: settings });
    return { url: link.url };
  });

  // Registers a Terminal card reader for the shop (in test mode, code "simulated-wpe" makes a simulated one).
  app.post('/stripe/reader', async (req) => {
    const b = z
      .object({
        registration_code: z.string().trim().min(1),
        line1: z.string().trim().min(1),
        city: z.string().trim().min(1),
        state: z.string().trim().max(50).default(''),
        postal_code: z.string().trim().min(1),
        country: z.string().trim().length(2).default('CA'),
      })
      .parse(req.body);
    const shop = await run(req, (trx) => trx.selectFrom('tenants').select(['id', 'name', 'stripe_location_id']).executeTakeFirstOrThrow());
    const account = await shopAccount(shop.id);
    if (!account) throw httpError(400, 'connect Stripe in Settings first');
    const address = { line1: b.line1, city: b.city, state: b.state, postal_code: b.postal_code, country: b.country };
    const location = shop.stripe_location_id ?? (await stripe().terminal.locations.create({ display_name: shop.name, address }, on(account))).id;
    const reader = await stripe().terminal.readers.create({ registration_code: b.registration_code, label: shop.name, location }, on(account));
    await run(req, (trx) => trx.updateTable('tenants').set({ stripe_location_id: location, stripe_reader_id: reader.id }).execute());
    return { reader: reader.id, label: reader.label };
  });

  // Sends an open card sale to the shop's reader. The sale is paid when Stripe's payment_intent.succeeded arrives.
  app.post('/sales/:id/charge', async (req) => {
    const { id: saleId } = IdParams.parse(req.params);
    const { sale, shop } = await run(
      req,
      async (trx) => ({
        sale: await trx
          .selectFrom('sales')
          .selectAll()
          .where('id', '=', saleId)
          .$if(req.session!.role === 'barber', (qb) => qb.where('staff_id', '=', req.session!.staffId ?? '0'))
          .executeTakeFirst(),
        shop: await trx.selectFrom('tenants').select(['id', 'stripe_reader_id']).executeTakeFirstOrThrow(),
      }),
      ['owner', 'barber'],
    );
    if (!sale) throw httpError(404, `sale ${saleId} not found`);
    if (sale.status !== 'open' || sale.method !== 'card') throw httpError(400, `sale ${saleId} isn't an open card sale`);
    const account = await shopAccount(shop.id);
    if (!account) throw httpError(400, 'connect Stripe in Settings first');
    if (!shop.stripe_reader_id) throw httpError(400, 'connect a card reader in Settings first');
    if (sale.stripe_pi && sale.stripe_account_id !== account) throw httpError(400, 'this payment was started in another Stripe account; ring the sale up again');
    if (sale.stripe_pi && !(await stripe().paymentIntents.retrieve(sale.stripe_pi, {}, on(account))).payment_method_types.includes('card_present'))
      throw httpError(400, 'the customer is paying this on their phone');
    const pi =
      sale.stripe_pi ??
      (
        await stripe().paymentIntents.create(
          {
            amount: toCents(amountDue(sale)),
            currency: process.env.STRIPE_CURRENCY ?? 'cad', // shortcut: one currency per deployment (Canadian shops)
            allowed_payment_method_types: ['card_present', 'interac_present'], // Interac debit is its own type at Stripe
            capture_method: 'automatic',
            metadata: { tenant_id: shop.id, sale_id: sale.id },
          },
          { idempotencyKey: `sale:${shop.id}:${sale.id}`, ...on(account) },
        )
      ).id;
    if (!sale.stripe_pi) await run(req, (trx) => trx.updateTable('sales').set({ stripe_pi: pi, stripe_account_id: account }).where('id', '=', saleId).execute(), ['owner', 'barber']);
    await stripe().terminal.readers.processPaymentIntent(shop.stripe_reader_id, { payment_intent: pi }, on(account));
    return { status: 'waiting', payment_intent: pi };
  });

  // Asks the customer to pay an open card sale on their phone (push and email). The sale must come from their booking.
  app.post('/sales/:id/send-to-phone', async (req) => {
    const { id: saleId } = IdParams.parse(req.params);
    const sale = await run(
      req,
      (trx) =>
        trx
          .selectFrom('sales')
          .select(['id', 'status', 'method', 'customer_id'])
          .where('id', '=', saleId)
          .$if(req.session!.role === 'barber', (qb) => qb.where('staff_id', '=', req.session!.staffId ?? '0'))
          .executeTakeFirst(),
      ['owner', 'barber'],
    );
    if (!sale) throw httpError(404, `sale ${saleId} not found`);
    if (sale.status !== 'open' || sale.method !== 'card') throw httpError(400, `sale ${saleId} isn't an open card sale`);
    if (!sale.customer_id) throw httpError(400, "this customer didn't book signed in, so they can't pay on their phone; use the reader or cash");
    await notifyBill(req.log, sale.customer_id, saleId);
    return { sent: true };
  });

  // The customer pays an open sale in the app: a bill, a prepaid visit or a tip.
  app.post('/customer/sales/:id/pay', async (req) => {
    const customerId = await customerOf(req);
    if (!customerId) throw httpError(401, 'please sign in');
    const { id: saleId } = IdParams.parse(req.params);
    return startOnlinePay(customerId, saleId, Tip.parse(req.body).tip);
  });

  // Test mode only: taps a test credit card, or an Interac debit card, on the simulated reader.
  app.post('/stripe/simulate-tap', async (req) => {
    if (!testMode()) throw httpError(400, 'only in Stripe test mode');
    const shop = await run(req, (trx) => trx.selectFrom('tenants').select(['stripe_account_id', 'stripe_reader_id']).executeTakeFirstOrThrow(), ['owner', 'barber']);
    if (!shop.stripe_reader_id) throw httpError(400, 'no card reader connected');
    const { debit } = z.object({ debit: z.boolean().default(false) }).parse(req.body ?? {});
    await stripe().testHelpers.terminal.readers.presentPaymentMethod(shop.stripe_reader_id, debit ? { type: 'interac_present' } : {}, on(shop.stripe_account_id));
    return { tapped: true };
  });

  app.get('/sales/:id', async (req, reply) => {
    const { id: saleId } = IdParams.parse(req.params);
    const s = req.session!;
    const sale = await run(
      req,
      (trx) =>
        trx
          .selectFrom('sales')
          .selectAll()
          .where('id', '=', saleId)
          .$if(s.role === 'barber', (qb) => qb.where('staff_id', '=', s.staffId ?? '0'))
          .executeTakeFirst(),
      ['owner', 'barber'],
    );
    return sale ?? reply.code(404).send({ error: `sale ${saleId} not found` });
  });
}
