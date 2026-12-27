import { expect, it } from 'vitest';
import { booksSummary } from '../src/shop/books.js';
import { toUnits } from '../src/shop/post.js';

const from = (b: Record<string, string>) => booksSummary((code) => toUnits(b[code] ?? '0'));

it('takes everything owed off the cash, and leaves out card money still on its way', () => {
  const s = from({ '1000': '5000', '1010': '300', '1050': '420.50', '2050': '-210', '2100': '-500', '1410': '60', '2200': '-80', '2300': '-900.25', '2410': '-100', '2420': '-40', '2430': '-150' });
  expect(s).toEqual({
    cash: '5300.0000',
    on_the_way: '420.5000',
    owes: { bills: '210.0000', gst: '440.0000', staff: '980.2500', deposits: '0.0000', payroll: '290.0000', total: '1920.2500' },
    left: '3379.7500',
  });
});

it("doesn't count money owed to the shop until it arrives", () => {
  expect(from({ '1000': '100', '1410': '60', '2100': '-20' })).toMatchObject({ owes: { gst: '0.0000', total: '0.0000' }, left: '100.0000' });
});
