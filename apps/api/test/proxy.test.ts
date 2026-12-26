import { afterAll, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { db } from '../src/db.js';

afterAll(() => db.destroy());

it("sees the client's real address behind the load balancer, not one they made up", async () => {
  const app = buildApp({ trustProxy: '10.0.0.0/23' });
  app.get('/public/ip', async (req) => ({ ip: req.ip }));
  const ip = async (remoteAddress: string, forwarded: string) =>
    (await app.inject({ url: '/public/ip', remoteAddress, headers: { 'x-forwarded-for': forwarded } })).json().ip;
  expect(await ip('10.0.1.7', '1.2.3.4, 203.0.113.9')).toBe('203.0.113.9'); // the balancer adds the real one last
  expect(await ip('203.0.113.9', '1.2.3.4')).toBe('203.0.113.9'); // not through the balancer
  await app.close();
});
