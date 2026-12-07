import { describe, expect, it } from 'vitest';
import { detectDateFormats, detectDecimalComma, parseAmount, parseDate } from './normalize';

describe('parseAmount', () => {
  it.each([
    ['1,234.56', '1234.5600'],
    ['-1,234.56', '-1234.5600'],
    ['(1,234.56)', '-1234.5600'],
    ['$1,234.56', '1234.5600'],
    ['-$45.00', '-45.0000'],
    ['$-45.00', '-45.0000'],
    ['45.00-', '-45.0000'],
    ['12.50 CR', '-12.5000'],
    ['12.50 DR', '12.5000'],
    ['USD 99', '99.0000'],
    ['99.10 CAD', '99.1000'],
    ['+7', '7.0000'],
    ['.5', '0.5000'],
    ['0', '0.0000'],
    ['1 234.56', '1234.5600'],
  ])('%s → %s', (raw, want) => expect(parseAmount(raw)).toBe(want));

  it('reads decimal-comma amounts when told to', () => {
    expect(parseAmount('1.234,56', true)).toBe('1234.5600');
    expect(parseAmount('-12,5', true)).toBe('-12.5000');
    expect(parseAmount('1 234,56 €', true)).toBe('1234.5600');
  });

  it('rejects what it cannot read exactly', () => {
    for (const bad of ['', 'abc', '1.2.3', '12.34567', '--', '$']) expect(parseAmount(bad)).toBeNull();
  });

  it('detects decimal commas from samples', () => {
    expect(detectDecimalComma(['1.234,56', '12,50', '-3,00'])).toBe(true);
    expect(detectDecimalComma(['1,234.56', '12.50', '3'])).toBe(false);
  });
});

describe('parseDate', () => {
  it('reads each supported format', () => {
    expect(parseDate('2026-12-04', 'ymd')).toBe('2026-12-04');
    expect(parseDate('2026/1/5', 'ymd')).toBe('2026-01-05');
    expect(parseDate('12/04/2026', 'mdy')).toBe('2026-12-04');
    expect(parseDate('04/12/2026', 'dmy')).toBe('2026-12-04');
    expect(parseDate('4.12.26', 'dmy')).toBe('2026-12-04');
    expect(parseDate('20261204120000.000[-5:EST]', 'compact')).toBe('2026-12-04');
    expect(parseDate('Dec 4, 2026', 'text')).toBe('2026-12-04');
    expect(parseDate('04-Dec-2026', 'text')).toBe('2026-12-04');
    expect(parseDate('4 December 2026', 'text')).toBe('2026-12-04');
    expect(parseDate('46360', 'serial')).toBe('2026-12-04');
    expect(parseDate('2026-12-04T10:30:00', 'ymd')).toBe('2026-12-04');
    expect(parseDate('12/04/2026 10:30 AM', 'mdy')).toBe('2026-12-04');
  });

  it('rejects impossible dates', () => {
    expect(parseDate('2026-02-30', 'ymd')).toBeNull();
    expect(parseDate('13/01/2026', 'mdy')).toBeNull();
    expect(parseDate('Foo 4, 2026', 'text')).toBeNull();
  });

  it('detects the format, and reports ambiguity', () => {
    expect(detectDateFormats(['12/25/2026', '01/02/2026'])).toEqual(['mdy']);
    expect(detectDateFormats(['25/12/2026', '01/02/2026'])).toEqual(['dmy']);
    expect(detectDateFormats(['03/04/2026', '05/06/2026'])).toEqual(['mdy', 'dmy']);
    expect(detectDateFormats(['2026-12-04', ''])).toEqual(['ymd']);
  });
});
