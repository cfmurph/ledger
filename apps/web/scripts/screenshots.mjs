// Screenshots every route via headless Chrome (CDP over Node's built-in WebSocket; no dependencies).
// Usage: node apps/web/scripts/screenshots.mjs <email> <password> <outDir> [baseUrl]
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';

const [email, password, out = 'screenshots', base = 'http://localhost:5173'] = process.argv.slice(2);
const routes = { home: '/', journal: '/journal', 'journal-new': '/journal/new', accounts: '/accounts', reports: '/reports', pnl: '/reports/pnl', 'balance-sheet': '/reports/balance-sheet', import: '/import', settings: '/settings', team: '/team', services: '/services', products: '/products' };
const CHROME = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

mkdirSync(out, { recursive: true });
const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=9333', `--user-data-dir=${out}/.profile`, '--window-size=1440,1000', 'about:blank'], { stdio: 'ignore' });
try {
  await sleep(1500);
  const page = (await (await fetch('http://127.0.0.1:9333/json')).json()).find((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (m) => { const d = JSON.parse(m.data); pending.get(d.id)?.(d.result); });
  const send = (method, params = {}) => new Promise((r) => { pending.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
  const go = async (url) => { await send('Page.navigate', { url: 'about:blank' }); await send('Page.navigate', { url }); await sleep(1200); };

  await go(`${base}/`);
  const login = `fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(${JSON.stringify({ email, password })}) }).then((r) => r.status)`;
  const { result: signedIn } = await send('Runtime.evaluate', { expression: login, awaitPromise: true, returnByValue: true });
  if (signedIn.value !== 200) throw new Error(`sign-in failed: ${signedIn.value}`);
  const { data: loginShot } = await send('Page.captureScreenshot', { format: 'png' }); // the sign-in screen, before reload
  writeFileSync(`${out}/login.png`, Buffer.from(loginShot, 'base64'));
  for (const [name, hash] of Object.entries(routes)) {
    await go(`${base}/#${hash}`);
    const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    writeFileSync(`${out}/${name}.png`, Buffer.from(data, 'base64'));
    const { result } = await send('Runtime.evaluate', { expression: "document.querySelector('[role=alert]')?.textContent ?? ''", returnByValue: true });
    console.log(name.padEnd(14), result.value ? `ALERT: ${result.value}` : 'ok');
  }
  ws.close();
} finally {
  chrome.kill();
}
