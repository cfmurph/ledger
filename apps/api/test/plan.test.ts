import { expect, it } from 'vitest';
import { billingState } from '../src/shop/plan.js';

const d = (s: string) => new Date(`${s}T12:00:00Z`);
const row = { trial_ends_at: d('2027-01-31'), billing_status: null, billing_problem_since: null, billing_exempt: false };
const state = (over: object, now: string) => billingState({ ...row, ...over }, d(now)).state;

it('gives a trial, then two weeks of grace, then read-only', () => {
  expect(state({}, '2027-01-30')).toBe('trial');
  expect(state({}, '2027-02-01')).toBe('grace');
  expect(state({}, '2027-02-13')).toBe('grace');
  expect(state({}, '2027-02-14')).toBe('read_only');
  expect(billingState(row, d('2027-02-01')).readOnlyOn).toEqual(d('2027-02-14'));
});

it('counts grace from when a payment failed or the plan was cancelled', () => {
  expect(state({ billing_status: 'active' }, '2027-06-01')).toBe('paid');
  expect(state({ billing_status: 'trialing' }, '2027-06-01')).toBe('paid');
  const failed = { billing_status: 'past_due', billing_problem_since: d('2027-06-01') };
  expect(state(failed, '2027-06-14')).toBe('grace');
  expect(state(failed, '2027-06-15')).toBe('read_only');
  expect(state({ ...failed, billing_problem_since: d('2027-01-05'), billing_status: 'canceled' }, '2027-01-25')).toBe('trial'); // cancelled inside the free month
});

it('never restricts a shop billed another way', () => {
  expect(state({ billing_exempt: true }, '2030-01-01')).toBe('exempt');
});
