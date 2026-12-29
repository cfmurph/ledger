// The owner's "what's yours to spend" sum: no database, so it's unit-tested.
import { SHOP_ACCOUNTS as A } from './accounts.js';
import { fromUnits } from './post.js';

/** Accounts the sum reads. */
export const BOOKS_CODES = [A.checking, A.cash, A.stripe, A.payable, A.salesTax, A.itc, A.tips, A.dueToBarbers, A.deposits, A.cppPayable, A.eiPayable, A.taxWithheld].map((a) => a.code);

/**
 * Cash the shop holds, less what it already owes. `balance` gives an account's posted balance (debit +, credit −).
 * Money owed *to* the shop (a GST refund, an overpaid bill) isn't counted until it arrives, so `left` errs low.
 */
export function booksSummary(balance: (code: string) => bigint) {
  const owed = (...codes: string[]) => {
    const u = codes.reduce((s, c) => s - balance(c), 0n);
    return u > 0n ? u : 0n;
  };
  const cash = balance(A.checking.code) + balance(A.cash.code);
  const owes = {
    bills: owed(A.payable.code),
    gst: owed(A.salesTax.code, A.itc.code), // collected less paid on purchases
    staff: owed(A.tips.code, A.dueToBarbers.code),
    deposits: owed(A.deposits.code), // the customers' until their visit
    payroll: owed(A.cppPayable.code, A.eiPayable.code, A.taxWithheld.code),
  };
  const total = owes.bills + owes.gst + owes.staff + owes.deposits + owes.payroll;
  return {
    cash: fromUnits(cash),
    on_the_way: fromUnits(balance(A.stripe.code)), // card sales Stripe hasn't paid out; not counted as cash yet
    owes: { bills: fromUnits(owes.bills), gst: fromUnits(owes.gst), staff: fromUnits(owes.staff), deposits: fromUnits(owes.deposits), payroll: fromUnits(owes.payroll), total: fromUnits(total) },
    left: fromUnits(cash - total),
  };
}
