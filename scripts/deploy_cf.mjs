import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DIST_DIR = path.join(REPO_ROOT, '.cf-dist');
const IS_DRY = process.argv.includes('--dry');
const SKIP_GATE = process.argv.includes('--skip-release-gate');
const IS_REDEPLOY = process.argv.includes('--redeploy');
const SKIP_LIVE = process.argv.includes('--skip-live-version-check');

const EXACT_FILES = [
  'index.html',
  'reset.html',
  'sw.js',
  'manifest.webmanifest',
  'icon.svg',
  'icon-180.png',
  'icon-192.png',
  'icon-512.png',
  'icon-512-maskable.png',
];

const ALLOW_DIRS = ['brand', 'css', 'js', 'vendor'];
const EXCLUDE_REL = new Set(['js/endpoints.example.js']);

function copyDirRecursive(relDir, copied) {
  const absDir = path.join(REPO_ROOT, relDir);
  if (!fs.existsSync(absDir)) return;
  for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
    const rel = path.posix.join(relDir, ent.name);
    if (EXCLUDE_REL.has(rel)) continue;
    if (ent.isDirectory()) {
      copyDirRecursive(rel, copied);
    } else if (ent.isFile()) {
      const src = path.join(REPO_ROOT, rel);
      const dst = path.join(DIST_DIR, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      copied.push(rel);
    }
  }
}

function buildDist() {
  fs.rmSync(DIST_DIR, { recursive: true, force: true });
  fs.mkdirSync(DIST_DIR, { recursive: true });
  const copied = [];
  for (const rel of EXACT_FILES) {
    const src = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(src)) {
      throw new Error(`Missing required public file: ${rel}`);
    }
    const dst = path.join(DIST_DIR, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    copied.push(rel);
  }
  for (const dir of ALLOW_DIRS) {
    copyDirRecursive(dir, copied);
  }
  return copied;
}

const copied = buildDist();
console.log(`[deploy_cf:attendance] Staged ${copied.length} allowlisted public files into .cf-dist:`);
for (const f of copied) console.log(`  + ${f}`);

if (IS_DRY) {
  console.log('[deploy_cf:attendance] --dry mode: skipping wrangler deploy.');
  process.exit(0);
}

const UNDICI_INIT_JS =
  'fetch("http://127.0.0.1:1",{signal:AbortSignal.abort()}).catch(()=>{});' +
  'const s1=Symbol.for("undici.globalDispatcher.1"),s2=Symbol.for("undici.globalDispatcher.2"),A=globalThis[s1]&&globalThis[s1].constructor;' +
  'if(A){const a=new A({connect:{timeout:60000,autoSelectFamily:false},headersTimeout:60000,bodyTimeout:120000});globalThis[s1]=a;globalThis[s2]=a;}';

function buildWranglerEnv() {
  const cur = String(process.env.NODE_OPTIONS || '').trim();
  const extra = [];
  if (!/--dns-result-order\b/.test(cur)) extra.push('--dns-result-order=ipv4first');
  if (!/--no-network-family-autoselection\b/.test(cur)) extra.push('--no-network-family-autoselection');
  if (!/undici\.globalDispatcher/.test(cur)) {
    extra.push(`--import=data:text/javascript,${encodeURIComponent(UNDICI_INIT_JS)}`);
  }
  return {
    ...process.env,
    CI: process.env.CI || '1',
    NODE_OPTIONS: [...extra, cur].filter(Boolean).join(' '),
  };
}

function runWranglerDeploy(wranglerBin, cwd) {
  const env = buildWranglerEnv();
  const retryDelays = [3000, 8000];
  const transientRe = /UND_ERR_|fetch failed|ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENOTFOUND|socket hang up|\bstatus(?:\s*code)?\s*[:=]?\s*50[234]\b|\[code:\s*(?:5\d\d|8000000)\]/i;
  for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
    const res = spawnSync(wranglerBin, ['deploy'], {
      cwd,
      env,
      encoding: 'utf8',
      shell: process.platform === 'win32',
    });
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    const code = res.status ?? (res.error ? 1 : 0);
    if (code === 0) return;
    const out = `${res.stdout || ''}\n${res.stderr || ''}\n${res.error?.message || ''}`;
    if (!transientRe.test(out) || attempt >= retryDelays.length) {
      throw new Error(`wrangler deploy exited with status ${code || 1}`);
    }
    const waitMs = retryDelays[attempt];
    console.warn(`[deploy_cf:attendance] Transient network/5xx error; retrying wrangler deploy in ${waitMs}ms...`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
  }
}

function findPythonBin() {
  for (const cand of ['C:\\Users\\hbdei\\.local\\python312\\python.exe', 'C:\\Python314\\python.exe', 'python']) {
    if (cand === 'python' || fs.existsSync(cand)) return cand;
  }
  return 'python';
}

function resolveReleaseScript() {
  const cands = [
    process.env.THEO_PWA_RELEASE_PY,
    path.resolve(REPO_ROOT, '..', 'memory', 'Admin', 'pwa-release.py'),
    path.join(os.homedir(), 'bhfirms', 'memory', 'Admin', 'pwa-release.py'),
  ].filter(Boolean);
  return cands.find((p) => fs.existsSync(p)) || '';
}

function runReleaseGate(action) {
  if (SKIP_GATE) return;
  const script = resolveReleaseScript();
  if (!script) throw new Error('Cannot locate memory/Admin/pwa-release.py (pass --skip-release-gate only for emergency bootstrap)');
  const args = [script, action, 'attendance'];
  if (action !== 'abort') args.push('--dir', REPO_ROOT);
  if (IS_REDEPLOY) args.push('--redeploy');
  if (action === 'acquire' && SKIP_LIVE) args.push('--skip-live-check');
  execFileSync(findPythonBin(), args, { cwd: REPO_ROOT, stdio: 'inherit' });
}

const localWrangler = path.join(REPO_ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler');
const wranglerBin = fs.existsSync(localWrangler) ? localWrangler : 'wrangler';
let _gateHeld = false;
function _abortOnSignal(sig) {
  if (_gateHeld) {
    _gateHeld = false;
    try { runReleaseGate('abort'); } catch (_) {}
  }
  process.exit(sig === 'SIGINT' ? 130 : 143);
}
process.on('SIGINT', () => _abortOnSignal('SIGINT'));
process.on('SIGTERM', () => _abortOnSignal('SIGTERM'));
runReleaseGate('acquire');
_gateHeld = true;
try {
  runWranglerDeploy(wranglerBin, REPO_ROOT);
} catch (err) {
  _gateHeld = false;
  try { runReleaseGate('abort'); } catch (_) {}
  console.error(err?.message || err);
  process.exit(1);
}
_gateHeld = false;
runReleaseGate('complete');
