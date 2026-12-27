import Stripe from 'stripe';
import { httpError } from './auth.js';

let client: Stripe | undefined;

/** The Stripe API client, from STRIPE_SECRET_KEY. Card features answer 400 until it's set. */
export function stripe() {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw httpError(400, 'card payments are not set up: add STRIPE_SECRET_KEY to the API environment');
  return (client ??= new Stripe(key));
}

/** Request options that make a Stripe call in a shop's own account; null is the platform's (payments from before shops had theirs). */
export const on = (account: string | null) => (account ? { stripeAccount: account } : {});

/** Whether customers can pay on their own phone or the booking page: both of Stripe's keys are set. */
export const onlinePayOn = () => !!(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_PUBLISHABLE_KEY);

export const testMode = () => /^[sr]k_test_/.test(process.env.STRIPE_SECRET_KEY ?? '');

/** '95.6300' → 9563 cents. Stripe takes whole cents only. */
export function toCents(amount: string) {
  const m = /^(\d+)\.(\d{2})00$/.exec(amount);
  if (!m) throw httpError(400, `${amount} is not a whole number of cents`);
  return Number(m[1]) * 100 + Number(m[2]);
}

/** 9563 → '95.63'. */
export const fromCents = (cents: number) => `${cents < 0 ? '-' : ''}${Math.floor(Math.abs(cents) / 100)}.${String(Math.abs(cents) % 100).padStart(2, '0')}`;
