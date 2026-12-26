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
  cppPayable: { code: '2410', name: 'CPP payable', type: 'liability' },
  eiPayable: { code: '2420', name: 'EI payable', type: 'liability' },
  taxWithheld: { code: '2430', name: 'Income tax withheld', type: 'liability' },
  ownerEquity: { code: '3000', name: "Owner's equity", type: 'equity' },
  services: { code: '4000', name: 'Service income', type: 'income', tax_line: '8000' },
  products: { code: '4100', name: 'Product sales', type: 'income', tax_line: '8000' },
  rent: { code: '4200', name: 'Booth rent income', type: 'income', tax_line: '8230' },
  cogs: { code: '5000', name: 'Cost of goods sold', type: 'expense', tax_line: '8518' },
  cardFees: { code: '6100', name: 'Card processing fees', type: 'expense', tax_line: '8710' },
  commission: { code: '6200', name: 'Commission expense', type: 'expense', tax_line: '9060' },
  wages: { code: '6300', name: 'Wages', type: 'expense', tax_line: '9060' },
  employerTaxes: { code: '6310', name: 'Employer CPP and EI', type: 'expense', tax_line: '9060' },
  shrinkage: { code: '6400', name: 'Inventory shrinkage', type: 'expense', tax_line: '8518' },
  shopRent: { code: '6500', name: 'Rent and utilities', type: 'expense', tax_line: '8910' },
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
  '8811': 'Office stationery and supplies',
  '8860': 'Professional fees',
  '8910': 'Rent',
  '8960': 'Repairs and maintenance',
  '9060': 'Salaries, wages and benefits',
  '9200': 'Travel',
  '9220': 'Utilities',
  '9270': 'Other expenses',
};
