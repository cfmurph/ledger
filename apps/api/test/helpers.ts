import { expect } from 'vitest';
import type { buildApp } from '../src/app.js';

type App = ReturnType<typeof buildApp>;

let shops = 0;
export async function signup(app: App, email = `owner${Date.now()}-${shops++}@test.dev`) {
  const res = await app.inject({ method: 'POST', url: '/signup', payload: { shop: 'test', email, password: 'correct horse', timezone: 'America/Chicago' } });
  expect(res.statusCode).toBe(201);
  const cookie = String(res.headers['set-cookie']).split(';')[0];
  return { cookie, tenantId: res.json().tenantId as string, email };
}

/** Calls the API as the session in `cookie`. */
export function caller(app: App, cookie: string) {
  return async (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) => {
    const res = await app.inject({ method, url, payload, headers: { cookie } });
    return { status: res.statusCode, body: res.json() };
  };
}
