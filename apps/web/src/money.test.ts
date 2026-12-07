import { expect, it } from 'vitest';
import { fromUnits, lineAmount, toUnits } from './money';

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
