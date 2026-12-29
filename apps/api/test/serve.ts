// The real API for the web and phone app tests (see scripts/with-api.mjs), with Stripe and email faked.
import { buildApp } from '../src/app.js';
import { db } from '../src/db.js';
import { stripe } from '../src/stripe-client.js';
import { handleEvent } from '../src/stripe.js';

Object.assign(process.env, { STRIPE_SECRET_KEY: 'sk_test_fake', STRIPE_PUBLISHABLE_KEY: 'pk_test_fake', RESEND_API_KEY: 'fake', SECRET_KEY: 'test-secret', TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'x', TWILIO_FROM: '+15005550006' });

// Email, texts and push: kept here instead of sent.
const mail: { to: string; text: string }[] = [];
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith('https://api.resend.com/')) mail.push(JSON.parse(String(init!.body)));
  return Response.json({ data: { status: 'ok' } });
};

let n = Date.now();
const kind = new Map<string, 'interac_present' | 'card_present' | 'card'>();
Object.assign(stripe(), {
  accounts: { create: async () => ({ id: `acct_${n++}` }), retrieve: async (id: string) => ({ id, charges_enabled: true }) },
  accountLinks: { create: async () => ({ url: '#/settings' }) },
  customers: { create: async () => ({ id: `cus_${n++}` }) },
  customerSessions: { create: async () => ({ client_secret: 'cuss_1' }) },
  refunds: { create: async () => ({ id: 're_1' }) },
  paymentIntents: {
    create: async (p: { allowed_payment_method_types?: string[] }) => {
      const id = `pi_${n++}`;
      kind.set(id, p.allowed_payment_method_types ? 'card_present' : 'card');
      return { id, client_secret: `${id}_secret` };
    },
    retrieve: async (id: string) => ({
      id,
      status: 'requires_payment_method',
      payment_method_types: [kind.get(id) === 'card' ? 'card' : 'card_present'],
      latest_charge: { payment_method_details: { type: kind.get(id) } },
    }),
    update: async (id: string) => ({ id, client_secret: `${id}_secret` }),
    cancel: async (id: string) => ({ id }),
  },
  terminal: {
    locations: { create: async () => ({ id: 'tml_1' }) },
    readers: { create: async () => ({ id: 'tmr_1', label: 'Shop' }), processPaymentIntent: async () => ({}), refundPayment: async () => ({}), retrieve: async () => ({ action: null }), cancelAction: async () => ({}) },
  },
  testHelpers: { terminal: { readers: { presentPaymentMethod: async () => ({}) } } },
});

const app = buildApp({ trustProxy: true }); // each test file sends its own address, so they don't share a rate limit
app.get('/public/_test/mail', (req) => mail.filter((m) => m.to === (req.query as { to: string }).to));
/** What Stripe would tell us: the shop's newest card sale was paid (`debit`: by Interac), or refunded. */
app.post('/public/_test/stripe', async (req) => {
  const { slug, type, debit } = req.body as { slug: string; type: string; debit?: boolean };
  const sale = await db.selectFrom('sales').innerJoin('tenants', 'tenants.id', 'sales.tenant_id').select(['stripe_pi', 'sales.stripe_account_id', 'total', 'deposit']).where('slug', '=', slug).where('stripe_pi', 'is not', null).orderBy('sales.id', 'desc').executeTakeFirstOrThrow();
  if (debit) kind.set(sale.stripe_pi!, 'interac_present');
  const cents = Math.round((Number(sale.total) - Number(sale.deposit)) * 100);
  const object = type === 'charge.refunded' ? { payment_intent: sale.stripe_pi, amount: cents, amount_refunded: cents } : { id: sale.stripe_pi, amount_received: cents };
  await handleEvent({ type, account: sale.stripe_account_id, data: { object } } as unknown as Parameters<typeof handleEvent>[0]);
  return {};
});
await app.listen({ port: Number(process.env.PORT), host: '127.0.0.1' });
