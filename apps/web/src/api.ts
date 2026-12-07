/** Calls the ledger API through Vite's /api proxy. Throws with the server's error message. */
export async function api<T>(tenant: string, path: string, body?: unknown, method = body ? 'POST' : 'GET'): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    headers: { 'x-tenant-id': tenant, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? res.statusText);
  return data;
}

export type AccountType = 'asset' | 'liability' | 'equity' | 'income' | 'expense';
export type Account = { id: string; code: string; name: string; type: AccountType };
