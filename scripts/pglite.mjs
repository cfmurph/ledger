// Runs a command against a PGlite Postgres (no Docker) and stops the server when the command exits.
// Usage: node scripts/pglite.mjs <dataDir | memory://> <port> <command…>
// (pglite-server --run keeps serving after a successful command, which would hang `pnpm test`.)
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

const [dataDir, port, ...cmd] = process.argv.slice(2);
if (!dataDir.includes('://')) mkdirSync(dataDir, { recursive: true });
const db = await PGlite.create(dataDir);
// PGlite is one shared session: the app uses 1 connection (DB_POOL_MAX); the spare ones are for psql, dbmate, codegen (which opens several).
const server = new PGLiteSocketServer({ db, port: Number(port), host: '127.0.0.1', maxConnections: 16 });
await server.start();

const env = { ...process.env, DATABASE_URL: `postgres://postgres:postgres@localhost:${port}/postgres?sslmode=disable`, DB_POOL_MAX: '1' };
const child = spawn(cmd.join(' '), { shell: true, stdio: 'inherit', env });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
child.on('exit', async (code) => {
  await server.stop();
  await db.close(); // flushes the data directory
  process.exit(code ?? 1);
});
