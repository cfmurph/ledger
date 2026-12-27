// Pure pricing and posting for shop sales: no database, so every rule here is unit-tested.
import type { ShopAccount } from './accounts.js';

// Exact money as BigInt ten-thousandths, matching numeric(19,4). (Same scheme as apps/web/src/money.ts.)
const SCALE = 10000n;
export function toUnits(s: string): bigint {
  const m = /^(-?)(\d+)(?:\.(\d{0,4}))?$/.exec(s.trim());
  if (!m) throw new Error(`not an amount: ${s}`);
  const u = BigInt(m[2]) * SCALE + BigInt((m[3] ?? '').padEnd(4, '0'));
  return m[1] ? -u : u;
}
/** Drops ledger lines with a zero amount (an entry line must move money). */
export const nonZero = <T extends { amount: string }>(lines: T[]) => lines.filter((l) => toUnits(l.amount) !== 0n);

export function fromUnits(u: bigint): string {
  const abs = u < 0n ? -u : u;
  return `${u < 0n ? '-' : ''}${abs / SCALE}.${(abs % SCALE).toString().padStart(4, '0')}`;
}
/** n / d rounded half away from zero (n, d > 0 in practice). */
const divRound = (n: bigint, d: bigint) => (n >= 0n ? (2n * n + d) / (2n * d) : -((-2n * n + d) / (2n * d)));
/** amount × (rate ÷ divisor), rounded half-up to whole cents. rate is a decimal string like '0.0825' or '45.00'. */
export function mulToCents(amount: bigint, rate: string, divisor = 1n) {
  const [i, f = ''] = rate.split('.');
  return divRound(amount * BigInt(i + f), 10n ** BigInt(f.length) * divisor * 100n) * 100n;
}

export type PricedLine = { kind: 'service' | 'product'; amount: string; taxable: boolean; qty: number; unitCost?: string };
export type Pay = { pay_type: 'commission' | 'booth_rent' | 'hourly'; commission_pct: string; name: string };
export type Method = 'cash' | 'card' | 'etransfer';

/**
 * A commission barber's cut of `services`. The shop keeps the rest, but at most `cap` a month:
 * once its cut so far this month (`shopCutSoFar`) reaches the cap, the barber keeps 100%.
 */
export function commissionFor(services: bigint, pct: string, cap: bigint | null, shopCutSoFar: bigint) {
  const full = mulToCents(services, pct, 100n);
  if (cap === null) return full;
  const room = cap > shopCutSoFar ? cap - shopCutSoFar : 0n;
  const shopCut = services - full;
  return services - (shopCut < room ? shopCut : room);
}

/** Subtotal, tax (rounded half-up once per sale, to the cent) and total. Tips are never taxed. */
export function priceSale(lines: Pick<PricedLine, 'amount' | 'taxable'>[], taxRate: string, tip: string) {
  const subtotal = lines.reduce((s, l) => s + toUnits(l.amount), 0n);
  const taxable = lines.filter((l) => l.taxable).reduce((s, l) => s + toUnits(l.amount), 0n);
  const tax = mulToCents(taxable, taxRate);
  const t = toUnits(tip);
  return { subtotal: fromUnits(subtotal), tax: fromUnits(tax), tip: fromUnits(t), total: fromUnits(subtotal + tax + t) };
}

/** What's left to pay on a bill once the deposit is taken off. */
export const amountDue = (sale: { total: string; deposit: string }) => fromUnits(toUnits(sale.total) - toUnits(sale.deposit));

/** A deposit the shop keeps, split into the fee and the GST already inside it: at 5%, 5/105 of the deposit. */
export function keptDeposit(total: string, taxRate: string) {
  const [i, f = ''] = taxRate.split('.');
  const rate = BigInt(i + f);
  const tax = divRound(toUnits(total) * rate, (10n ** BigInt(f.length) + rate) * 100n) * 100n;
  return { net: toUnits(total) - tax, tax };
}

export type DraftLine = { account: ShopAccount; amount: string; description: string; staff?: boolean };

/**
 * One balanced journal entry for a paid sale (positive = debit):
 * money in, now and as a deposit when booking; service and product income; sales tax; the barber's tip; cost of goods sold;
 * a commission barber's cut; a booth renter's services belong to them, not the shop.
 */
export function saleEntry(
  sale: { subtotal: string; tax: string; tip: string; total: string; deposit?: string },
  lines: PricedLine[],
  staff: Pay,
  method: Method,
  commissionAmount?: bigint, // from commissionFor when the barber has a monthly cap; otherwise their percent
): DraftLine[] {
  const sum = (ls: PricedLine[]) => ls.reduce((s, l) => s + toUnits(l.amount), 0n);
  const services = sum(lines.filter((l) => l.kind === 'service'));
  const products = sum(lines.filter((l) => l.kind === 'product'));
  const cost = lines.reduce((s, l) => s + (l.unitCost ? toUnits(l.unitCost) * BigInt(l.qty) : 0n), 0n);
  const percent = staff.pay_type === 'commission' ? mulToCents(services, staff.commission_pct, 100n) : 0n;
  const commission = staff.pay_type === 'commission' ? (commissionAmount ?? percent) : 0n;
  const booth = staff.pay_type === 'booth_rent';

  const out: [ShopAccount, bigint, string, boolean?][] = [
    [{ cash: 'cash', card: 'stripe', etransfer: 'checking' }[method] as ShopAccount, toUnits(sale.total) - toUnits(sale.deposit ?? '0'), `Sale (${method === 'etransfer' ? 'e-transfer' : method})`],
    ['deposits', toUnits(sale.deposit ?? '0'), 'Deposit paid when booking'],
    [booth ? 'dueToBarbers' : 'services', -services, booth ? `Services by ${staff.name} (booth rent)` : 'Services', booth],
    ['products', -products, 'Products'],
    ['salesTax', -toUnits(sale.tax), 'Sales tax'],
    ['tips', -toUnits(sale.tip), `Tip for ${staff.name}`, true],
    ['cogs', cost, 'Cost of products sold'],
    ['inventory', -cost, 'Products sold'],
    ['commission', commission, `${Number(staff.commission_pct)}% commission for ${staff.name}${commission !== percent ? " (past the shop's monthly cap)" : ''}`],
    ['dueToBarbers', -commission, `Commission for ${staff.name}`, true],
  ];
  return out.filter(([, u]) => u !== 0n).map(([account, u, description, s]) => ({ account, amount: fromUnits(u), description, staff: s }));
}
