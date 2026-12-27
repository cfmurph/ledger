import type { AccountType } from '../db-types.js';

// shortcut: roles map to fixed codes; add a settings table if a shop renumbers its chart.
export const SHOP_ACCOUNTS = {
  checking: { code: '1000', name: 'Checking', type: 'asset' },
  cash: { code: '1010', name: 'Cash drawer', type: 'asset' },
  stripe: { code: '1050', name: 'Stripe clearing', type: 'asset' },
  inventory: { code: '1200', name: 'Inventory', type: 'asset' },
  rentReceivable: { code: '1300', name: 'Booth rent receivable', type: 'asset' },
  itc: { code: '1410', name: 'GST paid on purchases (ITC)', type: 'asset' },
  payable: { code: '2050', name: 'Accounts payable', type: 'liability' },
  salesTax: { code: '2100', name: 'GST/sales tax payable', type: 'liability' },
  tips: { code: '2200', name: 'Tips payable', type: 'liability' },
  dueToBarbers: { code: '2300', name: 'Due to barbers', type: 'liability' },
  deposits: { code: '2350', name: 'Customer deposits', type: 'liability' },
  cppPayable: { code: '2410', name: 'CPP payable', type: 'liability' },
  eiPayable: { code: '2420', name: 'EI payable', type: 'liability' },
  taxWithheld: { code: '2430', name: 'Income tax withheld', type: 'liability' },
  ownerEquity: { code: '3000', name: "Owner's equity", type: 'equity' },
  services: { code: '4000', name: 'Service income', type: 'income', tax_line: '8000' },
  products: { code: '4100', name: 'Product sales', type: 'income', tax_line: '8000' },
  rent: { code: '4200', name: 'Booth rent income', type: 'income', tax_line: '8230' },
  noShows: { code: '4300', name: 'No-show and late cancellation fees', type: 'income', tax_line: '8230' },
  cogs: { code: '5000', name: 'Cost of goods sold', type: 'expense', tax_line: '8518' },
  cardFees: { code: '6100', name: 'Card processing fees', type: 'expense', tax_line: '8710' },
  commission: { code: '6200', name: 'Commission expense', type: 'expense', tax_line: '9060' },
  wages: { code: '6300', name: 'Wages', type: 'expense', tax_line: '9060' },
  employerTaxes: { code: '6310', name: 'Employer CPP and EI', type: 'expense', tax_line: '9060' },
  shrinkage: { code: '6400', name: 'Inventory shrinkage', type: 'expense', tax_line: '8518' },
  shopRent: { code: '6500', name: 'Shop rent', type: 'expense', tax_line: '8910' },
  overShort: { code: '6600', name: 'Cash over/short', type: 'expense', tax_line: '9270' },
  supplies: { code: '6700', name: 'Shop supplies', type: 'expense', tax_line: '9270' },
} as const satisfies Record<string, { code: string; name: string; type: AccountType; tax_line?: string }>;

export type ShopAccount = keyof typeof SHOP_ACCOUNTS;

// T2125 (Statement of Business or Professional Activities) lines an account can map to.
export const T2125_LINES: Record<string, string> = {
  '8000': 'Adjusted gross sales',
  '8230': 'Other income',
  '8518': 'Cost of goods sold',
  '8521': 'Advertising',
  '8690': 'Insurance',
  '8710': 'Interest and bank charges',
  '8760': 'Business taxes, licences and memberships',
  '8810': 'Office expenses',
  '8811': 'Office stationery and supplies',
  '8860': 'Professional fees',
  '8910': 'Rent',
  '8960': 'Repairs and maintenance',
  '9060': 'Salaries, wages and benefits',
  '9200': 'Travel',
  '9220': 'Telephone and utilities',
  '9270': 'Other expenses',
  '9281': 'Motor vehicle expenses (not CCA)',
};

/**
 * Accounts most shops need but Ledger never posts to by itself, offered while setting up and when recording a cost.
 * `usual`: ticked to begin with. `ask`: its tax treatment isn't a plain expense, so the owner is told to ask their accountant.
 * `also`: other names it goes by, so a shop that imported its accounts isn't offered a second one.
 */
export type Suggested = { key: string; code: string; name: string; type: AccountType; tax_line?: string; hint: string; usual?: boolean; ask?: boolean; also?: string[]; shopTypes?: string[] };
export const SUGGESTED_ACCOUNTS: Suggested[] = [
  { key: 'utilities', code: '6510', name: 'Utilities', type: 'expense', tax_line: '9220', hint: 'Power, heat and water', usual: true },
  { key: 'phone', code: '6520', name: 'Phone and internet', type: 'expense', tax_line: '9220', hint: 'Shop phone, cell plan, wifi', usual: true, also: ['phone', 'telephone', 'internet', 'telephone and internet'] },
  { key: 'insurance', code: '6530', name: 'Insurance', type: 'expense', tax_line: '8690', hint: "Shop and liability, not a vehicle's", usual: true, also: ['business insurance'] },
  { key: 'advertising', code: '6540', name: 'Advertising', type: 'expense', tax_line: '8521', hint: 'Ads, signs, business cards', usual: true, also: ['marketing', 'advertising and marketing'] },
  { key: 'bank', code: '6550', name: 'Bank fees and interest', type: 'expense', tax_line: '8710', hint: 'Account fees, and the interest part of a business loan', usual: true, also: ['bank fees', 'bank charges', 'interest and bank charges'] },
  { key: 'software', code: '6560', name: 'Software and subscriptions', type: 'expense', tax_line: '9270', hint: 'Ledger, music, website', usual: true, also: ['software', 'subscriptions'] },
  { key: 'repairs', code: '6570', name: 'Repairs and maintenance', type: 'expense', tax_line: '8960', hint: 'Clipper servicing, plumbing, small fixes', usual: true, also: ['repairs', 'maintenance'] },
  { key: 'licences', code: '6580', name: 'Licences and memberships', type: 'expense', tax_line: '8760', hint: 'City licence, trade dues', usual: true, also: ['licences', 'licenses', 'business licences'] },
  { key: 'professional', code: '6590', name: 'Accountant and legal', type: 'expense', tax_line: '8860', hint: 'Bookkeeper, accountant, lawyer', usual: true, also: ['professional fees', 'accounting', 'legal and accounting'] },
  { key: 'colour', code: '6710', name: 'Colour and treatment supplies', type: 'expense', tax_line: '9270', hint: 'What you use on clients, not what you sell', usual: true, shopTypes: ['hair_salon'] },
  { key: 'laundry', code: '6720', name: 'Laundry and towels', type: 'expense', tax_line: '9270', hint: 'Towel service, capes, washing', also: ['laundry'] },
  { key: 'office', code: '6730', name: 'Office expenses', type: 'expense', tax_line: '8810', hint: 'Paper, ink, postage', also: ['office supplies'] },
  { key: 'training', code: '6740', name: 'Training', type: 'expense', tax_line: '9270', hint: 'Classes and courses', also: ['education', 'training and education'] },
  { key: 'travel', code: '6750', name: 'Travel', type: 'expense', tax_line: '9200', hint: 'Flights and hotels for shows or classes' },
  { key: 'vehicle', code: '6760', name: 'Vehicle', type: 'expense', tax_line: '9281', hint: 'Only the business share counts', ask: true, also: ['vehicle expenses', 'motor vehicle expenses', 'auto'] },
  { key: 'equipment', code: '1500', name: 'Equipment', type: 'asset', hint: 'Chairs and other big purchases, claimed over several years', ask: true, also: ['furniture and equipment'] },
  { key: 'creditCard', code: '2010', name: 'Credit card', type: 'liability', hint: 'What you owe on a business card', ask: true, also: ['credit cards', 'visa', 'mastercard'] },
  { key: 'loan', code: '2700', name: 'Business loan', type: 'liability', hint: "What's left to pay back; only the interest is a cost", ask: true, also: ['bank loan', 'loan payable'] },
  { key: 'ownerIn', code: '3100', name: 'Money the owner put in', type: 'equity', hint: 'Your own money added to the shop', ask: true, also: ['owner contributions', "owner's contributions", 'owner investment'] },
  { key: 'ownerOut', code: '3200', name: 'Money the owner took out', type: 'equity', hint: 'Your draws; not a wage and not a cost', ask: true, also: ["owner's draw", 'owner draw', 'owner draws', "owner's drawings", 'drawings'] },
];

type Existing = { id: string; code: string; name: string; type: AccountType };
const plain = (s: string) => s.trim().toLowerCase().replaceAll('’', "'").replaceAll('&', 'and');
/** The account a shop already has for a suggestion: the same kind, by any of its names. */
export const findSuggested = (s: Suggested, accounts: Existing[]) => accounts.find((a) => a.type === s.type && [s.name, ...(s.also ?? [])].some((n) => plain(n) === plain(a.name)));

/** The suggestion's own code, or the next one nobody uses. */
export function freeCode(code: string, taken: Set<string>) {
  let n = Number(code);
  while (taken.has(String(n))) n++;
  return String(n);
}
