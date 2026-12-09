import { describe, expect, it } from 'vitest';
import { commissionFor, fromUnits, priceSale, saleEntry, toUnits, type PricedLine } from '../src/shop/post.js';

const cut: PricedLine = { kind: 'service', amount: '40.0000', taxable: false, qty: 1 };
const pomade: PricedLine = { kind: 'product', amount: '44.0000', taxable: true, qty: 2, unitCost: '9.5000' };
const balance = (lines: { amount: string }[]) => fromUnits(lines.reduce((s, l) => s + toUnits(l.amount), 0n));

describe('priceSale', () => {
  it('taxes only taxable lines, rounds half-up once per sale, and never taxes the tip', () => {
    expect(priceSale([cut, pomade], '0.0825', '8')).toEqual({ subtotal: '84.0000', tax: '3.6300', tip: '8.0000', total: '95.6300' });
    // 3 × 0.10 at 5%: per-line rounding would give 0.03 (0.005 → 0.01 each); per-sale gives 0.02 (0.015 → 0.02).
    const dime = { amount: '0.1000', taxable: true };
    expect(priceSale([dime, dime, dime], '0.05', '0').tax).toBe('0.0200');
    expect(priceSale([{ amount: '0.1000', taxable: true }], '0.05', '0').tax).toBe('0.0100'); // 0.005 rounds up
    expect(priceSale([cut], '0', '0').total).toBe('40.0000');
  });
});

describe('saleEntry', () => {
  const sale = priceSale([cut, pomade], '0.0825', '8');
  const accounts = (lines: ReturnType<typeof saleEntry>) => Object.fromEntries(lines.map((l) => [l.account + (l.description.startsWith('Commission') ? '+c' : ''), l.amount]));

  it('balances for a commission barber and books their cut', () => {
    const lines = saleEntry(sale, [cut, pomade], { pay_type: 'commission', commission_pct: '45.00', name: 'Ana' }, 'cash');
    expect(balance(lines)).toBe('0.0000');
    expect(accounts(lines)).toEqual({
      cash: '95.6300',
      services: '-40.0000',
      products: '-44.0000',
      salesTax: '-3.6300',
      tips: '-8.0000',
      cogs: '19.0000',
      inventory: '-19.0000',
      commission: '18.0000',
      'dueToBarbers+c': '-18.0000',
    });
  });

  it("balances for a booth renter: their service money is owed to them, not shop income", () => {
    const lines = saleEntry(sale, [cut, pomade], { pay_type: 'booth_rent', commission_pct: '0', name: 'Bo' }, 'card');
    expect(balance(lines)).toBe('0.0000');
    const a = accounts(lines);
    expect(a.stripe).toBe('95.6300');
    expect(a.services).toBeUndefined();
    expect(a.dueToBarbers).toBe('-40.0000');
    expect(a.commission).toBeUndefined();
  });

  it('balances for an hourly barber with no commission, and drops zero lines', () => {
    const plain = priceSale([cut], '0.0825', '0');
    const lines = saleEntry(plain, [cut], { pay_type: 'hourly', commission_pct: '0', name: 'Cy' }, 'cash');
    expect(balance(lines)).toBe('0.0000');
    expect(lines.map((l) => l.account)).toEqual(['cash', 'services']);
  });

  it('rounds commission to the cent', () => {
    const odd = { ...cut, amount: '33.3300' };
    const lines = saleEntry(priceSale([odd], '0', '0'), [odd], { pay_type: 'commission', commission_pct: '33.33', name: 'D' }, 'cash');
    expect(lines.find((l) => l.account === 'commission')?.amount).toBe('11.1100'); // 11.108889 → 11.11
    expect(balance(lines)).toBe('0.0000');
  });
});

describe('commissionFor (shop cut capped each month)', () => {
  const $ = (s: string) => toUnits(s);
  const c = (services: string, cap: string | null, soFar: string) => fromUnits(commissionFor($(services), '40', cap === null ? null : $(cap), $(soFar)));
  it('pays the plain percent with no cap, or while the shop is under it', () => {
    expect(c('100', null, '0')).toBe('40.0000');
    expect(c('100', '500', '0')).toBe('40.0000'); // the shop keeps 60
  });
  it('splits the sale that crosses the cap, then the barber keeps everything until the 1st', () => {
    expect(c('100', '500', '470')).toBe('70.0000'); // the shop keeps only the 30 left under its cap
    expect(c('100', '500', '500')).toBe('100.0000');
    expect(c('100', '500', '520')).toBe('100.0000'); // already over (a refund earlier in the month)
    expect(c('100', '0', '0')).toBe('100.0000'); // a $0 cap: the shop takes nothing
  });
  it('posts e-transfer sales to the bank, and labels a capped commission', () => {
    const lines = saleEntry(priceSale([cut], '0', '0'), [cut], { pay_type: 'commission', commission_pct: '40', name: 'Ana' }, 'etransfer', $('30'));
    expect(lines.find((l) => l.account === 'checking')?.amount).toBe('40.0000');
    expect(lines.find((l) => l.account === 'commission')).toMatchObject({ amount: '30.0000', description: "40% commission for Ana (past the shop's monthly cap)" });
  });
});
