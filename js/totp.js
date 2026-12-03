// ISABI Attendance — Offline RFC 6238 TOTP & ISO 18004 QR SVG Engine (Zero network / zero external deps)
(function (global) {
  "use strict";

  const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const BASE32_LOOKUP = (() => {
    const m = Object.create(null);
    for (let i = 0; i < BASE32_ALPHABET.length; i += 1) m[BASE32_ALPHABET[i]] = i;
    return m;
  })();

  function encodeBase32(bytes) {
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
    if (!arr.length) return "";
    let bits = 0;
    let value = 0;
    let out = "";
    for (let i = 0; i < arr.length; i += 1) {
      value = (value << 8) | arr[i];
      bits += 8;
      while (bits >= 5) {
        out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
        bits -= 5;
      }
    }
    if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
    return out;
  }

  function decodeBase32(rawInput) {
    const cleaned = String(rawInput || "")
      .toUpperCase()
      .replace(/[\s-]+/g, "")
      .replace(/=+$/g, "");
    if (!cleaned) return null;
    const out = new Uint8Array(Math.floor((cleaned.length * 5) / 8));
    let bits = 0;
    let value = 0;
    let idx = 0;
    for (let i = 0; i < cleaned.length; i += 1) {
      const v = BASE32_LOOKUP[cleaned[i]];
      if (v === undefined) return null;
      value = (value << 5) | v;
      bits += 5;
      if (bits >= 8) {
        out[idx++] = (value >>> (bits - 8)) & 0xff;
        bits -= 8;
      }
    }
    return idx > 0 ? out.subarray(0, idx) : null;
  }

  function generateSecret() {
    return encodeBase32(crypto.getRandomValues(new Uint8Array(20)));
  }

  function formatSecretGrouped(secretB32) {
    return String(secretB32 || "").toUpperCase().replace(/[^A-Z2-7]+/g, "").replace(/(.{4})/g, "$1 ").trim();
  }

  function normAlgorithm(raw) {
    const up = String(raw || "SHA-256").trim().toUpperCase();
    if (up === "SHA1" || up === "SHA-1") return "SHA-1";
    return "SHA-256";
  }

  async function importHmacKey(secretInput, algorithm = "SHA-256") {
    const bytes = secretInput instanceof Uint8Array ? secretInput : decodeBase32(secretInput);
    if (!bytes || bytes.length < 16) {
      throw new Error("Authenticator secret must be at least 16 bytes.");
    }
    return crypto.subtle.importKey(
      "raw",
      bytes,
      { name: "HMAC", hash: normAlgorithm(algorithm) },
      false,
      ["sign"]
    );
  }

  async function computeAtStep(keyOrSecret, step, opts = {}) {
    const digits = Number(opts.digits) === 8 ? 8 : 6;
    const alg = normAlgorithm(opts.algorithm || "SHA-256");
    let key = keyOrSecret;
    if (!(typeof CryptoKey !== "undefined" && keyOrSecret instanceof CryptoKey)) {
      key = await importHmacKey(keyOrSecret, alg);
    }
    const s = Math.floor(Number(step));
    const counter = new ArrayBuffer(8);
    const view = new DataView(counter);
    view.setUint32(0, Math.floor(s / 0x100000000), false);
    view.setUint32(4, s >>> 0, false);
    const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, counter));
    const offset = sig[sig.length - 1] & 0x0f;
    const binCode =
      ((sig[offset] & 0x7f) << 24) |
      ((sig[offset + 1] & 0xff) << 16) |
      ((sig[offset + 2] & 0xff) << 8) |
      (sig[offset + 3] & 0xff);
    const mod = digits === 8 ? 100000000 : 1000000;
    return String(binCode % mod).padStart(digits, "0");
  }

  function ctStrEq(a, b) {
    const sa = String(a || "");
    const sb = String(b || "");
    const len = Math.max(sa.length, sb.length);
    let diff = sa.length ^ sb.length;
    for (let i = 0; i < len; i += 1) {
      const ca = i < sa.length ? sa.charCodeAt(i) : 0;
      const cb = i < sb.length ? sb.charCodeAt(i) : 0;
      diff |= ca ^ cb;
    }
    return diff === 0 && sa.length > 0;
  }

  async function verifyWindow(keyOrSecret, candidateRaw, opts = {}) {
    const clean = String(candidateRaw == null ? "" : candidateRaw).replace(/\D+/g, "");
    const digits = Number(opts.digits) === 8 ? 8 : 6;
    const period = Math.max(15, Math.min(120, Math.floor(Number(opts.period) || 30)));
    const nowMs = opts.nowMs !== undefined ? Number(opts.nowMs) : Date.now();
    const baseStep = Math.floor(nowMs / (period * 1000));
    const codeOk = clean.length === digits;
    const probe = codeOk ? clean : "0".repeat(digits);

    let matchedStep = null;
    for (const off of [-1, 0, 1]) {
      const step = baseStep + off;
      if (step <= 0) continue;
      const exp = await computeAtStep(keyOrSecret, step, { algorithm: opts.algorithm || "SHA-256", digits });
      if (ctStrEq(probe, exp) && codeOk && matchedStep === null) {
        matchedStep = step;
      }
    }
    if (matchedStep === null) {
      return { ok: false, matchedStep: null, replayed: false };
    }
    const rawLast = Number(opts.lastUsedStep || 0);
    const effLast = (Number.isFinite(rawLast) && rawLast > 0 && rawLast <= baseStep + 2) ? rawLast : 0;
    if (effLast > 0 && matchedStep <= effLast) {
      return { ok: false, matchedStep, replayed: true };
    }
    return { ok: true, matchedStep, replayed: false };
  }

  async function wrapPendingEnrollSecret(secretB32) {
    const aesKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ctBuf = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      aesKey,
      new TextEncoder().encode(String(secretB32 || ""))
    );
    return { aesKey, iv, ct: new Uint8Array(ctBuf) };
  }

  async function unwrapPendingEnrollSecret(rec) {
    if (!rec || !rec.aesKey || !rec.iv || !rec.ct) return "";
    const ptBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: rec.iv },
      rec.aesKey,
      rec.ct
    );
    return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(ptBuf));
  }

  function buildAttendanceOtpAuthUri(opts = {}) {
    const siteLabel = String(opts.siteLabel || opts.site || "ISABI Attendance").trim();
    const acct = siteLabel + " Manager";
    const label = encodeURIComponent(`ISABI Attendance:${acct}`);
    const params = new URLSearchParams({
      secret: encodeBase32(decodeBase32(opts.secretB32 || opts.secret || "")),
      issuer: "ISABI Attendance",
      algorithm: "SHA256",
      digits: "6",
      period: "30",
      "x-app": "attendance",
      "x-category": "isabi",
    });
    return `otpauth://totp/${label}?${params.toString()}`;
  }

  // ---- Pure-JS ISO/IEC 18004 Byte-mode ECC-L QR SVG Encoder (Versions 1..15) ----
  const QR_EC_L_TABLE = [
    null,
    [26, 19, 7, 1, 19, 0, 0],
    [44, 34, 10, 1, 34, 0, 0],
    [70, 55, 15, 1, 55, 0, 0],
    [100, 80, 20, 1, 80, 0, 0],
    [134, 108, 26, 1, 108, 0, 0],
    [172, 136, 18, 2, 68, 0, 0],
    [196, 156, 20, 2, 78, 0, 0],
    [242, 194, 24, 2, 97, 0, 0],
    [292, 232, 30, 2, 116, 0, 0],
    [346, 274, 18, 2, 68, 2, 69],
    [404, 324, 20, 4, 81, 0, 0],
    [466, 370, 24, 2, 92, 2, 93],
    [532, 428, 26, 4, 107, 0, 0],
    [581, 461, 30, 3, 115, 1, 116],
    [655, 523, 22, 5, 87, 1, 88],
  ];
  const QR_ALIGN_TABLE = [
    [], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
    [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50], [6, 30, 54],
    [6, 32, 58], [6, 34, 62], [6, 26, 46, 66], [6, 26, 48, 70],
  ];
  const QR_GF_EXP = new Uint8Array(512);
  const QR_GF_LOG = new Uint8Array(256);
  (() => {
    let x = 1;
    for (let i = 0; i < 255; i += 1) {
      QR_GF_EXP[i] = x;
      QR_GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i += 1) QR_GF_EXP[i] = QR_GF_EXP[i - 255];
  })();

  function qrGfMul(a, b) {
    return (a === 0 || b === 0) ? 0 : QR_GF_EXP[QR_GF_LOG[a] + QR_GF_LOG[b]];
  }
  function qrRsComputeEc(dataBytes, ecLen) {
    let gen = [1];
    for (let i = 0; i < ecLen; i += 1) {
      const next = new Array(gen.length + 1).fill(0);
      const root = QR_GF_EXP[i];
      for (let j = 0; j < gen.length; j += 1) {
        next[j] ^= gen[j];
        next[j + 1] ^= qrGfMul(gen[j], root);
      }
      gen = next;
    }
    const rem = new Array(dataBytes.length + ecLen).fill(0);
    for (let i = 0; i < dataBytes.length; i += 1) rem[i] = dataBytes[i];
    for (let i = 0; i < dataBytes.length; i += 1) {
      const f = rem[i];
      if (f !== 0) {
        for (let j = 1; j < gen.length; j += 1) rem[i + j] ^= qrGfMul(gen[j], f);
      }
    }
    return rem.slice(dataBytes.length);
  }
  function qrBchDigit(val) {
    let d = 0;
    while (val !== 0) { d += 1; val >>>= 1; }
    return d;
  }
  function qrFormatBits(maskIdx) {
    const data = (0b01 << 3) | (maskIdx & 7);
    let rem = data << 10;
    while (qrBchDigit(rem) >= 11) rem ^= 0x537 << (qrBchDigit(rem) - 11);
    return ((data << 10) | rem) ^ 0x5412;
  }
  function qrVersionBits(ver) {
    let rem = ver << 12;
    while (qrBchDigit(rem) >= 13) rem ^= 0x1f25 << (qrBchDigit(rem) - 13);
    return (ver << 12) | rem;
  }
  function encodeQrSvg(text) {
    const payload = new TextEncoder().encode(String(text || ""));
    let ver = 0;
    for (let v = 1; v < QR_EC_L_TABLE.length; v += 1) {
      const reqBytes = Math.ceil(((v <= 9 ? 12 : 20) + payload.length * 8) / 8);
      if (reqBytes <= QR_EC_L_TABLE[v][1]) { ver = v; break; }
    }
    if (!ver) throw new Error("Setup URI exceeds supported QR size.");
    const [, dataCap, ecPerBlock, g1Count, g1Data, g2Count, g2Data] = QR_EC_L_TABLE[ver];
    const bits = [];
    const pushBits = (val, n) => { for (let i = n - 1; i >= 0; i -= 1) bits.push((val >>> i) & 1); };
    pushBits(0b0100, 4);
    pushBits(payload.length, ver <= 9 ? 8 : 16);
    for (let i = 0; i < payload.length; i += 1) pushBits(payload[i], 8);
    const maxBits = dataCap * 8;
    for (let i = 0; i < 4 && bits.length < maxBits; i += 1) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);
    const padBytes = [0xec, 0x11];
    let padIdx = 0;
    while (bits.length < maxBits) { pushBits(padBytes[padIdx % 2], 8); padIdx += 1; }
    const rawData = [];
    for (let i = 0; i < bits.length; i += 8) {
      let b = 0;
      for (let k = 0; k < 8; k += 1) b = (b << 1) | bits[i + k];
      rawData.push(b);
    }
    const dataBlocks = [];
    const ecBlocks = [];
    let off = 0;
    for (let i = 0; i < g1Count; i += 1) {
      const blk = rawData.slice(off, off + g1Data); off += g1Data;
      dataBlocks.push(blk); ecBlocks.push(qrRsComputeEc(blk, ecPerBlock));
    }
    for (let i = 0; i < g2Count; i += 1) {
      const blk = rawData.slice(off, off + g2Data); off += g2Data;
      dataBlocks.push(blk); ecBlocks.push(qrRsComputeEc(blk, ecPerBlock));
    }
    const allBits = [];
    const maxBlkLen = Math.max(g1Data, g2Data);
    for (let col = 0; col < maxBlkLen; col += 1) {
      for (const blk of dataBlocks) {
        if (col < blk.length) for (let b = 7; b >= 0; b -= 1) allBits.push((blk[col] >>> b) & 1);
      }
    }
    for (let col = 0; col < ecPerBlock; col += 1) {
      for (const ec of ecBlocks) for (let b = 7; b >= 0; b -= 1) allBits.push((ec[col] >>> b) & 1);
    }
    const size = ver * 4 + 17;
    const isFunc = Array.from({ length: size }, () => new Uint8Array(size));
    const base = Array.from({ length: size }, () => new Uint8Array(size));
    const setF = (r, c, v) => {
      if (r < 0 || c < 0 || r >= size || c >= size) return;
      base[r][c] = v ? 1 : 0; isFunc[r][c] = 1;
    };
    const drawFinder = (r0, c0) => {
      for (let dr = -1; dr <= 7; dr += 1) {
        for (let dc = -1; dc <= 7; dc += 1) {
          const r = r0 + dr, c = c0 + dc;
          if (r < 0 || c < 0 || r >= size || c >= size) continue;
          const dark = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 &&
            (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
          setF(r, c, dark ? 1 : 0);
        }
      }
    };
    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);
    const aligns = QR_ALIGN_TABLE[ver] || [];
    for (const ar of aligns) {
      for (const ac of aligns) {
        if (isFunc[ar][ac]) continue;
        for (let dr = -2; dr <= 2; dr += 1) {
          for (let dc = -2; dc <= 2; dc += 1) {
            setF(ar + dr, ac + dc, (Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0)) ? 1 : 0);
          }
        }
      }
    }
    for (let i = 8; i < size - 8; i += 1) {
      if (!isFunc[6][i]) setF(6, i, i % 2 === 0 ? 1 : 0);
      if (!isFunc[i][6]) setF(i, 6, i % 2 === 0 ? 1 : 0);
    }
    setF(size - 8, 8, 1);
    for (let i = 0; i < 9; i += 1) {
      if (i !== 6) { isFunc[8][i] = 1; isFunc[i][8] = 1; }
    }
    for (let i = 0; i < 8; i += 1) {
      isFunc[8][size - 1 - i] = 1;
      isFunc[size - 1 - i][8] = 1;
    }
    if (ver >= 7) {
      const vb = qrVersionBits(ver);
      for (let i = 0; i < 18; i += 1) {
        const bit = (vb >>> i) & 1;
        setF(Math.floor(i / 3), size - 11 + (i % 3), bit);
        setF(size - 11 + (i % 3), Math.floor(i / 3), bit);
      }
    }
    let bitIdx = 0;
    let dirUp = true;
    for (let colRight = size - 1; colRight > 0; colRight -= 2) {
      if (colRight === 6) colRight = 5;
      for (let step = 0; step < size; step += 1) {
        const r = dirUp ? (size - 1 - step) : step;
        for (let dx = 0; dx < 2; dx += 1) {
          const c = colRight - dx;
          if (!isFunc[r][c]) {
            base[r][c] = bitIdx < allBits.length ? allBits[bitIdx] : 0;
            bitIdx += 1;
          }
        }
      }
      dirUp = !dirUp;
    }
    const maskFn = [
      (r, c) => (r + c) % 2 === 0,
      (r) => r % 2 === 0,
      (_, c) => c % 3 === 0,
      (r, c) => (r + c) % 3 === 0,
      (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
      (r, c) => ((r * c) % 2 + (r * c) % 3) === 0,
      (r, c) => (((r * c) % 2 + (r * c) % 3) % 2) === 0,
      (r, c) => (((r + c) % 2 + (r * c) % 3) % 2) === 0,
    ];
    let bestGrid = null;
    let bestPen = Infinity;
    for (let m = 0; m < 8; m += 1) {
      const g = base.map((row, r) => row.map((v, c) => (isFunc[r][c] ? v : (maskFn[m](r, c) ? (v ^ 1) : v))));
      const fb = qrFormatBits(m);
      for (let i = 0; i < 6; i += 1) g[i][8] = (fb >>> i) & 1;
      g[7][8] = (fb >>> 6) & 1;
      g[8][8] = (fb >>> 7) & 1;
      g[8][7] = (fb >>> 8) & 1;
      for (let i = 9; i < 15; i += 1) g[8][14 - i] = (fb >>> i) & 1;
      for (let i = 0; i < 8; i += 1) g[8][size - 1 - i] = (fb >>> i) & 1;
      for (let i = 8; i < 15; i += 1) g[size - 15 + i][8] = (fb >>> i) & 1;
      let pen = 0;
      for (let r = 0; r < size; r += 1) {
        let run = 1;
        for (let c = 1; c < size; c += 1) {
          if (g[r][c] === g[r][c - 1]) run += 1;
          else { if (run >= 5) pen += 3 + (run - 5); run = 1; }
        }
        if (run >= 5) pen += 3 + (run - 5);
      }
      for (let c = 0; c < size; c += 1) {
        let run = 1;
        for (let r = 1; r < size; r += 1) {
          if (g[r][c] === g[r - 1][c]) run += 1;
          else { if (run >= 5) pen += 3 + (run - 5); run = 1; }
        }
        if (run >= 5) pen += 3 + (run - 5);
      }
      if (pen < bestPen) { bestPen = pen; bestGrid = g; }
    }
    const quiet = 3;
    const total = size + quiet * 2;
    let paths = "";
    for (let r = 0; r < size; r += 1) {
      let c = 0;
      while (c < size) {
        if (bestGrid[r][c]) {
          let w = 1;
          while (c + w < size && bestGrid[r][c + w]) w += 1;
          paths += `M${c + quiet},${r + quiet}h${w}v1h-${w}z`;
          c += w;
        } else {
          c += 1;
        }
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="QR Code"><rect width="${total}" height="${total}" fill="#fff"/><path d="${paths}" fill="#0f172a"/></svg>`;
  }

  global.AttTotp = {
    encodeBase32,
    decodeBase32,
    generateSecret,
    formatSecretGrouped,
    importHmacKey,
    computeAtStep,
    verifyWindow,
    wrapPendingEnrollSecret,
    unwrapPendingEnrollSecret,
    buildAttendanceOtpAuthUri,
    encodeQrSvg,
  };
})(typeof window !== "undefined" ? window : globalThis);
