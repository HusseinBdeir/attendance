import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import worker from '../cloudflare/worker.js';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

async function acquireSharedLightSeat(label) {
  try {
    const candidates = [
      process.env.ISABI_APP_SRC ? path.join(process.env.ISABI_APP_SRC, 'build', '_browser_slot.mjs') : '',
      path.join(__dirname, '..', '..', 'isabi-app', 'build', '_browser_slot.mjs'),
      path.join(os.homedir(), 'bhfirms', 'isabi-app', 'build', '_browser_slot.mjs'),
    ].filter(Boolean);
    const slotPath = candidates.find((p) => fs.existsSync(p));
    if (!slotPath) return { entered: false, leaveSync() {} };
    const mod = await import(pathToFileURL(slotPath).href);
    return typeof mod.enterLightSuiteSync === 'function'
      ? mod.enterLightSuiteSync({ label, priority: false })
      : { entered: false, leaveSync() {} };
  } catch {
    return { entered: false, leaveSync() {} };
  }
}

function loadPlaywright() {
  const home = os.homedir();
  const candidates = [
    process.env.PLAYWRIGHT_CORE,
    path.join(ROOT, 'node_modules', 'playwright-core'),
    path.join(home, '.theo', 'tools', 'node_modules', 'playwright-core'),
  ];
  try {
    for (const d of fs.readdirSync(path.join(home, 'bhfirms'))) {
      candidates.push(path.join(home, 'bhfirms', d, 'node_modules', 'playwright-core'));
    }
  } catch {}
  candidates.push('playwright-core');
  for (const c of candidates.filter(Boolean)) {
    try {
      return require(c);
    } catch {}
  }
  throw new Error('playwright-core not found');
}

async function main() {
  // 1. Dry deploy staging count & quarantine
  const dryOut = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'deploy_cf.mjs'), '--dry'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.match(dryOut, /Staged 30 allowlisted public files/);
  const dist = path.join(ROOT, '.cf-dist');
  for (const forbidden of [
    'wrangler.toml',
    'scripts/deploy_cf.mjs',
    'scripts/att01_schema.py',
    'tests/smoke.js',
    'cloudflare/worker.js',
    'js/endpoints.example.js',
    '.env',
  ]) {
    assert.equal(fs.existsSync(path.join(dist, forbidden)), false, `Forbidden file staged: ${forbidden}`);
  }
  console.log('[PASS] Attendance deploy_cf.mjs --dry stages exact 30 allowlisted files');

  // 2. Lockstep parity & sw.js reset.html exclusion
  const swSrc = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  const idxSrc = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(ROOT, 'css', 'att.css'), 'utf8');
  const cfgSrc = fs.readFileSync(path.join(ROOT, 'js', 'config.js'), 'utf8');
  const manSrc = fs.readFileSync(path.join(ROOT, 'manifest.webmanifest'), 'utf8');
  // Version read from sw.js, so a release bump never needs this file edited.
  const VER = (swSrc.match(/const CACHE = "bhfatt-v(\d+\.\d+\.\d+)";/) || [])[1];
  assert.ok(VER, 'sw.js CACHE must be bhfatt-v<MAJOR.MINOR.PATCH> (bump with memory/Admin/pwa-version.py)');
  assert.ok(cfgSrc.includes(`version: "${VER}"`), `js/config.js version must be ${VER}`);
  assert.ok(idxSrc.includes(`manifest.webmanifest?v=${VER}"`), `index.html manifest must be ?v=${VER}`);
  assert.ok(idxSrc.includes(`js/app.js?v=${VER}"`), `index.html js/app.js must be ?v=${VER}`);
  assert.ok(idxSrc.includes(`js/totp.js?v=${VER}"`), `index.html js/totp.js must be ?v=${VER}`);
  assert.match(idxSrc, /class="pwa-status-bar-surface"/);
  assert.match(cssSrc, /--ios-pwa-top-clear/);
  assert.match(cssSrc, /^\*(?:\s*,\s*\*::(?:before|after))*\s*\{[^}]*\btouch-action:\s*manipulation\s*;/m, 'att.css must carry the iOS double-tap zoom guard (PWA.md § 3.14)');
  assert.ok(manSrc.includes(`icon.svg?v=${VER}"`), `manifest icon must be ?v=${VER}`);
  const shellSlice = swSrc.slice(swSrc.indexOf('const SHELL'), swSrc.indexOf('];', swSrc.indexOf('const SHELL')));
  assert.equal(shellSlice.includes('reset.html'), false, 'reset.html must NOT be in sw.js SHELL');
  assert.match(swSrc, /url\.pathname\.endsWith\("\/reset\.html"\)/, 'sw.js fetch must bypass /reset.html');
  console.log(`[PASS] Attendance v${VER} lockstep parity, iOS status-bar surface, double-tap zoom guard & reset.html SW exclusion`);

  // 3. Worker allowlist & quarantine checks
  const env = {
    ASSETS: {
      async fetch(req) {
        const p = new URL(req.url).pathname.replace(/^\/+/, '');
        const full = path.resolve(dist, p);
        if (!full.startsWith(dist + path.sep) || !fs.existsSync(full)) {
          return new Response('Not found', { status: 404 });
        }
        return new Response(fs.readFileSync(full), { status: 200 });
      },
    },
  };
  for (const okPath of [
    '/',
    '/index.html',
    '/reset.html',
    '/sw.js',
    '/manifest.webmanifest',
    '/brand/isabi-header.svg',
    '/css/att.css',
    '/js/app.js',
    '/js/endpoints.js',
    '/vendor/face-api.js',
    '/vendor/models/tiny_face_detector_model.bin',
  ]) {
    const res = await worker.fetch(new Request('https://attendance.isabisystems.com' + okPath), env);
    assert.equal(res.status, 200, `Expected 200 on ${okPath}`);
    if (okPath === '/reset.html') assert.match(res.headers.get('cache-control') || '', /no-store/);
    if (['/index.html', '/sw.js', '/manifest.webmanifest'].includes(okPath)) {
      assert.match(res.headers.get('cache-control') || '', /no-cache/);
    }
  }
  for (const badPath of [
    '/wrangler.toml',
    '/scripts/deploy_cf.mjs',
    '/scripts/att01_schema.py',
    '/tests/smoke.js',
    '/cloudflare/worker.js',
    '/js/endpoints.example.js',
    '/.env',
    '/%2e%2e/.env',
    '/vendor/../.env',
  ]) {
    const res = await worker.fetch(new Request('https://attendance.isabisystems.com' + badPath), env);
    assert.equal(res.status, 404, `Expected 404 on ${badPath}`);
  }
  console.log('[PASS] Attendance Cloudflare worker allowlist, headers & quarantine');

  // 4. Headless browser DOM verification of #migrateFlushCard & Flush button
  const { chromium } = loadPlaywright();
  const srv = http.createServer((req, res) => {
    let rel = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
    if (rel === '/') rel = '/index.html';
    const fp = path.resolve(dist, '.' + rel);
    if (!fp.startsWith(dist) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const ext = path.extname(fp).toLowerCase();
    const mime = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.webmanifest': 'application/manifest+json',
      '.json': 'application/json',
    }[ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store' });
    fs.createReadStream(fp).pipe(res);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  let lightSeat = null;
  let browser = null;
  try {
    lightSeat = await acquireSharedLightSeat('attendance-cf');
    browser = await chromium.launch({
      channel: 'chrome',
      headless: true,
      args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
    });
    const ctx = await browser.newContext({ viewport: { width: 1024, height: 768 } });
    const page = await ctx.newPage();
    await page.goto(base + '/index.html', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.ATT_TEST && typeof ATT_TEST.renderSettings === 'function', null, { timeout: 30000 });

    const checks = await page.evaluate(async () => {
      await ATT_TEST.db.savePunch({ id: 'p-mig-1', staffId: 's1', direction: 'in', ts: new Date().toISOString(), synced: 0 });
      await ATT_TEST.renderSettings('attendance.isabisystems.com');
      const hiddenCf = document.getElementById('migrateFlushCard').hidden;
      const hiddenDisplayCf = getComputedStyle(document.getElementById('migrateFlushCard')).display;

      await ATT_TEST.renderSettings('husseinbdeir.github.io');
      const hiddenGh = document.getElementById('migrateFlushCard').hidden;
      const hiddenDisplayGh = getComputedStyle(document.getElementById('migrateFlushCard')).display;
      const statusText = document.getElementById('migrateFlushStatus').textContent;

      let syncReason = '';
      const origRun = ATT_TEST.sync.run;
      ATT_TEST.sync.run = async (reason) => {
        syncReason = reason;
        return { ok: true, msg: 'Flushed test OK' };
      };
      document.getElementById('migrateFlushBtn').click();
      await new Promise((r) => setTimeout(r, 80));
      ATT_TEST.sync.run = origRun;

      return {
        fnGh: ATT_TEST.isGithubPagesHost('husseinbdeir.github.io'),
        fnCf: ATT_TEST.isGithubPagesHost('attendance.isabisystems.com'),
        hiddenCf,
        hiddenDisplayCf,
        hiddenGh,
        hiddenDisplayGh,
        statusText,
        syncReason,
        hrefStillLocal: location.hostname === '127.0.0.1',
      };
    });

    assert.equal(checks.fnGh, true);
    assert.equal(checks.fnCf, false);
    assert.equal(checks.hiddenCf, true, '#migrateFlushCard must stay hidden on attendance.isabisystems.com');
    assert.equal(checks.hiddenDisplayCf, 'none', '#migrateFlushCard computed display must be none when hidden');
    assert.equal(checks.hiddenGh, false, '#migrateFlushCard must be visible on husseinbdeir.github.io');
    assert.notEqual(checks.hiddenDisplayGh, 'none', '#migrateFlushCard computed display must be visible on github.io');
    assert.match(checks.statusText, /1 punches/, `Unexpected status text: ${checks.statusText}`);
    assert.equal(checks.syncReason, 'manual', '#migrateFlushBtn must trigger Sync.run("manual")');
    assert.equal(checks.hrefStillLocal, true, 'Must never auto-redirect');
    console.log('[PASS] Attendance CDP #migrateFlushCard visibility, pending count, manual flush & no-redirect');

    // Seed dummy cache before reset.html and verify Cache Storage is cleared while IndexedDB is preserved
    await page.evaluate(async () => {
      const c = await caches.open('bhfatt-dummy-test');
      await c.put('/dummy', new Response('ok'));
    });
    await page.goto(base + '/reset.html', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => location.pathname.endsWith('/index.html'), null, { timeout: 10000 });
    const postReset = await page.evaluate(async () => {
      await new Promise((r) => setTimeout(r, 200));
      return {
        punchKept: window.ATT_TEST ? await ATT_TEST.db.unsyncedCount() : -1,
        cacheKeys: await caches.keys(),
      };
    });
    assert.equal(postReset.punchKept, 1, 'reset.html must preserve IndexedDB data while returning to index.html');
    assert.equal(postReset.cacheKeys.includes('bhfatt-dummy-test'), false, 'reset.html must clear Cache Storage');
    console.log('[PASS] Attendance reset.html clears Cache Storage, preserves IndexedDB and navigates to index.html');
  } finally {
    if (browser) await browser.close().catch(() => {});
    srv.close();
    if (lightSeat) lightSeat.leaveSync();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
