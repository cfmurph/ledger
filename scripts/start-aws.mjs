// Starts Ledger on Amazon ECS (infra/aws/app.yaml): puts the settings together, runs new migrations, then the app.
// If a migration fails the app never starts, so ECS keeps the version that's already running.
import { spawn, spawnSync } from 'node:child_process';

const env = { ...process.env, ...JSON.parse(process.env.APP_SECRETS || '{}') };
delete env.APP_SECRETS;
const { DB_HOST, DB_USER, DB_PASSWORD, DB_NAME, DB_SSL = 'sslmode=verify-full&sslrootcert=/app/rds-ca.pem' } = env;
env.DATABASE_URL = `postgres://${encodeURIComponent(DB_USER)}:${encodeURIComponent(DB_PASSWORD)}@${DB_HOST}:5432/${DB_NAME}?${DB_SSL}`;
if (env.LEDGER_ENV !== 'prod' && /^[sr]k_live_/.test(env.STRIPE_SECRET_KEY ?? '')) throw new Error('live Stripe keys only belong in prod');
if (env.LEDGER_ENV !== 'prod' && env.QBO_ENV === 'production') throw new Error('QuickBooks production only belongs in prod');

const { status } = spawnSync('pnpm', ['db:migrate'], { stdio: 'inherit', env });
if (status !== 0) process.exit(status ?? 1);
const app = spawn('node_modules/.bin/tsx', ['src/server.ts'], { cwd: 'apps/api', stdio: 'inherit', env });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => app.kill(sig));
app.on('exit', (code) => process.exit(code ?? 1));
