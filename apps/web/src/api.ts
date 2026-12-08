/** Calls the ledger API through Vite's /api proxy with the session cookie. Throws with the server's error message. */
export async function api<T>(path: string, body?: unknown, method = body ? 'POST' : 'GET'): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (res.status === 401 && path !== '/login') dispatchEvent(new Event('signed-out')); // session expired: App shows sign-in
  if (!res.ok) throw new Error(data.error ?? res.statusText);
  return data;
}

export type AccountType = 'asset' | 'liability' | 'equity' | 'income' | 'expense';
export type Account = { id: string; code: string; name: string; type: AccountType };
export type Line = { id: string; account_id: string; amount: string; description: string | null };
export type Entry = {
  id: string;
  date: string;
  memo: string | null;
  status: 'draft' | 'posted';
  reverses_entry_id: string | null;
  lines: Line[];
};
export type TrialRow = { account_id: string; code: string; name: string; type: AccountType; debit: string; credit: string };
export type ReportRow = { account_id: string | null; code: string | null; name: string; type: AccountType; amount: string };
export type Me = { userId: string; tenantId: string; role: 'owner' | 'barber' };
export type Company = { id: string; name: string; slug: string; timezone: string; sales_tax_rate: string };
