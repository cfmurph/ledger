import { existsSync } from 'node:fs';
import { buildApp } from './app.js';

// Local secrets (STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET) live in apps/api/.env, which git ignores.
if (existsSync('.env')) process.loadEnvFile('.env');

const app = buildApp({ logger: true });
await app.listen({ port: Number(process.env.PORT ?? 3000) });
