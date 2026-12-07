import { expect, it } from 'vitest';
import { period } from './dates';

it('finds period bounds, including leap February and quarter ends', () => {
  const feb = new Date(2028, 1, 15); // Feb 15, 2028 (leap year)
  expect(period('this-month', feb)).toEqual({ from: '2028-02-01', to: '2028-02-29' });
  expect(period('this-quarter', feb)).toEqual({ from: '2028-01-01', to: '2028-03-31' });
  expect(period('this-quarter', new Date(2026, 11, 31))).toEqual({ from: '2026-10-01', to: '2026-12-31' });
  expect(period('this-year', feb)).toEqual({ from: '2028-01-01', to: '2028-12-31' });
  expect(period('last-year', feb)).toEqual({ from: '2027-01-01', to: '2027-12-31' });
});
