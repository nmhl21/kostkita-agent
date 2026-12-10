/* Headless browser test for KostKita (demo mode — no LLM key needed).
 * Serves the site root over loopback HTTP and drives it with Playwright
 * (chromium headless shell from the local cache).
 * Usage: node scripts/test-headless.mjs [site-root] [port]
 */
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = resolve(process.argv[2] || join(dirname(fileURLToPath(import.meta.url)), '..'));
const port = Number(process.argv[3] || 8901);
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.css': 'text/css', '.svg': 'image/svg+xml' };

const server = createServer((req, res) => {
  const p = join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '') || 'index.html');
  if (!existsSync(p) || !p.startsWith(root)) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': MIME[extname(p)] || 'application/octet-stream' });
  res.end(readFileSync(p));
});
await new Promise((r) => server.listen(port, '127.0.0.1', r));

const exe = process.env.CHROMIUM_EXE
  || `${process.env.HOME}/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell`;
let failures = 0;
let passes = 0;
const check = (ok, label, detail = '') => {
  if (ok) { passes++; console.log(`  PASS  ${label}`); }
  else { failures++; console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`); }
};

const browser = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] });
const page = await browser.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

await page.goto(`http://127.0.0.1:${port}/?demo=1`, { waitUntil: 'networkidle' });
await page.waitForTimeout(800);

check(await page.locator('.room-card').count() === 6, '6 room cards render');
check(await page.locator('.kk-messages .kk-assistant').count() >= 1, 'agent greeting renders (demo mode)');
check(await page.locator('.kk-settings').count() === 1, 'BYOK settings panel present');
check(await page.locator('.kk-activity-box').count() === 1, 'activity log panel present');
check(errors.length === 0, 'no page errors / console errors', errors.slice(0, 3).join(' | '));

// demo Q&A: price filter
await page.fill('.kk-input', 'Kost putri di bawah 900 ribu, ada yang tersedia?');
await page.click('.kk-send');
await page.waitForTimeout(600);
let last = await page.locator('.kk-messages .kk-assistant').last().innerText();
check(last.includes('Kost Melati'), 'demo answer lists Kost Melati for putri < 900rb', last.slice(0, 120));
check(!last.includes('Kost Anggrek'), 'demo answer excludes Kost Anggrek (1.2jt, over budget)');
check(last.includes('Mode demo'), 'demo answer is labelled as simulated');

// demo Q&A: laundry (peer topic, answered locally in demo mode)
await page.fill('.kk-input', 'Berapa harga laundry?');
await page.click('.kk-send');
await page.waitForTimeout(600);
last = await page.locator('.kk-messages .kk-assistant').last().innerText();
check(last.includes('7.000') && last.includes('Express'), 'demo laundry answer grounded in price list', last.slice(0, 120));

// booking form (write path, in-page)
await page.fill('#bk-name', 'Tester');
await page.fill('#bk-date', '2027-01-09');
await page.click('#booking-form button[type=submit]');
await page.waitForTimeout(400);
const result = await page.locator('#booking-result').innerText();
check(result.includes('KK-0001'), 'booking form returns receipt ref KK-0001', result);
check((await page.locator('#booking-list li').count()) === 1, 'booking appears in booking list');

// peer artifacts fetchable from the same origin
for (const u of ['agent-manifest.json', 'kost_finder.network.json', 'links.json', 'peer-laundry/agent-manifest.json', 'peer-laundry/laundry.network.json']) {
  const r = await page.request.get(`http://127.0.0.1:${port}/${u}`);
  check(r.ok(), `GET /${u} → ${r.status()}`);
}
const manifest = await (await page.request.get(`http://127.0.0.1:${port}/agent-manifest.json`)).json();
check(manifest.networks[0].front_man === 'front_desk_coordinator', 'manifest front_man = front_desk_coordinator');
check(manifest.peer_policy.mode === 'consent', 'manifest peer_policy = consent');

await browser.close();
server.close();
console.log(`\n${passes} passed, ${failures} failed.`);
process.exit(failures ? 1 : 0);
