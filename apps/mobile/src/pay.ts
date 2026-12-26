import type { PayStart } from '@ledger/customer-api';
import { initPaymentSheet, initStripe, presentPaymentSheet } from '@stripe/stripe-react-native';
import { api } from './api';

/**
 * Stripe's payment sheet (saved cards, Apple Pay, Google Pay) for a payment the API has started.
 * Resolves true once paid, false if the customer closed the sheet. Stripe tells the API, which marks the sale paid.
 */
export async function payWithSheet(p: PayStart, shop: string) {
  if (!p.publishable_key) throw new Error("this shop can't take payments online yet; pay at the shop");
  await initStripe({ publishableKey: p.publishable_key, stripeAccountId: p.stripe_account, merchantIdentifier: 'merchant.com.ledger.customer', urlScheme: 'ledger' });
  const init = await initPaymentSheet({
    merchantDisplayName: shop,
    customerId: p.customer,
    customerSessionClientSecret: p.customer_session,
    paymentIntentClientSecret: p.client_secret,
    applePay: { merchantCountryCode: 'CA' },
    googlePay: { merchantCountryCode: 'CA', testEnv: __DEV__ },
    returnURL: 'ledger://stripe-redirect',
  });
  if (init.error) throw new Error(init.error.message);
  const result = await presentPaymentSheet();
  if (result.error) {
    if (result.error.code === 'Canceled') return false;
    throw new Error(result.error.message);
  }
  // Paid at Stripe; it shows paid once Stripe's webhook reaches the API.
  for (let i = 0; i < 15 && (await api.receipt(p.sale_id)).status !== 'paid'; i++) await new Promise((r) => setTimeout(r, 2000));
  return true;
}
