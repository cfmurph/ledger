import type { AccountType } from '../db-types.js';

// shortcut: roles map to fixed codes; add a settings table if a shop renumbers its chart.
export const SHOP_ACCOUNTS = {
  checking: { code: '1000', name: 'Checking', type: 'asset' },
  cash: { code: '1010', name: 'Cash drawer', type: 'asset' },
  stripe: { code: '1050', name: 'Stripe clearing', type: 'asset' },
  inventory: { code: '1200', name: 'Inventory', type: 'asset' },
  rentReceivable: { code: '1300', name: 'Booth rent receivable', type: 'asset' },
  itc: { code: '1410', name: 'GST paid on purchases (ITC)', type: 'asset' },
  salesTax: { code: '2100', name: 'GST/sales tax payable', type: 'liability' },
  tips: { code: '2200', name: 'Tips payable', type: 'liability' },
  dueToBarbers: { code: '2300', name: 'Due to barbers', type: 'liability' },
  cppPayable: { code: '2410', name: 'CPP payable', type: 'liability' },
  eiPayable: { code: '2420', name: 'EI payable', type: 'liability' },
  taxWithheld: { code: '2430', name: 'Income tax withheld', type: 'liability' },
  ownerEquity: { code: '3000', name: "Owner's equity", type: 'equity' },
  services: { code: '4000', name: 'Service income', type: 'income' },
  products: { code: '4100', name: 'Product sales', type: 'income' },
  rent: { code: '4200', name: 'Booth rent income', type: 'income' },
  cogs: { code: '5000', name: 'Cost of goods sold', type: 'expense' },
  cardFees: { code: '6100', name: 'Card processing fees', type: 'expense' },
  commission: { code: '6200', name: 'Commission expense', type: 'expense' },
  wages: { code: '6300', name: 'Wages', type: 'expense' },
  employerTaxes: { code: '6310', name: 'Employer CPP and EI', type: 'expense' },
  shrinkage: { code: '6400', name: 'Inventory shrinkage', type: 'expense' },
  shopRent: { code: '6500', name: 'Rent and utilities', type: 'expense' },
  overShort: { code: '6600', name: 'Cash over/short', type: 'expense' },
  supplies: { code: '6700', name: 'Shop supplies', type: 'expense' },
} as const satisfies Record<string, { code: string; name: string; type: AccountType }>;

export type ShopAccount = keyof typeof SHOP_ACCOUNTS;
