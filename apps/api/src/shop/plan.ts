// What a shop's subscription allows: no database or Stripe, so it's unit-tested.

export type Plan = 'solo' | 'shop';
/** People who can take bookings (active staff) on each plan. */
export const STAFF_LIMIT: Record<Plan, number> = { solo: 1, shop: 5 };

export type BillingRow = { trial_ends_at: Date; billing_status: string | null; billing_problem_since: Date | null; billing_exempt: boolean };
export type BillingState = 'exempt' | 'paid' | 'trial' | 'grace' | 'read_only';

const DAY = 86400000;
export const GRACE_DAYS = 14;
export const paidUp = (status: string | null) => status === 'active' || status === 'trialing';

/**
 * Where a shop stands. After the trial, or once a payment fails or the plan is cancelled, everything keeps working for
 * GRACE_DAYS; then the shop is read-only until it pays. Its books are never locked away.
 */
export function billingState(b: BillingRow, now = new Date()): { state: BillingState; readOnlyOn: Date | null } {
  if (b.billing_exempt) return { state: 'exempt', readOnlyOn: null };
  if (paidUp(b.billing_status)) return { state: 'paid', readOnlyOn: null };
  const from = Math.max(b.trial_ends_at.getTime(), b.billing_problem_since?.getTime() ?? 0);
  const readOnlyOn = new Date(from + GRACE_DAYS * DAY);
  if (now < b.trial_ends_at) return { state: 'trial', readOnlyOn };
  return { state: now < readOnlyOn ? 'grace' : 'read_only', readOnlyOn };
}
