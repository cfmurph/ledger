// Runs a command while the test API (apps/api/test/serve.ts) is up, and stops it when the command exits.
// Usage, from an app's folder: node ../../scripts/with-api.mjs <port> <command…>   (uses DATABASE_URL, like the API's own tests)
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const [port, ...cmd] = process.argv.slice(2);
const env = { ...process.env, PORT: port, API_URL: `http://127.0.0.1:${port}` };
const api = spawn('node', ['--import', 'tsx', 'test/serve.ts'], { cwd: fileURLToPath(new URL('../apps/api', import.meta.url)), stdio: 'inherit', env });
const died = new Promise((_, fail) => api.on('exit', () => fail(new Error('the test API stopped'))));
died.catch(() => {});
while (!(await Promise.race([fetch(env.API_URL).then((r) => r.ok, () => false), died]))) await new Promise((r) => setTimeout(r, 100));

const child = spawn(cmd.join(' '), { shell: true, stdio: 'inherit', env });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
child.on('exit', (code) => (api.kill(), process.exit(code ?? 1)));
