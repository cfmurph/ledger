import { describe, expect, it } from 'vitest';
import { fromUnits, lineAmount, naturalBalance, sum, timesRate, toUnits } from './money';

it('sums exactly and shows balances in natural sign', () => {
  expect(sum(['0.1', '0.2', '-0.3000'])).toBe('0.0000');
  expect(sum([])).toBe('0.0000');
  expect(naturalBalance('asset', '1500.0000', '200.0000')).toBe('1300.0000');
  expect(naturalBalance('expense', '50', '0')).toBe('50.0000');
  expect(naturalBalance('income', '0', '500')).toBe('500.0000');
  expect(naturalBalance('liability', '100', '40')).toBe('-60.0000'); // overpaid liability goes negative
});

it('turns debit/credit boxes into a signed amount', () => {
  expect(lineAmount('12.5', '')).toBe('12.5000'); // debit → positive
  expect(lineAmount('', '3')).toBe('-3.0000'); // credit → negative
  for (const [d, c] of [['1', '1'], ['', ''], ['0', ''], ['-5', ''], ['', '-5'], ['abc', ''], ['1', '0.0001']]) {
    expect(lineAmount(d, c)).toBeNull();
  }
});

it('parses and prints amounts exactly', () => {
  expect(toUnits('12.5')).toBe(125000n);
  expect(toUnits('-0.0001')).toBe(-1n);
  expect(toUnits('.5')).toBe(5000n);
  expect(toUnits('999999999999999.9999')).toBe(9999999999999999999n);
  for (const bad of ['', '.', '-', 'abc', '1.23456', '1,000', '1e3']) expect(toUnits(bad)).toBeNull();
  expect(fromUnits(125000n)).toBe('12.5000');
  expect(fromUnits(-1n)).toBe('-0.0001');
  expect(fromUnits(0n)).toBe('0.0000');
  // The float trap: 0.1 + 0.2 - 0.3 is exactly zero here.
  expect(toUnits('0.1')! + toUnits('0.2')! - toUnits('0.3')!).toBe(0n);
});

describe('timesRate', () => {
  it('rounds half-up to the cent like the API', () => {
    expect(timesRate('44', '0.0825')).toBe('3.6300');
    expect(timesRate('0.1', '0.05')).toBe('0.0100');
    expect(timesRate('84', '0.18')).toBe('15.1200');
    expect(timesRate('0', '0.2')).toBe('0.0000');
  });
});
