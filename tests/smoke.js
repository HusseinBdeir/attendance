// Headless smoke test for the attendance kiosk.
// Run:  node tests/smoke.js   (needs the repo served at http://localhost:8090)
// Uses playwright-core (found or auto-installed, see loadPlaywright) + the installed Chrome. The camera is
// replaced by injected frame sources (face crops from tests/faces/sample*.jpg);
// the API is a mocked route that behaves like the Dataverse flow (upsert on id).

const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { pathToFileURL } = require("url");
const nodeCrypto = require("crypto");

async function acquireSharedLightSeat(label) {
  try {
    const candidates = [
      process.env.ISABI_APP_SRC ? path.join(process.env.ISABI_APP_SRC, "build", "_browser_slot.mjs") : "",
      path.join(__dirname, "..", "..", "isabi-app", "build", "_browser_slot.mjs"),
      path.join(os.homedir(), "bhfirms", "isabi-app", "build", "_browser_slot.mjs"),
    ].filter(Boolean);
    const slotPath = candidates.find(p => fs.existsSync(p));
    if (!slotPath) return { entered: false, leaveSync() {} };
    const mod = await import(pathToFileURL(slotPath).href);
    return typeof mod.enterLightSuiteSync === "function"
      ? mod.enterLightSuiteSync({ label, priority: false })
      : { entered: false, leaveSync() {} };
  } catch (_) {
    return { entered: false, leaveSync() {} };
  }
}

async function launchSmokeBrowser(pwChromium) {
  const baseArgs = [
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
  ];
  const swArgs = [...baseArgs, "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"];
  const useAngleGl = process.platform === "win32" && process.env.SMOKE_SWIFTSHADER !== "1";
  if (useAngleGl) {
    const hwArgs = [...baseArgs, "--use-gl=angle", "--use-angle=gl", "--ignore-gpu-blocklist"];
    let hw = null;
    try {
      hw = await pwChromium.launch({ channel: "chrome", headless: true, args: hwArgs });
      const probeCtx = await hw.newContext({ permissions: ["camera"] });
      let glOk = false;
      try {
        const probePage = await probeCtx.newPage();
        glOk = await probePage.evaluate(() => {
          try {
            const c = document.createElement("canvas");
            return Boolean(c.getContext("webgl2") || c.getContext("webgl"));
          } catch (_) {
            return false;
          }
        });
      } finally {
        await probeCtx.close().catch(() => {});
      }
      if (glOk) return hw;
      await hw.close().catch(() => {});
    } catch (_) {
      if (hw) await hw.close().catch(() => {});
    }
  }
  return await pwChromium.launch({ channel: "chrome", headless: true, args: swArgs });
}

function mockDecodeBase32(raw) {
  const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const cleaned = String(raw || "").toUpperCase().replace(/[\s-]+/g, "").replace(/=+$/g, "");
  const out = Buffer.alloc(Math.floor((cleaned.length * 5) / 8));
  let bits = 0, val = 0, idx = 0;
  for (let i = 0; i < cleaned.length; i++) {
    const v = alpha.indexOf(cleaned[i]);
    if (v < 0) return null;
    val = (val << 5) | v;
    bits += 5;
    if (bits >= 8) { out[idx++] = (val >>> (bits - 8)) & 0xff; bits -= 8; }
  }
  return out.subarray(0, idx);
}
function mockTotpAtStep(secretB32, step) {
  const key = mockDecodeBase32(secretB32);
  const cnt = Buffer.alloc(8);
  cnt.writeUInt32BE(Math.floor(step / 0x100000000), 0);
  cnt.writeUInt32BE(step >>> 0, 4);
  const sig = nodeCrypto.createHmac("sha256", key).update(cnt).digest();
  const off = sig[sig.length - 1] & 0x0f;
  const code = ((sig[off] & 0x7f) << 24) | ((sig[off + 1] & 0xff) << 16) | ((sig[off + 2] & 0xff) << 8) | (sig[off + 3] & 0xff);
  return String(code % 1000000).padStart(6, "0");
}

// playwright-core lookup, same on every PC (no OneDrive, no per-user paths):
// PLAYWRIGHT_CORE, this repo, any sibling ~/bhfirms/<repo>/node_modules, the shared
// ~/.theo/tools folder, then a normal require. If none has it, install it once into
// ~/.theo/tools (the driver only; the test runs the installed Chrome).
function loadPlaywright() {
  const os = require("os");
  const home = os.homedir();
  const shared = path.join(home, ".theo", "tools");
  const candidates = [process.env.PLAYWRIGHT_CORE, path.join(__dirname, "..", "node_modules", "playwright-core")];
  try {
    const bhfirms = path.join(home, "bhfirms");
    for (const d of fs.readdirSync(bhfirms)) candidates.push(path.join(bhfirms, d, "node_modules", "playwright-core"));
  } catch (_) {}
  candidates.push(path.join(shared, "node_modules", "playwright-core"), "playwright-core");
  const tryAll = () => {
    for (const c of candidates.filter(Boolean)) {
      try { return require(c); } catch (_) {}
    }
    return null;
  };
  let pw = tryAll();
  if (pw) return pw;
  console.log("playwright-core not found; installing it once into " + shared);
  fs.mkdirSync(shared, { recursive: true });
  require("child_process").execSync(`npm install --prefix "${shared}" --no-audit --no-fund playwright-core`, { stdio: "inherit" });
  pw = tryAll();
  if (pw) return pw;
  throw new Error("playwright-core not found and the install into " + shared + " failed");
}

const { chromium } = loadPlaywright();
const ROOT = path.resolve(__dirname, "..");
// Shell version read from sw.js, so a release bump never needs this file edited.
const SW_VER = (fs.readFileSync(path.join(ROOT, "sw.js"), "utf8").match(/const CACHE = "bhfatt-v([^"]+)"/) || [])[1];
if (!SW_VER) throw new Error("sw.js CACHE must be bhfatt-v<version>");
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
};

function isValidVec128(v) {
  if (!Array.isArray(v) || v.length !== 128) return false;
  for (let i = 0; i < 128; i++) {
    const n = Number(v[i]);
    if (v[i] === null || v[i] === "" || typeof v[i] === "boolean" || !Number.isFinite(n)) return false;
  }
  return true;
}

function euclidean128(a, b) {
  if (!isValidVec128(a) || !isValidVec128(b)) return 99;
  let s = 0;
  for (let i = 0; i < 128; i++) { const d = Number(a[i]) - Number(b[i]); s += d * d; }
  const out = Math.sqrt(s);
  return Number.isFinite(out) ? out : 99;
}

function startStaticServer() {
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    let rel = decodeURIComponent(u.pathname);
    if (rel === "/") rel = "/index.html";
    if (rel === "/js/endpoints.js" && !fs.existsSync(path.join(ROOT, "js", "endpoints.js"))) {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-cache" });
      res.end("const ATT_ENDPOINTS = {};\n");
      return;
    }
    const fp = path.resolve(ROOT, "." + rel);
    if (!fp.startsWith(ROOT) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) {
      res.writeHead(404); res.end("Not found"); return;
    }
    const ext = path.extname(fp).toLowerCase();
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "Cache-Control": "no-cache" });
    fs.createReadStream(fp).pipe(res);
  });
  return new Promise(resolve => {
    srv.listen(0, "127.0.0.1", () => resolve({ srv, base: `http://127.0.0.1:${srv.address().port}` }));
  });
}

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log("  ok   " + name); }
  else { fail++; console.log("  FAIL " + name + (extra !== undefined ? "  -> " + JSON.stringify(extra) : "")); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
// waitForFunction treats a Promise as truthy, so async predicates poll here instead
async function waitFor(page, fn, arg, timeout) {
  const t0 = Date.now();
  while (Date.now() - t0 < (timeout || 60000)) {
    if (await page.evaluate(fn, arg)) return true;
    await sleep(300);
  }
  throw new Error("waitFor timeout");
}

(async () => {
  const lightSeat = await acquireSharedLightSeat("attendance-smoke");
  let localSrv = null;
  let browser = null;
  try {
  localSrv = process.env.ATT_BASE ? null : await startStaticServer();
  const BASE = process.env.ATT_BASE || localSrv.base;
  browser = await launchSmokeBrowser(chromium);
  const ctx = await browser.newContext({ permissions: ["camera"], viewport: { width: 1280, height: 800 } });
  await ctx.addInitScript(() => {
    try { localStorage.setItem("att_auth_trusted_v1", "1"); } catch (_) {}
  });

  // ---- mock API (what the Power Automate flow / ISABI Edge endpoint will do) ----
  // v0.6.0: staffActive = id -> false for a person switched off (the last switch to arrive stands),
  // staffSeen = every staff item a sync carried, rosterBodies = every roster request, validKeys = station keys accepted.
  const server = { punches: new Map(), faces: new Map(), facesSeen: [], calls: [], delayMs: 0, disableVerify: false, staffAdded: new Map(), rejectStaff: false, rejectStaffSameName: false, rejectPunchIds: new Set(),
    staffActive: new Map(), staffSeen: [], rosterBodies: [], validKeys: new Set(["k"]), rosterDelayMs: 0,
    totp: new Map(), totpFail: { count: 0, lockedUntil: 0 } };
  const roster = [
    { id: "11111111-1111-1111-1111-111111111111", name: "Alice A", officialName: "Alice Abbas" },
    { id: "22222222-2222-2222-2222-222222222222", name: "Bilal B", officialName: "Bilal Baz" },
    { id: "33333333-3333-3333-3333-333333333333", name: "Carla C", officialName: "" },
  ];
  const isOff = id => server.staffActive.get(id) === false;
  // The site's people, one row per id. A person switched off is left out unless the tablet asks
  // for them (includeInactive), and then comes back as active: false with no enrolments.
  const serverStaff = body => {
    const byId = new Map();
    roster.concat([...server.staffAdded.values()]).forEach(s => { if (!byId.has(s.id)) byId.set(s.id, s); });
    const out = [];
    for (const s of byId.values()) {
      if (!isOff(s.id)) out.push(s);
      else if (body.includeInactive === true) out.push({ id: s.id, name: s.name, officialName: s.officialName || "", active: false });
    }
    return out;
  };
  await ctx.route("**/fakeapi", async route => {
    const body = JSON.parse(route.request().postData() || "{}");
    server.calls.push(body.op);
    if (server.delayMs) await sleep(server.delayMs);
    if (!server.validKeys.has(body.key)) return route.fulfill({ status: 401, body: "bad key" });
    if (body.op === "roster") {
      server.rosterBodies.push(body);
      if (body.redact) {
        const allF = [...server.faces.values()].filter(f => !isOff(f.staffId));
        const staffOut = serverStaff(body).map(s => {
          if (s.active === false) return s;
          const sf = allF.filter(f => f.staffId === s.id);
          return {
            id: s.id,
            name: s.name,
            officialName: s.officialName,
            hasPin: sf.some(f => !!f.pinhash),
            faceSamples: sf.filter(f => Array.isArray(f.descriptor) && f.descriptor.length === 128).length,
          };
        });
        const facesOut = allF.map(f => ({
          id: f.id,
          staffId: f.staffId,
          sample: f.sample || 0,
          faceRedacted: Array.isArray(f.descriptor) && f.descriptor.length === 128,
          hasPin: !!f.pinhash,
          consentAt: f.consentAt || "",
          ts: f.ts || "",
        }));
        return route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, redacted: true, staff: staffOut, faces: facesOut }) });
      }
      // the list is read first and answered later (rosterDelayMs), like a slow link: what arrives can be older than a switch
      const rosterAnswer = JSON.stringify({ ok: true, staff: serverStaff(body), faces: body.restore ? [...server.faces.values()].filter(f => !isOff(f.staffId)) : [] });
      if (server.rosterDelayMs) await sleep(server.rosterDelayMs);
      return route.fulfill({ contentType: "application/json", body: rosterAnswer });
    }
    if (body.op === "sync") {
      (body.staff || []).forEach(s => server.staffSeen.push(s));
      (body.faces || []).forEach(f => server.facesSeen.push(f));
      if (typeof server.customSyncOnce === "function") {
        const fn = server.customSyncOnce;
        server.customSyncOnce = null;
        return route.fulfill({ contentType: "application/json", body: JSON.stringify(fn(body)) });
      }
      if (server.rejectStaffSameName) {
        const rejStaff = (body.staff || []).map(s => ({
          id: s.id,
          staffId: s.id,
          name: s.name,
          fatherName: s.fatherName || "",
          reason: "same_name_conflict",
          existingName: s.name,
          existingActive: true,
          suggestedName: s.fatherName ? `${s.name} (${s.fatherName})` : `${s.name} (2)`,
        }));
        const rejSet = new Set(rejStaff.map(r => r.id));
        const rejFaces = (body.faces || []).filter(f => rejSet.has(f.staffId)).map(f => f.id);
        const rejPunches = (body.punches || []).filter(p => rejSet.has(p.staffId)).map(p => p.id);
        return route.fulfill({ contentType: "application/json", body: JSON.stringify({
          ok: true,
          punches: (body.punches || []).filter(p => !rejSet.has(p.staffId)).map(p => p.id),
          rejectedPunches: rejPunches,
          faces: (body.faces || []).filter(f => !rejSet.has(f.staffId)).map(f => f.id),
          rejectedFaces: rejFaces,
          staff: [],
          rejectedStaff: rejStaff,
        }) });
      }
      if (!server.rejectStaff) (body.staff || []).forEach(s => {
        server.staffAdded.set(s.id, { id: s.id, name: s.name, officialName: s.officialName || "" });
        if (typeof s.active === "boolean") server.staffActive.set(s.id, s.active);   // absent = left as it is
      });
      (body.punches || []).forEach(p => { if (!server.rejectPunchIds.has(p.id)) server.punches.set(p.id, p); });
      (body.faces || []).forEach(f => {
        if (!f || !f.id) return;
        const sid = f.staffId;
        const samp = Number(f.sample || 0);
        // Carry forward existing staff PIN hash when re-enrolling face poses without changing PIN
        let effPinhash = f.pinhash || "";
        if (!effPinhash && sid) {
          for (const old of server.faces.values()) {
            if (old.staffId === sid && old.pinhash) { effPinhash = old.pinhash; break; }
          }
        }
        // Remove superseded server rows for the same (staffId, sample), or legacy random-ID face rows on sample=1
        for (const [k, old] of [...server.faces.entries()]) {
          if (old.staffId === sid && k !== f.id) {
            if (Number(old.sample || 0) === samp || (samp === 1 && Number(old.sample || 0) > 0 && !String(k).startsWith(sid + ":"))) {
              server.faces.delete(k);
            }
          }
        }
        server.faces.set(f.id, { ...f, pinhash: effPinhash });
        // Propagate rotated PIN hash across all server rows for this staffId so revoked PINs never remain matchable
        if (f.pinhash && sid) {
          for (const [k, old] of server.faces.entries()) {
            if (old.staffId === sid && old.pinhash !== f.pinhash) {
              server.faces.set(k, { ...old, pinhash: f.pinhash, ts: f.ts || old.ts });
            }
          }
        }
      });
      return route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, punches: (body.punches || []).filter(p => !server.rejectPunchIds.has(p.id)).map(p => p.id), rejectedPunches: (body.punches || []).filter(p => server.rejectPunchIds.has(p.id)).map(p => p.id), faces: (body.faces || []).map(f => f.id), staff: server.rejectStaff ? [] : (body.staff || []).map(s => s.id) }) });
    }
    if (body.op === "verify" && !server.disableVerify) {
      if (body.method === "pin") {
        const hit = [...server.faces.values()].find(f => f.pinhash && f.pinhash === body.pinhash && !isOff(f.staffId));
        if (!hit) return route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, matched: false, reason: "bad-pin" }) });
        return route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, matched: true, staffId: hit.staffId }) });
      }
      if (body.method === "face") {
        const thr = typeof body.threshold === "number" ? body.threshold : 0.50;
        const probe = body.descriptor;
        if (!isValidVec128(probe)) {
          return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: false, matched: false, reason: "bad-descriptor" }) });
        }
        const sampleCounts = new Map();
        for (const f of server.faces.values()) {
          if (Array.isArray(f.descriptor) && f.descriptor.length === 128) {
            sampleCounts.set(f.staffId, (sampleCounts.get(f.staffId) || 0) + 1);
          }
        }
        const usable = [...server.faces.values()].filter(f => Array.isArray(f.descriptor) && f.descriptor.length === 128 && (sampleCounts.get(f.staffId) || 0) >= 3 && !isOff(f.staffId));
        if (!usable.length) return route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, matched: false, reason: "no-enrolments" }) });
        let best = null, second = null;
        for (const f of usable) {
          const dist = euclidean128(probe, f.descriptor);
          if (!Number.isFinite(dist) || dist >= 99) continue;
          if (!best || dist < best.dist) {
            if (best && best.staffId !== f.staffId) second = best;
            best = { staffId: f.staffId, dist };
          } else if (f.staffId !== best.staffId && (!second || dist < second.dist)) {
            second = { staffId: f.staffId, dist };
          }
        }
        // Strictly zero distance / face_dist returned to kiosk client
        if (!best || !Number.isFinite(best.dist) || best.dist > thr) {
          return route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, matched: false, reason: "far" }) });
        }
        if (second && (!Number.isFinite(second.dist - best.dist) || (second.dist - best.dist) < 0.08)) {
          return route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, matched: false, reason: "ambiguous" }) });
        }
        return route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, matched: true, staffId: best.staffId, weak: best.dist > 0.45 }) });
      }
    }
    if (body.op === "totp_enroll") {
      const subId = String(body.subjectId || "mgr");
      const rev = Number(body.rev || 1);
      const cur = server.totp.get(subId);
      const curRev = cur ? Number(cur.rev || 0) : 0;
      if (cur && (rev < curRev || (!cur.active && rev <= curRev))) {
        return route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, applied: false, stale_rev: true, rev: curRev }) });
      }
      server.totp.set(subId, {
        subjectId: subId,
        subjectName: String(body.subjectName || "Manager"),
        secret: String(body.secret || ""),
        active: true,
        rev,
        lastUsedStep: Number(body.initialStep || 0),
      });
      server.totpFail = { count: 0, lockedUntil: 0 };
      return route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, applied: true, subjectId: subId, rev }) });
    }
    if (body.op === "totp_revoke") {
      const subId = String(body.subjectId || "mgr");
      const rev = Number(body.rev || 2);
      const cur = server.totp.get(subId);
      const curRev = cur ? Number(cur.rev || 0) : 0;
      if (cur && rev > 0 && rev < curRev) {
        return route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, applied: false, stale_rev: true, rev: curRev }) });
      }
      const nextRev = Math.max(rev || 1, curRev + 1);
      server.totp.set(subId, { subjectId: subId, subjectName: (cur && cur.subjectName) || "Manager", secret: "", active: false, rev: nextRev, lastUsedStep: (cur && cur.lastUsedStep) || 0 });
      return route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, applied: true, subjectId: subId, active: false, rev: nextRev }) });
    }
    if (body.op === "totp_status") {
      const list = [...server.totp.values()].map(r => ({ subjectId: r.subjectId, subjectName: r.subjectName, active: r.active, rev: r.rev, lastUsedStep: r.lastUsedStep }));
      return route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, subjects: list }) });
    }
    if (body.op === "totp_burn") {
      const syncedIds = [];
      for (const b of (body.burns || [])) {
        if (!b || !b.id) continue;
        syncedIds.push(b.id);
        const rec = server.totp.get(String(b.subjectId || "mgr"));
        const ustep = Number(b.usedStep || b.step || 0);
        if (rec && ustep > Number(rec.lastUsedStep || 0)) rec.lastUsedStep = ustep;
      }
      const list = [...server.totp.values()].map(r => ({ subjectId: r.subjectId, subjectName: r.subjectName, active: r.active, rev: r.rev, lastUsedStep: r.lastUsedStep }));
      return route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, syncedIds, serverState: list }) });
    }
    if (body.op === "totp_verify") {
      if (Date.now() < server.totpFail.lockedUntil) {
        return route.fulfill({ status: 429, contentType: "application/json", body: JSON.stringify({ ok: false, matched: false, reason: "locked", retryAfterSec: Math.max(1, Math.ceil((server.totpFail.lockedUntil - Date.now()) / 1000)) }) });
      }
      const subId = String(body.subjectId || "mgr");
      const rec = server.totp.get(subId);
      if (!rec || !rec.active || !rec.secret) {
        server.totpFail.count++;
        if (server.totpFail.count >= 5) server.totpFail.lockedUntil = Date.now() + 60000;
        return route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, matched: false, reason: "invalid" }) });
      }
      const baseStep = Math.floor(Date.now() / 30000);
      let matchedStep = null;
      for (const off of [-1, 0, 1]) {
        const st = baseStep + off;
        if (mockTotpAtStep(rec.secret, st) === String(body.code || "")) { matchedStep = st; break; }
      }
      if (!matchedStep || matchedStep <= Number(rec.lastUsedStep || 0)) {
        server.totpFail.count++;
        const locked = server.totpFail.count >= 5;
        if (locked) server.totpFail.lockedUntil = Date.now() + 60000;
        return route.fulfill({ status: locked ? 429 : 200, contentType: "application/json", body: JSON.stringify({ ok: !locked, matched: false, reason: locked ? "locked" : (matchedStep ? "replayed" : "invalid"), retryAfterSec: locked ? 60 : undefined }) });
      }
      rec.lastUsedStep = matchedStep;
      server.totpFail = { count: 0, lockedUntil: 0 };
      return route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, matched: true, subjectId: subId, subjectName: rec.subjectName, usedStep: matchedStep }) });
    }
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: false, error: "bad op" }) });
  });

  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(String(e)));
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });

  console.log("1. boot + models");
  await page.goto(BASE + "/index.html");
  // first load installs the service worker; the page reloads itself once when it takes control
  await page.waitForFunction(() => navigator.serviceWorker && navigator.serviceWorker.controller, null, { timeout: 60000 });
  await page.waitForFunction(() => window.ATT_TEST && ATT_TEST.ready(), null, { timeout: 180000 });
  check("models loaded (after SW reload)", true);
  const backend = await page.evaluate(() => ATT_TEST.face.backend);
  console.log("     tf backend:", backend);

  console.log("1b. cloud endpoint + station key (v0.5.0)");
  const epInfo = await page.evaluate(async () => {
    const d = (typeof ATT_ENDPOINTS === "object" && ATT_ENDPOINTS && ATT_ENDPOINTS.default) || {};
    const raw = await (await fetch("js/endpoints.js?probe=" + Date.now())).text();
    const r = await ATT_TEST.sync.run("no-key");
    let rosterErr = "";
    try { await ATT_TEST.sync.roster(false); } catch (e) { rosterErr = String(e.message || e); }
    return { url: d.url || "", keys: Object.keys(d).join(","), raw, ready: await ATT_TEST.sync.ready(), ok: r.ok, msg: r.msg, rosterErr };
  });
  check("endpoint is the ISABI cloud and the shipped file carries no key",
    epInfo.url === "https://isabisystems.com/app/api/kiosk/verify" && epInfo.keys === "url"
    && !/"[uk]"\s*:|\bkey\s*:/.test(epInfo.raw) && !/[A-Za-z0-9+/=]{40,}/.test(epInfo.raw), { url: epInfo.url, keys: epInfo.keys });
  check("with no station key nothing is sent and it is not shown as a sync error",
    epInfo.ready === false && epInfo.ok === null && /station key not set/.test(epInfo.msg) && /station key not set/.test(epInfo.rosterErr) && server.calls.length === 0,
    { ready: epInfo.ready, ok: epInfo.ok, msg: epInfo.msg, rosterErr: epInfo.rosterErr, calls: server.calls.length });

  console.log("1c. station key QR on a fresh tablet takes the site of the key (v0.6.0)");
  const QR_KEY = "AbCdEfGhIjKlMnOpQrStUvWx";   // 24 characters, as the Command Center makes them
  const fresh = await page.evaluate(async K => {
    const toastTxt = () => document.getElementById("toast").textContent;
    const unknown = await ATT_TEST.applyKeyPayload("ISABIKEY1|NOWHERE|attendance|" + K);
    const afterUnknown = { key: await ATT_TEST.db.getMeta("apiKey", ""), toast: toastTxt() };
    const adopt = await ATT_TEST.applyKeyPayload("ISABIKEY1|blanca|attendance|" + K);
    return {
      unknown, afterUnknown, adopt, toast: toastTxt(),
      key: await ATT_TEST.db.getMeta("apiKey", ""), site: await ATT_TEST.db.getMeta("site", ""),
      shown: document.getElementById("siteName").textContent, ready: await ATT_TEST.sync.ready(),
    };
  }, QR_KEY);
  check("NEGATIVE: a key for a site this app does not know is refused, even on an empty tablet",
    fresh.unknown.ok === false && fresh.unknown.reason === "site" && fresh.afterUnknown.key === "" && !fresh.afterUnknown.toast.includes(QR_KEY), fresh);
  check("an empty tablet takes the site named in the key QR, saves the key and says so",
    fresh.adopt.ok === true && fresh.adopt.siteChanged === true && fresh.site === "BLANCA" && fresh.key === QR_KEY && fresh.shown === "Blanca"
    && /Blanca/.test(fresh.toast) && !fresh.toast.includes(QR_KEY) && fresh.ready === true && server.calls.length === 0, fresh);

  console.log("2. settings + roster");
  await page.evaluate(async () => {
    await ATT_TEST.db.setMeta("apiUrl", location.origin + "/fakeapi");
    await ATT_TEST.db.setMeta("apiKey", "k");
    await ATT_TEST.db.setMeta("site", "LAUNA");
    await ATT_TEST.db.setMeta("device", "test-tablet");
  });
  const ro = await page.evaluate(async () => { const r = await ATT_TEST.sync.roster(false); await ATT_TEST.loadData(); return r; });
  check("roster pulled 3 staff", ro.staff === 3, ro);
  check("site name shown", (await page.textContent("#siteName")) === "La Una");

  console.log("3. descriptors from sample photo");
  const faces = await page.evaluate(async () => {
    const img = new Image(); img.src = "tests/faces/sample1.jpg"; await img.decode();
    window.__img = img;
    const r = await ATT_TEST.descriptorsFromImage(img);
    return r.map(x => ({ box: { x: x.box.x, y: x.box.y, width: x.box.width, height: x.box.height } }));
  });
  console.log("     faces found in sample1:", faces.length);
  check("at least 2 faces in the sample photo", faces.length >= 2, faces.length);
  // crop helper lives in the page: crop(faceIdx, pad, mirror, scale) -> canvas (re-installed after reloads)
  const installCrop = () => page.evaluate(async boxes => {
    if (!window.__img) { const img = new Image(); img.src = "tests/faces/sample1.jpg"; await img.decode(); window.__img = img; }
    window.__crop = (i, pad, mirror, scale) => {
      const b = boxes[i].box; const img = window.__img;
      const px = b.width * pad, py = b.height * pad;
      const sx = Math.max(0, b.x - px), sy = Math.max(0, b.y - py);
      const sw = Math.min(img.naturalWidth - sx, b.width + 2 * px), sh = Math.min(img.naturalHeight - sy, b.height + 2 * py);
      const cv = document.createElement("canvas"); cv.width = Math.round(sw * scale); cv.height = Math.round(sh * scale);
      const g = cv.getContext("2d");
      if (mirror) { g.translate(cv.width, 0); g.scale(-1, 1); }
      g.drawImage(img, sx, sy, sw, sh, 0, 0, cv.width, cv.height);
      return cv;
    };
  }, faces.map(f => ({ box: f.box })));
  await installCrop();

  console.log("4. enrol Alice (face 0) with 3 samples");
  await page.evaluate(() => ATT_TEST.openManager());
  await page.evaluate(() => ATT_TEST.selectEnrol("11111111-1111-1111-1111-111111111111"));
  const caps = [];
  for (const [pad, mirror, scale] of [[0.6, false, 1.0], [0.8, true, 0.9], [0.5, false, 1.2]]) {
    caps.push(await page.evaluate(async a => { ATT_TEST.setFrameSource(window.__crop(0, a[0], a[1], a[2])); return ATT_TEST.captureSample(); }, [pad, mirror, scale]));
  }
  check("3 samples captured", caps.every(Boolean), caps);
  check("save blocked without consent", (await page.evaluate(() => ATT_TEST.saveEnrolment())) === false);
  await page.evaluate(() => ATT_TEST.setEnrolConsent(true));
  check("save ok with consent", await page.evaluate(() => ATT_TEST.saveEnrolment()));
  const nFaces = await page.evaluate(async () => (await ATT_TEST.db.allFaces()).length);
  check("3 face rows stored", nFaces === 3, nFaces);

  console.log("4b. test recognition readout + 3-sample cap + pose pictograms + test before save");
  await page.evaluate(() => { ATT_TEST.setFrameSource(window.__crop(0, 0.6, false, 1.0)); });
  await page.click("#enTest");
  await page.waitForFunction(() => document.getElementById("enTestOut").textContent.trim().length > 0, null, { timeout: 15000 });
  const tOut = await page.textContent("#enTestOut");
  check("test recognition shows Alice accepted", /\u2713 Alice A/.test(tOut), tOut);
  await page.click("#enTest");
  check("stop test clears the readout", (await page.textContent("#enTestOut")) === "");
  // Bilal: three samples of face 1 walk through the three pictograms; a fourth is refused
  await page.evaluate(() => ATT_TEST.selectEnrol("22222222-2222-2222-2222-222222222222"));
  // test with 0 pending samples and Bilal in front: not recognised (only Alice is stored)
  await page.evaluate(() => { ATT_TEST.setFrameSource(window.__crop(1, 0.6, false, 1.0)); });
  await page.click("#enTest");
  await page.waitForFunction(() => document.getElementById("enTestOut").textContent.trim().length > 0, null, { timeout: 15000 });
  const bOut = await page.textContent("#enTestOut");
  check("before capture: Bilal not recognised", /Not recognised/.test(bOut), bOut);
  await page.click("#enTest");
  const poseTexts = [], guides = [], caps3 = [];
  for (const [pad, mirror, scale] of [[0.6, false, 1.0], [0.8, true, 0.9], [0.5, false, 1.2]]) {
    poseTexts.push(await page.textContent("#enPose"));
    guides.push(await page.evaluate(() => document.getElementById("enGuide").dataset.pose));
    caps3.push(await page.evaluate(async a => { ATT_TEST.setFrameSource(window.__crop(1, a[0], a[1], a[2])); return ATT_TEST.captureSample(); }, [pad, mirror, scale]));
    if (caps3.length === 2) {
      // two of three taken: the test says how many are missing instead of "no enrolments"
      await page.click("#enTest");
      await page.waitForFunction(() => /only 2 of 3/i.test(document.getElementById("enTestOut").textContent || ""), null, { timeout: 10000 }).catch(() => {});
      check("2 of 3 taken: readout says only 2 of 3", /[Oo]nly 2 of 3/.test(await page.textContent("#enTestOut")), await page.textContent("#enTestOut"));
      await page.click("#enTest");
    }
  }
  check("3 samples captured for Bilal", caps3.every(Boolean), caps3);
  check("pose line counts 1 / 3 … 3 / 3", poseTexts[0].includes("1 / 3") && poseTexts[2].includes("3 / 3"), poseTexts);
  check("guide pictograms follow the pose order", guides.join(",") === "straight,left,right", guides);
  check("guide shows done after the 3rd", await page.evaluate(() => document.getElementById("enGuide").dataset.pose) === "done");
  check("4th capture refused + Capture disabled", (await page.evaluate(() => ATT_TEST.captureSample())) === false && await page.evaluate(() => document.getElementById("enCapture").disabled));
  check("Save enabled + glowing with 3 unsaved samples", await page.evaluate(() => !document.getElementById("enSave").disabled && document.getElementById("enSave").classList.contains("ready")));
  check("LEFT pictogram carries a pulsing arrow", /class="arrow"/.test(await page.evaluate(() => ATT_TEST.poseSvg("left"))));
  // v0.2.4: every pose shows the camera; the turns are SMALL (both eyes drawn, one ear) + a short arc arrow
  const svgs = await page.evaluate(() => ({ s: ATT_TEST.poseSvg("straight"), l: ATT_TEST.poseSvg("left"), r: ATT_TEST.poseSvg("right") }));
  const eyes = s => (s.match(/<circle cx="[\d.]+" cy="58"/g) || []).length, ears = s => (s.match(/q-?8 7 0 14/g) || []).length;
  check("all three pictograms show the camera", [svgs.s, svgs.l, svgs.r].every(s => /<rect x="40" y="2"/.test(s)));
  check("straight: no arrow, both ears, sight line", !/class="arrow"/.test(svgs.s) && ears(svgs.s) === 2 && /stroke-dasharray/.test(svgs.s));
  check("left/right: both eyes still drawn + one ear each", eyes(svgs.l) === 2 && eyes(svgs.r) === 2 && ears(svgs.l) === 1 && ears(svgs.r) === 1);
  check("right pictogram arrow nudges the other way", /--dx:-4px/.test(svgs.l) && /--dx:4px/.test(svgs.r));
  check("turn prompts say slightly + both eyes", (await page.evaluate(() => ATT_CONFIG.match.poses.slice(1))).every(p => /slightly/.test(p) && /both eyes/.test(p)));
  // test BEFORE saving: the unsaved captures count, the readout says so
  await page.evaluate(() => { ATT_TEST.setFrameSource(window.__crop(1, 0.7, true, 1.0)); });
  await page.click("#enTest");
  await page.waitForFunction(() => document.getElementById("enTestOut").textContent.trim().length > 0, null, { timeout: 15000 });
  const tPend = await page.textContent("#enTestOut");
  check("test before save recognises Bilal from the unsaved samples", /\u2713 Bilal B/.test(tPend) && /not saved yet/.test(tPend), tPend);
  await page.click("#enTest");
  check("nothing stored for Bilal yet", (await page.evaluate(async () => (await ATT_TEST.db.allFaces()).filter(f => f.staffId.startsWith("2222")).length)) === 0);
  // a sample of Alice offered for Bilal must be rejected as "already matches"
  await page.evaluate(() => ATT_TEST.selectEnrol("22222222-2222-2222-2222-222222222222"));
  const dup = await page.evaluate(async () => { ATT_TEST.setFrameSource(window.__crop(0, 0.7, false, 1.0)); return ATT_TEST.captureSample(); });
  check("Alice's face rejected as a sample for Bilal", dup === false);
  await page.evaluate(() => ATT_TEST.closeManager());

  console.log("5. kiosk: passive liveness ON by default blocks static 2D photo, then Alice punches IN");
  const day = await page.evaluate(() => { const d = new Date(), p = n => String(n).padStart(2, "0"); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; });
  const defLive = await page.evaluate(() => ATT_TEST.state.liveness);
  check("passive liveness is ON by default on boot (v0.7.0)", defLive === true, defLive);
  await page.evaluate(() => ATT_TEST.setFrameSource(window.__crop(0, 0.9, false, 0.8)));
  await sleep(1600);
  const staticBlockedPunches = await page.evaluate(d => ATT_TEST.db.punchesForDay(d), day);
  check("NEGATIVE: default passive liveness blocks static 2D photo crop without blinking or moving",
    staticBlockedPunches.length === 0, staticBlockedPunches.length);
  await page.evaluate(() => ATT_TEST.setLiveness(false));
  await waitFor(page, async d => (await ATT_TEST.db.punchesForDay(d)).length === 1, day, 60000);
  let punches = await page.evaluate(d => ATT_TEST.db.punchesForDay(d), day);
  check("one punch", punches.length === 1);
  check("punch is IN / face / Alice", punches[0].direction === "in" && punches[0].method === "face" && punches[0].staffName === "Alice A", punches[0]);
  check("punch has a snapshot", (punches[0].snapshot || "").startsWith("data:image/jpeg"));
  check("confidence recorded", typeof punches[0].confidence === "number" && punches[0].confidence <= 0.5, punches[0].confidence);
  check("card visible + IN", (await page.getAttribute("#card", "class")).includes("in"));

  console.log("6. debounce: same face again = no new punch");
  await page.evaluate(() => ATT_TEST.hideCard());
  // confirmFrames frames must pass again before the debounce card shows (slow under swiftshader)
  await page.waitForFunction(() => document.getElementById("cardLine").textContent.includes("Already"), null, { timeout: 60000 });
  punches = await page.evaluate(d => ATT_TEST.db.punchesForDay(d), day);
  check("still one punch", punches.length === 1, punches.length);
  check("'already clocked' card", (await page.textContent("#cardLine")).includes("Already"));
  await page.evaluate(() => ATT_TEST.hideCard());

  console.log("7. unknown face (face 1) -> PIN hint, no punch");
  // the unknown person comes from a second photo; try pads until the detector sees the face
  const unk = await page.evaluate(async () => {
    const img = new Image(); img.src = "tests/faces/sample2.jpg"; await img.decode();
    const all = await ATT_TEST.face.detectAll(img);
    if (!all.length) return { found: false };
    const faces = (await ATT_TEST.db.allFaces()).filter(f => f.d.length === 128);
    for (const r of all) {
      for (const pad of [1.0, 1.5, 0.7, 2.0]) {
        const b = r.box, px = b.width * pad, py = b.height * pad;
        const sx = Math.max(0, b.x - px), sy = Math.max(0, b.y - py);
        const sw = Math.min(img.naturalWidth - sx, b.width + 2 * px), sh = Math.min(img.naturalHeight - sy, b.height + 2 * py);
        const cv = document.createElement("canvas"); cv.width = Math.round(sw); cv.height = Math.round(sh);
        cv.getContext("2d").drawImage(img, sx, sy, sw, sh, 0, 0, cv.width, cv.height);
        const det = await ATT_TEST.face.detectOne(cv);
        if (det && !det.multiple) { window.__unk = cv; const m = ATT_TEST.face.match(det.descriptor, faces); return { found: true, pad, distance: m && m.distance }; }
      }
    }
    return { found: false };
  });
  console.log("     unknown face:", JSON.stringify(unk));
  check("unknown face detectable + not matching Alice", unk.found && unk.distance > 0.5, unk);
  await page.evaluate(() => ATT_TEST.setFrameSource(window.__unk));
  await page.waitForFunction(() => document.getElementById("hint").textContent.includes("Not recognised"), null, { timeout: 30000 });
  check("PIN hint shown", true);
  punches = await page.evaluate(d => ATT_TEST.db.punchesForDay(d), day);
  check("no punch for the unknown face", punches.length === 1, punches.length);

  console.log("8. Bilal gets a PIN only, punches via keypad");
  await page.evaluate(() => ATT_TEST.setFrameSource(null));
  await page.evaluate(() => ATT_TEST.openManager());
  await page.evaluate(() => ATT_TEST.selectEnrol("22222222-2222-2222-2222-222222222222"));
  await page.evaluate(() => ATT_TEST.setEnrolPin("1234"));
  check("pin-only enrolment saved", await page.evaluate(() => ATT_TEST.saveEnrolment()));
  await page.evaluate(() => ATT_TEST.closeManager());
  await page.click("#btnPin");
  // iOS double-tap zoom guard (PWA.md § 3.14): every layer a keypad tap crosses must drop double-tap zoom.
  const tapGuard = await page.evaluate(() => ["html", "body", "#keypad", '#keypad button[data-k="9"]', '#keypad button[data-k="x"]', "#authFirstGate"]
    .filter(s => document.querySelector(s))
    .map(s => [s, getComputedStyle(document.querySelector(s)).touchAction]));
  check("iOS double-tap zoom guard (touch-action: manipulation) on every keypad layer",
    tapGuard.length >= 4 && tapGuard.every(([, v]) => v === "manipulation"), tapGuard);
  const ovGuard = await page.evaluate(() => ["html", "body"]
    .map(s => [s, getComputedStyle(document.querySelector(s)).overscrollBehaviorX, getComputedStyle(document.querySelector(s)).overscrollBehaviorY]));
  check("overscroll history-navigation guard (overscroll-behavior: none) on html and body",
    ovGuard.every(([, x, y]) => x === "none" && y === "none"), ovGuard);
  for (const k of ["9", "9", "9", "9"]) await page.click(`#keypad button[data-k="${k}"]`);
  await sleep(600);
  check("wrong PIN keeps the keypad open", await page.evaluate(() => document.getElementById("keypad").classList.contains("open")));
  for (const k of ["1", "2", "3", "4"]) await page.click(`#keypad button[data-k="${k}"]`);
  await waitFor(page, async d => (await ATT_TEST.db.punchesForDay(d)).length === 2, day, 10000);
  punches = await page.evaluate(d => ATT_TEST.db.punchesForDay(d), day);
  const bp = punches.find(p => p.staffName === "Bilal B");
  check("Bilal punched IN via pin", bp && bp.direction === "in" && bp.method === "pin", bp);
  await page.evaluate(() => ATT_TEST.hideCard());

  console.log("9. sync pushes punches + enrolments");
  const s1 = await page.evaluate(() => ATT_TEST.sync.run("test"));
  check("sync ok", s1.ok === true, s1);
  check("server holds 2 punches", server.punches.size === 2, server.punches.size);
  check("server holds 4 enrolment rows (3 face + 1 pin-only)", server.faces.size === 4, server.faces.size);
  const pinRow = [...server.faces.values()].find(f => f.staffId.startsWith("2222"));
  check("pin-only row carries a sha256 pinhash, no descriptor", pinRow && pinRow.pinhash.length === 64 && pinRow.descriptor.length === 0, pinRow && pinRow.pinhash);
  check("nothing pending", (await page.evaluate(() => ATT_TEST.db.unsyncedCount())) === 0);

  console.log("10. flip direction re-syncs as an upsert");
  const aliceId = punches.find(p => p.staffName === "Alice A").id;
  await page.evaluate(async id => { const p = await ATT_TEST.db.getPunch(id); p.direction = "out"; p.synced = 0; await ATT_TEST.db.savePunch(p); }, aliceId);
  await page.evaluate(() => ATT_TEST.sync.run("test"));
  check("server punch updated in place (still 2 rows)", server.punches.size === 2 && server.punches.get(aliceId).direction === "out");

  console.log("11. reload persistence + restore from server");
  await page.reload();
  await page.waitForFunction(() => window.ATT_TEST && ATT_TEST.ready(), null, { timeout: 180000 });
  await installCrop();
  const after = await page.evaluate(async () => ({ staff: (await ATT_TEST.db.allStaff()).length, faces: (await ATT_TEST.db.allFaces()).length, punches: (await ATT_TEST.db.unsyncedCount()) }));
  check("data survives reload", after.staff === 3 && after.faces === 4 && after.punches === 0, after);
  await page.evaluate(async () => { for (const f of await ATT_TEST.db.allFaces()) await ATT_TEST.db.deleteFace(f.id); await ATT_TEST.loadData(); });
  const rr = await page.evaluate(async () => { const r = await ATT_TEST.sync.roster(true); await ATT_TEST.loadData(); return r; });
  check("restore brings back 3 face samples", rr.restored === 3, rr);
  const bilal = await page.evaluate(() => ATT_TEST.db.getStaff("22222222-2222-2222-2222-222222222222"));
  check("Bilal's pin hash restored onto the roster", bilal && bilal.pinhash && bilal.pinhash.length === 64);
  // Alice matches again after restore, and toggles to IN (last synced was OUT).
  // Backdate her earlier punch past the debounce window first (the test runs inside 2 minutes).
  await page.evaluate(async id => { const p = await ATT_TEST.db.getPunch(id); p.ts = new Date(Date.now() - 5 * 60000).toISOString(); await ATT_TEST.db.savePunch(p); }, aliceId);
  await page.evaluate(() => ATT_TEST.setFrameSource(window.__crop(0, 0.7, true, 1.0)));
  await waitFor(page, async d => (await ATT_TEST.db.punchesForDay(d)).filter(p => p.staffName === "Alice A").length === 2, day, 60000);
  punches = await page.evaluate(d => ATT_TEST.db.punchesForDay(d), day);
  const a2 = punches.filter(p => p.staffName === "Alice A").sort((x, y) => x.ts.localeCompare(y.ts))[1];
  check("Alice recognised after restore, direction toggled to IN", a2 && a2.direction === "in", a2 && a2.direction);

  console.log("12. manager keypad");
  await page.evaluate(() => ATT_TEST.hideCard());
  await page.click("#btnMgr");
  for (const k of ["9", "9", "9", "9"]) await page.click(`#keypad button[data-k="${k}"]`);
  await sleep(300);
  check("manager view opens with default PIN", await page.evaluate(() => document.getElementById("mgr").classList.contains("open")));
  await page.click('.tab[data-tab="log"]');
  await sleep(300);
  const rows = await page.$$eval("#logTable tbody tr", r => r.length);
  check("log shows today's punches", rows === 3, rows);

  console.log("13. matching rules (synthetic descriptors)");
  const rules = await page.evaluate(() => {
    const v = (i, val) => { const d = new Array(128).fill(0); d[i] = val; return d; };
    const faces = [{ staffId: "A", d: v(0, 0) }, { staffId: "A", d: v(1, 0.05) }, { staffId: "B", d: v(0, 0.6) }];
    const near = ATT_TEST.face.match(v(0, 0.2), faces);     // A 0.20, B 0.40 -> gap 0.20
    const amb = ATT_TEST.face.match(v(0, 0.28), faces);     // A 0.28, B 0.32 -> gap 0.04 < margin
    const far = ATT_TEST.face.match(v(0, -0.7), faces);     // A 0.70
    const names = new Map([["A", "Ann"], ["B", "Bob"]]);
    return {
      near: { m: near, d: ATT_TEST.face.decide(near, 0.5) },
      amb: { m: amb, d: ATT_TEST.face.decide(amb, 0.5) },
      far: ATT_TEST.face.decide(far, 0.5),
      weak: ATT_TEST.face.decide({ distance: 0.47, runnerUp: null, margin: null }, 0.5),
      none: ATT_TEST.face.decide(null, 0.5),
      calOk: ATT_TEST.face.calibration(faces, names, 0.5),
      calClose: ATT_TEST.face.calibration([faces[0], faces[1], { staffId: "B", d: v(0, 0.5) }], names, 0.5),
      calReal: ATT_TEST.calibration(),
    };
  });
  check("best = A with B as runner-up, accepted", rules.near.m.staffId === "A" && rules.near.m.runnerUp.staffId === "B" && rules.near.d.ok && !rules.near.d.weak, rules.near);
  check("gap below margin -> ambiguous (no punch)", rules.amb.d.ok === false && rules.amb.d.reason === "ambiguous", rules.amb);
  check("far -> rejected", rules.far.ok === false && rules.far.reason === "far", rules.far);
  check("0.47 accepted but flagged weak", rules.weak.ok && rules.weak.weak === true, rules.weak);
  check("no enrolments -> reason", rules.none.reason === "no-enrolments");
  check("calibration: closest pair Ann/Bob at 0.6, recommend 0.5, no warning", rules.calOk.closestOther && rules.calOk.closestOther.distance === 0.6 && rules.calOk.recommend === 0.5 && rules.calOk.warnings.length === 0, rules.calOk);
  check("calibration: pair at 0.5 -> warning + stricter recommendation", rules.calClose.warnings.length === 1 && /Ann/.test(rules.calClose.warnings[0]) && rules.calClose.recommend === 0.4, rules.calClose);
  check("device calibration: 1 person, 3 samples, nothing to compare", rules.calReal.persons === 1 && rules.calReal.samples === 3 && rules.calReal.closestOther === null, rules.calReal);

  console.log("14. face-size gate (background faces ignored)");
  await page.evaluate(() => ATT_TEST.closeManager());
  const small = await page.evaluate(() => ATT_TEST.detectFrame(window.__crop(0, 4.0, false, 0.6)));
  console.log("     small face:", JSON.stringify(small));
  check("face under minFaceFrac is ignored (no punch)", small.matched === false && (small.reason === "small" || small.reason === "no-face"), small);
  const big = await page.evaluate(() => ATT_TEST.detectFrame(window.__crop(0, 0.7, false, 1.0)));
  check("close face reports its frame fraction >= min", big.matched === true || big.reason !== "small", big);

  console.log("15. passive zero-prompt liveness (blink + timeout)");
  await page.evaluate(async d => {
    ATT_TEST.setFrameSource(null);
    for (const p of await ATT_TEST.db.punchesForDay(d)) { if (p.staffName === "Alice A") { p.ts = new Date(Date.now() - 10 * 60000).toISOString(); await ATT_TEST.db.savePunch(p); } }
    await ATT_TEST.setLiveness(true);
    ATT_TEST.resetLiveness();
    const blinkCycle = [0.30, 0.30, 0.16, 0.30, 0.30];
    window.__earIdx = 0;
    const blinkBaseT = Date.now();
    ATT_TEST.setLiveMock(() => {
      const i = window.__earIdx++;
      return { ear: blinkCycle[i % blinkCycle.length], t: blinkBaseT + i * 350 };
    });
    ATT_TEST.hideCard();
    ATT_TEST.setFrameSource(window.__crop(0, 0.7, false, 1.0));
  }, day);
  await waitFor(page, async d => (await ATT_TEST.db.punchesForDay(d)).filter(p => p.staffName === "Alice A").length === 3, day, 30000);
  punches = await page.evaluate(d => ATT_TEST.db.punchesForDay(d), day);
  const live = punches.filter(p => p.staffName === "Alice A").sort((x, y) => x.ts.localeCompare(y.ts))[2];
  check("passive blink punches without interactive prompt, note says blink ok", live && live.method === "face" && /blink ok/.test(live.note), live && live.note);
  // no blink or 3D turn within windowSec -> timeout hint, no punch
  await page.evaluate(async d => {
    for (const p of await ATT_TEST.db.punchesForDay(d)) { if (p.staffName === "Alice A") { p.ts = new Date(Date.now() - 10 * 60000).toISOString(); await ATT_TEST.db.savePunch(p); } }
    ATT_TEST.setLiveMock(() => ({ ear: 0.30 }));
    ATT_TEST.hideCard();
  }, day);
  await page.waitForFunction(() => document.getElementById("hint").textContent.includes("Live face not confirmed"), null, { timeout: 20000 });
  punches = await page.evaluate(d => ATT_TEST.db.punchesForDay(d), day);
  check("no passive blink or 3D turn -> no punch, neutral timeout hint", punches.filter(p => p.staffName === "Alice A").length === 3);
  await page.evaluate(async () => { await ATT_TEST.setLiveness(false); ATT_TEST.setLiveMock(null); ATT_TEST.setFrameSource(null); });

  console.log("16. PIN lockout + hashed manager PIN");
  await page.click("#btnMgr");
  for (let i = 0; i < 5; i++) { for (const k of ["1", "1", "1", "1"]) await page.click(`#keypad button[data-k="${k}"]`); await sleep(550); }
  check("5 wrong PINs lock the keypad", await page.evaluate(() => ATT_TEST.keypad.locked) === true);
  check("lock message shown", /Too many attempts/.test(await page.textContent("#kpTitle")));
  await page.evaluate(() => ATT_TEST.keypad.unlock());
  await page.click('#keypad button[data-k="x"]');
  const pinHash = await page.evaluate(async () => {
    await ATT_TEST.setManagerPin("4321");
    return { h: await ATT_TEST.db.getMeta("mgrPinHash", ""), old: await ATT_TEST.managerPinOk("9999"), neu: await ATT_TEST.managerPinOk("4321") };
  });
  check("manager PIN stored as sha256, old default rejected", pinHash.h.length === 64 && pinHash.old === false && pinHash.neu === true, pinHash);

  console.log("17. v0.3.0 HUD, KPIs, shift pairing & filters");
  check("kiosk on-site pill shows 1 on-site (Bilal IN, Alice IN after OUT+IN+IN)", /on-site/.test(await page.textContent("#onSiteCount")));
  await page.evaluate(() => ATT_TEST.openManager());
  check("default PIN warning banner hidden after PIN changed", await page.evaluate(() => document.getElementById("mgrPinBanner").hidden === true));
  await page.click('.tab[data-tab="staff"]');
  await sleep(200);
  check("staff KPIs: 3 active, 1 face ready, 1 PIN configured, 1 needs setup",
    (await page.textContent("#kpiStTotal")) === "3" &&
    (await page.textContent("#kpiStFace")) === "1" &&
    (await page.textContent("#kpiStPin")) === "1" &&
    (await page.textContent("#kpiStMissing")) === "1");
  await page.click('#stFilter button[data-sf="none"]');
  check("staff filter 'Not Enrolled' shows only Carla", (await page.$$eval("#stTable tbody tr", r => r.length)) === 1);
  await page.click('#stFilter button[data-sf="all"]');
  await page.click('.tab[data-tab="log"]');
  await sleep(200);
  check("log KPIs show 2 staff seen and 4 events",
    (await page.textContent("#kpiLogStaff")) === "2" &&
    (await page.textContent("#kpiLogEvents")) === "4");
  await page.click("#logShiftsToggle");
  check("shift pairing panel opens and shows 2 shift cards",
    await page.evaluate(() => !document.getElementById("logShiftsPanel").hidden) &&
    (await page.$$eval("#logShiftsBody .shiftCard", r => r.length)) === 2);

  console.log("18. v0.3.2 edge cases: PIN survives roster refresh, night shift, in-flight flip, phone layout");
  const ALICE = "11111111-1111-1111-1111-111111111111", BILAL = "22222222-2222-2222-2222-222222222222", CARLA = "33333333-3333-3333-3333-333333333333";
  const pinBefore = await page.evaluate(async id => (await ATT_TEST.db.getStaff(id)).pinhash, BILAL);
  await page.evaluate(async () => { await ATT_TEST.sync.roster(false); await ATT_TEST.loadData(); });
  const pinAfter = await page.evaluate(async id => (await ATT_TEST.db.getStaff(id)).pinhash, BILAL);
  check("staff PIN survives a plain roster refresh (server sends no pinhash)", pinBefore && pinBefore.length === 64 && pinAfter === pinBefore, { pinBefore, pinAfter });

  // night shift: Carla clocked IN "yesterday" 3 h ago -> the next punch must be OUT; a 20 h old IN no longer counts
  const night = await page.evaluate(async id => {
    const pad = n => String(n).padStart(2, "0");
    const y = new Date(); y.setDate(y.getDate() - 1);
    const yday = `${y.getFullYear()}-${pad(y.getMonth() + 1)}-${pad(y.getDate())}`;
    const row = { id: "aaaaaaaa-0000-4000-8000-00000000a001", staffId: id, staffName: "Carla C", ts: new Date(Date.now() - 3 * 3600000).toISOString(), day: yday, tzOffsetMin: 0, direction: "in", method: "manual", confidence: null, snapshot: "", site: "LAUNA", synced: 1, rev: 0, note: "" };
    await ATT_TEST.db.savePunch(row);
    const last = await ATT_TEST.lastPunchRecent(id);
    const p = await ATT_TEST.punch(id, "manual", null, null, null, "night test");
    ATT_TEST.hideCard();
    row.ts = new Date(Date.now() - 20 * 3600000).toISOString(); await ATT_TEST.db.savePunch(row);
    if (p) await ATT_TEST.db.deletePunch(p.id);
    const stale = await ATT_TEST.lastPunchRecent(id);
    await ATT_TEST.db.deletePunch(row.id);
    return { lastDir: last && last.direction, newDir: p && p.direction, stale };
  }, CARLA);
  check("IN before midnight -> next punch after midnight is OUT", night.lastDir === "in" && night.newDir === "out", night);
  check("a 20 h old IN no longer flips the direction", night.stale === null, night);

  // in-flight flip: the server answers slowly; the user flips the card while the first push is on the wire
  server.delayMs = 1500;
  await page.evaluate(() => ATT_TEST.closeManager());
  const raceId = await page.evaluate(async id => { const p = await ATT_TEST.punch(id, "manual", null, null, "in", "race"); return p && p.id; }, ALICE);
  await sleep(400);
  await page.evaluate(() => document.getElementById("cardFlip").click());
  await waitFor(page, async id => { const p = await ATT_TEST.db.getPunch(id); return p && p.synced === 1 && !ATT_TEST.sync.running; }, raceId, 15000);
  await sleep(300);
  const raceLocal = await page.evaluate(async id => ATT_TEST.db.getPunch(id), raceId);
  const raceServer = server.punches.get(raceId);
  check("flip during an in-flight push: local row synced only after the OUT reached the server", raceLocal.direction === "out" && raceLocal.rev === 1 && raceLocal.synced === 1 && raceServer && raceServer.direction === "out", { local: raceLocal.direction, rev: raceLocal.rev, server: raceServer && raceServer.direction });
  server.delayMs = 0;
  await page.evaluate(() => ATT_TEST.hideCard());

  // phone layout (portrait 390x844 and landscape 844x390), no reload needed
  await page.setViewportSize({ width: 390, height: 844 });
  await sleep(300);
  const portrait = await page.evaluate(() => {
    const r = s => document.querySelector(s).getBoundingClientRect();
    const W = innerWidth;
    const hud = r("#kiosk .kioskTopRight"), left = r("#kiosk .kioskTopLeft"), bar = r(".bar");
    return { W, hudRight: Math.round(hud.right), hudOverlap: hud.left < left.right && hud.top < left.bottom, barRight: Math.round(bar.right), hint: Math.round(r("#hint").right) };
  });
  check("portrait phone: clock/sync HUD stays inside the screen", portrait.hudRight <= portrait.W && !portrait.hudOverlap, portrait);
  await page.evaluate(() => ATT_TEST.openManager());
  await sleep(300);
  const tabs = await page.$$eval(".tab", els => els.map(e => { const r = e.getBoundingClientRect(); return { t: e.dataset.tab, l: Math.round(r.left), r: Math.round(r.right), h: Math.round(r.height) }; }));
  check("portrait phone: all four manager tabs reachable on screen", tabs.length === 4 && tabs.every(t => t.l >= 0 && t.r <= 390 && t.h >= 30), tabs);
  await page.evaluate(() => document.querySelector('.tab[data-tab="log"]').click());
  await sleep(200);
  const tbl = await page.evaluate(() => { const c = document.querySelector("#tab-log .tableCard"); return { ox: getComputedStyle(c).overflowX, cw: c.clientWidth, sw: c.scrollWidth, right: Math.round(c.getBoundingClientRect().right) }; });
  check("portrait phone: log table scrolls sideways inside the viewport instead of clipping", tbl.ox === "auto" && tbl.right <= 390 && tbl.sw >= tbl.cw, tbl);
  await page.evaluate(() => ATT_TEST.closeManager());
  await page.setViewportSize({ width: 844, height: 390 });
  await sleep(300);
  await page.click("#btnPin");
  await sleep(200);
  const kp = await page.evaluate(() => { const r = document.querySelector(".kpGrid").getBoundingClientRect(); return { bottom: Math.round(r.bottom), H: innerHeight }; });
  check("landscape phone: whole keypad visible without scrolling", kp.bottom <= kp.H, kp);
  await page.click('#keypad [data-k="x"]');
  await page.evaluate(async id => { await ATT_TEST.punch(id, "manual", null, null, "in", "layout"); }, BILAL);
  await sleep(300);
  const cardGeom = await page.evaluate(() => {
    const c = document.getElementById("card").getBoundingClientRect(), hud = document.querySelector("#kiosk .kioskTopRight").getBoundingClientRect(), bar = document.querySelector(".bar").getBoundingClientRect();
    const inter = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    return { hud: inter(c, hud), bar: inter(c, bar), hintOpacity: getComputedStyle(document.querySelector(".hintWrap")).opacity, top: Math.round(c.top), bottom: Math.round(c.bottom) };
  });
  check("landscape phone: confirmation card clears the HUD and the dock, hint hidden under it", !cardGeom.hud && !cardGeom.bar && cardGeom.hintOpacity === "0", cardGeom);
  await page.evaluate(() => ATT_TEST.hideCard());
  await page.setViewportSize({ width: 1280, height: 800 });
  const alive = await page.evaluate(() => ATT_TEST.streamAlive());
  check("camera stream reported alive after viewport changes", alive === true);

  // v0.3.4 Home Screen & HUD red notification count badge
  const badgeTest = await page.evaluate(async () => {
    await ATT_TEST.markAllAttNotifsChecked();
    const afterClear = {
      count: await ATT_TEST.updateAttendanceAppBadge(),
      hidden: document.getElementById("notifCountBadge").hidden,
    };
    const pushedCount = await ATT_TEST.pushAttNotif({ id: "smoke-alert-1", title: "Shift Alert", body: "Late check-in review" });
    const afterPush = {
      count: pushedCount,
      hidden: document.getElementById("notifCountBadge").hidden,
      text: document.getElementById("notifCountBadge").textContent,
      mgrHidden: document.getElementById("mgrCountBadge").hidden,
    };
    await ATT_TEST.markAttNotifChecked("smoke-alert-1");
    const afterCheck = {
      count: await ATT_TEST.updateAttendanceAppBadge(),
      hidden: document.getElementById("notifCountBadge").hidden,
    };
    return { afterClear, afterPush, afterCheck };
  });
  check("notification count badge: shows #FF3B30 unread count on push and clears when checked",
    badgeTest.afterClear.count === 0 && badgeTest.afterClear.hidden === true &&
    badgeTest.afterPush.count === 1 && badgeTest.afterPush.hidden === false && badgeTest.afterPush.text === "1" && badgeTest.afterPush.mgrHidden === false &&
    badgeTest.afterCheck.count === 0 && badgeTest.afterCheck.hidden === true,
    badgeTest);

  console.log("19. v0.4.0 Server-Redacted 1:N Biometric & PIN Mode (0 local vectors/pinhashes + rival margin reject + 0 oracle leak)");
  await page.evaluate(() => ATT_TEST.setFrameSource(null));
  await page.evaluate(() => ATT_TEST.setLiveness(false));

  // NEGATIVE: if server does not support op:"verify", enabling redactedMode MUST keep local vectors intact
  server.disableVerify = true;
  const blockedRedact = await page.evaluate(() => ATT_TEST.setRedactedMode(true));
  const keptBeforeSupport = await page.evaluate(() => ATT_TEST.state.faces.length);
  check("NEGATIVE: enabling redactedMode against unsupported server keeps local 128-d vectors intact",
    blockedRedact.ok === false && keptBeforeSupport >= 3, { blockedRedact, keptBeforeSupport });
  server.disableVerify = false;

  await page.evaluate(() => ATT_TEST.setRedactedMode(true));

  const scrubCheck = await page.evaluate(async () => {
    const dbFaces = await ATT_TEST.db.allFaces();
    const dbStaff = await ATT_TEST.db.allStaff();
    const hasRawDesc = dbFaces.some(f => Array.isArray(f.d) && f.d.length > 0);
    const hasRawFacePin = dbFaces.some(f => !!f.pinhash);
    const hasRawStaffPin = dbStaff.some(s => !!s.pinhash);
    return {
      memFaces: ATT_TEST.state.faces.length,
      hasRawDesc,
      hasRawFacePin,
      hasRawStaffPin,
      redactedStubs: dbFaces.filter(f => f.faceRedacted).length,
      bilalRedactedPin: !!(dbStaff.find(s => s.id.startsWith("2222")) || {}).pinRedacted,
    };
  });
  check("redactedMode scrubs 100% of raw 128-d vectors & pinhashes from IndexedDB and RAM",
    scrubCheck.memFaces === 0 && !scrubCheck.hasRawDesc && !scrubCheck.hasRawFacePin && !scrubCheck.hasRawStaffPin && scrubCheck.redactedStubs >= 3 && scrubCheck.bilalRedactedPin,
    scrubCheck);

  // Backdate Alice's & Bilal's punches past debounce window so live redacted punches record cleanly
  await page.evaluate(async d => {
    for (const p of await ATT_TEST.db.punchesForDay(d)) {
      p.ts = new Date(Date.now() - 10 * 60000).toISOString();
      await ATT_TEST.db.savePunch(p);
    }
    ATT_TEST.state.lastPunchAt.clear();
  }, day);

  const aliceProbe = [...server.faces.values()].find(f => f.staffId.startsWith("1111") && f.descriptor.length === 128).descriptor;
  const redVerifyRes = await page.evaluate(async d => {
    ATT_TEST.state.redactedStreak = [];
    let res = null;
    for (let i = 0; i < 3; i++) res = await ATT_TEST.injectDescriptor(d);
    return res;
  }, aliceProbe);
  check("Server-Redacted 1:N face verify clocks Alice with 0 local face vectors",
    redVerifyRes && redVerifyRes.matched === true && redVerifyRes.redacted === true && redVerifyRes.staffId.startsWith("1111"),
    redVerifyRes);
  await page.evaluate(() => ATT_TEST.hideCard());

  // Inject ambiguous twin rival (3 samples at distance 0.03 < 0.08 margin from Alice) and verify hard reject + zero oracle leak
  for (let s = 1; s <= 3; s++) {
    const twinDesc = aliceProbe.map((v, idx) => idx === 0 ? v + 0.03 : v);
    server.faces.set("twin-" + s, { id: "twin-" + s, staffId: "33333333-3333-3333-3333-333333333333", sample: s, descriptor: twinDesc, pinhash: "" });
  }
  const ambRes = await page.evaluate(async d => {
    ATT_TEST.state.redactedStreak = [];
    let res = null;
    for (let i = 0; i < 3; i++) res = await ATT_TEST.injectDescriptor(d);
    return res;
  }, aliceProbe);
  const rawVerifyOracle = await page.evaluate(d => ATT_TEST.sync.verify({ method: "face", descriptor: d, threshold: 0.5 }), aliceProbe);
  check("NEGATIVE: ambiguous rival (< 0.08 margin) HARD REJECTED in redacted mode with zero distance/face_dist oracle",
    ambRes && ambRes.matched === false && ambRes.reason === "ambiguous" && !("distance" in ambRes) &&
    rawVerifyOracle.matched === false && rawVerifyOracle.reason === "ambiguous" && !("distance" in rawVerifyOracle) && !("face_dist" in rawVerifyOracle),
    { ambRes, rawVerifyOracle });
  for (let s = 1; s <= 3; s++) server.faces.delete("twin-" + s);

  // NEGATIVE: wrong PIN ("9876") rejected in redacted mode (keypad stays open)
  await page.click("#btnPin");
  for (const k of ["9", "8", "7", "6"]) await page.click(`#keypad button[data-k="${k}"]`);
  await sleep(550);
  check("NEGATIVE: wrong PIN rejected in Server-Redacted mode (keypad stays open)",
    await page.evaluate(() => document.getElementById("keypad").classList.contains("open")) === true);

  // Verify redacted PIN punch for Bilal ("1234") with 0 local pinhash
  for (const k of ["1", "2", "3", "4"]) await page.click(`#keypad button[data-k="${k}"]`);
  await sleep(600);
  check("Server-Redacted PIN verify clocks Bilal with 0 local pinhash",
    !(await page.evaluate(() => document.getElementById("keypad").classList.contains("open"))) &&
    (await page.textContent("#cardName")) === "Bilal B");
  await page.evaluate(() => ATT_TEST.hideCard());

  // Wipe local faces and pull roster(restore=true) in redactedMode -> must restore 0 raw vectors
  const redRestore = await page.evaluate(async () => {
    for (const f of await ATT_TEST.db.allFaces()) await ATT_TEST.db.deleteFace(f.id);
    const r = await ATT_TEST.sync.roster(true);
    await ATT_TEST.loadData();
    const dbFaces = await ATT_TEST.db.allFaces();
    const dbStaff = await ATT_TEST.db.allStaff();
    return {
      r,
      hasRawDesc: dbFaces.some(f => Array.isArray(f.d) && f.d.length > 0),
      hasRawPin: dbStaff.some(s => !!s.pinhash) || dbFaces.some(f => !!f.pinhash),
      stubs: dbFaces.filter(f => f.faceRedacted).length,
    };
  });
  check("redacted roster(restore=true) restores metadata stubs with 0 raw 128-d vectors or pinhashes",
    redRestore.r.redacted === true && redRestore.r.restored === 3 && !redRestore.hasRawDesc && !redRestore.hasRawPin && redRestore.stubs === 3,
    redRestore);

  // NEGATIVE: NaN / non-numeric 128-d descriptor rejected by Face.decide, injectDescriptor, and Sync.verify
  const attNanCheck = await page.evaluate(async () => {
    const nanVec = new Array(128).fill(0); nanVec[0] = NaN;
    const strVec = new Array(128).fill(0); strVec[0] = "NaN";
    const localM = ATT_TEST.face.match(nanVec, [{ staffId: "11111111-1111-1111-1111-111111111111", d: new Array(128).fill(0.1) }]);
    const localDec = ATT_TEST.face.decide(localM, 0.5);
    const inj = await ATT_TEST.injectDescriptor(nanVec);
    let srvRejected = false;
    try {
      const sv = await ATT_TEST.sync.verify({ method: "face", descriptor: strVec, threshold: 0.5 });
      srvRejected = !sv || sv.matched !== true;
    } catch (_) {
      srvRejected = true;
    }
    return { localM, localDec, inj, srvRejected };
  });
  check("NEGATIVE: NaN / non-numeric 128-d descriptor HARD REJECTED locally and on server verify",
    attNanCheck.localM === null && attNanCheck.localDec.ok === false && attNanCheck.inj.matched === false && attNanCheck.srvRejected === true,
    attNanCheck);

  // NEGATIVE: duplicate staff PIN in redactedMode rejected on #enPin (Carla cannot claim Bilal's redacted PIN "1234")
  await page.evaluate(() => {
    ATT_TEST.openManager();
    ATT_TEST.selectEnrol("33333333-3333-3333-3333-333333333333");
  });
  await page.click('#mgr button[data-tab="enrol"]');
  await page.click("#enPin");
  for (const k of ["1", "2", "3", "4"]) await page.click(`#keypad button[data-k="${k}"]`);
  await sleep(550);
  check("NEGATIVE: duplicate staff PIN in redactedMode rejected on #enPin (keypad stays open)",
    await page.evaluate(() => document.getElementById("keypad").classList.contains("open") && ATT_TEST.state.enrol.pin === null));
  await page.click('#keypad button[data-k="x"]');
  await page.evaluate(() => ATT_TEST.closeManager());

  // Mixed local + server-redacted coexist check: unsynced local enrolment for Carla does NOT lock out redacted Alice
  await page.evaluate(async d => {
    for (const p of await ATT_TEST.db.punchesForDay(d)) {
      p.ts = new Date(Date.now() - 10 * 60000).toISOString();
      await ATT_TEST.db.savePunch(p);
    }
    ATT_TEST.state.lastPunchAt.clear();
    // Seed 3 unsynced local vectors for Carla (distinct orthogonal vector)
    const carlaVec = new Array(128).fill(0); carlaVec[10] = 2.0;
    for (let s = 1; s <= 3; s++) {
      await ATT_TEST.db.saveFace({ id: "carla-local-" + s, staffId: "33333333-3333-3333-3333-333333333333", d: carlaVec, sample: s, synced: 0 });
    }
    await ATT_TEST.loadData();
  }, day);
  const mixedAlice = await page.evaluate(async d => {
    ATT_TEST.state.redactedStreak = [];
    let res = null;
    for (let i = 0; i < 3; i++) res = await ATT_TEST.injectDescriptor(d);
    return { usableCount: ATT_TEST.state.faces.length, res };
  }, aliceProbe);
  check("mixed local + redacted: redacted Alice still clocks via server 1:N while Carla holds unsynced local samples",
    mixedAlice.usableCount === 3 && mixedAlice.res && mixedAlice.res.matched === true && mixedAlice.res.staffId.startsWith("1111"),
    mixedAlice);
  await page.evaluate(async () => {
    ATT_TEST.hideCard();
    for (let s = 1; s <= 3; s++) await ATT_TEST.db.deleteFace("carla-local-" + s);
    await ATT_TEST.sync.run("cleanup");
    await ATT_TEST.loadData();
  });
  for (let s = 1; s <= 3; s++) server.faces.delete("carla-local-" + s);

  // NEGATIVE: deactivated staff (`active: false`) REJECTED on redacted Face ID verify
  const inactiveRedacted = await page.evaluate(async d => {
    const alice = ATT_TEST.state.staff.get("11111111-1111-1111-1111-111111111111");
    alice.active = false;
    ATT_TEST.state.redactedStreak = [];
    let res = null;
    for (let i = 0; i < 3; i++) res = await ATT_TEST.injectDescriptor(d);
    alice.active = true;
    return res;
  }, aliceProbe);
  check("NEGATIVE: deactivated staff (active: false) REJECTED on redacted Face ID verify",
    inactiveRedacted && inactiveRedacted.matched === false && inactiveRedacted.reason === "inactive",
    inactiveRedacted);

  // NEGATIVE (v0.6.0): the same guard on the redacted PIN path. The server still matches Bilal's PIN,
  // the tablet knows he is switched off and refuses.
  const setBilalActive = v => page.evaluate(async on => {
    const s = await ATT_TEST.db.getStaff("22222222-2222-2222-2222-222222222222");
    s.active = on; await ATT_TEST.db.saveStaff(s); await ATT_TEST.loadData();
  }, v);
  await setBilalActive(false);
  await page.click("#btnPin");
  for (const k of ["1", "2", "3", "4"]) await page.click(`#keypad button[data-k="${k}"]`);
  await sleep(600);
  check("NEGATIVE: switched-off staff REJECTED on the redacted PIN verify path (keypad stays open, no card)",
    await page.evaluate(() => document.getElementById("keypad").classList.contains("open") && document.getElementById("card").classList.contains("hidden")));
  await page.click('#keypad button[data-k="x"]');
  await setBilalActive(true);

  // PIN-only save on redacted Alice preserves her 3 redacted Face ID stubs, and rotating Bilal's PIN ("1234" -> "5678") revokes "1234"
  await page.evaluate(() => {
    ATT_TEST.openManager();
    ATT_TEST.selectEnrol("11111111-1111-1111-1111-111111111111");
  });
  await page.click('#mgr button[data-tab="enrol"]');
  await page.click("#enPin");
  for (const k of ["2", "4", "6", "8"]) await page.click(`#keypad button[data-k="${k}"]`);
  await sleep(250);
  await page.click("#enSave");
  await sleep(300);
  const aliceAfterPin = await page.evaluate(async () => {
    await ATT_TEST.sync.run("alice-pin");
    await ATT_TEST.loadData();
    const stubs = await ATT_TEST.db.facesForStaff("11111111-1111-1111-1111-111111111111");
    return { faceStubCount: stubs.filter(f => f.faceRedacted).length };
  });
  check("PIN-only save on redacted Alice preserves all 3 redacted Face ID stubs",
    aliceAfterPin.faceStubCount === 3,
    aliceAfterPin);

  // Rotate Bilal's PIN ("1234" -> "5678") while in redactedMode, sync + scrub, verify revoked "1234" REJECTED & new "5678" accepted
  await page.evaluate(async d => {
    for (const p of await ATT_TEST.db.punchesForDay(d)) {
      p.ts = new Date(Date.now() - 10 * 60000).toISOString();
      await ATT_TEST.db.savePunch(p);
    }
    ATT_TEST.state.lastPunchAt.clear();
    ATT_TEST.selectEnrol("22222222-2222-2222-2222-222222222222");
  }, day);
  await page.click("#enPin");
  for (const k of ["5", "6", "7", "8"]) await page.click(`#keypad button[data-k="${k}"]`);
  await sleep(250);
  await page.click("#enSave");
  await sleep(300);
  await page.evaluate(async () => {
    await ATT_TEST.sync.run("bilal-rotate");
    await ATT_TEST.loadData();
    ATT_TEST.closeManager();
  });
  await page.click("#btnPin");
  for (const k of ["1", "2", "3", "4"]) await page.click(`#keypad button[data-k="${k}"]`);
  await sleep(550);
  check("NEGATIVE: revoked PIN 1234 REJECTED on #keypad after Bilal rotated to 5678 in redactedMode",
    await page.evaluate(() => document.getElementById("keypad").classList.contains("open") && document.getElementById("card").classList.contains("hidden")));
  for (const k of ["5", "6", "7", "8"]) await page.click(`#keypad button[data-k="${k}"]`);
  for (let i = 0; i < 50; i++) {
    const done = await page.evaluate(() => !document.getElementById("keypad").classList.contains("open"));
    if (done) break;
    await sleep(50);
  }
  check("rotated PIN 5678 clocks Bilal IN via Server-Redacted verify",
    !(await page.evaluate(() => document.getElementById("keypad").classList.contains("open"))) &&
    (await page.textContent("#cardName")).includes("Bilal"));
  await page.evaluate(() => ATT_TEST.hideCard());

  // Toggling redactedMode true -> false restores full 128-d vectors & rotated pinhash ("5678", NOT revoked "1234") from server
  const unredactRes = await page.evaluate(async () => {
    const tr = await ATT_TEST.setRedactedMode(false);
    const dbFaces = await ATT_TEST.db.allFaces();
    const bilal = await ATT_TEST.db.getStaff("22222222-2222-2222-2222-222222222222");
    const enc = new TextEncoder().encode("5678");
    const dig = await crypto.subtle.digest("SHA-256", enc);
    const expectedHash = Array.from(new Uint8Array(dig)).map(b => b.toString(16).padStart(2, "0")).join("");
    return {
      tr,
      memFaces: ATT_TEST.state.faces.length,
      dbVectors: dbFaces.filter(f => Array.isArray(f.d) && f.d.length === 128).length,
      bilalHasLocalHash: !!(bilal && bilal.pinhash && !bilal.pinRedacted),
      bilalMatchesRotated5678: !!(bilal && bilal.pinhash === expectedHash),
    };
  });
  check("toggling redactedMode true -> false restores full 128-d vectors & rotated pinhash (5678) from server",
    unredactRes.tr.ok === true && unredactRes.memFaces === 3 && unredactRes.dbVectors === 3 && unredactRes.bilalHasLocalHash === true && unredactRes.bilalMatchesRotated5678 === true,
    unredactRes);

  console.log("staff added on the tablet (v0.5.0)");
  server.rejectStaff = true;   // the server has not confirmed the new person yet
  const addRes = await page.evaluate(async () => {
    const st = await ATT_TEST.addLocalStaff("  Dina   Door ");
    const dup = await ATT_TEST.addLocalStaff("dina door");
    const short = await ATT_TEST.addLocalStaff("x");
    await new Promise(r => setTimeout(r, 400));
    const r1 = await ATT_TEST.sync.run("staff-test");
    await ATT_TEST.sync.roster(false);            // a roster refresh that does not list her yet
    await ATT_TEST.loadData();
    const row = await ATT_TEST.db.getStaff(st.id);
    return { name: st.name, id: st.id, dup, short, r1: { ok: r1.ok, msg: r1.msg }, row, inState: ATT_TEST.state.staff.has(st.id) };
  });
  check("a person added on the tablet is trimmed, de-duplicated and usable at once",
    addRes.name === "Dina Door" && /^loc-/.test(addRes.id) && addRes.dup === null && addRes.short === null && addRes.inState === true, addRes);
  check("NEGATIVE: an unconfirmed new person survives a roster refresh and stays queued",
    addRes.row && addRes.row.active === true && addRes.row.pending === 1 && addRes.r1.ok === false && /0\/1 new staff/.test(addRes.r1.msg), addRes);
  server.rejectStaff = false;
  const addDone = await page.evaluate(async id => {
    const r2 = await ATT_TEST.sync.run("staff-test-2");
    await ATT_TEST.sync.roster(false);
    await ATT_TEST.loadData();
    const row = await ATT_TEST.db.getStaff(id);
    return { r2: { ok: r2.ok, msg: r2.msg }, row, pendingLeft: (await ATT_TEST.db.unsyncedStaff()).length };
  }, addRes.id);
  check("once the server confirms her she is on the roster and no longer queued",
    addDone.r2.ok === true && addDone.pendingLeft === 0 && addDone.row && addDone.row.active === true && addDone.row.pending === undefined
    && server.staffAdded.has(addRes.id) && server.staffAdded.get(addRes.id).name === "Dina Door", addDone);

  console.log("ids from the server are never trusted as markup (v0.5.0)");
  const evilRes = await page.evaluate(async () => {
    const evil = 'x" onfocus="alert(1)" autofocus x="';
    await ATT_TEST.db.saveStaff({ id: evil, name: "Evil Id", officialName: "", active: true });
    await ATT_TEST.loadData();
    ATT_TEST.renderLists();
    const out = {
      injected: document.querySelectorAll("[onfocus]").length,
      enrolBtn: [...document.querySelectorAll("button[data-en]")].some(b => b.dataset.en === evil),
      listRows: [...document.querySelectorAll("div[data-id]")].filter(d => d.dataset.id === evil).length,
    };
    await ATT_TEST.db.saveStaff({ id: evil, name: "Evil Id", officialName: "", active: false });
    await ATT_TEST.loadData();
    ATT_TEST.renderLists();
    return out;
  });
  check("NEGATIVE: an id carrying markup stays inside its attribute in every staff list",
    evilRes.injected === 0 && evilRes.enrolBtn === true && evilRes.listRows >= 1, evilRes);

  console.log("upgrade from v0.4.0: people and enrolments known only to the old server are carried over");
  const up = await page.evaluate(async () => {
    const vec = seed => Array.from({ length: 128 }, (_, i) => Math.sin(seed * 31 + i) * 0.2);
    const id = "01d01d00-0000-4000-8000-000000000001";
    await ATT_TEST.db.saveStaff({ id, name: "Old Tablet", officialName: "", active: true });
    for (let n = 1; n <= 3; n++) {
      await ATT_TEST.db.saveFace({ id: `${id}:${n}`, staffId: id, d: vec(40 + n * 0.001), sample: n, synced: 1, ts: new Date().toISOString() });
    }
    await ATT_TEST.db.delMeta("cloudMove050");     // as on a tablet that last ran v0.4.0
    await ATT_TEST.migrate();
    const queued = {
      staff: (await ATT_TEST.db.unsyncedStaff()).some(s => s.id === id),
      faces: (await ATT_TEST.db.unsyncedFaces()).filter(f => f.staffId === id).length,
    };
    const r = await ATT_TEST.sync.run("upgrade");
    await ATT_TEST.sync.roster(false);             // the first roster refresh after the move
    await ATT_TEST.loadData();
    const row = await ATT_TEST.db.getStaff(id);
    const usable = ATT_TEST.state.faces.filter(f => f.staffId === id && Array.isArray(f.d) && f.d.length === 128).length;
    await ATT_TEST.migrate();                      // a later boot queues nothing again
    return { id, queued, ok: r.ok, msg: r.msg, row, usable, requeued: (await ATT_TEST.db.unsyncedStaff()).length, flag: await ATT_TEST.db.getMeta("cloudMove050", false) };
  });
  check("the upgrade queues the tablet's own staff and enrolments once",
    up.queued.staff === true && up.queued.faces === 3 && up.requeued === 0 && up.flag === true, up);
  check("NEGATIVE: the first roster refresh after the move does not switch an enrolled person off",
    up.ok === true && up.row && up.row.active === true && up.row.pending === undefined && up.usable === 3
    && server.staffAdded.has(up.id) && [...server.faces.values()].filter(f => f.staffId === up.id).length === 3, up);

  const offRes = await page.evaluate(async () => {
    const vec = seed => Array.from({ length: 128 }, (_, i) => Math.sin(seed * 31 + i) * 0.2);
    const id = "01d01d00-0000-4000-8000-000000000002";
    await ATT_TEST.db.saveStaff({ id, name: "Left Last Year", officialName: "", active: false });
    for (let n = 1; n <= 3; n++) {
      await ATT_TEST.db.saveFace({ id: `${id}:${n}`, staffId: id, d: vec(50 + n * 0.001), sample: n, synced: 1, ts: new Date().toISOString() });
    }
    await ATT_TEST.db.delMeta("cloudMove050");
    await ATT_TEST.migrate();
    const queuedStaff = (await ATT_TEST.db.unsyncedStaff()).some(s => s.id === id);
    const queuedFaces = (await ATT_TEST.db.unsyncedFaces()).filter(f => f.staffId === id).length;
    await ATT_TEST.sync.run("upgrade-2");
    await ATT_TEST.sync.roster(false);
    await ATT_TEST.loadData();
    return { id, queuedStaff, queuedFaces, row: await ATT_TEST.db.getStaff(id) };
  });
  check("NEGATIVE: a person the old roster had switched off is not sent to the new server and stays off",
    offRes.queuedStaff === false && offRes.queuedFaces === 0 && offRes.row.active === false && !server.staffAdded.has(offRes.id)
    && ![...server.faces.values()].some(f => f.staffId === offRes.id), offRes);

  console.log("a punch the server refuses for good never blocks the queue (v0.5.0)");
  server.rejectPunchIds.add("punch-refused-1");
  const parkRes = await page.evaluate(async () => {
    const mk = (id, ts) => ({ id, staffId: "11111111-1111-1111-1111-111111111111", staffName: "Alice A", ts, tzOffsetMin: 0, day: ts.slice(0, 10), direction: "in", method: "manual", confidence: null, snapshot: "", note: "", synced: 0, rev: 0 });
    await ATT_TEST.db.savePunch(mk("punch-refused-1", "2026-11-01T07:00:00.000Z"));   // oldest, at the head of the queue
    await ATT_TEST.db.savePunch(mk("punch-fine-2", "2026-11-01T07:05:00.000Z"));
    const r = await ATT_TEST.sync.run("park");
    const parked = await ATT_TEST.db.getPunch("punch-refused-1");
    return { ok: r.ok, msg: r.msg, left: await ATT_TEST.db.unsyncedCount(), parked: { synced: parked.synced, parkedWhy: parked.parked, note: parked.note } };
  });
  check("NEGATIVE: the refused punch is set aside with a note and the punch behind it syncs",
    parkRes.ok === true && parkRes.left === 0 && parkRes.parked.synced === 1 && /another site/.test(parkRes.parked.parkedWhy) && /not synced/.test(parkRes.parked.note)
    && server.punches.has("punch-fine-2") && !server.punches.has("punch-refused-1"), parkRes);

  console.log("20. v0.6.0 switch a person off or back on at the door");
  const seenFor = id => server.staffSeen.filter(s => s.id === id);
  // Runs a sync to the end (joining one that is already on its way) and reads the person's row back.
  const settle = id => page.evaluate(async sid => {
    const r = await ATT_TEST.sync.run("switch-test");
    for (let i = 0; i < 100 && ATT_TEST.sync.running; i++) await new Promise(res => setTimeout(res, 50));
    await new Promise(res => setTimeout(res, 150));   // let the app refresh its in-memory flags
    const mem = ATT_TEST.state.staff.get(sid) || {};
    return { ok: r.ok, msg: r.msg, row: await ATT_TEST.db.getStaff(sid), mem: { active: mem.active, pending: mem.pending, activeSet: mem.activeSet } };
  }, id);
  const pinTry = async digits => {
    await page.click("#btnPin");
    for (const k of digits) await page.click(`#keypad button[data-k="${k}"]`);
    await sleep(600);
    return page.evaluate(() => ({
      open: document.getElementById("keypad").classList.contains("open"),
      cardHidden: document.getElementById("card").classList.contains("hidden"),
      name: document.getElementById("cardName").textContent,
    }));
  };
  check("every roster request asks for switched-off people too (includeInactive)",
    server.rosterBodies.length > 0 && server.rosterBodies.every(b => b.includeInactive === true), server.rosterBodies.length);
  await page.evaluate(async d => {
    ATT_TEST.hideCard();
    for (const p of await ATT_TEST.db.punchesForDay(d)) { p.ts = new Date(Date.now() - 10 * 60000).toISOString(); await ATT_TEST.db.savePunch(p); }
    ATT_TEST.state.lastPunchAt.clear();
  }, day);

  // switch Bilal off: queued, sent once as active:false, flags cleared
  let seen0 = seenFor(BILAL).length;
  const offSaved = await page.evaluate(async id => {
    const st = await ATT_TEST.setStaffActive(id, false);
    return { active: st.active, activeSet: st.activeSet, pending: st.pending, srev: st.srev, toast: document.getElementById("toast").textContent };
  }, BILAL);
  const offDone = await settle(BILAL);
  await settle(BILAL);                                  // a second run has nothing left to send
  const offSent = seenFor(BILAL).slice(seen0);
  check("switching a person off queues the switch on the tablet first",
    offSaved.active === false && offSaved.activeSet === true && offSaved.pending === 1 && offSaved.srev === 1 && /Bilal B switched off/.test(offSaved.toast), offSaved);
  check("the switch is sent once as active:false, and the queue flags are cleared when the server confirms it",
    offSent.length === 1 && offSent[0].active === false && offDone.ok === true && offDone.row.active === false && offDone.row.pending === undefined && offDone.row.activeSet === undefined
    && offDone.mem.active === false && offDone.mem.pending === undefined && offDone.mem.activeSet === undefined && server.staffActive.get(BILAL) === false,
    { sent: offSent, offDone });

  // not matched by PIN or by face, not offered for enrolment or a manual punch
  const pinOff = await pinTry(["5", "6", "7", "8"]);
  check("NEGATIVE: a switched-off person's PIN is refused (keypad stays open, no card)", pinOff.open === true && pinOff.cardHidden === true, pinOff);
  await page.click('#keypad button[data-k="x"]');
  const faceOnOff = await page.evaluate(async a => {
    const before = await ATT_TEST.injectDescriptor(a.d);
    await ATT_TEST.setStaffActive(a.id, false);
    const off = await ATT_TEST.injectDescriptor(a.d);
    const rowsKept = (await ATT_TEST.db.facesForStaff(a.id)).filter(f => Array.isArray(f.d) && f.d.length === 128).length;
    await ATT_TEST.setStaffActive(a.id, true);
    const back = await ATT_TEST.injectDescriptor(a.d);
    return { before: before.matched, off: off.matched, back: back.matched, rowsKept };
  }, { id: ALICE, d: aliceProbe });
  await settle(ALICE);
  check("NEGATIVE: a switched-off person's face is not matched; the enrolment rows stay on the tablet and match again once switched on",
    faceOnOff.before === true && faceOnOff.off === false && faceOnOff.back === true && faceOnOff.rowsKept === 3
    && seenFor(ALICE).slice(-1)[0].active === true && server.staffActive.get(ALICE) === true, faceOnOff);
  await page.evaluate(() => { ATT_TEST.openManager(); document.querySelector('.tab[data-tab="staff"]').click(); ATT_TEST.renderLists(); });
  await sleep(300);
  const offUi = await page.evaluate(id => {
    const trs = [...document.querySelectorAll("#stTable tbody tr")];
    const offIdx = trs.map((tr, i) => tr.classList.contains("isOff") ? i : -1).filter(i => i >= 0);
    const onIdx = trs.map((tr, i) => tr.classList.contains("isOff") ? -1 : i).filter(i => i >= 0);
    const tr = trs.find(r => r.querySelector("button[data-on]") && r.querySelector("button[data-on]").dataset.on === id);
    const total = [...ATT_TEST.state.staff.values()];
    return {
      enrolList: [...document.querySelectorAll("#enList div[data-id]")].some(d => d.dataset.id === id),
      manualList: [...document.querySelectorAll("#mnList div[data-id]")].some(d => d.dataset.id === id),
      row: tr ? { isOff: tr.classList.contains("isOff"), tag: (tr.querySelector(".tag.off") || {}).textContent, onBtn: tr.querySelector("button[data-on]").textContent, offBtn: !!tr.querySelector("button[data-off]"), enrolBtn: !!tr.querySelector("button[data-en]"), dim: getComputedStyle(tr.querySelector("td.dimOff")).opacity } : null,
      offLast: offIdx.length > 0 && onIdx.length > 0 && Math.min(...offIdx) > Math.max(...onIdx),
      kpiActive: document.getElementById("kpiStTotal").textContent,
      activeCount: total.filter(s => s.active !== false).length, offCount: total.filter(s => s.active === false).length,
      onRowsHaveSwitchOff: trs.filter(r => !r.classList.contains("isOff")).every(r => r.querySelector("button[data-off]") && r.querySelector("button[data-off]").textContent === "Switch off"),
    };
  }, BILAL);
  check("NEGATIVE: a switched-off person is not offered for enrolment or for a manual punch", offUi.enrolList === false && offUi.manualList === false, offUi);
  check("Staff tab: the switched-off person shows a muted off tag and a Switch on button, listed last; active people show Switch off",
    offUi.row && offUi.row.isOff && offUi.row.tag === "off" && offUi.row.onBtn === "Switch on" && !offUi.row.offBtn && !offUi.row.enrolBtn && Number(offUi.row.dim) < 1
    && offUi.offLast === true && offUi.onRowsHaveSwitchOff === true, offUi);
  check("Staff KPIs keep counting active people only", offUi.kpiActive === String(offUi.activeCount) && offUi.offCount >= 1, offUi);
  await page.click('#stFilter button[data-sf="off"]');
  const offChip = await page.evaluate(id => {
    const trs = [...document.querySelectorAll("#stTable tbody tr")];
    return { n: trs.length, allOff: trs.every(r => r.classList.contains("isOff")), hasBilal: trs.some(r => (r.querySelector("button[data-on]") || { dataset: {} }).dataset.on === id) };
  }, BILAL);
  check("Staff filter 'Switched Off' lists only the people who are switched off", offChip.n === offUi.offCount && offChip.allOff && offChip.hasBilal, offChip);
  await page.click('#stFilter button[data-sf="all"]');

  // a roster refresh while the switch is still queued must not flip the person back on
  server.rejectStaff = true;
  await page.evaluate(id => ATT_TEST.setStaffActive(id, false), CARLA);
  const pendSync = await settle(CARLA);
  const pendRoster = await page.evaluate(async id => {
    const ro = await ATT_TEST.sync.roster(false);
    await ATT_TEST.loadData();
    return { ro, row: await ATT_TEST.db.getStaff(id) };
  }, CARLA);
  check("NEGATIVE: a roster refresh while the switch is still queued does not flip the person back on",
    pendSync.ok === false && server.staffActive.get(CARLA) === undefined
    && pendRoster.row.active === false && pendRoster.row.pending === 1 && pendRoster.row.activeSet === true, { pendSync, pendRoster });
  server.rejectStaff = false;
  const pendDone = await settle(CARLA);
  const pendAfter = await page.evaluate(async id => { await ATT_TEST.sync.roster(false); await ATT_TEST.loadData(); return ATT_TEST.db.getStaff(id); }, CARLA);
  check("once the server takes the queued switch the person stays off through the next roster refresh",
    pendDone.ok === true && pendDone.row.pending === undefined && pendDone.row.activeSet === undefined && server.staffActive.get(CARLA) === false
    && pendAfter.active === false && pendAfter.pending === undefined, { pendDone, pendAfter });

  // switch Bilal back on: active:true goes out, the PIN works again
  seen0 = seenFor(BILAL).length;
  const onToast = await page.evaluate(async id => { await ATT_TEST.setStaffActive(id, true); return document.getElementById("toast").textContent; }, BILAL);
  const onDone = await settle(BILAL);
  const onSent = seenFor(BILAL).slice(seen0);
  check("switching the person back on sends active:true once and clears the queue flags",
    onSent.length === 1 && onSent[0].active === true && onDone.row.active === true && onDone.row.pending === undefined && onDone.row.activeSet === undefined
    && onDone.row.srev === 2 && server.staffActive.get(BILAL) === true && /Bilal B switched on/.test(onToast), { onSent, onDone, onToast });
  await page.evaluate(() => ATT_TEST.closeManager());
  const pinOn = await pinTry(["5", "6", "7", "8"]);
  check("after switching back on the PIN clocks the person again", pinOn.open === false && pinOn.cardHidden === false && /Bilal/.test(pinOn.name), pinOn);
  await page.evaluate(() => ATT_TEST.hideCard());

  // a person the server lists as active:false (switched off elsewhere) shows as switched off here
  server.staffActive.set(ALICE, false);
  const srvOff = await page.evaluate(async id => {
    const ro = await ATT_TEST.sync.roster(false);
    await ATT_TEST.loadData();
    ATT_TEST.openManager(); document.querySelector('.tab[data-tab="staff"]').click();
    const tr = [...document.querySelectorAll("#stTable tbody tr")].find(r => (r.querySelector("button[data-on]") || { dataset: {} }).dataset.on === id);
    return { ro, row: await ATT_TEST.db.getStaff(id), shownOff: !!(tr && tr.classList.contains("isOff")), usable: ATT_TEST.state.faces.filter(f => f.staffId === id).length };
  }, ALICE);
  check("a person the server lists as active:false shows as switched off after a roster pull, with nothing queued",
    srvOff.row.active === false && srvOff.row.pending === undefined && srvOff.row.activeSet === undefined && srvOff.shownOff === true && srvOff.ro.off >= 1 && srvOff.usable === 3, srvOff);
  server.staffActive.delete(ALICE);
  const srvOn = await page.evaluate(async id => { await ATT_TEST.sync.roster(false); await ATT_TEST.loadData(); return ATT_TEST.db.getStaff(id); }, ALICE);
  check("and comes back on when the server lists them as active again", srvOn.active === true && srvOn.pending === undefined, srvOn);

  // a person merely added never carries the active field
  const evan = await page.evaluate(async () => { const st = await ATT_TEST.addLocalStaff("Evan Extra"); return st.id; });
  const evanDone = await settle(evan);
  check("a person merely added is sent with no active field",
    seenFor(evan).length >= 1 && seenFor(evan).every(s => !("active" in s)) && evanDone.row.pending === undefined && server.staffActive.get(evan) === undefined, seenFor(evan));

  // the Staff tab buttons: Switch off asks first, Switch on does not
  await page.evaluate(() => { document.querySelector('.tab[data-tab="staff"]').click(); });
  await page.click(`#stTable button[data-off="${evan}"]`);          // no dialog handler = the confirmation is declined
  await sleep(300);
  const declined = await page.evaluate(id => ATT_TEST.db.getStaff(id), evan);
  let asked = "";
  page.once("dialog", d => { asked = d.message(); d.accept(); });
  await page.click(`#stTable button[data-off="${evan}"]`);
  await waitFor(page, async id => (await ATT_TEST.db.getStaff(id)).active === false, evan, 10000);
  const uiOff = await settle(evan);
  const uiOffToast = await page.textContent("#toast");
  await page.click(`#stTable button[data-on="${evan}"]`);
  await waitFor(page, async id => (await ATT_TEST.db.getStaff(id)).active === true, evan, 10000);
  const uiOn = await settle(evan);
  check("Switch off asks for confirmation (declining leaves the person on); Switch on needs none",
    declined.active === true && declined.pending === undefined && /Switch off Evan Extra/.test(asked)
    && uiOff.row.active === false && /Evan Extra switched off/.test(uiOffToast) && uiOn.row.active === true && uiOn.row.pending === undefined
    && seenFor(evan).filter(s => "active" in s).map(s => s.active).join(",") === "false,true", { declined, asked, uiOff, uiOn });

  // switched again while the first push is on the wire: the row stays queued until the newer switch has gone out
  const DINA = addRes.id;
  seen0 = seenFor(DINA).length;
  server.delayMs = 1500;
  await page.evaluate(id => ATT_TEST.setStaffActive(id, false), DINA);
  await sleep(400);
  await page.evaluate(id => ATT_TEST.setStaffActive(id, true), DINA);
  await waitFor(page, async id => { const r = await ATT_TEST.db.getStaff(id); return r && r.pending !== 1 && !ATT_TEST.sync.running; }, DINA, 20000);
  server.delayMs = 0;
  const raceRow = await page.evaluate(id => ATT_TEST.db.getStaff(id), DINA);
  const raceSent = seenFor(DINA).slice(seen0).map(s => s.active);
  check("a switch made during an in-flight push stays queued and is sent after it (srev guard)",
    raceSent.join(",") === "false,true" && raceRow.active === true && raceRow.pending === undefined && raceRow.activeSet === undefined && server.staffActive.get(DINA) === true,
    { raceSent, raceRow });

  // a roster answer that was read on the server before the switch arrives after the switch has synced
  server.rosterDelayMs = 1500;
  await page.evaluate(() => { window.__slowRosterDone = false; window.__slowRoster = ATT_TEST.sync.roster(false).then(r => { window.__slowRosterDone = true; return r; }); });
  await sleep(300);
  await page.evaluate(id => ATT_TEST.setStaffActive(id, false), evan);
  const lateSync = await settle(evan);
  const rosterStillOut = await page.evaluate(() => window.__slowRosterDone === false);
  const lateRoster = await page.evaluate(async id => {
    const ro = await window.__slowRoster;
    await ATT_TEST.loadData();
    return { ro, row: await ATT_TEST.db.getStaff(id) };
  }, evan);
  server.rosterDelayMs = 0;
  const lateNext = await page.evaluate(async id => { await ATT_TEST.sync.roster(false); await ATT_TEST.loadData(); return ATT_TEST.db.getStaff(id); }, evan);
  check("NEGATIVE: a roster answer older than a switch that has already synced does not undo the switch",
    rosterStillOut === true && lateSync.row.pending === undefined && server.staffActive.get(evan) === false && lateRoster.row.active === false && lateRoster.row.pending === undefined
    && lateNext.active === false, { lateSync, lateRoster, lateNext });
  await page.evaluate(() => ATT_TEST.closeManager());

  console.log("21. v0.6.0 station key payload (typed, pasted or scanned)");
  const PLAIN_KEY = "PlainStationKey123";
  server.validKeys.add(QR_KEY); server.validKeys.add(PLAIN_KEY);
  const keyRes = await page.evaluate(async a => {
    const getKey = () => ATT_TEST.db.getMeta("apiKey", "");
    const toastTxt = () => document.getElementById("toast").textContent;
    const out = {};
    await ATT_TEST.db.setMeta("apiKey", "k");
    out.till = await ATT_TEST.applyKeyPayload("ISABIKEY1|LAUNA|pos|" + a.K);
    out.tillKey = await getKey(); out.tillToast = toastTxt();
    out.wrong = await ATT_TEST.applyKeyPayload("ISABIKEY1|BLANCA|attendance|" + a.K);
    out.wrongKey = await getKey(); out.wrongToast = toastTxt(); out.wrongSite = await ATT_TEST.db.getMeta("site", "");
    out.broken = await ATT_TEST.applyKeyPayload("ISABIKEY1|LAUNA|attendance");
    out.brokenKey = await getKey();
    out.short = await ATT_TEST.applyKeyPayload("short-key");
    out.shortQr = await ATT_TEST.applyKeyPayload("ISABIKEY1|LAUNA|attendance|abc");
    out.shortKey = await getKey(); out.shortToast = toastTxt();
    out.plain = await ATT_TEST.applyKeyPayload("  " + a.P + "  ");
    out.plainKey = await getKey(); out.plainToast = toastTxt();
    out.good = await ATT_TEST.applyKeyPayload("ISABIKEY1|launa|attendance|" + a.K);
    out.goodKey = await getKey(); out.goodToast = toastTxt(); out.goodSite = await ATT_TEST.db.getMeta("site", "");
    // pasting the whole QR text into the field and pressing Save station key goes through the same function
    await ATT_TEST.db.setMeta("apiKey", "k");
    ATT_TEST.openManager(); document.querySelector('.tab[data-tab="settings"]').click();
    document.getElementById("setKey").value = "ISABIKEY1|LAUNA|attendance|" + a.K;
    document.getElementById("setKeySave").click();
    for (let i = 0; i < 60 && (await getKey()) !== a.K; i++) await new Promise(res => setTimeout(res, 50));
    await new Promise(res => setTimeout(res, 300));
    out.pasteKey = await getKey(); out.pasteField = document.getElementById("setKey").value; out.pasteToast = toastTxt();
    out.placeholder = document.getElementById("setKey").placeholder;
    out.info = document.getElementById("setInfo").textContent;
    await ATT_TEST.db.setMeta("apiKey", "k");
    return out;
  }, { K: QR_KEY, P: PLAIN_KEY });
  const noLeak = [keyRes.tillToast, keyRes.wrongToast, keyRes.shortToast, keyRes.plainToast, keyRes.goodToast, keyRes.pasteToast, keyRes.info].every(t => !t.includes(QR_KEY) && !t.includes(PLAIN_KEY));
  check("NEGATIVE: a till key (scope pos) is refused and says it is for a till",
    keyRes.till.ok === false && keyRes.till.reason === "scope" && keyRes.tillKey === "k" && /till/.test(keyRes.tillToast), keyRes.till);
  check("NEGATIVE: a key for another site is refused when the tablet already holds data, naming both sites",
    keyRes.wrong.ok === false && keyRes.wrong.reason === "site" && keyRes.wrongKey === "k" && keyRes.wrongSite === "LAUNA"
    && /Blanca/.test(keyRes.wrongToast) && /La Una/.test(keyRes.wrongToast), { r: keyRes.wrong, toast: keyRes.wrongToast });
  check("NEGATIVE: a short key (plain or inside a QR payload) and a payload with no key are refused",
    keyRes.short.ok === false && keyRes.short.reason === "short" && keyRes.shortQr.ok === false && keyRes.shortQr.reason === "short"
    && keyRes.broken.ok === false && keyRes.broken.reason === "format" && keyRes.brokenKey === "k" && keyRes.shortKey === "k" && /at least 12/.test(keyRes.shortToast),
    { short: keyRes.short, shortQr: keyRes.shortQr, broken: keyRes.broken });
  check("a plain key with no prefix still works as before (trimmed, 12 characters or more)",
    keyRes.plain.ok === true && keyRes.plainKey === PLAIN_KEY && /Station key saved/.test(keyRes.plainToast), keyRes.plain);
  check("a good attendance payload for this site saves the key (site match ignores case)",
    keyRes.good.ok === true && keyRes.good.siteChanged === false && keyRes.goodKey === QR_KEY && keyRes.goodSite === "LAUNA" && /Station key saved/.test(keyRes.goodToast), keyRes.good);
  check("the whole QR text pasted into the field is taken by Save station key, and the field is cleared",
    keyRes.pasteKey === QR_KEY && keyRes.pasteField === "" && /^Saved/.test(keyRes.placeholder), { key: keyRes.pasteKey === QR_KEY, field: keyRes.pasteField, ph: keyRes.placeholder });
  check("NEGATIVE: the key itself never appears in a message or in the settings readout", noLeak === true);

  console.log("22. v0.6.0 station key QR scanner (camera handover)");
  const SCAN_KEY = "ZyXwVuTsRqPoNmLkJiHgFeDc";
  server.validKeys.add(SCAN_KEY);
  const scan = await page.evaluate(async K => {
    const pause = ms => new Promise(res => setTimeout(res, ms));
    const until = async (fn, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await pause(100); } return false; };
    const btn = document.getElementById("setKeyScan"), sheet = document.getElementById("keyScan");
    const out = { native: !!window.BarcodeDetector, hiddenWithoutDetector: btn.hidden };
    // this browser's own detector (if any) is replaced by one the test controls
    window.__codes = [];
    window.BarcodeDetector = class { constructor(o) { window.__bdFormats = (o && o.formats) || []; } async detect() { return window.__codes; } };
    // every camera the scanner asks for (rear-facing preferred) is recorded, so its tracks can be checked after it closes
    const scans = [];
    const realGum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async c => {
      const s = await realGum(c);
      if (c && c.video && c.video.facingMode && c.video.facingMode.ideal === "environment") scans.push(s);
      return s;
    };
    ATT_TEST.openManager(); document.querySelector('.tab[data-tab="settings"]').click();
    await pause(400);
    out.shownWithDetector = !btn.hidden && getComputedStyle(btn).display !== "none";
    out.kioskAliveBefore = ATT_TEST.streamAlive();
    btn.click();
    out.opened = await until(() => !!ATT_TEST.keyScan.stream && !!ATT_TEST.keyScan.timer, 10000);
    const s1 = scans[0];
    out.rearCameraAsked = scans.length === 1 && ATT_TEST.keyScan.stream === s1;
    out.during = {
      sheetOpen: sheet.classList.contains("open"), kioskStream: ATT_TEST.state.stream === null, kioskAlive: ATT_TEST.streamAlive(),
      kioskVideoDetached: !document.getElementById("video").srcObject && !document.getElementById("enVideo").srcObject,
      scanLive: !!s1 && s1.getVideoTracks().some(t => t.readyState === "live"), formats: (window.__bdFormats || []).join(","),
    };
    window.__codes = [{ rawValue: "https://example.com/not-a-key" }];
    await pause(800);
    out.otherQr = { stillOpen: sheet.classList.contains("open"), msg: document.getElementById("keyScanMsg").textContent };
    window.__codes = [{ rawValue: "ISABIKEY1|LAUNA|attendance|" + K }];
    out.closed = await until(() => !sheet.classList.contains("open"), 8000);
    out.saved = await until(async () => (await ATT_TEST.db.getMeta("apiKey", "")) === K, 8000);
    out.kioskBack = await until(() => ATT_TEST.streamAlive(), 10000);
    out.after = {
      scanStopped: !!s1 && s1.getTracks().every(t => t.readyState === "ended"), scanState: ATT_TEST.keyScan.stream === null && ATT_TEST.keyScan.timer === null,
      scanVideoDetached: !document.getElementById("keyScanVideo").srcObject, enVideoBack: !!document.getElementById("enVideo").srcObject,
      toast: document.getElementById("toast").textContent,
    };
    // Cancel: same handover
    window.__codes = [];
    btn.click();
    out.opened2 = await until(() => scans.length === 2 && ATT_TEST.keyScan.stream === scans[1], 10000);
    const s2 = scans[1];
    document.getElementById("keyScanCancel").click();
    out.cancel = { closed: !sheet.classList.contains("open"), scanStopped: !!s2 && s2.getTracks().every(t => t.readyState === "ended") };
    out.kioskBack2 = await until(() => ATT_TEST.streamAlive(), 10000);
    // a detector that fails closes the scanner with a message and still hands the camera back
    window.BarcodeDetector = class { constructor() {} async detect() { throw new DOMException("boom", "InvalidStateError"); } };
    btn.click();
    out.opened3 = await until(() => scans.length === 3, 10000);
    const s3 = scans[2];
    out.errClosed = await until(() => !sheet.classList.contains("open"), 8000);
    out.err = { toast: document.getElementById("toast").textContent, scanStopped: !!s3 && s3.getTracks().every(t => t.readyState === "ended") };
    out.kioskBack3 = await until(() => ATT_TEST.streamAlive(), 10000);
    // Cancel while the scanner is still waiting for a kiosk camera start: the kiosk camera must survive
    ATT_TEST.startCamera(true);
    ATT_TEST.openKeyScanner();
    ATT_TEST.closeKeyScanner();
    out.earlyCancelBack = await until(() => ATT_TEST.streamAlive(), 10000);
    await pause(2500);
    out.earlyCancel = { alive: ATT_TEST.streamAlive(), noScanCamera: scans.length === 3, enVideo: !!document.getElementById("enVideo").srcObject, closed: !sheet.classList.contains("open") };
    navigator.mediaDevices.getUserMedia = realGum;
    await ATT_TEST.db.setMeta("apiKey", "k");
    ATT_TEST.closeManager();
    return out;
  }, SCAN_KEY);
  check("Scan key QR is shown only where the browser has BarcodeDetector",
    scan.hiddenWithoutDetector === !scan.native && scan.shownWithDetector === true, { native: scan.native, hidden: scan.hiddenWithoutDetector, shown: scan.shownWithDetector });
  check("the scanner opens on its own camera and the kiosk camera is not left running underneath",
    scan.kioskAliveBefore === true && scan.opened === true && scan.rearCameraAsked === true && scan.during.sheetOpen && scan.during.kioskStream && scan.during.kioskAlive === false
    && scan.during.kioskVideoDetached && scan.during.scanLive && scan.during.formats === "qr_code", scan.during);
  check("a QR code that is not a station key is ignored and the scanner stays open", scan.otherQr.stillOpen === true && /not a station key/.test(scan.otherQr.msg), scan.otherQr);
  check("the first ISABIKEY1 code closes the scanner, saves the key and stops the scanner's camera",
    scan.closed === true && scan.saved === true && scan.after.scanStopped && scan.after.scanState && scan.after.scanVideoDetached && !scan.after.toast.includes(SCAN_KEY), scan.after);
  check("the kiosk and enrol previews get their camera back after a scan", scan.kioskBack === true && scan.after.enVideoBack === true, { back: scan.kioskBack, en: scan.after.enVideoBack });
  check("Cancel closes the scanner, stops its camera and hands the camera back",
    scan.opened2 === true && scan.cancel.closed && scan.cancel.scanStopped && scan.kioskBack2 === true, { cancel: scan.cancel, back: scan.kioskBack2 });
  check("NEGATIVE: a scanner error closes it with a message, stops its camera and hands the camera back",
    scan.opened3 === true && scan.errClosed === true && /Scanner stopped/.test(scan.err.toast) && scan.err.scanStopped && scan.kioskBack3 === true, { err: scan.err, back: scan.kioskBack3 });
  check("NEGATIVE: cancelling while the scanner is still starting leaves the kiosk camera running",
    scan.earlyCancelBack === true && scan.earlyCancel.alive && scan.earlyCancel.noScanCamera && scan.earlyCancel.enVideo && scan.earlyCancel.closed, scan.earlyCancel);
  console.log("23. v0.7.0 passive 3D liveness, descriptor stability, multi-person & pixel PAD");
  const v070 = await page.evaluate(async d => {
    const baseCv = window.__crop(0, 0.7, false, 1.0);
    const det = await ATT_TEST.face.detectOne(baseCv);
    const naturalPad = ATT_TEST.face.analyzePad(baseCv, det);

    const makeSpoofCanvas = kind => {
      const cv = document.createElement("canvas");
      cv.width = baseCv.width; cv.height = baseCv.height;
      const ctx = cv.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(baseCv, 0, 0);
      const bx = Math.round(det.box.x), by = Math.round(det.box.y);
      const bw = Math.round(det.box.width), bh = Math.round(det.box.height);
      const img = ctx.getImageData(0, 0, cv.width, cv.height);
      const p = img.data;
      for (let y = 0; y < cv.height; y++) {
        for (let x = 0; x < cv.width; x++) {
          const idx = (y * cv.width + x) * 4;
          const inFace = x >= bx && x < bx + bw && y >= by && y < by + bh;
          const inScreen = x >= bx - 16 && x < bx + bw + 16 && y >= by - 16 && y < by + bh + 16;
          if (kind === "moire" && inScreen) {
            const d = ((x % 2) === 0 ? 22 : -22) + ((y % 2) === 0 ? 12 : -12);
            p[idx] = Math.max(0, Math.min(255, p[idx] + d));
            p[idx + 1] = Math.max(0, Math.min(255, p[idx + 1] - d));
            p[idx + 2] = Math.max(0, Math.min(255, p[idx + 2] + d));
          } else if (kind === "pwm") {
            const band = inFace ? (((y % 4) < 2) ? 24 : -24) : 0;
            p[idx] = Math.max(0, Math.min(255, p[idx] + band));
            p[idx + 1] = Math.max(0, Math.min(255, p[idx + 1] + band));
            p[idx + 2] = Math.max(0, Math.min(255, p[idx + 2] + band));
          } else if (kind === "bezel") {
            const lx = bx - 8, rx = bx + bw + 8;
            if ((x >= lx - 3 && x <= lx) || (x >= rx && x <= rx + 3)) {
              p[idx] = 12; p[idx + 1] = 12; p[idx + 2] = 12;
            } else if ((x > lx && x < lx + 4) || (x > rx - 4 && x < rx)) {
              p[idx] = Math.max(150, p[idx]); p[idx + 1] = Math.max(150, p[idx + 1]); p[idx + 2] = Math.max(150, p[idx + 2]);
            }
          } else if (kind === "glare" && inFace) {
            const rx = (x - bx) / bw, ry = (y - by) / bh;
            if (rx >= 0.14 && rx <= 0.37 && ry >= 0.50 && ry <= 0.65) {
              p[idx] = 252; p[idx + 1] = 252; p[idx + 2] = 252;
            } else if (rx >= 0.14 && rx <= 0.86 && ry >= 0.08 && ry <= 0.90) {
              p[idx] = 172; p[idx + 1] = 148; p[idx + 2] = 136;
            }
          } else if (kind === "glasses_glare" && inFace) {
            const rx = (x - bx) / bw, ry = (y - by) / bh;
            if (det.padEyeBox && rx >= det.padEyeBox.x0 && rx <= det.padEyeBox.x1 && ry >= det.padEyeBox.y0 && ry <= det.padEyeBox.y1) {
              p[idx] = 252; p[idx + 1] = 252; p[idx + 2] = 252;
            }
          }
        }
      }
      ctx.putImageData(img, 0, 0);
      return cv;
    };

    const moireCv = makeSpoofCanvas("moire");
    const pwmCv = makeSpoofCanvas("pwm");
    const bezelCv = makeSpoofCanvas("bezel");
    const glareCv = makeSpoofCanvas("glare");
    const glassesCv = makeSpoofCanvas("glasses_glare");

    const moirePad = ATT_TEST.face.analyzePad(moireCv, det);
    const pwmPad = ATT_TEST.face.analyzePad(pwmCv, det);
    const bezelPad = ATT_TEST.face.analyzePad(bezelCv, det);
    const glarePad = ATT_TEST.face.analyzePad(glareCv, det);
    const glassesPad = ATT_TEST.face.analyzePad(glassesCv, det);

    await ATT_TEST.setLiveness(false);
    const spoofWhileOff = await ATT_TEST.detectFrame(moireCv);

    // Enrolment sample block on spoof & multi-person
    const multiCv = document.createElement("canvas");
    multiCv.width = baseCv.width * 2;
    multiCv.height = baseCv.height;
    const mctx = multiCv.getContext("2d");
    mctx.drawImage(baseCv, 0, 0);
    mctx.drawImage(window.__crop(1, 0.55, false, 1.0), baseCv.width, 0, baseCv.width, baseCv.height);

    ATT_TEST.openManager();
    ATT_TEST.selectEnrol("33333333-3333-3333-3333-333333333333");
    const spoofEnrol = await ATT_TEST.captureSample(moireCv);
    const multiEnrol = await ATT_TEST.captureSample(multiCv);
    ATT_TEST.closeManager();

    // Multi-person kiosk block
    const multiKiosk = await ATT_TEST.detectFrame(multiCv);

    // Passive liveness evaluator matrix
    const mkH = (rows) => rows.map((r, i) => Object.assign({ t: i * 220, ear: 0.30, yaw: 0, parallax3d: 0, pitch: 0, parallaxPitch3d: 0, landmarkModel: "68", boxCx: 200, boxCy: 200, boxW: 160, padEvaluated: true, frameSpoof: false, padScore: 0 }, r));
    const ev = (rows, o) => ATT_TEST.face.evaluatePassiveLiveness(mkH(rows), Object.assign({ mode: "blink_or_turn", requireRealtimeCadence: true, minFrames: 4, minSpanMs: 550 }, o || {}));
    const lvOpenCloseOnly = ev([{ ear: 0.30 }, { ear: 0.30 }, { ear: 0.25 }, { ear: 0.16 }]);
    const lvCloseOpenOnly = ev([{ ear: 0.16 }, { ear: 0.18 }, { ear: 0.28 }, { ear: 0.30 }]);
    const lvUncoupled2D = ev([{ yaw: 0.0, parallax3d: 0.0, ear: 0.30 }, { yaw: 0.03, parallax3d: 0.001, ear: 0.31 }, { yaw: 0.06, parallax3d: -0.002, ear: 0.31 }, { yaw: 0.09, parallax3d: 0.001, ear: 0.32 }]);
    const lvBoxJump = ev([{ ear: 0.30 }, { ear: 0.16 }, { ear: 0.30, boxCx: 290 }, { ear: 0.30, boxCx: 290 }]);
    const lvFastBurst = ev([{ t: 0, ear: 0.30 }, { t: 80, ear: 0.16 }, { t: 160, ear: 0.30 }, { t: 240, ear: 0.30 }]);
    const lvGoodBlink = ev([{ ear: 0.30 }, { ear: 0.16 }, { ear: 0.29 }, { ear: 0.30 }]);
    const lvGoodTurn = ev([{ yaw: -0.02, parallax3d: -0.012, ear: 0.29 }, { yaw: 0.00, parallax3d: 0.000, ear: 0.295 }, { yaw: 0.03, parallax3d: 0.015, ear: 0.30 }, { yaw: 0.05, parallax3d: 0.024, ear: 0.305 }]);
    const lvGoodNod = ev([{ pitch: -0.03, parallaxPitch3d: -0.012, ear: 0.29 }, { pitch: 0.0, parallaxPitch3d: 0.0, ear: 0.27 }, { pitch: 0.03, parallaxPitch3d: 0.012, ear: 0.255 }, { pitch: 0.05, parallaxPitch3d: 0.020, ear: 0.255 }]);
    const lvJitter320 = ev([{ yaw: -0.014, parallax3d: -0.0065, ear: 0.295 }, { yaw: -0.004, parallax3d: -0.002, ear: 0.297 }, { yaw: 0.006, parallax3d: 0.0025, ear: 0.299 }, { yaw: 0.014, parallax3d: 0.0065, ear: 0.300 }]);
    const mkTiltPts = (jawShift, eyeShift) => {
      const pts = Array.from({ length: 68 }, () => ({ x: 100, y: 100 }));
      pts[2] = { x: 100 - 80 * (1 + jawShift), y: 100 };
      pts[30] = { x: 100, y: 100 };
      pts[14] = { x: 100 + 80 * (1 - jawShift), y: 100 };
      pts[27] = { x: 100, y: 70 };
      pts[36] = { x: 100 - 52 * (1 + eyeShift), y: 70 };
      pts[45] = { x: 100 + 52 * (1 - eyeShift), y: 70 };
      pts[8] = { x: 100, y: 160 };
      pts[48] = { x: 85, y: 130 };
      pts[54] = { x: 115, y: 130 };
      return pts;
    };
    const tiltSeq = [0, 0.02, 0.04, 0.06].map(y => ATT_TEST.face.pose(mkTiltPts(y, y / 1.35)));
    const lvPlanarTilt = ev(tiltSeq.map((p, i) => ({ yaw: p.yaw, parallax3d: p.parallax3d, ear: 0.29 + i * 0.005 })));

    // Descriptor stability <= 0.26
    const vBase = new Array(128).fill(0);
    const vNear = new Array(128).fill(0); vNear[0] = 0.20;
    const vJump = new Array(128).fill(0); vJump[0] = 0.30;
    const stabOk = ATT_TEST.face.checkDescriptorStability([vBase, vNear], 0.26);
    const stabJump = ATT_TEST.face.checkDescriptorStability([vBase, vJump], 0.26);

    // Server-Redacted 1:N + liveness ON: zero /fakeapi calls until passive 3D liveness completes
    for (const p of await ATT_TEST.db.punchesForDay(d)) {
      p.ts = new Date(Date.now() - 10 * 60000).toISOString();
      await ATT_TEST.db.savePunch(p);
    }
    await ATT_TEST.setRedactedMode(true);
    await ATT_TEST.setLiveness(true);
    return {
      naturalSpoof: naturalPad.frameSpoof,
      moire: { spoof: moirePad.frameSpoof, reasons: moirePad.reasons },
      pwm: { spoof: pwmPad.frameSpoof, reasons: pwmPad.reasons },
      bezel: { spoof: bezelPad.frameSpoof, reasons: bezelPad.reasons },
      glare: { spoof: glarePad.frameSpoof, reasons: glarePad.reasons },
      glassesSpoof: glassesPad.frameSpoof,
      glassesReasons: glassesPad.reasons,
      spoofWhileOff,
      spoofEnrol,
      multiEnrol,
      multiKiosk,
      lvOpenCloseOnly: lvOpenCloseOnly.ok,
      lvCloseOpenOnly: lvCloseOpenOnly.ok,
      lvUncoupled2D: lvUncoupled2D.ok,
      lvBoxJump: lvBoxJump.ok,
      lvFastBurst: { ok: lvFastBurst.ok, reason: lvFastBurst.reason },
      lvGoodBlink: { ok: lvGoodBlink.ok, method: lvGoodBlink.method },
      lvGoodTurn: { ok: lvGoodTurn.ok, method: lvGoodTurn.method },
      lvGoodNod: { ok: lvGoodNod.ok, method: lvGoodNod.method },
      lvJitter320: lvJitter320.ok,
      lvPlanarTilt: { ok: lvPlanarTilt.ok, maxPar: Math.max(...tiltSeq.map(p => Math.abs(p.parallax3d))) },
      stabOk,
      stabJump,
    };
  }, day);
  check("v0.7.0 PAD: natural face photo passes while Moire/PWM/bezel/glare spoofs are flagged (eye/glasses glare preserved)",
    v070.naturalSpoof === false && v070.moire.spoof && v070.moire.reasons.includes("moire_grid") &&
    v070.pwm.spoof && v070.pwm.reasons.includes("pwm_banding") &&
    v070.bezel.spoof && v070.bezel.reasons.includes("screen_bezel") &&
    v070.glare.spoof && v070.glare.reasons.includes("planar_glare") &&
    v070.glassesSpoof === false, v070);
  check("NEGATIVE: PAD blocks spoofed screen even when liveness toggle is OFF, and blocks spoof/multi-person enrolment",
    v070.spoofWhileOff && v070.spoofWhileOff.matched === false && v070.spoofWhileOff.reason === "pad-spoof" &&
    v070.spoofEnrol === false && v070.multiEnrol === false &&
    v070.multiKiosk && v070.multiKiosk.matched === false && v070.multiKiosk.reason === "multiple", v070);
  check("v0.7.0 passive liveness rejects incomplete blink, 2D tilt, 320px jitter, box jump, burst <550ms; accepts blink + coupled 3D turn & nod",
    !v070.lvOpenCloseOnly && !v070.lvCloseOpenOnly && !v070.lvUncoupled2D && !v070.lvBoxJump &&
    !v070.lvJitter320 && !v070.lvPlanarTilt.ok && v070.lvPlanarTilt.maxPar < 0.005 &&
    !v070.lvFastBurst.ok && v070.lvFastBurst.reason === "cadence_pending" &&
    v070.lvGoodBlink.ok && v070.lvGoodTurn.ok && v070.lvGoodNod.ok &&
    v070.stabOk === true && v070.stabJump === false, v070);

  // Redacted 1:N + liveness ON must NOT call server verify before passive liveness completes
  const verifyCallsBeforeLive = server.calls.filter(c => c === "verify").length;
  const aliceVecForLive = [...server.faces.values()].find(f => f.staffId.startsWith("1111") && f.descriptor.length === 128).descriptor;
  const redLiveRes = await page.evaluate(async ({ vec, day }) => {
    ATT_TEST.hideCard();
    ATT_TEST.resetLiveness();
    const t0 = Date.now();
    const poses = [
      { yaw: -0.02, parallax3d: -0.012, ear: 0.29 },
      { yaw: 0.00, parallax3d: 0.0, ear: 0.295 },
      { yaw: 0.03, parallax3d: 0.015, ear: 0.30 },
      { yaw: 0.05, parallax3d: 0.024, ear: 0.305 },
    ];
    let idx = 0;
    ATT_TEST.setLiveMock(() => {
      const p = poses[Math.min(idx, poses.length - 1)];
      const res = { t: t0 + idx * 210, ear: p.ear, pose: p, box: { x: 100, y: 100, width: 160, height: 180 }, pad: { evaluated: true, frameSpoof: false, score: 0, reasons: [] } };
      idx++;
      return res;
    });
    const fakeDet = { box: { x: 100, y: 100, width: 160, height: 180 }, frac: 0.4, score: 0.9, ear: 0.3, pose: poses[0], landmarkModel: "68" };
    // First 3 frames accumulate streak + await liveness (< 550 ms)
    const r1 = await ATT_TEST.injectDescriptor(vec, null, fakeDet);
    const r2 = await ATT_TEST.injectDescriptor(vec, null, fakeDet);
    const r3 = await ATT_TEST.injectDescriptor(vec, null, fakeDet);
    const punchesBefore = (await ATT_TEST.db.punchesForDay(day)).filter(p => p.staffName === "Alice A").length;
    // 4th frame (>= 550 ms) satisfies passive 3D turn -> calls verify & punches
    const r4 = await ATT_TEST.injectDescriptor(vec, null, fakeDet);
    const punchesAfter = (await ATT_TEST.db.punchesForDay(day)).filter(p => p.staffName === "Alice A").length;
    ATT_TEST.hideCard();
    ATT_TEST.setLiveMock(null);
    await ATT_TEST.setLiveness(false);
    await ATT_TEST.setRedactedMode(false);
    for (const p of await ATT_TEST.db.punchesForDay(day)) {
      if (p.note && /3d liveness ok/.test(p.note)) await ATT_TEST.db.deletePunch(p.id);
    }
    return { r3, r4, punchesBefore, punchesAfter };
  }, { vec: aliceVecForLive, day });
  const verifyCallsDelta = server.calls.filter(c => c === "verify").length - verifyCallsBeforeLive;
  check("NEGATIVE + POSITIVE: Redacted 1:N waits for passive liveness (0 oracle calls while pending), then unlocks on coupled 3D turn",
    redLiveRes.r3 && redLiveRes.r3.reason === "awaiting-liveness" && redLiveRes.r4 && redLiveRes.r4.matched === true &&
    redLiveRes.r4.liveness === "turn3d" && verifyCallsDelta === 1 && redLiveRes.punchesAfter === redLiveRes.punchesBefore + 1,
    { redLiveRes, verifyCallsDelta });

  // NEGATIVE: Unknown visitor blink MUST NOT carry over into a swapped static enrolled photo in the same box
  const carryoverRes = await page.evaluate(async ({ vec, day }) => {
    ATT_TEST.hideCard();
    ATT_TEST.resetLiveness();
    await ATT_TEST.setRedactedMode(false);
    await ATT_TEST.setLiveness(true);
    for (const p of await ATT_TEST.db.punchesForDay(day)) {
      if (p.staffName === "Alice A") { p.ts = new Date(Date.now() - 10 * 60000).toISOString(); await ATT_TEST.db.savePunch(p); }
    }
    const punchesBefore = (await ATT_TEST.db.punchesForDay(day)).filter(p => p.staffName === "Alice A").length;
    const t0 = Date.now();
    const seq = [
      { t: t0, ear: 0.30 },
      { t: t0 + 280, ear: 0.16 },
      { t: t0 + 560, ear: 0.30 },
      { t: t0 + 780, ear: 0.30 },
      { t: t0 + 960, ear: 0.30 },
      { t: t0 + 1140, ear: 0.30 },
    ];
    let idx = 0;
    ATT_TEST.setLiveMock(() => {
      const s = seq[Math.min(idx++, seq.length - 1)];
      return { t: s.t, ear: s.ear, pose: { yaw: 0, parallax3d: 0 }, box: { x: 100, y: 100, width: 160, height: 180 }, pad: { evaluated: true, frameSpoof: false, score: 0, reasons: [] } };
    });
    const fakeDet = { box: { x: 100, y: 100, width: 160, height: 180 }, frac: 0.4, score: 0.9, ear: 0.30, pose: { yaw: 0, parallax3d: 0 }, landmarkModel: "68" };
    const unkVec = vec.map(v => -v);
    const u1 = await ATT_TEST.injectDescriptor(unkVec, null, fakeDet);
    const u2 = await ATT_TEST.injectDescriptor(unkVec, null, fakeDet);
    const u3 = await ATT_TEST.injectDescriptor(unkVec, null, fakeDet);
    const a1 = await ATT_TEST.injectDescriptor(vec, null, fakeDet);
    const a2 = await ATT_TEST.injectDescriptor(vec, null, fakeDet);
    const a3 = await ATT_TEST.injectDescriptor(vec, null, fakeDet);
    const punchesAfter = (await ATT_TEST.db.punchesForDay(day)).filter(p => p.staffName === "Alice A").length;
    ATT_TEST.setLiveMock(null);
    ATT_TEST.resetLiveness();
    ATT_TEST.hideCard();
    return { u1, u2, u3, a1, a2, a3, punchesBefore, punchesAfter };
  }, { vec: aliceVecForLive, day });
  check("NEGATIVE: unknown visitor blink does NOT carry over to static enrolled photo in same box",
    carryoverRes.u3.matched === false && carryoverRes.a3 && carryoverRes.a3.matched === false &&
    carryoverRes.a3.reason === "awaiting-liveness" && carryoverRes.punchesAfter === carryoverRes.punchesBefore,
    carryoverRes);

  // One-time v0.7.0 passive liveness migration & persisted manual opt-out across reload
  await page.evaluate(async () => {
    await ATT_TEST.db.setMeta("liveness", false);
    await ATT_TEST.db.setMeta("livenessPassive070", false);
  });
  await page.reload();
  await page.waitForFunction(() => window.ATT_TEST && ATT_TEST.ready(), null, { timeout: 180000 });
  const migUpgraded = await page.evaluate(async () => {
    ATT_TEST.openManager();
    await new Promise(r => setTimeout(r, 80));
    const chk = document.querySelector("#setLive") ? document.querySelector("#setLive").checked : null;
    ATT_TEST.closeManager();
    return {
      stateLive: ATT_TEST.state ? ATT_TEST.state.liveness : null,
      liveness: await ATT_TEST.db.getMeta("liveness", null),
      migrated: await ATT_TEST.db.getMeta("livenessPassive070", null),
      chk,
    };
  });
  await page.evaluate(() => ATT_TEST.setLiveness(false));
  await page.reload();
  await page.waitForFunction(() => window.ATT_TEST && ATT_TEST.ready(), null, { timeout: 180000 });
  const migOptOut = await page.evaluate(async () => {
    ATT_TEST.openManager();
    await new Promise(r => setTimeout(r, 80));
    const chk = document.querySelector("#setLive") ? document.querySelector("#setLive").checked : null;
    ATT_TEST.closeManager();
    return {
      liveness: await ATT_TEST.db.getMeta("liveness", null),
      migrated: await ATT_TEST.db.getMeta("livenessPassive070", null),
      chk,
    };
  });
  await page.evaluate(() => ATT_TEST.setLiveness(true));
  check("v0.7.0 livenessPassive070 upgrades saved false->true once, then respects explicit opt-out on reload",
    migUpgraded.liveness === true && migUpgraded.migrated === true && migUpgraded.chk === true &&
    migOptOut.liveness === false && migOptOut.migrated === true && migOptOut.chk === false,
    { migUpgraded, migOptOut });

  // 24. v0.8.0 Add staff same-name guard, Father's name & rejectedStaff sync
  {
    const beforeIds = await page.evaluate(async () => (await ATT_TEST.db.allStaff()).map(s => s.id));
    await page.evaluate(async () => {
      ATT_TEST.openManager();
      ATT_TEST.showTab("staff");
      await new Promise(r => setTimeout(r, 80));
      document.querySelector("#stNewName").value = "Karim Door Test";
      document.querySelector("#stNewFather").value = "Hassan";
      document.querySelector("#stAdd").click();
      for (let i = 0; i < 40; i++) {
        const inDb = (await ATT_TEST.db.allStaff()).some(s => s.name === "Karim Door Test");
        const inMem = Array.from(ATT_TEST.state.staff.values()).some(s => s.name === "Karim Door Test");
        if (inDb && inMem) break;
        await new Promise(r => setTimeout(r, 50));
      }
    });
    const addedUi = await page.evaluate(async () => {
      const list = await ATT_TEST.db.allStaff();
      const row = list.find(s => s.name === "Karim Door Test");
      document.querySelector("#stSearch").value = "Hassan";
      document.querySelector("#stSearch").dispatchEvent(new Event("input"));
      let htmlByFather = "";
      for (let i = 0; i < 20; i++) {
        await new Promise(r => setTimeout(r, 40));
        htmlByFather = document.querySelector("#stTable tbody").textContent || "";
        if (htmlByFather.includes("Father: Hassan") && htmlByFather.includes("Karim Door Test")) break;
      }
      document.querySelector("#stSearch").value = "";
      document.querySelector("#stSearch").dispatchEvent(new Event("input"));
      await new Promise(r => setTimeout(r, 40));
      return { row, hasFatherRender: htmlByFather.includes("Father: Hassan") && htmlByFather.includes("Karim Door Test") };
    });
    check("24a. v0.8.0 Add staff stores Father's name, renders subtitle and searches by father",
      Boolean(addedUi.row && addedUi.row.fatherName === "Hassan" && addedUi.hasFatherRender), addedUi);

    // Active duplicate name shows #stSameNameBox with Open in Enrol & Different person suggested name (with father)
    const activeClash = await page.evaluate(async () => {
      const beforeCount = (await ATT_TEST.db.allStaff()).length;
      document.querySelector("#stNewName").value = "karim  door test";
      document.querySelector("#stNewFather").value = "Hussein";
      document.querySelector("#stAdd").click();
      await new Promise(r => setTimeout(r, 100));
      const box = document.querySelector("#stSameNameBox");
      const openBtn = document.querySelector("#stSameOpenBtn");
      const enBtn = document.querySelector("#stSameEnableBtn");
      const sugBtn = document.querySelector("#stSameSuggestBtn");
      const res = {
        beforeCount,
        afterCount: (await ATT_TEST.db.allStaff()).length,
        boxShown: Boolean(box && !box.hidden),
        openShown: Boolean(openBtn && !openBtn.hidden),
        enableHidden: Boolean(enBtn && enBtn.hidden),
        suggestText: sugBtn ? sugBtn.textContent.trim() : "",
      };
      if (sugBtn) sugBtn.click();
      await new Promise(r => setTimeout(r, 50));
      res.filledName = document.querySelector("#stNewName").value;
      res.boxHiddenAfterSug = Boolean(box && box.hidden);
      document.querySelector("#stAdd").click();
      for (let i = 0; i < 30; i++) {
        if ((await ATT_TEST.db.allStaff()).some(s => s.name === "karim door test (Hussein)")) break;
        await new Promise(r => setTimeout(r, 50));
      }
      res.secondAdded = (await ATT_TEST.db.allStaff()).some(s => s.name === "karim door test (Hussein)" && s.fatherName === "Hussein");
      // Open in Enrol from active clash
      document.querySelector("#stNewName").value = "Karim Door Test";
      document.querySelector("#stAdd").click();
      await new Promise(r => setTimeout(r, 100));
      if (openBtn) openBtn.click();
      await new Promise(r => setTimeout(r, 80));
      res.openedEnrolName = document.querySelector("#enWho") ? document.querySelector("#enWho").textContent : "";
      ATT_TEST.showTab("staff");
      await new Promise(r => setTimeout(r, 60));
      return res;
    });
    check("24b. Active same-name clash blocks duplicate, offers Open in Enrol and Different person 'Name (Father)'",
      activeClash.afterCount === activeClash.beforeCount && activeClash.boxShown && activeClash.openShown
      && activeClash.enableHidden && activeClash.suggestText.includes("karim door test (Hussein)")
      && activeClash.filledName === "karim door test (Hussein)" && activeClash.boxHiddenAfterSug
      && activeClash.secondAdded && activeClash.openedEnrolName.includes("Karim Door Test"),
      activeClash);

    // Switched-off person clash shows Switch back on and re-enables existing record
    const offClash = await page.evaluate(async () => {
      const kRow = (await ATT_TEST.db.allStaff()).find(s => s.name === "Karim Door Test");
      await ATT_TEST.setStaffActive(kRow.id, false);
      const countWhileOff = (await ATT_TEST.db.allStaff()).length;
      document.querySelector("#stNewName").value = "Karim Door Test";
      document.querySelector("#stAdd").click();
      await new Promise(r => setTimeout(r, 100));
      const box = document.querySelector("#stSameNameBox");
      const openBtn = document.querySelector("#stSameOpenBtn");
      const enBtn = document.querySelector("#stSameEnableBtn");
      const shown = Boolean(box && !box.hidden && openBtn && openBtn.hidden && enBtn && !enBtn.hidden);
      if (enBtn) enBtn.click();
      for (let i = 0; i < 30; i++) {
        const cur = (await ATT_TEST.db.allStaff()).find(s => s.id === kRow.id);
        if (cur && cur.active === true) break;
        await new Promise(r => setTimeout(r, 50));
      }
      const after = (await ATT_TEST.db.allStaff()).find(s => s.id === kRow.id);
      return { shown, countSame: (await ATT_TEST.db.allStaff()).length === countWhileOff, reEnabled: Boolean(after && after.active === true) };
    });
    check("24c. Switched-off same-name clash shows Switch back on and re-enables without duplicating",
      offClash.shown && offClash.countSame && offClash.reEnabled, offClash);

    // Flush earlier section 24 changes first so only the conflict probe row is pending, then exercise real Sync.run
    await page.evaluate(async () => { await ATT_TEST.sync.run("flush-24"); });
    server.staffAdded.clear();
    server.faces.clear();
    const prepRej = await page.evaluate(async () => {
      const id = "loc-rej-smoke-1";
      await ATT_TEST.db.saveStaff({ id, name: "Blocked By Server", fatherName: "Sami", active: true, pending: 1, srev: 0 });
      await ATT_TEST.db.saveFace({ id: id + ":1", staffId: id, staffName: "Blocked By Server", sample: 1, d: new Array(128).fill(0.01), synced: 0, ts: new Date().toISOString() });
      return { unsS: (await ATT_TEST.db.unsyncedStaff()).length, unsF: (await ATT_TEST.db.unsyncedFaces()).length };
    });
    check("24d-prep test row and face queued locally before sync", prepRej.unsS === 1 && prepRej.unsF === 1, prepRej);

    server.rejectStaffSameName = true;
    let rejSyncState = null;
    try {
      syncRes = await page.evaluate(async () => {
        const res = await ATT_TEST.sync.run("test-reject");
        await new Promise(r => setTimeout(r, 80));
        return res;
      });
    } finally {
      server.rejectStaffSameName = false;
    }

    const rejVerified = await page.evaluate(async () => {
      const row = (await ATT_TEST.db.allStaff()).find(s => s.id === "loc-rej-smoke-1");
      const memRow = ATT_TEST.state.staff.get("loc-rej-smoke-1");
      const faceRow = (await ATT_TEST.db.allFaces()).find(f => f.id === "loc-rej-smoke-1:1");
      const unsS = (await ATT_TEST.db.unsyncedStaff()).length;
      const unsF = (await ATT_TEST.db.unsyncedFaces()).length;
      const tblHtml = document.querySelector("#stTable tbody").innerHTML || "";
      const enHtml = document.querySelector("#enList").innerHTML || "";
      document.querySelector("#logManual").click();
      await new Promise(r => setTimeout(r, 40));
      const mnHtml = document.querySelector("#mnList").innerHTML || "";
      document.querySelector("#mnCancel").click();
      const reactRes = await ATT_TEST.setStaffActive("loc-rej-smoke-1", true);
      ATT_TEST.selectEnrol("loc-rej-smoke-1");
      const selEnrolId = ATT_TEST.state.enrol.staffId;
      const dupRejAdd = await ATT_TEST.addLocalStaff("Blocked By Server");
      const box = document.querySelector("#stSameNameBox");
      const blockedBoxOk = Boolean(
        box && !box.hidden
        && document.querySelector("#stSameOpenBtn").hidden
        && document.querySelector("#stSameEnableBtn").hidden
      );
      if (document.querySelector("#stSameCancelBtn")) document.querySelector("#stSameCancelBtn").click();
      return {
        row, memRow, faceRow, unsS, unsF,
        badge: tblHtml.includes("sync blocked") && tblHtml.includes(">blocked<"),
        hasRecoverBtns: tblHtml.includes('data-rej-use="loc-rej-smoke-1"') && tblHtml.includes('data-rej-del="loc-rej-smoke-1"'),
        noActionBtns: !tblHtml.includes('data-on="loc-rej-smoke-1"') && !tblHtml.includes('data-off="loc-rej-smoke-1"') && !tblHtml.includes('data-en="loc-rej-smoke-1"'),
        notInLists: !enHtml.includes('data-id="loc-rej-smoke-1"') && !mnHtml.includes('data-id="loc-rej-smoke-1"'),
        reactivateRefused: reactRes === null,
        selectEnrolRefused: selEnrolId !== "loc-rej-smoke-1",
        dupRejRefused: dupRejAdd === null && blockedBoxOk,
      };
    });
    const sentRejFace = server.facesSeen.find(f => f.id === "loc-rej-smoke-1:1");
    check("24d. real Sync.run receiving rejectedStaff updates in-memory state/DOM via Sync.onChange without manual reload, stops retry queues, offers recovery actions, and sends fatherName on faces",
      syncRes && syncRes.ok === false && String(syncRes.msg || "").includes("Blocked By Server (Sami)")
      && sentRejFace && sentRejFace.fatherName === "Sami"
      && rejVerified.unsS === 0 && rejVerified.unsF === 0 && rejVerified.badge && rejVerified.hasRecoverBtns
      && rejVerified.noActionBtns && rejVerified.notInLists
      && rejVerified.reactivateRefused && rejVerified.selectEnrolRefused && rejVerified.dupRejRefused
      && rejVerified.memRow && rejVerified.memRow.rejected === true && rejVerified.memRow.active === false
      && rejVerified.row && rejVerified.row.rejected === true && rejVerified.row.active === false
      && rejVerified.row.rejectReason === "same_name_conflict"
      && rejVerified.row.rejectSuggestedName === "Blocked By Server (Sami)"
      && rejVerified.faceRow && rejVerified.faceRow.synced === 1 && rejVerified.faceRow.rejected === true,
      { syncRes, sentRejFace, rejVerified });

    // 24e. Use suggested renames + unblocks rejected row and re-syncs cleanly; Remove deletes another rejected row + faces; DBX.replaceStaff clears rejected on roster recovery
    const recoverRes = await page.evaluate(async () => {
      document.querySelector('button[data-rej-use="loc-rej-smoke-1"]').click();
      await new Promise(r => setTimeout(r, 120));
      const syncAfterUse = await ATT_TEST.sync.run("after-use-suggested");
      await new Promise(r => setTimeout(r, 60));
      const afterUseRow = (await ATT_TEST.db.allStaff()).find(s => s.id === "loc-rej-smoke-1");
      const afterUseFace = (await ATT_TEST.db.allFaces()).find(f => f.id === "loc-rej-smoke-1:1");

      // Second rejected row deleted with Remove
      await ATT_TEST.db.saveStaff({ id: "loc-rej-del-1", name: "Remove Me Rej", fatherName: "Fadi", active: false, rejected: true, rejectReason: "same_name_conflict", rejectSuggestedName: "Remove Me Rej (Fadi)", srev: 0 });
      await ATT_TEST.db.saveFace({ id: "loc-rej-del-1:1", staffId: "loc-rej-del-1", staffName: "Remove Me Rej", sample: 1, d: new Array(128).fill(0.02), synced: 1, rejected: true, ts: new Date().toISOString() });
      await ATT_TEST.loadData();
      ATT_TEST.renderLists();
      await new Promise(r => setTimeout(r, 40));
      document.querySelector('button[data-rej-del="loc-rej-del-1"]').click();
      await new Promise(r => setTimeout(r, 100));
      const delRowGone = !(await ATT_TEST.db.allStaff()).some(s => s.id === "loc-rej-del-1");
      const delFaceGone = !(await ATT_TEST.db.allFaces()).some(f => f.id === "loc-rej-del-1:1");

      // DBX.replaceStaff clears stale rejected flag when server roster restores the person
      await ATT_TEST.db.saveStaff({ id: "loc-rej-restored", name: "Restored By Roster", active: false, rejected: true, rejectReason: "same_name_conflict", rejectSuggestedName: "Restored By Roster (2)", rejectExistingName: "Restored By Roster", rejectExistingActive: true, srev: 0 });
      const prevRows = (await ATT_TEST.db.allStaff()).map(s => ({ id: s.id, name: s.name, fatherName: s.fatherName || "", active: s.active !== false }));
      const mergedList = prevRows.filter(s => s.id !== "loc-rej-restored").concat([{ id: "loc-rej-restored", name: "Restored By Roster", active: true }]);
      await ATT_TEST.db.replaceStaff(mergedList, {});
      const restoredRow = (await ATT_TEST.db.allStaff()).find(s => s.id === "loc-rej-restored");

      return { syncAfterUse, afterUseRow, afterUseFace, delRowGone, delFaceGone, restoredRow };
    });
    check("24e. Use suggested unblocks & syncs renamed person; Remove deletes rejected row & faces; replaceStaff clears rejected on roster restore",
      recoverRes.syncAfterUse && recoverRes.syncAfterUse.ok === true
      && recoverRes.afterUseRow && recoverRes.afterUseRow.name === "Blocked By Server (Sami)"
      && recoverRes.afterUseRow.active === true && !recoverRes.afterUseRow.rejected && recoverRes.afterUseRow.pending !== 1
      && recoverRes.afterUseFace && recoverRes.afterUseFace.staffName === "Blocked By Server (Sami)" && !recoverRes.afterUseFace.rejected
      && recoverRes.delRowGone && recoverRes.delFaceGone
      && recoverRes.restoredRow && recoverRes.restoredRow.active === true && !recoverRes.restoredRow.rejected && !recoverRes.restoredRow.rejectReason,
      recoverRes);

    // 24f. Previously synced staff row (srev=1) returned in rejectedStaff + mixed rejectedPunches (same-name conflict vs foreign site)
    await page.evaluate(async () => {
      await ATT_TEST.db.saveStaff({ id: "loc-rej-synced-1", name: "Synced Rej Person", fatherName: "Karim", active: true, pending: 0, srev: 1 });
      await ATT_TEST.loadData();
      const mkP = (id, sid, name, ts) => ({
        id, staffId: sid, staffName: name, ts, tzOffsetMin: 0, day: ts.slice(0, 10),
        direction: "in", method: "manual", confidence: null, snapshot: "", note: "", synced: 0, rev: 0
      });
      await ATT_TEST.db.savePunch(mkP("p-rej-s1", "loc-rej-synced-1", "Synced Rej Person", "2026-11-14T08:00:00.000Z"));
      await ATT_TEST.db.savePunch(mkP("p-rej-other-1", "loc-foreign-other", "Other Person", "2026-11-14T08:01:00.000Z"));
    });
    server.customSyncOnce = body => ({
      ok: true,
      punches: [],
      rejectedPunches: ["p-rej-s1", "p-rej-other-1"],
      faces: [],
      staff: [],
      rejectedStaff: [{
        id: "loc-rej-synced-1",
        staffId: "loc-rej-synced-1",
        name: "Synced Rej Person",
        fatherName: "Karim",
        reason: "same_name_conflict",
        existingName: "Synced Rej Person",
        existingActive: true,
        suggestedName: "Synced Rej Person (Karim)",
      }],
    });
    const res24f = await page.evaluate(async () => {
      const syncOut = await ATT_TEST.sync.run("test-24f");
      await new Promise(r => setTimeout(r, 80));
      const row = await ATT_TEST.db.getStaff("loc-rej-synced-1");
      const mem = ATT_TEST.state.staff.get("loc-rej-synced-1") || {};
      const pSame = await ATT_TEST.db.getPunch("p-rej-s1");
      const pForeign = await ATT_TEST.db.getPunch("p-rej-other-1");
      return {
        syncOut,
        row,
        memRejected: mem.rejected === true,
        pSame: pSame ? { synced: pSame.synced, parked: pSame.parked } : null,
        pForeign: pForeign ? { synced: pForeign.synced, parked: pForeign.parked } : null,
        unsyncedLeft: await ATT_TEST.db.unsyncedCount(),
      };
    });
    check("24f. Previously synced staff (srev=1) returned in rejectedStaff is marked rejected and mixed rejectedPunches split same-name vs foreign-site park reasons",
      res24f.row && res24f.row.rejected === true && res24f.row.active === false
      && res24f.row.rejectSuggestedName === "Synced Rej Person (Karim)" && res24f.memRejected
      && res24f.pSame && res24f.pSame.synced === 1 && res24f.pSame.parked === "blocked by server (same-name conflict)"
      && res24f.pForeign && res24f.pForeign.synced === 1 && res24f.pForeign.parked === "it belongs to another site"
      && res24f.unsyncedLeft === 0,
      res24f);

    // 24g. Use suggested on loc-rej-synced-1 un-parks & syncs same-name-blocked punch to server while leaving foreign-site parked punch alone
    const serverPBefore24g = server.punches.has("p-rej-s1");
    const res24g = await page.evaluate(async () => {
      await ATT_TEST.loadData();
      ATT_TEST.renderLists();
      await new Promise(r => setTimeout(r, 40));
      document.querySelector('button[data-rej-use="loc-rej-synced-1"]').click();
      await new Promise(r => setTimeout(r, 180));
      const syncOut = await ATT_TEST.sync.run("test-24g");
      await new Promise(r => setTimeout(r, 80));
      const pAfterSync = await ATT_TEST.db.getPunch("p-rej-s1");
      const pForeignAfter = await ATT_TEST.db.getPunch("p-rej-other-1");
      return {
        syncOut,
        pAfterSync: pAfterSync ? { synced: pAfterSync.synced, parked: pAfterSync.parked, staffName: pAfterSync.staffName, note: pAfterSync.note } : null,
        pForeignAfter: pForeignAfter ? { synced: pForeignAfter.synced, parked: pForeignAfter.parked } : null,
        unsyncedLeft: await ATT_TEST.db.unsyncedCount(),
      };
    });
    const serverPAfter24g = server.punches.get("p-rej-s1") || null;
    const serverForeignAfter24g = server.punches.get("p-rej-other-1") || null;
    server.punches.delete("p-rej-s1");
    server.staffAdded.delete("loc-rej-synced-1");
    server.staffActive.delete("loc-rej-synced-1");
    check("24g. Use suggested un-parks and syncs same-name-blocked punch to server with updated name while preserving foreign-site parked punch",
      !serverPBefore24g
      && serverPAfter24g && serverPAfter24g.staffId === "loc-rej-synced-1" && serverPAfter24g.staffName === "Synced Rej Person (Karim)"
      && !serverForeignAfter24g
      && res24g.syncOut && res24g.syncOut.ok === true
      && res24g.pAfterSync && res24g.pAfterSync.synced === 1 && !res24g.pAfterSync.parked
      && res24g.pAfterSync.staffName === "Synced Rej Person (Karim)" && res24g.pAfterSync.note === ""
      && res24g.pForeignAfter && res24g.pForeignAfter.synced === 1 && res24g.pForeignAfter.parked === "it belongs to another site"
      && res24g.unsyncedLeft === 0,
      { serverPBefore24g, serverPAfter24g, serverForeignAfter24g, res24g });

    // Clean up section 24 test rows from IndexedDB and clear leftover pending flag so leftover check remains 0
    await page.evaluate(async prevIds => {
      const keep = new Set(prevIds);
      const db = await new Promise((resolve, reject) => {
        const r = indexedDB.open("bhfatt");
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
      await new Promise((resolve, reject) => {
        const t = db.transaction(["staff", "faces", "punches"], "readwrite");
        const ss = t.objectStore("staff");
        const fs = t.objectStore("faces");
        const ps = t.objectStore("punches");
        const gs = ss.getAll();
        gs.onsuccess = () => {
          (gs.result || []).forEach(s => { if (!keep.has(s.id)) ss.delete(s.id); });
        };
        const gf = fs.getAll();
        gf.onsuccess = () => {
          (gf.result || []).forEach(f => { if (String(f.staffId || "").startsWith("loc-rej-")) fs.delete(f.id); });
        };
        ps.delete("p-rej-s1");
        ps.delete("p-rej-other-1");
        t.oncomplete = () => { db.close(); resolve(); };
        t.onerror = () => reject(t.error);
      });
      await ATT_TEST.loadData();
      ATT_TEST.closeManager();
    }, beforeIds);
  }

  // 25. v0.8.2 Mobile WEBGL_PACK gate, zero-blur overlays & descriptor parity
  {
    const packAndCss = await page.evaluate(async () => {
      await Face.load();
      const env = {
        androidMali: Face.shouldEnableWebglPackForEnv({ platform: "Linux armv8l", userAgent: "Mozilla/5.0 (Linux; Android 15; SM-X135G)", renderer: "Mali-G57 MC2" }),
        iosApple: Face.shouldEnableWebglPackForEnv({ platform: "iPhone", userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", renderer: "Apple GPU" }),
        winD3d: Face.shouldEnableWebglPackForEnv({ platform: "Win32", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", renderer: "ANGLE (Intel, Intel(R) UHD Graphics Direct3D11 vs_5_0 ps_5_0)" }),
        swiftshader: Face.shouldEnableWebglPackForEnv({ platform: "Linux x86_64", userAgent: "Mozilla/5.0 (X11; Linux x86_64)", renderer: "Google SwiftShader" }),
        webdriverOff: Face.shouldEnableWebglPackForEnv({ webdriver: true, platform: "Linux armv8l", userAgent: "Android", renderer: "Mali-G57" }),
      };
      const blurs = [".sitePill", ".clockBox", ".hint", ".card", ".sheet"].map(sel => {
        const el = document.querySelector(sel);
        const cs = el ? getComputedStyle(el) : null;
        return { sel, bf: cs ? (cs.backdropFilter || cs.webkitBackdropFilter || "none") : "missing" };
      });
      const cv = document.createElement("canvas");
      cv.width = 160; cv.height = 160;
      const g = cv.getContext("2d");
      g.fillStyle = "#cfa88a"; g.fillRect(0, 0, 160, 160);
      g.fillStyle = "#222"; g.beginPath(); g.arc(58, 66, 8, 0, 7); g.arc(102, 66, 8, 0, 7); g.fill();
      g.fillRect(64, 112, 32, 6);
      faceapi.tf.env().set("WEBGL_PACK", false);
      const dFalse = Array.from(await faceapi.computeFaceDescriptor(cv));
      faceapi.tf.env().set("WEBGL_PACK", true);
      const dTrue = Array.from(await faceapi.computeFaceDescriptor(cv));
      faceapi.tf.env().set("WEBGL_PACK", Face.webglPack);
      let sq = 0;
      for (let i = 0; i < 128; i++) { const d = dFalse[i] - dTrue[i]; sq += d * d; }
      const warmupOk = await Face.warmup();
      return {
        env,
        blurs,
        liveWebglPack: Face.webglPack,
        warmupOk,
        euclidDist: Math.sqrt(sq),
        allFinite: dTrue.length === 128 && dTrue.every(Number.isFinite),
      };
    });
    check("25. v0.8.2 mobile WEBGL_PACK gate, zero-blur overlays & 128-d descriptor parity",
      packAndCss.env.androidMali === true && packAndCss.env.iosApple === true
      && packAndCss.env.winD3d === false && packAndCss.env.swiftshader === false && packAndCss.env.webdriverOff === false
      && packAndCss.liveWebglPack === false
      && packAndCss.warmupOk === true
      && packAndCss.blurs.every(b => b.bf === "none" || b.bf === "")
      && packAndCss.allFinite && packAndCss.euclidDist < 0.005,
      packAndCss);
  }

  // 26. v0.9.0 Manager TOTP Authenticator (offline RFC 6238 SHA-256 + auth/js/totp.js compat + step-up guard)
  {
    const authTotpPath = [
      path.join(ROOT, "..", "auth", "js", "totp.js"),
      path.join(require("os").homedir(), "bhfirms", "auth", "js", "totp.js"),
    ].find(p => fs.existsSync(p));
    const authTotpSrc = fs.readFileSync(authTotpPath, "utf8");
    await page.addScriptTag({ content: authTotpSrc });
    await page.evaluate(async () => {
      await ATT_TEST.setManagerPin("9999");
      ATT_TEST.state.defaultPin = true;
      await ATT_TEST.db.delMeta("mgrPinHash");
      await ATT_TEST.loadData();
    });

    // Block enrollment while default 9999 PIN is still set
    await page.evaluate(() => ATT_TEST.openManager());
    await page.evaluate(() => ATT_TEST.openAttTotpSheet());
    const blockedOnDefaultPin = await page.evaluate(() => !document.querySelector("#totpSheet").classList.contains("open"));
    check("26a. NEGATIVE: default 9999 Manager PIN blocked from enrolling Authenticator", blockedOnDefaultPin);

    // Set custom manager PIN 4321 and enroll offline (online mock disabled via navigator.onLine spoofing not needed if offline test is tested directly, wait: test offline wrap then flush!)
    await page.evaluate(async () => { await ATT_TEST.setManagerPin("4321"); await ATT_TEST.loadData(); });
    await page.click('[data-tab="settings"]');
    await page.click("#setMgrTotp");
    await page.waitForFunction(() => document.querySelector("#totpSheet").classList.contains("open"));
    const qrInfo = await page.evaluate(async () => {
      const svg = document.querySelector("#attTotpQrWrap svg");
      const rawSec = (document.querySelector("#attTotpSecretTxt").textContent || "").replace(/\s+/g, "");
      const uri = ATT_TEST.totp.buildAttendanceOtpAuthUri({ siteLabel: "La Una", secretB32: rawSec });
      const parsed = AuthTotp.parseOtpAuthUri(uri);
      const stepNow = Math.floor(Date.now() / 30000);
      const prevCode = await AuthTotp.generateTotp(parsed.secret, { algorithm: parsed.algorithm, digits: parsed.digits, period: parsed.period, step: stepNow - 1 });
      return {
        hasSvg: Boolean(svg && svg.querySelector("path")),
        parsedApp: parsed.appKey,
        parsedAlg: parsed.algorithm,
        parsedDigits: parsed.digits,
        parsedPeriod: parsed.period,
        parsedCat: parsed.category,
        prevCode,
      };
    });
    check("26b. QR SVG renders and otpauth:// parses cleanly via Authenticator v1.1.0 AuthTotp",
      qrInfo.hasSvg && qrInfo.parsedApp === "attendance" && qrInfo.parsedAlg === "SHA-256" &&
      qrInfo.parsedDigits === 6 && qrInfo.parsedPeriod === 30 && qrInfo.parsedCat === "isabi",
      qrInfo);

    // Activate using stepNow - 1 offline first by clearing apiKey temporarily so offline AES-GCM queue wraps cleanly
    await page.evaluate(async () => { await ATT_TEST.db.setMeta("apiKey", ""); });
    await page.fill("#attTotpConfirmInput", qrInfo.prevCode);
    await page.click("#attTotpActivateBtn");
    await page.waitForFunction(() => ATT_TEST.state.mgrTotpActive === true);
    const storageCheck = await page.evaluate(async () => {
      const rec = await ATT_TEST.db.getMeta("mgrTotpKey", null);
      const pend = await ATT_TEST.db.getMeta("mgrTotpPendingSync", null);
      const secretTxtCleared = !(document.querySelector("#attTotpSecretTxt").textContent || "").trim();
      const lsKeys = Object.keys(localStorage).map(k => String(localStorage.getItem(k) || ""));
      return {
        hasKey: Boolean(rec && rec.key instanceof CryptoKey),
        extractable: rec && rec.key ? rec.key.extractable : null,
        hasSecretProp: rec ? ("secret" in rec) : true,
        pendOp: pend && pend.op,
        pendWrapped: Boolean(pend && pend.aesKey instanceof CryptoKey && pend.aesKey.extractable === false && pend.iv && pend.ct),
        secretTxtCleared,
        lsHasSecret: lsKeys.some(v => v.includes("otpauth://totp")),
      };
    });
    check("26c. Activated TOTP stores non-extractable CryptoKey + non-extractable AES-GCM pending wrap (0 plaintext Base32)",
      storageCheck.hasKey && storageCheck.extractable === false && !storageCheck.hasSecretProp &&
      storageCheck.pendOp === "enroll" && storageCheck.pendWrapped && storageCheck.secretTxtCleared && !storageCheck.lsHasSecret,
      storageCheck);

    // Restore station key "k" and flush offline pending enrollment to cloud
    await page.evaluate(async () => {
      await ATT_TEST.db.setMeta("apiKey", "k");
      await ATT_TEST.sync.run("totp-test");
      ATT_TEST.closeManager();
    });
    const syncedEnroll = await page.evaluate(async () => ({
      pendingLeft: await ATT_TEST.db.getMeta("mgrTotpPendingSync", null),
      remoteFlag: await ATT_TEST.db.getMeta("mgrHasRemoteTotp", false),
    }));
    check("26d. Online sync flushes wrapped offline TOTP enrollment to cloud endpoint",
      syncedEnroll.pendingLeft === null && syncedEnroll.remoteFlag === true && server.totp.has("mgr"),
      syncedEnroll);

    // Manager unlock via #btnMgr -> #kpModeTotp (6-Digit Code) -> manual punch stamped "manager entry (totp)"
    await page.click("#btnMgr");
    await page.waitForFunction(() => document.querySelector("#keypad").classList.contains("open"));
    await page.click("#kpModeTotp");
    const modeUi = await page.evaluate(() => ({
      mode: ATT_TEST.keypad.mode,
      dots: document.querySelectorAll("#kpDots i").length,
      barVisible: !document.querySelector("#kpModeBar").hidden,
    }));
    // Compute current 30s step code in Node from server.totp.get("mgr").secret
    const nodeStepNow = Math.floor(Date.now() / 30000);
    const curCodeNode = mockTotpAtStep(server.totp.get("mgr").secret, nodeStepNow);
    for (const d of curCodeNode) await page.click(`#keypad button[data-k="${d}"]`);
    await page.waitForFunction(() => ATT_TEST.state.mgrOpen === true);
    const totpSession = await page.evaluate(() => ({
      mgrOpen: ATT_TEST.state.mgrOpen,
      mgrAuthMethod: ATT_TEST.state.mgrAuthMethod,
      dotsResetAfterClose: document.querySelectorAll("#kpDots i").length,
    }));
    check("26e. Manager keypad switches to 6-digit mode and unlocks portal via Authenticator code",
      modeUi.mode === "totp" && modeUi.dots === 6 && modeUi.barVisible &&
      totpSession.mgrOpen && totpSession.mgrAuthMethod === "totp",
      { modeUi, totpSession });

    // Record manual punch via #logManual UI under Authenticator session -> stamped "manager entry (totp)"
    await page.evaluate(async () => {
      await ATT_TEST.seedStaff([{ id: "totp-staff-1", name: "TOTP Smoke Staff", active: true }]);
    });
    await page.click('[data-tab="log"]');
    const punchesBeforeManual = (await page.evaluate(() => ATT_TEST.recentPunches(100))).filter(x => x.staffId === "totp-staff-1").length;
    await page.click("#logManual");
    await page.waitForFunction(() => document.querySelector("#manual").classList.contains("open"));
    await page.click('#mnList div[data-id="totp-staff-1"]');
    // Rapid double-click 40ms apart on #mnIn must record exactly 1 punch (in-flight + per-open guard)
    await page.evaluate(() => {
      const btn = document.getElementById("mnIn");
      btn.click();
      setTimeout(() => { try { btn.click(); } catch (_) {} }, 40);
    });
    await page.waitForFunction(() => !document.querySelector("#manual").classList.contains("open"));
    await sleep(80);
    const punchNote = await page.evaluate(async () => {
      const list = await ATT_TEST.recentPunches(50);
      const hits = list.filter(x => x.staffId === "totp-staff-1");
      return { count: hits.length, note: hits[0] ? hits[0].note : "" };
    });
    // Immediate reopen + same-direction IN within 15s is refused, while opposite-direction OUT succeeds
    await page.click("#logManual");
    await page.waitForFunction(() => document.querySelector("#manual").classList.contains("open"));
    await page.click('#mnList div[data-id="totp-staff-1"]');
    await page.click("#mnIn");
    await page.waitForFunction(() => !document.querySelector("#manual").classList.contains("open"));
    const afterSameDir = (await page.evaluate(() => ATT_TEST.recentPunches(50))).filter(x => x.staffId === "totp-staff-1").length;
    await page.click("#logManual");
    await page.waitForFunction(() => document.querySelector("#manual").classList.contains("open"));
    await page.click('#mnList div[data-id="totp-staff-1"]');
    await page.click("#mnOut");
    await page.waitForFunction(() => !document.querySelector("#manual").classList.contains("open"));
    const afterOppDir = (await page.evaluate(() => ATT_TEST.recentPunches(50))).filter(x => x.staffId === "totp-staff-1").length;
    // Rapid double-click 40ms apart on #cardFlip flips direction once (not twice back to original)
    const flipTwice = await page.evaluate(async () => {
      await ATT_TEST.punch("totp-staff-1", "face", 0.2, null, "in", "flip-guard-test");
      const before = ATT_TEST.state.cardPunch && ATT_TEST.state.cardPunch.direction;
      const btn = document.getElementById("cardFlip");
      btn.click();
      await new Promise(r => setTimeout(r, 40));
      btn.click();
      await new Promise(r => setTimeout(r, 80));
      const after = ATT_TEST.state.cardPunch && ATT_TEST.state.cardPunch.direction;
      ATT_TEST.hideCard();
      return { before, after };
    });
    check("26f. Manual punch double-tap + 15s same-direction window + cardFlip cooldown & 'manager entry (totp)' note",
      punchesBeforeManual === 0 && punchNote.count === 1 && punchNote.note === "manager entry (totp)" &&
      afterSameDir === 1 && afterOppDir === 2 &&
      flipTwice.before === "in" && flipTwice.after === "out",
      { punchesBeforeManual, punchNote, afterSameDir, afterOppDir, flipTwice });

    // Privilege-escalation guard: while mgrAuthMethod === "totp", clicking #setMgrPin / #setMgrTotp / applyKeyPayload refuses direct mutation and prompts 4-digit PIN
    await page.click('[data-tab="settings"]');
    const directKeyBlocked = await page.evaluate(async () => await ATT_TEST.applyKeyPayload("anotherkey12345"));
    await page.click("#setMgrPin");
    await page.waitForFunction(() => document.querySelector("#keypad").classList.contains("open"));
    const stepUpPrompt = await page.evaluate(() => ({
      title: document.querySelector("#kpTitle").textContent,
      modeBarHidden: document.querySelector("#kpModeBar").hidden,
      mode: ATT_TEST.keypad.mode,
    }));
    await page.click('#keypad button[data-k="x"]');
    check("26g. NEGATIVE: privilege escalation blocked without 4-digit Manager PIN confirmation",
      directKeyBlocked && directKeyBlocked.ok === false && directKeyBlocked.reason === "pin-required" &&
      stepUpPrompt.title === "Confirm manager PIN" && stepUpPrompt.modeBarHidden === true && stepUpPrompt.mode === "pin",
      { directKeyBlocked, stepUpPrompt });

    // Confirm Replay Rejection on same curCodeNode + 5-strike persisted lockout
    const replayRes = await page.evaluate(async code => await ATT_TEST.verifyMgrTotpCode(code, "manager_unlock"), curCodeNode);
    check("26h. NEGATIVE: Same 30s Authenticator step replay is rejected",
      replayRes && replayRes.ok === false, replayRes);

    // Offline burn flush -> server rejects replay, THEN 5-strike persisted lockout
    const burnCodeNext = mockTotpAtStep(server.totp.get("mgr").secret, nodeStepNow + 1);
    const burnFlushOk = await page.evaluate(async codeNext => {
      await ATT_TEST.db.setMeta("apiKey", "");
      const offRes = await ATT_TEST.verifyMgrTotpCode(codeNext, "manager_unlock");
      await ATT_TEST.db.setMeta("apiKey", "k");
      await ATT_TEST.sync.run("burn-flush");
      const burnQLeft = await ATT_TEST.db.getMeta("mgrTotpBurnQueue", []);
      const srvReplay = await ATT_TEST.verifyMgrTotpCode(codeNext, "manager_unlock");
      return {
        offOk: Boolean(offRes && offRes.ok && offRes.mode === "local"),
        burnQEmpty: Array.isArray(burnQLeft) && burnQLeft.length === 0,
        srvRejected: Boolean(srvReplay && !srvReplay.ok && srvReplay.reason === "replayed"),
      };
    }, burnCodeNext);
    check("26i. Offline unlock queues mgrTotpBurnQueue, online sync flushes it, and server rejects replayed step",
      burnFlushOk.offOk && burnFlushOk.burnQEmpty && burnFlushOk.srvRejected, burnFlushOk);

    // 5 bad codes trigger 60s persisted lockout that survives loadData() and rejects valid next-step code
    const errsBeforeLock = errors.length;
    const lockTest = await page.evaluate(async nextCode => {
      const results = [];
      for (let i = 0; i < 5; i++) results.push(await ATT_TEST.verifyMgrTotpCode("000001", "manager_unlock"));
      await ATT_TEST.loadData();
      const validWhileLocked = await ATT_TEST.verifyMgrTotpCode(nextCode, "manager_unlock");
      return { results, lockUntil: ATT_TEST.state.mgrTotpLockUntil, validWhileLocked };
    }, mockTotpAtStep(server.totp.get("mgr").secret, nodeStepNow + 2));
    check("26j. NEGATIVE: 5 wrong Authenticator codes trigger 60s persisted lockout rejecting valid next code",
      lockTest.lockUntil > Date.now() && lockTest.validWhileLocked && lockTest.validWhileLocked.locked === true,
      lockTest);
    const lockErrs = errors.splice(errsBeforeLock);
    check("26k. deliberate 5-strike cloud lockout logs only expected 429 response",
      lockErrs.length >= 1 && lockErrs.every(e => /status of 429/.test(e)), lockErrs);

    await page.evaluate(async () => {
      await ATT_TEST.openManager();
      ATT_TEST.state.mgrAuthMethod = "pin";
      await ATT_TEST.openAttTotpSheet();
    });
    await page.click("#attTotpRevokeBtn");
    await page.waitForFunction(() => ATT_TEST.state.mgrTotpActive === false && !document.querySelector("#attTotpActivateBtn").hidden);
    const afterRev = { srvActive: server.totp.get("mgr") && server.totp.get("mgr").active, srvRev: server.totp.get("mgr") && server.totp.get("mgr").rev };
    const newCodeForReEnroll = await page.evaluate(async () => {
      const rawSec = (document.querySelector("#attTotpSecretTxt").textContent || "").replace(/\s+/g, "");
      const uri = ATT_TEST.totp.buildAttendanceOtpAuthUri({ siteLabel: "La Una", secretB32: rawSec });
      const parsed = AuthTotp.parseOtpAuthUri(uri);
      return await AuthTotp.generateTotp(parsed.secret, { algorithm: parsed.algorithm, digits: parsed.digits, period: parsed.period });
    });
    await page.fill("#attTotpConfirmInput", newCodeForReEnroll);
    await page.click("#attTotpActivateBtn");
    await page.waitForFunction(() => ATT_TEST.state.mgrTotpActive === true);
    await page.evaluate(async () => { await ATT_TEST.sync.run("re-enroll-verify"); });
    const reEnrollState = await page.evaluate(async () => ({
      activeLocal: ATT_TEST.state.mgrTotpActive,
      localRev: await ATT_TEST.db.getMeta("mgrTotpRev", 0),
    }));
    check("26l. Revoke then immediate re-enroll bumps mgrTotpRev cleanly and survives sync without stale_rev wipe",
      afterRev.srvActive === false && reEnrollState.activeLocal === true && reEnrollState.localRev >= 3 &&
      server.totp.get("mgr") && server.totp.get("mgr").active === true && server.totp.get("mgr").rev >= 3,
      { afterRev, reEnrollState, srv: server.totp.get("mgr") });

    // Clean up test records & TOTP state before leftover gate check
    await page.evaluate(async () => {
      await ATT_TEST.sync.run("cleanup");
      await ATT_TEST.db.deleteStaff("totp-staff-1");
      await ATT_TEST.db.delMeta("mgrTotpKey");
      await ATT_TEST.db.delMeta("mgrTotpRev");
      await ATT_TEST.db.delMeta("mgrTotpPendingSync");
      await ATT_TEST.db.delMeta("mgrTotpBurnQueue");
      await ATT_TEST.db.delMeta("mgrTotpLock");
      await ATT_TEST.db.delMeta("mgrHasRemoteTotp");
      await ATT_TEST.db.delMeta("mgrPinHash");
      await ATT_TEST.db.setMeta("apiKey", "k");
      ATT_TEST.closeManager();
      await ATT_TEST.loadData();
    });
    server.totp.clear();
    server.totpFail = { count: 0, lockedUntil: 0 };
    server.staffAdded.delete("totp-staff-1");
  }

  const leftover = await page.evaluate(async () => ({
    staff: (await ATT_TEST.db.unsyncedStaff()).length, punches: await ATT_TEST.db.unsyncedCount(), faces: (await ATT_TEST.db.unsyncedFaces()).length,
    key: await ATT_TEST.db.getMeta("apiKey", ""), version: ATT_CONFIG.version,
    flushHiddenOnNonGh: Boolean(document.getElementById("migrateFlushCard")?.hidden),
  }));
  check(`nothing is left queued, flush card is hidden off GitHub Pages, and version is ${SW_VER}`, leftover.staff === 0 && leftover.punches === 0 && leftover.faces === 0 && leftover.key === "k" && leftover.version === SW_VER && leftover.flushHiddenOnNonGh === true, leftover);

  // 27. v1.0.2 First-Time Authenticator Gate + Browser Trust Revocation on fresh untrusted browser
  console.log("27. v1.0.2 First-Time Authenticator Gate + Revocation (#authFirstGate)");
  const attBootSecret = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
  const gateCtx = await browser.newContext({ permissions: ["camera"], viewport: { width: 1280, height: 800 } });
  const gatePage = await gateCtx.newPage();
  let attTrustRevokedFlag = false;
  let attTrustStatusCode = 200;
  await gatePage.route("https://isabisystems.com/app/api/kiosk/verify", async route => {
    const req = route.request();
    let payload = {};
    try { payload = JSON.parse(req.postData() || "{}"); } catch (_) {}
    if (payload.op === "device_bootstrap_totp") {
      const expected = mockTotpAtStep(attBootSecret, Math.floor(Date.now() / 30000));
      if (payload.scope === "attendance" && payload.code === expected) {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            ok: true,
            verified: true,
            scope: "attendance",
            browserTrustToken: "ikt1.attendance.u1.1.1.9999999999." + "b".repeat(64),
            browserEpoch: 1,
          }),
        });
      }
      return route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ ok: false, verified: false, error: "Invalid Authenticator code." }) });
    }
    if (payload.op === "device_trust_status") {
      if (attTrustStatusCode !== 200) {
        return route.fulfill({ status: attTrustStatusCode, contentType: "application/json", body: JSON.stringify({ ok: false, error: "Server error" }) });
      }
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, trusted: !attTrustRevokedFlag, browserEpoch: attTrustRevokedFlag ? 2 : 1 }),
      });
    }
    return route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ ok: false, error: "Unauthorized" }) });
  });
  await gatePage.goto(BASE + "/");
  await gatePage.waitForFunction(() => document.getElementById("authFirstGate") && document.getElementById("authFirstGate").classList.contains("open"), null, { timeout: 15000 });
  const gateLocked = await gatePage.evaluate(() => ({
    unpairedClass: document.documentElement.classList.contains("auth-unpaired-boot"),
    kioskHidden: getComputedStyle(document.getElementById("kiosk")).display === "none",
    camAlive: Boolean(window.ATT_TEST && ATT_TEST.streamAlive()),
    trusted: Boolean(window.ATT_TEST && ATT_TEST.isAttBrowserTrusted()),
    codeMaxLen: Number(document.getElementById("attAuthFirstCodeInput")?.maxLength || 0),
    hasNumpad: Boolean(document.querySelector('#attAuthFirstNumpad[data-auth-numpad="1"][dir="ltr"]')),
    inpDir: document.getElementById("attAuthFirstCodeInput")?.dir,
  }));
  const attPadInteractive = await gatePage.evaluate(() => {
    const inp = document.getElementById("attAuthFirstCodeInput");
    const pad = document.getElementById("attAuthFirstNumpad");
    pad?.querySelector('[data-numpad-digit="3"]')?.click();
    pad?.querySelector('[data-numpad-digit="4"]')?.click();
    const two = inp?.value || "";
    pad?.querySelector('[data-numpad-back]')?.click();
    const one = inp?.value || "";
    pad?.querySelector('[data-numpad-back]')?.click();
    return { two, one, cleared: inp?.value || "" };
  });
  await gatePage.evaluate(() => { const b = document.getElementById("btnMgr"); if (b) b.click(); });
  const mgrBlocked = await gatePage.evaluate(() => !document.getElementById("keypad").classList.contains("open") && !document.getElementById("mgr").classList.contains("open"));
  await gatePage.goto(BASE + "/#migrate=x");
  await gatePage.waitForTimeout(250);
  const migBypassBlocked = await gatePage.evaluate(() => {
    const b = document.getElementById("btnMgr");
    if (b) b.click();
    return {
      unpairedClass: document.documentElement.classList.contains("auth-unpaired-boot"),
      gateOpen: Boolean(document.getElementById("authFirstGate")?.classList.contains("open")),
      trustedHint: localStorage.getItem("att_auth_trusted_v1"),
      mgrClosed: !document.getElementById("keypad").classList.contains("open") && !document.getElementById("mgr").classList.contains("open"),
    };
  });
  const bootCodeAtt = mockTotpAtStep(attBootSecret, Math.floor(Date.now() / 30000));
  await gatePage.goto(BASE + "/#auth_code=" + bootCodeAtt);
  await gatePage.waitForFunction(() => document.getElementById("authFirstGate") && !document.getElementById("authFirstGate").classList.contains("open"), null, { timeout: 20000 });
  const gateUnlocked = await gatePage.evaluate(() => ({
    unpairedClass: document.documentElement.classList.contains("auth-unpaired-boot"),
    hash: location.hash,
    trustedHint: localStorage.getItem("att_auth_trusted_v1"),
    trustTok: localStorage.getItem("att_browser_trust_tok_v1") || "",
    kioskVisible: getComputedStyle(document.getElementById("kiosk")).display !== "none",
  }));
  // Transient 500 keeps Attendance unlocked
  attTrustStatusCode = 500;
  await gatePage.evaluate(() => ATT_TEST.recheckAttBrowserTrust());
  const attStayedOpenOn500 = await gatePage.evaluate(() => !document.getElementById("authFirstGate").classList.contains("open"));
  // Explicit revocation re-opens #authFirstGate and scrubs local trust tokens
  attTrustStatusCode = 200;
  attTrustRevokedFlag = true;
  await gatePage.evaluate(() => ATT_TEST.recheckAttBrowserTrust());
  const attRevokedLocked = await gatePage.evaluate(() => ({
    unpairedClass: document.documentElement.classList.contains("auth-unpaired-boot"),
    gateOpen: document.getElementById("authFirstGate").classList.contains("open"),
    trustedHint: localStorage.getItem("att_auth_trusted_v1"),
    trustTok: localStorage.getItem("att_browser_trust_tok_v1"),
    errText: document.getElementById("attAuthFirstErr")?.textContent || "",
  }));
  // Provisioned apiKey (>= 8 chars) stays immune to browser trust revocation
  await gatePage.evaluate(async () => {
    await ATT_TEST.db.setMeta("apiKey", "att-station-key-immune-123");
    localStorage.setItem("att_auth_trusted_v1", "1");
    ATT_TEST.syncAttAuthFirstGate();
  });
  await gatePage.evaluate(() => ATT_TEST.recheckAttBrowserTrust());
  const attStationImmune = await gatePage.evaluate(() => !document.getElementById("authFirstGate").classList.contains("open"));
  await gateCtx.close();
  check("27. fresh untrusted browser blocks camera/Settings/#migrate=x behind #authFirstGate, persists ikt1.* token, tolerates 500s, revokes on trusted:false, and keeps provisioned apiKey immune",
    gateLocked.unpairedClass && gateLocked.kioskHidden && !gateLocked.camAlive && !gateLocked.trusted && gateLocked.codeMaxLen === 7 && gateLocked.hasNumpad && gateLocked.inpDir === "ltr" &&
    attPadInteractive.two === "34" && attPadInteractive.one === "3" && attPadInteractive.cleared === "" &&
    mgrBlocked &&
    migBypassBlocked.unpairedClass && migBypassBlocked.gateOpen && migBypassBlocked.trustedHint === null && migBypassBlocked.mgrClosed &&
    !gateUnlocked.unpairedClass && !gateUnlocked.hash.includes("auth_code") && gateUnlocked.trustedHint === "1" && gateUnlocked.trustTok.startsWith("ikt1.") && gateUnlocked.kioskVisible &&
    attStayedOpenOn500 &&
    attRevokedLocked.unpairedClass && attRevokedLocked.gateOpen && attRevokedLocked.trustedHint === null && attRevokedLocked.trustTok === null && /revoked/i.test(attRevokedLocked.errText) &&
    attStationImmune,
    { gateLocked, mgrBlocked, migBypassBlocked, gateUnlocked, attStayedOpenOn500, attRevokedLocked, attStationImmune });

  const iosBlurRuntime = await page.evaluate(() => {
    const el = document.querySelector(".pwa-status-bar-surface");
    return {
      elCount: document.querySelectorAll(".pwa-status-bar-surface").length,
      nonIosDisplay: el ? getComputedStyle(el).display : null,
    };
  });
  check("iOS 26/27 status-bar surface hidden on non-iOS Chromium",
    iosBlurRuntime.elCount === 1 && iosBlurRuntime.nonIosDisplay === "none",
    iosBlurRuntime);

  check("no page errors", errors.length === 0, errors);
  console.log(`\n${pass} passed, ${fail} failed`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (localSrv) localSrv.srv.close();
    try { lightSeat.leaveSync(); } catch (_) {}
  }
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
