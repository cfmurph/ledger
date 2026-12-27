import { existsSync } from 'node:fs';
import { buildApp } from './app.js';
import { releaseOverdue } from './deposits.js';
import { sendReminders } from './notify.js';
import { sendAllToQuickBooks } from './qbo.js';

// Local secrets (STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET) live in apps/api/.env, which git ignores.
if (existsSync('.env')) process.loadEnvFile('.env');
// Encrypts two-step sign-in secrets; a dev default would let anyone with the database copy make codes.
if (!process.env.SECRET_KEY && process.env.NODE_ENV !== 'development') throw new Error('set SECRET_KEY (a long random string) in apps/api/.env');

const app = buildApp({ logger: true, web: process.env.WEB_DIST, trustProxy: process.env.TRUST_PROXY });
// tsx watch can start the new server before the old one has let go of the port; wait up to 5 s for it.
for (let i = 0; ; i++) {
  try {
    await app.listen({ port: Number(process.env.PORT ?? 3000), host: process.env.HOST ?? 'localhost' });
    break;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || i >= 20) throw err;
    await new Promise((r) => setTimeout(r, 250));
  }
}

// Appointment reminders: every 10 minutes, in this process.
const remind = () => sendReminders(app.log).catch((err) => app.log.error(err, 'reminders failed'));
void remind();
setInterval(remind, 10 * 60_000);

// Times held for a deposit that never came: let go every minute.
setInterval(() => releaseOverdue(app.log).catch((err) => app.log.error(err, 'holds not released')), 60_000);

// Finished days to QuickBooks: checked every hour, so each shop's day goes soon after its own midnight.
const quickbooks = () => sendAllToQuickBooks(app.log).catch((err) => app.log.error(err, 'QuickBooks failed'));
void quickbooks();
setInterval(quickbooks, 60 * 60_000);
