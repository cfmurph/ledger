import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Transaction } from 'kysely';
import Stripe from 'stripe';
import { z } from 'zod';
import { httpError, run } from './auth.js';
import { db } from './db.js';
import type { DB } from './db-types.js';
import { billingState, paidUp, STAFF_LIMIT, type Plan } from './shop/plan.js';
import { fromCents, stripe } from './stripe-client.js';

type Trx = Transaction<DB>;
const COLUMNS = ['id', 'name', 'trial_ends_at', 'billing_customer_id', 'billing_plan', 'billing_status', 'billing_problem_since', 'billing_exempt'] as const;
const LABELS: Record<Plan, string> = { solo: 'Solo', shop: 'Shop' };

const priceId = (plan: Plan) => (plan === 'solo' ? process.env.STRIPE_PRICE_SOLO : process.env.STRIPE_PRICE_SHOP);
/** Shops are charged only once both plans have a Stripe price; until then everything is free and unrestricted. */
export const billingOn = () => !!(process.env.STRIPE_SECRET_KEY && priceId('solo') && priceId('shop'));

/** A subscription Stripe will go on charging (or trying to), so a second one mustn't be started. */
const live = (status: string | null) => paidUp(status) || ['past_due', 'unpaid', 'paused'].includes(status ?? '');

const shopRow = (tenantId: string) => db.selectFrom('tenants').select(COLUMNS).where('id', '=', tenantId).executeTakeFirstOrThrow();

export async function isReadOnly(tenantId: string) {
  return billingOn() && billingState(await shopRow(tenantId)).state === 'read_only';
}

// A read-only shop can still pay for its plan, refund customers, and manage passwords and sign-ins.
const allowed = /^\/(billing|password|2fa|users)(\/|\?|$)|^\/sales\/\d+\/refund(\?|$)/;
/** Stops changes by a shop whose plan has lapsed. Reading, printing and downloading the books always works. */
export async function checkNotReadOnly(req: FastifyRequest) {
  if (req.method === 'GET' || req.method === 'HEAD' || allowed.test(req.url)) return;
  if (await isReadOnly(req.session!.tenantId)) throw httpError(402, 'this shop is read-only until its Ledger plan is paid; the owner can do that in Settings');
}

/** After adding or reactivating someone: refuses if that's more people than the shop's plan covers. */
export async function checkStaffLimit(trx: Trx) {
  const t = await trx.selectFrom('tenants').select(['billing_plan', 'billing_exempt']).executeTakeFirstOrThrow();
  if (!billingOn() || t.billing_exempt || !t.billing_plan) return; // trials aren't limited
  const plan = t.billing_plan as Plan;
  const staff = await trx.selectFrom('staff').select('id').where('active', '=', true).execute();
  if (staff.length > STAFF_LIMIT[plan])
    throw httpError(400, plan === 'solo' ? 'the Solo plan covers one person; switch to Shop in Settings to add more' : `the Shop plan covers up to ${STAFF_LIMIT.shop} people`);
}

/**
 * Reads the shop's subscription from Stripe and saves where it stands. Webhooks only say that something changed, so
 * late, repeated or out-of-order ones can't leave an old status behind.
 */
async function syncBilling(tenantId: string) {
  const t = await shopRow(tenantId);
  if (!t.billing_customer_id) return t;
  const { data } = await stripe().subscriptions.list({ customer: t.billing_customer_id, status: 'all', limit: 20 }); // newest first
  const sub = data.find((s) => paidUp(s.status)) ?? data.find((s) => live(s.status)) ?? data[0];
  if (!sub) return t;
  const price = sub.items.data[0]?.price.id;
  const plan = (['solo', 'shop'] as const).find((p) => priceId(p) === price);
  await db
    .updateTable('tenants')
    .set({
      billing_status: sub.status,
      ...(plan && { billing_plan: plan }),
      ...(paidUp(sub.status) ? { billing_problem_since: null } : paidUp(t.billing_status) && { billing_problem_since: new Date() }),
    })
    .where('id', '=', tenantId)
    .execute();
  return shopRow(tenantId);
}

// Prices shown are read from Stripe, so they can't differ from what's charged. A Stripe price's amount never changes.
const prices = new Map<string, { amount: string; currency: string }>();
async function plans() {
  return Promise.all(
    (['solo', 'shop'] as const).map(async (plan) => {
      const id = priceId(plan)!;
      let p = prices.get(id);
      if (!p) {
        const price = await stripe().prices.retrieve(id);
        prices.set(id, (p = { amount: fromCents(price.unit_amount ?? 0), currency: price.currency }));
      }
      return { plan, label: LABELS[plan], staff: STAFF_LIMIT[plan], ...p };
    }),
  );
}

const settingsUrl = () => `${process.env.APP_URL ?? 'http://localhost:5173'}/#/settings`;

/** The owner's shop. Admins can see the plan, but only the owner commits the shop to paying. */
async function owned(req: FastifyRequest) {
  await run(req, async () => {}); // signed in, and not a barber
  if (req.session!.role !== 'owner') throw httpError(403, 'only the shop owner can change the plan');
  if (!billingOn()) throw httpError(400, 'plans are not set up yet');
  return req.session!.tenantId;
}

export function billingRoutes(app: FastifyInstance) {
  app.get('/billing', async (req) => {
    await run(req, async () => {});
    if (!billingOn()) return { on: false };
    let t = await shopRow(req.session!.tenantId);
    // Back from paying, the owner often lands here before the webhook does.
    if (t.billing_customer_id && !paidUp(t.billing_status))
      try {
        t = await syncBilling(t.id);
      } catch (err) {
        req.log.error(err); // show what we last knew
      }
    const { state, readOnlyOn } = billingState(t);
    return { on: true, state, plan: t.billing_plan, subscribed: live(t.billing_status), trial_ends_at: t.trial_ends_at, read_only_on: readOnlyOn, plans: await plans() };
  });

  // Sends the owner to Stripe's page to enter a card and start a plan. The free month they have left stays free.
  app.post('/billing/checkout', async (req) => {
    const tenantId = await owned(req);
    const { plan } = z.object({ plan: z.enum(['solo', 'shop']) }).parse(req.body);
    const t = await syncBilling(tenantId);
    if (t.billing_exempt) throw httpError(400, 'this shop is billed separately');
    if (live(t.billing_status)) throw httpError(409, 'this shop already has a plan; use Manage plan to change it');
    const staff = await run(req, (trx) => trx.selectFrom('staff').select('id').where('active', '=', true).execute());
    if (staff.length > STAFF_LIMIT[plan]) throw httpError(400, `the ${LABELS[plan]} plan covers ${STAFF_LIMIT[plan]}, and you have ${staff.length} active people on your team`);

    let customer = t.billing_customer_id;
    if (!customer) {
      const { email } = await db.selectFrom('users').select('email').where('id', '=', req.session!.userId).executeTakeFirstOrThrow();
      customer = (await stripe().customers.create({ email, name: t.name, metadata: { tenant_id: t.id } }, { idempotencyKey: `billing:${t.id}` })).id;
      await db.updateTable('tenants').set({ billing_customer_id: customer }).where('id', '=', t.id).execute();
    }
    // Close checkouts left open in other tabs, so finishing two can't start two subscriptions.
    const { data: open } = await stripe().checkout.sessions.list({ customer, status: 'open', limit: 20 });
    for (const s of open) await stripe().checkout.sessions.expire(s.id);

    const now = Date.now();
    const trialLeft = t.trial_ends_at.getTime() > now && !t.billing_status;
    const session = await stripe().checkout.sessions.create({
      mode: 'subscription',
      customer,
      line_items: [{ price: priceId(plan)!, quantity: 1 }],
      subscription_data: {
        metadata: { tenant_id: t.id },
        // Stripe needs a trial to end at least 48 hours from now; a nearly finished one is rounded up, never cut short.
        ...(trialLeft && { trial_end: Math.ceil(Math.max(t.trial_ends_at.getTime(), now + 49 * 3600000) / 1000) }),
      },
      success_url: settingsUrl(),
      cancel_url: settingsUrl(),
    });
    return { url: session.url };
  });

  // Stripe's page to change plan, update the card, see invoices or cancel.
  app.post('/billing/portal', async (req) => {
    const t = await shopRow(await owned(req));
    if (!t.billing_customer_id) throw httpError(400, 'choose a plan first');
    return { url: (await stripe().billingPortal.sessions.create({ customer: t.billing_customer_id, return_url: settingsUrl() })).url };
  });

  // Subscription events from the platform's own Stripe account. Shops' payment events go to /webhooks/stripe, with another secret.
  app.register(async (scope) => {
    scope.removeContentTypeParser('application/json');
    scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body)); // the signature covers the raw bytes
    scope.post('/webhooks/stripe-billing', { config: { rateLimit: false } }, async (req, reply) => {
      const secret = process.env.STRIPE_BILLING_WEBHOOK_SECRET;
      if (!secret) throw httpError(400, 'STRIPE_BILLING_WEBHOOK_SECRET is not set');
      let event: Stripe.Event;
      try {
        event = Stripe.webhooks.constructEvent(req.body as Buffer, String(req.headers['stripe-signature'] ?? ''), secret);
      } catch {
        return reply.code(400).send({ error: 'bad signature' });
      }
      if (event.type.startsWith('customer.subscription.')) {
        const { customer } = event.data.object as Stripe.Subscription;
        const t = await db.selectFrom('tenants').select('id').where('billing_customer_id', '=', typeof customer === 'string' ? customer : customer.id).executeTakeFirst();
        if (t) await syncBilling(t.id); // throws → 500 → Stripe retries
      }
      return { received: true };
    });
  });
}
