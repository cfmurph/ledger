import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';

// Production serves the web app and the API on one domain (see buildApp's `web`).
const dist = mkdtempSync(join(tmpdir(), 'web-'));
mkdirSync(join(dist, '.well-known'));
writeFileSync(join(dist, 'index.html'), '<title>staff</title>');
writeFileSync(join(dist, 'book.html'), '<title>booking</title>');
writeFileSync(join(dist, '.well-known', 'assetlinks.json'), '[]');
writeFileSync(join(dist, '..', 'secret.txt'), 'outside the web folder');
const app = buildApp({ web: dist });
afterAll(() => app.close());

it('serves the API under /api and the web app everywhere else', async () => {
  expect((await app.inject('/api/')).json()).toMatchObject({ status: 'ok' });
  expect((await app.inject('/api/accounts')).statusCode).toBe(401); // the API's own sign-in check still applies
  expect((await app.inject('/')).body).toContain('staff');
  expect((await app.inject('/book.html')).body).toContain('booking');
  const links = await app.inject('/.well-known/assetlinks.json');
  expect([links.statusCode, links.headers['content-type']]).toEqual([200, 'application/json; charset=utf-8']);
});

it("doesn't serve the API's routes or files outside the web folder as pages", async () => {
  expect((await app.inject('/accounts')).statusCode).toBe(404);
  expect((await app.inject('/../secret.txt')).body).not.toContain('outside');
  expect((await app.inject('/%2e%2e/secret.txt')).body).not.toContain('outside');
  expect((await app.inject('/api/../secret.txt')).body).not.toContain('outside');
});
