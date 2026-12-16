#!/usr/bin/env node
/**
 * quota-alert-line.js
 * ---------------------------------------------------------------------------
 * แจ้งเตือนโควตาข้อมูลทาง LINE — รันทุก 1 ชั่วโมงด้วย cron
 *
 * หลักการ
 *   1. เรียก report `quota_alert.pins` ผ่าน admin API (report engine)
 *      -> SQL กรอง revoked/หมดอายุให้แล้ว, คืน pin_code + quota + used
 *      -> แยกว่าแถวไหนเป็น MAC / PIN ปกติ ด้วย regex ฝั่งนี้:
 *           MAC -> 'MAC:' + hex 12 ตัว (companion channel ของ mac_credentials)
 *           PIN -> {Prefix 1-4}-{4-10}  (SUBJECT=mac = ค่าเริ่มต้น / pin = เฉพาะ PIN)
 *   2. คิด "เกณฑ์แจ้งเตือนถัดไป" เป็นจำนวน bytes (ไม่ใช่แค่ระดับ):
 *        รอบแรก      = NEAR_PCT% ของโควตา          เช่น 70% ของ 10 GB = 7 GB
 *        หลังเติม     = used_at_topup + NEAR_PCT% ของส่วนต่าง เช่น 7 + 70%×(15-7) = 12.6 GB
 *                       (ใช้ยอดที่เห็นก่อนเติมใน state — ไม่ใช่ยอดปัจจุบันในรายงาน)
 *        หลังเตือน 🟠 = เต็ม (used >= quota)
 *   3. แจ้งเมื่อยอดข้ามเกณฑ์ที่ยังไม่เคยแจ้ง — ไม่แจ้งซ้ำในรอบเดิม
 *      เติมโควตา = เริ่มรอบใหม่ (แนบ ♻️) · ยอดรีเซ็ต = เริ่มรอบใหม่
 *      ขึ้นเดือนใหม่ = ล้างเกณฑ์ + ตัวนับข้อความทั้งหมด
 *   4. ส่งรวมเป็นข้อความเดียวต่อรอบ + นับจำนวนข้อความที่ใช้ในเดือน (LINE quota)
 *      - ไม่มีอะไรต้องแจ้ง = ไม่เรียก LINE API เลย
 *      - ถึงเพดานข้อความ = ข้ามโดยไม่บันทึก state (การแจ้งจะไม่หายถาวร)
 *
 * การยืนยันตัวตน (เลือกด้วย env AUTH)
 *   AUTH=logto  LOGTO_ENDPOINT + LOGTO_CLIENT_ID + LOGTO_CLIENT_SECRET
 *               (+ LOGTO_RESOURCE / LOGTO_SCOPE ถ้า API ต้องการ)
 *   AUTH=token  ACCESS_TOKEN=<bearer ที่ยังไม่หมดอายุ>   (ใช้ทดสอบเร็ว ๆ)
 *   AUTH=db     DATABASE_URL=postgres://...             (ต่อ DB ตรง; ต้อง npm i pg)
 *
 * ทดสอบโดยไม่ต้องมี credential ใด ๆ
 *   node quota-alert-line.js --selftest
 *
 * ไม่มี dependency ภายนอก (ใช้ fetch ของ Node 18+)
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');

// ─────────────────────────────────────────────────────────────────────────────
// Config
// ─────────────────────────────────────────────────────────────────────────────

const RANK = { ok: 0, near: 1, full: 2 };

/**
 * โหลดไฟล์ .env แบบง่าย ๆ (ไม่ต้องใช้ dotenv)
 * - ค่าที่ export ไว้ในเครื่อง "ชนะ" ค่าในไฟล์เสมอ
 * - รองรับ comment (#), ค่าที่มีเครื่องหมายคำพูด, บรรทัดว่าง
 * - ตั้ง ENV_FILE=<path> เพื่อใช้ไฟล์อื่น
 */
function loadDotEnv(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return false;
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    const quoted =
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"));
    if (quoted) {
      value = value.slice(1, -1);
    } else {
      // ตัด comment ท้ายบรรทัด (เช่น KEY=value   # คำอธิบาย)
      // ทำเฉพาะค่าที่ไม่ได้ใส่เครื่องหมายคำพูด เพื่อไม่ตัด token ที่มี # อยู่ข้างใน
      value = value.replace(/\s+#.*$/, '').trim();
    }
    if (!(key in process.env)) process.env[key] = value;
  }
  return true;
}

const ENV_FILE = process.env.ENV_FILE || path.join(__dirname, '.env');
const ENV_LOADED = loadDotEnv(ENV_FILE);

const env = process.env;

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

const cfg = {
  apiBase: (env.API_BASE_URL || '').replace(/\/+$/, ''),
  // mac = แจ้งเตือนเฉพาะรหัสที่ขึ้นต้น MAC: (ค่าเริ่มต้น) | pin = เฉพาะรหัส PIN ปกติ
  // ทั้งสองโหมดใช้ report เดียวกัน (quota_alert.pins) แล้วกรองด้วย pattern
  subject: (env.SUBJECT || 'mac').toLowerCase() === 'pin' ? 'pin' : 'mac',
  reportName: env.REPORT_NAME || 'quota_alert.pins',
  patterns: {
    // MAC credential = companion channel ใน pin_codes: 'MAC:' + hex 12 ตัว (ไม่มี ':') — ตรงกับ
    // domain::mac::reserved_channel (is_reserved_mac_channel)
    mac: new RegExp(env.MAC_PATTERN || '^MAC:[0-9A-F]{12}$', 'i'),
    // PIN ปกติ = {Prefix 1-4 ตัว}-{4-10 ตัว} เช่น PIN-000123, A-1234
    pin: new RegExp(env.PIN_PATTERN || '^[A-Za-z0-9]{1,4}-[A-Za-z0-9]{4,10}$'),
  },
  pageSize: Math.min(Math.max(num(env.PAGE_SIZE, 500), 1), 500), // engine จำกัด 500
  nearPct: num(env.NEAR_PCT, 70),
  // นับ/จำกัดจำนวนข้อความ LINE ต่อเดือน (free plan มีเพดาน)
  msg: {
    maxPerMonth: Math.max(num(env.MAX_MSG_PER_MONTH, 0), 0), // 0 = ไม่จำกัด
    showCount: ['1', 'true', 'yes'].includes((env.SHOW_MSG_COUNT || '0').toLowerCase()),
    quotaApi: (env.LINE_QUOTA_API || 'https://api.line.me/v2/bot/message').replace(/\/+$/, ''),
  },
  // แจ้งเมื่อ "โควตาถูกเติม/เปลี่ยน" แม้ระดับใหม่จะต่ำกว่าเกณฑ์ (เปิดเป็นค่าเริ่มต้น)
  // ปิดด้วย NOTIFY_QUOTA_CHANGE=0 (เช่น ช่วงต่ออายุรายเดือนที่เปลี่ยนโควตาทุก PIN)
  notifyQuotaChange: !['0', 'false', 'no'].includes((env.NOTIFY_QUOTA_CHANGE || '1').toLowerCase()),
  auth: (env.AUTH || 'logto').toLowerCase(),
  accessToken: env.ACCESS_TOKEN || '',
  logto: {
    endpoint: (env.LOGTO_ENDPOINT || '').replace(/\/+$/, ''),
    clientId: env.LOGTO_CLIENT_ID || '',
    clientSecret: env.LOGTO_CLIENT_SECRET || '',
    resource: env.LOGTO_RESOURCE || '',
    scope: env.LOGTO_SCOPE || '',
    // /auth/refresh ไม่บอก expires_in -> ใช้ค่านี้เป็นอายุฝั่งเรา (วินาที)
    // ตั้งให้ < 1 ชั่วโมง เพื่อให้รอบ cron ถัดไปแลกใหม่เสมอ
    apiTtlSec: num(env.API_TOKEN_TTL_SEC, 2700),
  },
  refresh: {
    // logto = เรียก /oidc/token ตรง (ต้องมี client_secret ถ้า app เป็น confidential)
    // api   = ให้ backend แลกให้ที่ POST /auth/refresh (backend ถือ client_secret เอง)
    via: (env.REFRESH_VIA || 'api').toLowerCase(),
    token: env.REFRESH_TOKEN || '',
    tokenFile: env.REFRESH_TOKEN_FILE || path.join(__dirname, 'token-store.json'),
    clientId: env.LOGTO_CLIENT_ID || '',
    clientSecret: env.LOGTO_CLIENT_SECRET || '', // public client: ไม่ต้องใส่
    scope: env.LOGTO_SCOPE || '',
    resource: env.LOGTO_RESOURCE || '',
  },
  databaseUrl: env.DATABASE_URL || '',
  line: {
    token: env.LINE_CHANNEL_TOKEN || '',
    groupId: env.LINE_GROUP_ID || '',
    endpoint: env.LINE_ENDPOINT || 'https://api.line.me/v2/bot/message/push',
  },
  statePath: env.STATE_FILE || path.join(__dirname, 'state.json'),
  lockPath: env.LOCK_FILE || path.join(__dirname, '.quota-alert.lock'),
  dryRun: ['1', 'true', 'yes'].includes((env.DRY_RUN || '').toLowerCase()),
  verbose: ['1', 'true', 'yes'].includes((env.VERBOSE || '').toLowerCase()),
  displayTz: env.DISPLAY_TZ || 'Asia/Bangkok',
  httpTimeoutMs: num(env.HTTP_TIMEOUT_MS, 20000),
  envFile: ENV_LOADED ? ENV_FILE : null,
};

// ─────────────────────────────────────────────────────────────────────────────
// Utilities
// ─────────────────────────────────────────────────────────────────────────────

function log(...args) {
  console.error(new Date().toISOString(), ...args);
}

function debug(...args) {
  if (cfg.verbose) log('[debug]', ...args);
}

/** 1e9 = 1 GB (ฐานเดียวกับ backend ที่ใช้โควตาเป็น MB/1000) */
function gb(bytes) {
  return (Number(bytes || 0) / 1e9).toFixed(2);
}

function pct(row) {
  const quota = Number(row.quota_bytes || 0);
  const used = Number(row.used_bytes || 0);
  if (!(quota > 0)) return null;
  return (used * 100) / quota;
}

function stamp(date = new Date()) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: cfg.displayTz,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

async function fetchJson(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.httpTimeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const text = await res.text();
    let body;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    if (!res.ok) {
      const message = typeof body === 'string' ? body : JSON.stringify(body);
      throw new Error(`HTTP ${res.status} ${res.statusText} — ${url} — ${String(message).slice(0, 400)}`);
    }
    return body;
  } finally {
    clearTimeout(timer);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Auth
// ─────────────────────────────────────────────────────────────────────────────

// ─── Refresh-token store (Logto หมุน refresh token ทุกครั้ง) ─────────────────
//
// token-store.json: { refresh_token, access_token, expires_at, updated_at }
// - เขียนแบบ atomic + chmod 600 (ไฟล์มีข้อมูลที่ใช้ขอ token ได้)
// - ถ้า access_token ยังไม่หมดอายุ (>2 นาที) ใช้ซ้ำ — ไม่ rotate โดยไม่จำเป็น
// - ถ้าต้อง refresh: บันทึก token ชุดใหม่ "ทันทีก่อน" เรียก API ใด ๆ
//   เพราะ refresh token เก่าจะถูกยกเลิกทันทีเมื่อใช้

function loadTokenStore() {
  try {
    const raw = fs.readFileSync(cfg.refresh.tokenFile, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (err) {
    if (err.code !== 'ENOENT') log('อ่าน token store ไม่ได้:', err.message);
    return {};
  }
}

function saveTokenStore(store) {
  const dir = path.dirname(cfg.refresh.tokenFile);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${cfg.refresh.tokenFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, cfg.refresh.tokenFile);
  try {
    fs.chmodSync(cfg.refresh.tokenFile, 0o600);
  } catch {
    /* ignore (บาง FS ไม่รองรับ) */
  }
}

async function refreshAccessToken() {
  const store = loadTokenStore();
  const now = Date.now();

  // ยังใช้ได้อยู่ -> ใช้ซ้ำ ไม่ rotate
  if (store.access_token && store.expires_at && store.expires_at - now > 120_000) {
    debug('ใช้ access_token ที่ยังไม่หมดอายุ (เหลือ', Math.round((store.expires_at - now) / 1000), 'วินาที)');
    return store.access_token;
  }

  const refreshToken = store.refresh_token || cfg.refresh.token;
  if (!refreshToken) {
    throw new Error(
      'ไม่มี refresh token — ตั้ง REFRESH_TOKEN ใน .env หรือรัน: node quota-alert-line.js --set-refresh-token <token>',
    );
  }

  // ── โหมด api: ให้ backend แลก token ให้ (backend ถือ client_secret เอง) ──
  // ใช้เมื่อ app ใน Logto เป็น confidential และเราไม่มี client_secret
  if (cfg.refresh.via === 'api') {
    if (!cfg.apiBase) throw new Error('REFRESH_VIA=api ต้องตั้ง API_BASE_URL');
    let body;
    try {
      body = await fetchJson(`${cfg.apiBase}/auth/refresh`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ refresh_token: refreshToken }),
      });
    } catch (err) {
      const msg = String(err.message);
      if (msg.includes('invalid_grant')) {
        throw new Error(
          'Logto ปฏิเสธ refresh token (invalid_grant) — เกิดได้ 3 อย่าง:\n' +
            '   1) token ถูกใช้/rotate ไปแล้ว (ก็อปมาจากแท็บที่ยังเปิดอยู่ → ขอใหม่จาก session ที่จะปิดทันที)\n' +
            '   2) token มาจาก Logto tenant/client คนละตัวกับ API นี้ (ตรวจด้วย --token-info)\n' +
            '   3) token หมดอายุ หรือ session ถูก revoke (logout/เปลี่ยนรหัส)\n' +
            `   ต้นฉบับ: ${msg.slice(0, 220)}`,
        );
      }
      throw new Error(`แลก token ผ่าน API ไม่สำเร็จ (${msg.slice(0, 240)})`);
    }
    if (!body || !body.access_token) {
      throw new Error(`/auth/refresh ไม่คืน access_token: ${JSON.stringify(body).slice(0, 300)}`);
    }
    saveTokenStore({
      refresh_token: body.refresh_token || refreshToken,
      access_token: body.access_token,
      expires_at: Date.now() + Math.max(60, cfg.refresh.apiTtlSec) * 1000,
      updated_at: new Date().toISOString(),
    });
    debug('แลก token ผ่าน API สำเร็จ — บันทึกชุดใหม่แล้ว');
    return body.access_token;
  }

  const { endpoint, clientId, clientSecret, resource, scope } = { endpoint: cfg.logto.endpoint, ...cfg.refresh };
  if (!endpoint || !clientId) {
    throw new Error('AUTH=refresh ต้องตั้ง LOGTO_ENDPOINT และ LOGTO_CLIENT_ID');
  }

  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId,
  });
  if (resource) form.set('resource', resource);
  if (scope) form.set('scope', scope);

  const headers = { 'content-type': 'application/x-www-form-urlencoded' };
  if (clientSecret) {
    headers.authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
  }

  let body;
  try {
    body = await fetchJson(`${endpoint}/oidc/token`, { method: 'POST', headers, body: form.toString() });
  } catch (err) {
    throw new Error(
      `refresh ไม่สำเร็จ (${err.message}) — ถ้าเป็น invalid_grant แปลว่า refresh token ถูกใช้ไปแล้ว/หมดอายุ ต้องขอใหม่`,
    );
  }
  if (!body || !body.access_token) {
    throw new Error(`Logto ไม่คืน access_token: ${JSON.stringify(body).slice(0, 300)}`);
  }

  // ⚠️ บันทึกทันที: refresh token เก่าใช้ไม่ได้แล้ว
  saveTokenStore({
    refresh_token: body.refresh_token || refreshToken,
    access_token: body.access_token,
    expires_at: Date.now() + (Number(body.expires_in) || 300) * 1000,
    updated_at: new Date().toISOString(),
  });
  debug('refresh สำเร็จ — บันทึก token ชุดใหม่แล้ว (expires_in =', body.expires_in, ')');
  return body.access_token;
}

async function getAccessToken() {
  if (cfg.auth === 'token') {
    if (!cfg.accessToken) throw new Error('AUTH=token ต้องตั้ง ACCESS_TOKEN');
    return cfg.accessToken;
  }

  if (cfg.auth === 'logto') {
    const { endpoint, clientId, clientSecret, resource, scope } = cfg.logto;
    if (!endpoint || !clientId || !clientSecret) {
      throw new Error('AUTH=logto ต้องตั้ง LOGTO_ENDPOINT, LOGTO_CLIENT_ID, LOGTO_CLIENT_SECRET');
    }
    const form = new URLSearchParams({ grant_type: 'client_credentials' });
    if (resource) form.set('resource', resource);
    if (scope) form.set('scope', scope);

    const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    const body = await fetchJson(`${endpoint}/oidc/token`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${basic}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
    });
    if (!body || !body.access_token) {
      throw new Error(`Logto ไม่คืน access_token: ${JSON.stringify(body).slice(0, 300)}`);
    }
    debug('ได้ Logto token แล้ว (expires_in =', body.expires_in, ')');
    return body.access_token;
  }

  if (cfg.auth === 'refresh') return refreshAccessToken();

  if (cfg.auth === 'db') return null; // ไม่ต้องใช้ token

  throw new Error(`AUTH ไม่รู้จัก: ${cfg.auth} (เลือก refresh | logto | token | db)`);
}

// ─────────────────────────────────────────────────────────────────────────────
// ตัวตนที่ token ใช้อยู่: GET /admin/get-me
// ─────────────────────────────────────────────────────────────────────────────

async function whoami(print = true) {
  if (cfg.auth === 'db') {
    if (print) console.log('ℹ️  โหมด db ไม่มีตัวตนผู้ใช้ (ต่อฐานข้อมูลตรง)');
    return null;
  }
  if (!cfg.apiBase) throw new Error('ต้องตั้ง API_BASE_URL');

  const token = await getAccessToken();
  const me = await fetchJson(`${cfg.apiBase}/admin/get-me`, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
  });

  if (print) {
    console.log(`👤 ${me.email || '(ไม่มีอีเมล)'} · role=${me.role ?? '-'} · id=${me.id ?? '-'}`);
  }
  return me;
}

// ─────────────────────────────────────────────────────────────────────────────
// Data source
// ─────────────────────────────────────────────────────────────────────────────

/** เรียก report ผ่าน admin API ทีละหน้า จนครบ `total` */
async function fetchViaReport(token) {
  if (!cfg.apiBase) throw new Error('ต้องตั้ง API_BASE_URL');

  const rows = [];
  let page = 1;
  let total = Infinity;

  while (rows.length < total) {
    const body = await fetchJson(`${cfg.apiBase}/admin/reports/${cfg.reportName}/run`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ params: {}, page, page_size: cfg.pageSize }),
    }).catch((err) => {
      if (String(err.message).includes('404')) {
        throw new Error(
          `รายงาน '${cfg.reportName}' ยังไม่มีในฐานข้อมูลของ API นี้ (404)\n` +
            '   วิธีแก้: รัน register-report.sql กับ DB ที่ API ตัวนี้ใช้\n' +
            '     psql "$DATABASE_URL" -f register-report.sql\n' +
            `   ตรวจว่าเข้าแล้ว: psql "$DATABASE_URL" -c "select name from report_query where name='${cfg.reportName}'"\n` +
            '   ⚠️ ต้องเป็น DB ของ environment เดียวกับ API_BASE_URL ' + `(${cfg.apiBase})`,
        );
      }
      throw err;
    });

    const batch = Array.isArray(body?.data) ? body.data : [];
    total = Number(body?.total ?? batch.length);
    rows.push(...batch);
    debug(`page ${page}: ได้ ${batch.length} แถว (สะสม ${rows.length}/${total})`);

    if (batch.length === 0) break;
    page += 1;
  }

  return rows;
}

/** โหมดสำรอง: ต่อ DB ตรง (อ่านอย่างเดียว) */
async function fetchViaDatabase() {
  if (!cfg.databaseUrl) throw new Error('AUTH=db ต้องตั้ง DATABASE_URL');

  let pg;
  try {
    pg = require('pg');
  } catch {
    throw new Error('AUTH=db ต้องติดตั้งไดรเวอร์ก่อน: npm install pg');
  }

  const sqlFile = path.join(__dirname, 'quota-alert.pins.sql');
  const raw = fs.readFileSync(sqlFile, 'utf8');
  const sql = raw
    .replace(/^\s*--.*$/gm, '')            // ตัดคอมเมนต์
    .replace(/:_limit/g, '$1')
    .replace(/:_offset/g, '$2');

  const client = new pg.Client({ connectionString: cfg.databaseUrl });
  await client.connect();
  try {
    const all = [];
    let offset = 0;
    for (;;) {
      const { rows } = await client.query(sql, [cfg.pageSize, offset]);
      all.push(...rows);
      if (rows.length < cfg.pageSize) break;
      offset += cfg.pageSize;
    }
    return all;
  } finally {
    await client.end();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ระดับ + การตัดสินใจแจ้ง
// ─────────────────────────────────────────────────────────────────────────────

/** เดือนปัจจุบันตาม DISPLAY_TZ (Asia/Bangkok) — ใช้เป็นกุญแจรีเซ็ตรายเดือน */
const MONTH_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: cfg.displayTz,
  year: 'numeric',
  month: '2-digit',
});

function monthKey(date = new Date()) {
  // en-CA ให้รูปแบบ YYYY-MM-DD
  return MONTH_FMT.format(date).slice(0, 7);
}

/**
 * ระดับของแถวหนึ่ง (ใช้แสดงผล 🔴/🟠 + จัดกลุ่ม)
 * - เทียบด้วยจำนวนเต็ม (used*100 >= quota*70) เพื่อไม่ให้ทศนิยมทำเกณฑ์เพี้ยน
 * - คืน null เมื่อ quota_bytes <= 0 (คิด % ไม่ได้)
 */
function levelOf(row, nearPct = cfg.nearPct) {
  const quota = Number(row.quota_bytes || 0);
  const used = Number(row.used_bytes || 0);
  if (!(quota > 0)) return null;
  if (used >= quota) return 'full';
  if (used * 100 >= quota * nearPct) return 'near';
  return 'ok';
}

/**
 * แยกรหัสหนึ่งตัวว่าเป็น MAC หรือ PIN ปกติ
 *   MAC  -> 'MAC:' + hex 12 ตัว (companion channel ของ mac_credentials)
 *   pin  -> {Prefix 1-4}-{4-10}  เช่น PIN-000123
 *   other-> รูปแบบอื่น (ไม่ถูกนับในโหมดไหน เว้นแต่จะแก้ pattern)
 */
function classify(code) {
  const value = String(code || '').trim();
  if (cfg.patterns.mac.test(value)) return 'mac';
  if (cfg.patterns.pin.test(value)) return 'pin';
  return 'other';
}

/** แถวนี้อยู่ในโหมดที่กำลังแจ้งเตือนหรือไม่ */
function matchesSubject(row) {
  return classify(row.pin_code) === cfg.subject;
}

/**
 * ชื่อที่แสดงในข้อความ LINE
 *   โหมด mac: ตัด 'MAC:' แล้วใส่ ':' คั่นทุก 2 ตัว -> AA:BB:CC:DD:EE:FF (อ่านง่าย)
 *   โหมด pin: ใช้รหัสเต็มตามเดิม
 */
function labelOf(row) {
  const code = String(row.pin_code ?? '');
  if (cfg.subject !== 'mac') return code;
  const hex = code.replace(/^MAC:/i, '').toUpperCase();
  if (!/^[0-9A-F]{12}$/.test(hex)) return code;
  return hex.match(/.{2}/g).join(':');
}

/** กุญแจใน state: ใช้รหัสจริงใน DB (ตัวพิมพ์ใหญ่) — ไม่ขึ้นกับรูปแบบที่แสดง */
function keyOf(row) {
  return String(row.pin_code ?? '').trim().toUpperCase();
}

/**
 * เกณฑ์แจ้งเตือน "รอบแรก" ของโควตาหนึ่งก้อน = nearPct% ของโควตาทั้งก้อน
 * เช่น 10 GB -> 7 GB (nearPct = 70)
 */
function initialMilestone(row, nearPct = cfg.nearPct) {
  const quota = Number(row.quota_bytes || 0);
  return Math.floor((Number(nearPct) / 100) * quota);
}

/**
 * เกณฑ์แจ้งเตือน "หลังเติมโควตา" = ยอดที่ใช้อยู่ + nearPct% ของส่วนที่เหลือ
 *
 * ตัวอย่าง (ตรงกับที่ผู้ใช้กำหนด):
 *   ก่อนเติม  used 7 / quota 10  -> เตือนรอบที่ 1 ที่ 7 GB
 *   เติม +5   -> quota 15, used 7 -> เกณฑ์ใหม่ = 7 + 70% ของ (15-7) = 7 + 5.6 = 12.6 GB
 *   เตือนรอบที่ 2 ที่ 12.6/15 GB (84%)
 *
 * สำคัญ: ฐานต้องเป็น "ยอดที่ใช้ตอนเติม" (baseUsed) ไม่ใช่ยอดปัจจุบัน
 * เพราะ cron อาจเห็นการเติมช้ากว่าที่เติมจริง (ระหว่างนั้นมีคนใช้เพิ่ม)
 *   เช่น เติมตอน 10/10 (+10 -> quota 20) ถ้าไปคิดที่ยอด 17 -> 19.1 GB (ผิด)
 *   แต่ถ้าใช้ baseUsed = 10 -> 10 + 70% ของ 10 = 17 GB (ถูกต้อง)
 */
function postTopupMilestone(row, nearPct = cfg.nearPct, baseUsed = null) {
  const quota = Number(row.quota_bytes || 0);
  const used =
    baseUsed === null || baseUsed === undefined ? Number(row.used_bytes || 0) : Number(baseUsed);
  const remaining = Math.max(quota - used, 0);
  return Math.floor(used + (Number(nearPct) / 100) * remaining);
}

/**
 * กันปัญหา "รายงานคืนหลายแถวต่อรหัสเดียว"
 * (เช่น เจ้าของมี quota node ที่ is_primary = true มากกว่า 1 แถว)
 *
 * ถ้าไม่กัน: state เก็บได้แค่แถวสุดท้าย -> ชั่วโมงถัดไปเจออีกแถวที่ยอดต่างกัน
 * ถูกตีความเป็น "ยอดรีเซ็ต" -> ล้าง flag -> แจ้งซ้ำทุกชั่วโมง
 *
 * เลือกเก็บแถวที่ "แย่ที่สุด" (used/quota สูงสุด) เพื่อไม่ให้พลาดการแจ้งเตือน
 */
function dedupeRows(rows) {
  const byKey = new Map();
  const duplicateKeys = new Set();

  for (const row of rows) {
    const key = keyOf(row);
    if (!key) continue;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, row);
      continue;
    }
    duplicateKeys.add(key);
    const pctOf = (r) => {
      const q = Number(r.quota_bytes || 0);
      return q > 0 ? Number(r.used_bytes || 0) / q : -1;
    };
    const nextPct = pctOf(row);
    const prevPct = pctOf(prev);
    if (nextPct > prevPct || (nextPct === prevPct && Number(row.quota_bytes || 0) > Number(prev.quota_bytes || 0))) {
      byKey.set(key, row);
    }
  }

  return { rows: [...byKey.values()], duplicateKeys: [...duplicateKeys] };
}

/**
 * เทียบกับ state เดิม -> รายการที่ต้องแจ้ง + state ใหม่
 *
 * กติกา (state v2 — เก็บ "เกณฑ์ถัดไป" ไม่ใช่แค่ระดับ):
 *  - ยอดยังไม่ถึงเกณฑ์                      -> เงียบ
 *  - ยอด >= เกณฑ์ (และยังไม่เคยเตือน)        -> แจ้ง 🟠 + เลื่อนเกณฑ์ถัดไปเป็น "เต็ม"
 *  - ยอด >= โควตา (และยังไม่เคยเตือนเต็ม)     -> แจ้ง 🔴
 *  - โควตาเพิ่ม (เติม)                      -> เริ่มรอบใหม่: เกณฑ์ = used + nearPct% ของส่วนต่าง
 *  - โควตาลด / ยอดรีเซ็ต                    -> เริ่มรอบใหม่ด้วยเกณฑ์ nearPct% ของโควตา
 *  - ขึ้นเดือนใหม่ (month เปลี่ยน)            -> ล้าง state ทั้งหมด (รวมตัวนับข้อความ)
 *
 * ต้องเก็บ `quota_bytes` + `used_bytes` ใน state ด้วย ไม่งั้นแยก "เติมโควตา"
 * ออกจาก "ยอดรีเซ็ต" ไม่ได้
 */
function plan(rows, prevState, nearPct = cfg.nearPct) {
  const month = monthKey();
  const sameMonth = Boolean(prevState) && prevState.month === month;
  // รองรับ state v1 (ไม่มี month/items): ใช้ `pins` เดิมต่อ ถ้าเป็นเดือนเดียวกัน
  const legacyItems = prevState && !prevState.month && prevState.pins ? prevState.pins : null;
  const prevItems = (sameMonth && (prevState.items || prevState.pins)) || legacyItems || {};

  const next = {
    version: 2,
    month,
    updated_at: new Date().toISOString(),
    items: {},
    msg: sameMonth && prevState.msg ? { ...prevState.msg } : { month, sent: 0 },
  };
  const transitions = [];
  const quotaChanges = [];

  for (const row of rows) {
    const key = keyOf(row);
    if (!key) continue;

    const level = levelOf(row, nearPct);
    if (!level) continue; // ไม่มีโควตา คิด % ไม่ได้ -> ข้าม

    const quota = Number(row.quota_bytes || 0);
    const used = Number(row.used_bytes || 0);
    const prev = prevItems[key] || null;

    const prevQuota = prev && prev.quota_bytes != null ? Number(prev.quota_bytes) : null;
    const prevUsed = prev && prev.used_bytes != null ? Number(prev.used_bytes) : null;
    const quotaChanged = prevQuota !== null && prevQuota !== quota;
    // ต้องลดเกินครึ่งถึงถือว่า "รอบใหม่" (เดิม 10% ไวเกินไป ทำให้แถวซ้ำปลดล็อก flag)
    const usageReset = prevUsed !== null && prevUsed > 0 && used < prevUsed * 0.5;

    let firedWarn = prev ? Boolean(prev.fired_warn) : false;
    let firedFull = prev ? Boolean(prev.fired_full) : false;
    let milestone;

    if (!prev || quotaChanged || usageReset) {
      // เริ่มรอบใหม่ทั้งหมด
      firedWarn = false;
      firedFull = false;
      milestone = quotaChanged && quota > prevQuota
        ? postTopupMilestone(row, nearPct, prevUsed) // เติม -> เกณฑ์จากยอดที่เห็นก่อนเติม (ไม่ใช่ยอดปัจจุบัน)
        : initialMilestone(row, nearPct);  // รอบแรก/รีเซ็ต -> nearPct% ของโควตา
    } else {
      milestone = prev.milestone_bytes != null
        ? Number(prev.milestone_bytes)
        : initialMilestone(row, nearPct);
    }

    let level2 = null;
    if (used >= quota && !firedFull) {
      firedFull = true;
      firedWarn = true;
      level2 = 'full';
    } else if (used >= milestone && !firedWarn) {
      firedWarn = true;
      level2 = 'near';
    }

    if (cfg.verbose) {
      log(
        `  · ${key} level=${level} used=${gb(used)}/${gb(quota)} GB ` +
          `milestone=${gb(milestone)} fired_w=${firedWarn} fired_f=${firedFull}` +
          `${quotaChanged ? ' quotaChanged' : ''}${usageReset ? ' usageReset' : ''}` +
          ` -> ${level2 || 'silent'}`,
      );
    }

    const triggeredAt = level2 ? milestone : null;
    // เก็บเกณฑ์ของรอบนี้ไว้ก่อน — ถ้าแจ้งแล้ว ตัวแปร milestone จะถูกตั้งเป็น quota
    const roundMilestone = milestone;
    if (level2) {
      // หลังเตือนแล้ว เกณฑ์ถัดไปคือ "เต็ม" (โควตาก้อนนี้)
      milestone = quota;
    }

    next.items[key] = {
      label: labelOf(row),
      level,
      quota_bytes: quota,
      used_bytes: used,
      milestone_bytes: milestone,
      fired_warn: firedWarn,
      fired_full: firedFull,
      at: new Date().toISOString(),
    };

    if (quotaChanged) {
      quotaChanges.push({ row, level, prevQuota, quota, milestone: roundMilestone });
    }

    if (level2) {
      transitions.push({
        row,
        level: level2,
        before: (prev && prev.level) || 'ok',
        reason: quotaChanged ? 'quota_changed' : usageReset || !prev ? 'new_cycle' : 'level_up',
        milestone: triggeredAt,          // เกณฑ์ที่ทำให้แจ้งรอบนี้
        next_milestone: milestone,        // เกณฑ์ถัดไป (ปกติ = เต็ม)
      });
    }
  }

  return { transitions, quotaChanges, next };
}

// ─────────────────────────────────────────────────────────────────────────────
// ข้อความ — จัดกลุ่มตาม "เรือ" ก่อน แล้วค่อยแยก 🔴 หมดแล้ว / 🟠 ใกล้หมด ภายในเรือ
// ─────────────────────────────────────────────────────────────────────────────

/** ชื่อเรือที่ใช้แสดง (ถ้าไม่มีชื่อ ใช้ vessel_id หรือ "ไม่ระบุเรือ") */
function vesselLabel(row) {
  if (row.vessel_name) return String(row.vessel_name);
  if (row.vessel_id !== null && row.vessel_id !== undefined) return `เรือ #${row.vessel_id}`;
  return 'ไม่ระบุเรือ';
}

/** หมายเหตุย่อ: ตัดที่ 40 ตัวอักษร (กันข้อความบวม) */
function remarkOf(row) {
  const raw = row.remark ? String(row.remark).trim().replace(/\s+/g, ' ') : '';
  if (!raw) return '';
  return raw.length > 40 ? `${raw.slice(0, 39)}…` : raw;
}

/**
 * บรรทัดของ PIN หนึ่งรายการ (มี indent อยู่ใต้หัวข้อเรือ)
 * รูปแบบ: <สี> <PIN> · <remark> · <used>/<quota> GB (<pct>)
 * สีบอกระดับ (🔴 หมดแล้ว / 🟠 ใกล้หมด) — ไม่ต้องมีคำกำกับหน้า PIN
 */
function lineFor(entry) {
  const { row, level } = entry;
  const icon = level === 'full' ? '🔴' : '🟠';
  const p = pct(row);
  const pctText = p === null ? '-' : `${p.toFixed(1)}%`;
  const remark = remarkOf(row);
  const parts = [labelOf(row), remark, `${gb(row.used_bytes)}/${gb(row.quota_bytes)} GB (${pctText})`]
    .filter(Boolean);
  return `  ${icon} ${parts.join(' · ')}`;
}

function buildMessage(transitions, now = new Date(), quotaChanges = [], msgInfo = null) {
  const showChanges = cfg.notifyQuotaChange && quotaChanges.length > 0;
  if (transitions.length === 0 && !showChanges) return null;

  // 1) จัดกลุ่มตามเรือ
  const groups = new Map();
  for (const entry of transitions) {
    const label = vesselLabel(entry.row);
    if (!groups.has(label)) groups.set(label, { label, weight: 0, items: [] });
    const group = groups.get(label);
    group.items.push(entry);
    group.weight = Math.max(group.weight, RANK[entry.level]); // ให้เรือที่มี "หมดแล้ว" ขึ้นก่อน
  }

  // 2) เรียงเรือ: severity มากก่อน แล้วตามชื่อ
  const ordered = [...groups.values()].sort(
    (a, b) => b.weight - a.weight || a.label.localeCompare(b.label, 'th'),
  );

  const lines = [`📊 แจ้งเตือนโควตาข้อมูล — ${stamp(now)}`];
  let fullCount = 0;
  let nearCount = 0;

  for (const group of ordered) {
    // ภายในเรือ: 🔴 ก่อน 🟠 แล้วเรียงตามชื่อ/รหัส
    group.items.sort(
      (a, b) => RANK[b.level] - RANK[a.level] || labelOf(a.row).localeCompare(labelOf(b.row)),
    );

    const vesselFull = group.items.filter((t) => t.level === 'full').length;
    const vesselNear = group.items.length - vesselFull;
    fullCount += vesselFull;
    nearCount += vesselNear;

    const badge = [vesselFull ? `🔴 ${vesselFull}` : '', vesselNear ? `🟠 ${vesselNear}` : ''].filter(Boolean).join(' · ');
    lines.push('', `🚢 ${group.label} (${badge})`);
    for (const entry of group.items) lines.push(lineFor(entry));
  }

  if (transitions.length) {
    lines.push('', `รวม 🔴 หมดแล้ว ${fullCount} · 🟠 ใกล้หมด ${nearCount} รายการ`);
  }

  if (showChanges) {
    lines.push('', `♻️ ปรับโควตา ${quotaChanges.length} รายการ`);
    for (const c of quotaChanges) {
      const remark = remarkOf(c.row);
      const head = [labelOf(c.row), remark].filter(Boolean).join(' · ');
      lines.push(
        `  • ${head} · ${gb(c.prevQuota)} → ${gb(c.quota)} GB` +
          (c.level === 'ok' ? '' : ` (ตอนนี้ ${pct(c.row) === null ? '-' : pct(c.row).toFixed(1) + '%'})`),
      );
    }
  }

  if (msgInfo && cfg.msg.showCount) {
    const limit = msgInfo.max > 0 ? `/${msgInfo.max}` : '';
    lines.push('', `📨 เดือนนี้ส่งแล้ว ${msgInfo.sent}${limit} ข้อความ`);
  }

  return lines.join('\n').trimEnd();
}

/** แบ่งข้อความยาวเกิน 4500 ตัวอักษร (LINE จำกัด 5000/ข้อความ, 5 ข้อความ/ครั้ง) */
function chunkMessage(text, limit = 4500) {
  if (text.length <= limit) return [text];

  const chunks = [];
  let current = '';
  for (const line of text.split('\n')) {
    if ((current + '\n' + line).length > limit) {
      if (current) chunks.push(current);
      current = line;
    } else {
      current = current ? `${current}\n${line}` : line;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

// ─────────────────────────────────────────────────────────────────────────────
// LINE
// ─────────────────────────────────────────────────────────────────────────────

/**
 * ถาม LINE ว่าเดือนนี้ใช้โควตาข้อความไปเท่าไร
 *   GET /v2/bot/message/quota             -> { type: 'limited'|'none', value }
 *   GET /v2/bot/message/quota/consumption -> { totalUsage }
 * คืน { limit, used, remaining } — limit = null แปลว่าแผนไม่จำกัด
 * (เรียกได้เฉพาะเมื่อมี LINE_CHANNEL_TOKEN)
 */
async function lineQuota() {
  if (!cfg.line.token) throw new Error('ต้องมี LINE_CHANNEL_TOKEN ก่อนจึงจะอ่านโควตาข้อความได้');
  const headers = { authorization: `Bearer ${cfg.line.token}` };
  const [quota, consumption] = await Promise.all([
    fetchJson(`${cfg.msg.quotaApi}/quota`, { headers }),
    fetchJson(`${cfg.msg.quotaApi}/quota/consumption`, { headers }),
  ]);
  const limit = quota && quota.type === 'limited' ? Number(quota.value) : null;
  const used = Number((consumption && consumption.totalUsage) || 0);
  return { limit, used, remaining: limit === null ? null : Math.max(limit - used, 0) };
}

async function pushLine(text) {
  if (cfg.dryRun) {
    log('[dry-run] ข้อความที่จะส่ง:\n' + text);
    return 0;
  }
  if (!cfg.line.token || !cfg.line.groupId) {
    const missing = [!cfg.line.token && 'LINE_CHANNEL_TOKEN', !cfg.line.groupId && 'LINE_GROUP_ID']
      .filter(Boolean)
      .join(', ');
    throw new Error(
      `ยังไม่ได้ตั้ง ${missing} — ตรวจไฟล์ ${ENV_FILE} (ต้องมีบรรทัด ${missing}=...) ` +
      'หรือ export ค่าในเครื่องก่อนรัน',
    );
  }

  const chunks = chunkMessage(text).slice(0, 5);
  const messages = chunks.map((chunk) => ({ type: 'text', text: chunk }));

  await fetchJson(cfg.line.endpoint, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${cfg.line.token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ to: cfg.line.groupId, messages }),
  });
  log(`ส่ง LINE สำเร็จ (${messages.length} ข้อความ)`);
  return messages.length;
}

// ─────────────────────────────────────────────────────────────────────────────
// State + lock
// ─────────────────────────────────────────────────────────────────────────────

/**
 * ตรวจว่า state ที่อ่านมา "ใช้ได้" ไหม
 *
 * เผลอเช็คแค่ `pins` (คีย์ของ state v1) มาก่อน ทำให้ state v2 (คีย์ `items`)
 * ถูกมองว่า "ว่าง" ทุกรอบ -> prev = null -> แจ้งซ้ำทุกชั่วโมง
 */
function normalizeState(parsed) {
  const empty = { version: 2, items: {} };
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
  if (!parsed.items && !parsed.pins) return empty; // ไม่มีข้อมูลรายการเลย = เริ่มใหม่
  return parsed;
}

function loadState() {
  try {
    const raw = fs.readFileSync(cfg.statePath, 'utf8');
    return normalizeState(JSON.parse(raw));
  } catch (err) {
    if (err.code !== 'ENOENT') log('อ่าน state ไม่ได้ จะเริ่มใหม่:', err.message);
    return { version: 2, items: {} };
  }
}

function saveState(state) {
  const dir = path.dirname(cfg.statePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${cfg.statePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, cfg.statePath); // atomic
}

function acquireLock() {
  const dir = path.dirname(cfg.lockPath);
  fs.mkdirSync(dir, { recursive: true });

  try {
    const fd = fs.openSync(cfg.lockPath, 'wx');
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
    return true;
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    // lock ค้างเกิน 10 นาที (รอบก่อนตายกลางทาง) -> เก็บกวาดแล้วลองใหม่
    const ageMs = Date.now() - fs.statSync(cfg.lockPath).mtimeMs;
    if (ageMs > 10 * 60 * 1000) {
      log('พบ lock ค้าง', Math.round(ageMs / 1000), 'วินาที — ลบทิ้งแล้วรันต่อ');
      fs.unlinkSync(cfg.lockPath);
      return acquireLock();
    }
    return false;
  }
}

function releaseLock() {
  try {
    fs.unlinkSync(cfg.lockPath);
  } catch {
    /* ไม่มีก็ไม่เป็นไร */
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Main
// ─────────────────────────────────────────────────────────────────────────────

async function fetchRows() {
  if (cfg.auth === 'db') return fetchViaDatabase();
  const token = await getAccessToken();
  return fetchViaReport(token);
}

async function main() {
  if (!acquireLock()) {
    log('ข้ามรอบนี้: รอบก่อนยังทำงานอยู่ (lock)');
    return 0;
  }

  try {
    const month = monthKey();
    const prev = loadState();
    const monthRolled = Boolean(prev.month) && prev.month !== month;
    if (monthRolled) {
      log(`ขึ้นเดือนใหม่ ${month} — ล้างเกณฑ์แจ้งเตือนและตัวนับข้อความของเดือนก่อน`);
    }

    const all = await fetchRows();
    const filtered = all.filter(matchesSubject);
    const { rows, duplicateKeys } = dedupeRows(filtered);
    if (duplicateKeys.length) {
      log(
        `⚠️  พบรหัสซ้ำในรายงาน ${duplicateKeys.length} รหัส ` +
          `(${duplicateKeys.slice(0, 5).join(', ')}${duplicateKeys.length > 5 ? ', …' : ''}) — ใช้แถวที่ใช้ % สูงสุด`,
      );
    }
    const counts = all.reduce((acc, row) => {
      const kind = classify(row.pin_code);
      acc[kind] = (acc[kind] || 0) + 1;
      return acc;
    }, {});
    log(
      `ดึงข้อมูลได้ ${all.length} แถว — ใช้โหมด ${cfg.subject} ${rows.length} แถว ` +
        `(MAC ${counts.mac || 0}, PIN ${counts.pin || 0}, รูปแบบอื่น ${counts.other || 0})`,
    );

    const { transitions, quotaChanges, next } = plan(rows, prev);
    const byQuota = transitions.filter((t) => t.reason === 'quota_changed').length;
    log(
      `ต้องแจ้ง ${transitions.length} รายการ (full ${transitions.filter((t) => t.level === 'full').length}, ` +
        `near ${transitions.filter((t) => t.level === 'near').length}` +
        (byQuota ? `, จากการเปลี่ยนโควตา ${byQuota}` : '') +
        ')',
    );

    if (quotaChanges.length) {
      log(`ตรวจพบการเปลี่ยนโควตา ${quotaChanges.length} รายการ${cfg.notifyQuotaChange ? ' (จะแจ้ง)' : ' (ไม่แจ้ง — เปิดด้วย NOTIFY_QUOTA_CHANGE=1)'}`);
      for (const c of quotaChanges) {
        log(
          `  ♻️ ${String(c.row.mac_address || c.row.pin_code)} · ${gb(c.prevQuota)} → ${gb(c.quota)} GB` +
            ` · เกณฑ์เตือนถัดไป ${gb(c.milestone)} GB`,
        );
      }
    }

    const msgSent = Number((next.msg && next.msg.sent) || 0);
    const maxMsg = cfg.msg.maxPerMonth;

    // สร้างข้อความก่อน — ไม่มีอะไรต้องแจ้ง = ไม่แตะ LINE API เลย (กันเสีย quota/rate limit เปล่า)
    const message = buildMessage(transitions, new Date(), quotaChanges, { sent: msgSent, max: maxMsg });
    if (!message) {
      log('ไม่มีใครข้ามเกณฑ์ — ไม่ส่งข้อความ (ไม่เรียก LINE API)');
      if (!cfg.dryRun) saveState(next);
      return 0;
    }

    // เพดานที่เราตั้งเอง (กันใช้เกินแผน LINE) — ข้ามโดย "ไม่บันทึก state"
    // (ไม่งั้น fired_warn/fired_full จะถูกบันทึกทังที่ไม่ได้ส่ง -> การแจ้งหายถาวร)
    if (maxMsg > 0 && msgSent >= maxMsg) {
      log(`⛔ ถึงเพดานข้อความรายเดือนที่ตั้งไว้แล้ว (${msgSent}/${maxMsg}) — ข้ามการส่งรอบนี้ (ไม่บันทึก state)`);
      return 0;
    }

    // เพดานจริงจาก LINE (best-effort: อ่านไม่ได้ก็ไม่ทำให้รอบนี้ล้ม)
    // เรียกเฉพาะเมื่อมีข้อความจะส่งจริงแล้วเท่านั้น
    let official = null;
    if (!cfg.dryRun && cfg.line.token) {
      try {
        official = await lineQuota();
        log(
          `📨 LINE quota เดือนนี้: ใช้ไป ${official.used}` +
            `${official.limit === null ? ' (ไม่จำกัด)' : `/${official.limit}`}` +
            `${official.remaining === null ? '' : ` · เหลือ ${official.remaining}`}`,
        );
        if (official.remaining !== null && official.remaining <= 0) {
          log('⛔ LINE แจ้งว่าโควตาข้อความเดือนนี้หมดแล้ว — ข้ามการส่งรอบนี้ (ไม่บันทึก state)');
          return 0;
        }
      } catch (err) {
        debug(`อ่านโควตา LINE ไม่ได้: ${err.message}`);
      }
    }

    const sent = await pushLine(message);
    next.msg = {
      month,
      sent: msgSent + Number(sent || 0),
      line_used: official ? official.used : (next.msg && next.msg.line_used != null ? next.msg.line_used : null),
      updated_at: new Date().toISOString(),
    };
    log(`📨 สะสมเดือนนี้ ${next.msg.sent}${maxMsg > 0 ? `/${maxMsg}` : ''} ข้อความ`);

    if (!cfg.dryRun) saveState(next);
    return 0;
  } finally {
    releaseLock();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// โควตาข้อความ LINE: node quota-alert-line.js --quota
//   ถาม LINE ว่าเดือนนี้ส่งไปแล้วกี่ข้อความ เหลือเท่าไร (เทียบกับตัวนับของบอท)
// ─────────────────────────────────────────────────────────────────────────────

async function showQuota() {
  const month = monthKey();
  const state = loadState();
  const sameMonth = state.month === month;
  const local = sameMonth ? Number((state.msg && state.msg.sent) || 0) : 0;
  const info = await lineQuota();

  console.log('── โควตาข้อความ LINE ─────────────────────');
  console.log(`เดือน (${cfg.displayTz}) : ${month}${sameMonth ? '' : '  (state ยังไม่รีเซ็ต — ตัวนับในบอทเป็น 0)'}`);
  console.log(`เพดานของแผน        : ${info.limit === null ? 'ไม่จำกัด' : `${info.limit} ข้อความ/เดือน`}`);
  console.log(`LINE แจ้งว่าใช้ไป    : ${info.used}`);
  console.log(`เหลือ               : ${info.remaining === null ? 'ไม่จำกัด' : info.remaining}`);
  console.log(`บอทนับเอง (เดือนนี้) : ${local}${cfg.msg.maxPerMonth > 0 ? `/${cfg.msg.maxPerMonth}` : ''}`);
  if (info.remaining !== null && local > 0 && Math.abs(info.used - local) > 0) {
    console.log(
      `ℹ️  ตัวเลขต่างกัน ${Math.abs(info.used - local)} ข้อความ — ปกติเกิดจากข้อความที่ส่งจากเครื่อง/ระบบอื่น ` +
        'หรือบอทส่งหลาย chunk ต่อครั้ง',
    );
  }
  return 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// Self-test (ไม่ต้องมี credential): node quota-alert-line.js --selftest
// ─────────────────────────────────────────────────────────────────────────────

function selftest() {
  const G = 1e9;
  // ใส่ทั้ง mac_address และ pin_code ให้เหมือนกัน -> labelOf() ใช้ค่าเดียวกันทั้งสองโหมด
  const mk = (label, quotaGb, usedGb, vessel = null, remark = null) => ({
    mac_address: label,
    pin_code: label,
    quota_bytes: quotaGb * G,
    used_bytes: usedGb * G,
    vessel_name: vessel,
    remark,
  });

  // ── 1. ระดับ ──
  assert.strictEqual(levelOf(mk('A', 10, 6.99)), 'ok');
  assert.strictEqual(levelOf(mk('A', 10, 7)), 'near'); // 70% พอดี
  assert.strictEqual(levelOf(mk('A', 10, 9.99)), 'near');
  assert.strictEqual(levelOf(mk('A', 10, 10)), 'full'); // 100% พอดี
  assert.strictEqual(levelOf(mk('A', 10, 13)), 'full');
  assert.strictEqual(levelOf(mk('A', 0, 5)), null); // ไม่มีโควตา

  // ── 2. รอบแรก: 70% ของโควตา = เกณฑ์ (7 GB จาก 10 GB) ──
  const rows = [mk('P1', 10, 7.5, 'MANDARIN QUEEN 9'), mk('P2', 10, 10), mk('P3', 10, 1)];
  let step = plan(rows, { version: 2, month: monthKey(), items: {} });
  assert.strictEqual(step.transitions.length, 2, 'รอบแรกต้องแจ้ง 2 รายการ');
  assert.deepStrictEqual(step.transitions.map((t) => t.level).sort(), ['full', 'near']);
  assert.strictEqual(step.transitions.find((t) => t.row.mac_address === 'P1').milestone, 7 * G);

  // ── 3. ข้อมูลเดิม -> ห้ามแจ้งซ้ำ ──
  let state = step.next;
  step = plan(rows, state);
  assert.strictEqual(step.transitions.length, 0, 'รอบเดิมต้องไม่แจ้งซ้ำ');
  state = step.next;

  // ── 4. P1 ใช้เพิ่มเป็นเต็ม -> แจ้งเฉพาะ P1 ──
  step = plan([mk('P1', 10, 10, 'MANDARIN QUEEN 9'), mk('P2', 10, 10), mk('P3', 10, 1)], state);
  assert.strictEqual(step.transitions.length, 1, 'ต้องแจ้งเฉพาะตัวที่ข้ามเป็น full');
  assert.strictEqual(step.transitions[0].row.mac_address, 'P1');
  assert.strictEqual(step.transitions[0].level, 'full');

  // ── 5. เติมโควตา: 7/10 -> +5 -> เกณฑ์ใหม่ 12.6/15 (ตรงตามสเปก) ──
  const firedNear = { version: 2, month: monthKey(), items: {
    M1: { label: 'M1', level: 'near', quota_bytes: 10 * G, used_bytes: 7 * G, milestone_bytes: 10 * G, fired_warn: true, fired_full: false },
  } };
  let top = plan([mk('M1', 15, 7)], firedNear);
  assert.strictEqual(top.transitions.length, 0, 'เพิ่งเติมโควตา ยังไม่ถึงเกณฑ์ใหม่ -> เงียบ');
  assert.strictEqual(top.quotaChanges.length, 1, 'ต้องรู้ว่าโควตาเปลี่ยน');
  assert.strictEqual(top.quotaChanges[0].milestone, Math.floor(12.6 * G), 'เกณฑ์ใหม่ = 7 + 70% ของ 8 = 12.6 GB');
  assert.strictEqual(top.next.items.M1.milestone_bytes, Math.floor(12.6 * G));

  // 12.5 GB -> ยังไม่ถึง ; 12.6 GB -> แจ้ง near
  let s2 = plan([mk('M1', 15, 12.5)], top.next);
  assert.strictEqual(s2.transitions.length, 0, '12.5 < 12.6 -> เงียบ');
  let s3 = plan([mk('M1', 15, 12.6)], s2.next);
  assert.strictEqual(s3.transitions.length, 1, '12.6 GB -> แจ้งเตือนรอบที่ 2');
  assert.strictEqual(s3.transitions[0].level, 'near');
  assert.strictEqual(s3.next.items.M1.milestone_bytes, 15 * G, 'หลังเตือน near เกณฑ์ถัดไป = เต็ม');

  // ── 5b. เติมโควตา แต่ cron เห็นช้ากว่าที่เติม (มียอดใช้เพิ่มระหว่างนั้น) ──
  // เกณฑ์ต้องคิดจาก "ยอดตอนเติม" (baseUsed = prev.used_bytes) ไม่ใช่ยอดปัจจุบัน
  const fullBefore = (quotaGb, usedGb) => ({ version: 2, month: monthKey(), items: {
    M1: { label: 'M1', level: 'full', quota_bytes: quotaGb * G, used_bytes: usedGb * G, milestone_bytes: quotaGb * G, fired_warn: true, fired_full: true },
  } });
  // 10/10 -> เติม +10 (quota 20) ; cron เห็นทีเดียวตอน 17/20 -> เกณฑ์ = 10 + 70%×10 = 17 GB -> ต้องแจ้งทันที
  let drift1 = plan([mk('M1', 20, 17)], fullBefore(10, 10));
  assert.strictEqual(drift1.quotaChanges.length, 1);
  assert.strictEqual(drift1.quotaChanges[0].milestone, 17 * G, 'เกณฑ์ต้องเป็น 17 GB (ไม่ใช่ 19.1 จากยอดปัจจุบัน)');
  assert.strictEqual(drift1.transitions.length, 1, '17/20 ถึงเกณฑ์ 17 -> ต้องแจ้ง near ในรอบเดียวกัน');
  assert.strictEqual(drift1.transitions[0].level, 'near');
  // 10/10 -> เติม +20 (quota 30) ; เห็นตอน 17/30 -> เกณฑ์ = 10 + 70%×20 = 24 GB -> ยังไม่แจ้ง
  let drift2 = plan([mk('M1', 30, 17)], fullBefore(10, 10));
  assert.strictEqual(drift2.quotaChanges[0].milestone, 24 * G, 'เกณฑ์ต้องเป็น 24 GB');
  assert.strictEqual(drift2.transitions.length, 0, '17 < 24 -> เงียบ');
  // ใช้ไม่หมด: 9/10 -> เติม +20 (quota 30) -> 9 + 70%×21 = 23.7 GB
  let drift3 = plan([mk('M1', 30, 12)], { version: 2, month: monthKey(), items: {
    M1: { label: 'M1', level: 'near', quota_bytes: 10 * G, used_bytes: 9 * G, milestone_bytes: 10 * G, fired_warn: true, fired_full: false },
  } });
  assert.strictEqual(drift3.quotaChanges[0].milestone, Math.floor(23.7 * G), '9 + 70%×21 = 23.7 GB');
  // 7/10 -> เติม +10 -> 7 + 70%×13 = 16.1 GB ; 8/10 -> เติม +5 -> 8 + 70%×7 = 12.9 GB
  let drift4 = plan([mk('M1', 20, 10)], { version: 2, month: monthKey(), items: {
    M1: { label: 'M1', level: 'near', quota_bytes: 10 * G, used_bytes: 7 * G, milestone_bytes: 10 * G, fired_warn: true, fired_full: false },
  } });
  assert.strictEqual(drift4.quotaChanges[0].milestone, Math.floor(16.1 * G), '7 + 70%×13 = 16.1 GB');
  let drift5 = plan([mk('M1', 15, 10)], { version: 2, month: monthKey(), items: {
    M1: { label: 'M1', level: 'near', quota_bytes: 10 * G, used_bytes: 8 * G, milestone_bytes: 10 * G, fired_warn: true, fired_full: false },
  } });
  assert.strictEqual(drift5.quotaChanges[0].milestone, Math.floor(12.9 * G), '8 + 70%×7 = 12.9 GB');

  // เต็ม 15 GB -> แจ้ง full ครั้งเดียว
  let s4 = plan([mk('M1', 15, 15)], s3.next);
  assert.strictEqual(s4.transitions.length, 1);
  assert.strictEqual(s4.transitions[0].level, 'full');
  s4 = plan([mk('M1', 15, 15)], s4.next);
  assert.strictEqual(s4.transitions.length, 0, 'เต็มแล้วต้องไม่แจ้งซ้ำ');

  // ── 6. ยอดรีเซ็ต (โควตาเดิม) = เริ่มรอบใหม่ ต้องแจ้งได้อีกครั้ง ──
  const afterReset = plan([mk('M1', 15, 0.5)], s4.next);
  assert.strictEqual(afterReset.transitions.length, 0, 'ยอดรีเซ็ต -> เงียบ');
  assert.strictEqual(afterReset.next.items.M1.fired_warn, false, 'ต้องล้าง flag เพื่อให้รอบใหม่แจ้งได้');
  const backUp = plan([mk('M1', 15, 10.5)], afterReset.next);
  assert.strictEqual(backUp.transitions.length, 1, 'รอบใหม่ที่ 70% ของ 15 = 10.5 GB -> แจ้ง near');

  // ── 7. ขึ้นเดือนใหม่ = ล้าง state ทั้งหมด (เกณฑ์ + ตัวนับข้อความ) ──
  const lastMonth = plan(rows, {
    version: 2,
    month: '2000-01',
    items: { P1: { level: 'near', quota_bytes: 10 * G, used_bytes: 7.5 * G, milestone_bytes: 10 * G, fired_warn: true, fired_full: false } },
    msg: { month: '2000-01', sent: 42 },
  });
  assert.strictEqual(lastMonth.next.month, monthKey(), 'state ต้องเปลี่ยนเป็นเดือนปัจจุบัน');
  assert.strictEqual(Object.keys(lastMonth.next.items).length, 3, 'ต้องเริ่มเก็บใหม่ทั้งชุด');
  assert.strictEqual(lastMonth.next.msg.sent, 0, 'ตัวนับข้อความต้องรีเซ็ตเป็น 0');
  assert.strictEqual(lastMonth.transitions.length, 2, 'เดือนใหม่ -> แจ้งตามเกณฑ์ใหม่ได้อีกครั้ง');

  // ── 8. ตัวนับข้อความเดินหน้าได้ และคงอยู่ภายในเดือนเดียวกัน ──
  const bump = plan(rows, { ...lastMonth.next, msg: { month: monthKey(), sent: 3 } });
  assert.strictEqual(bump.next.msg.sent, 3, 'ต้องรักษายอดที่ส่งไปแล้วในเดือนนี้');

  // ── 9. ข้อความ ──
  const msg = buildMessage(plan(rows, { version: 2, month: monthKey(), items: {} }).transitions, new Date('2026-11-24T07:00:00Z'));
  assert.ok(msg.includes('🚢 MANDARIN QUEEN 9 (🟠 1)'), 'ต้องมีหัวข้อย่อยของเรือ (ใกล้หมด)');
  assert.ok(msg.includes('🚢 ไม่ระบุเรือ (🔴 1)'), 'รายการที่ไม่มีชื่อเรือต้องไปกลุ่ม "ไม่ระบุเรือ"');
  assert.ok(msg.includes('🔴 P2 · 10.00/10.00 GB (100.0%)'), 'บรรทัด 🔴 ต้องไม่มีคำกำกับหน้า id');
  assert.ok(msg.includes('🟠 P1 · 7.50/10.00 GB (75.0%)'), 'บรรทัด 🟠 ต้องมีตัวเลขถูกต้อง');
  assert.ok(!msg.includes('หมดแล้ว P') && !msg.includes('ใกล้หมด P'), 'ต้องไม่แสดงคำ หมดแล้ว/ใกล้หมด หน้า id');
  assert.ok(msg.includes('รวม 🔴 หมดแล้ว 1 · 🟠 ใกล้หมด 1 รายการ'), 'ต้องมีบรรทัดรวมท้ายข้อความ');
  assert.ok(msg.indexOf('ไม่ระบุเรือ') < msg.indexOf('MANDARIN QUEEN 9'), 'เรือที่มี 🔴 ต้องมาก่อน');

  // trailer จำนวนข้อความ (เปิดด้วย SHOW_MSG_COUNT=1)
  const prevShow = cfg.msg.showCount;
  cfg.msg.showCount = true;
  const withCount = buildMessage(plan(rows, { version: 2, month: monthKey(), items: {} }).transitions, new Date(), [], { sent: 12, max: 300 });
  assert.ok(withCount.includes('📨 เดือนนี้ส่งแล้ว 12/300 ข้อความ'), 'ต้องมีบรรทัดนับข้อความเมื่อเปิด SHOW_MSG_COUNT');
  cfg.msg.showCount = prevShow;

  // ── 10. remark + แบ่งข้อความ ──
  const longRemark = 'x'.repeat(60);
  const remarkRow = mk('R1', 10, 9, null, longRemark);
  const rMsg = buildMessage(plan([remarkRow], { version: 2, month: monthKey(), items: {} }).transitions, new Date());
  assert.ok(rMsg.includes('…'), 'remark ยาวต้องถูกตัดด้วย …');

  const long = Array.from({ length: 400 }, (_, i) => `🟠 near-${i} · 7.50/10.00 GB (75.0%)`).join('\n');
  assert.ok(chunkMessage(long).length > 1, 'ข้อความยาวต้องถูกแบ่ง');

  // ── 10.5 state ที่อ่านกลับมาต้องไม่ถูกทิ้ง (บั๊กเดิม: เช็คแค่ `pins`) ──
  const v2state = { version: 2, month: monthKey(), items: { M1: { level: 'near' } }, msg: { month: monthKey(), sent: 3 } };
  assert.deepStrictEqual(normalizeState(v2state), v2state, 'state v2 ต้องถูกใช้ต่อ ไม่ใช่ทิ้ง');
  assert.strictEqual(normalizeState(v2state).items.M1.level, 'near');
  assert.deepStrictEqual(normalizeState({ version: 1, pins: { P: 1 } }), { version: 1, pins: { P: 1 } }, 'state v1 ต้องอ่านได้');
  assert.deepStrictEqual(normalizeState({ version: 2, items: {} }).items, {}, 'state ว่างต้องคืน empty');
  assert.deepStrictEqual(normalizeState(null).items, {}, 'null ต้องไม่พัง');
  assert.deepStrictEqual(normalizeState([]).items, {}, 'array ต้องไม่พัง');

  // ── 11. monthKey ──
  assert.ok(/^\d{4}-\d{2}$/.test(monthKey()), 'monthKey ต้องเป็น YYYY-MM');
  assert.strictEqual(monthKey(new Date('2026-12-31T18:00:00Z')), '2027-01', 'ต้องคิดตาม Asia/Bangkok (UTC+7)');

  // ── 12. แยกรหัส MAC / PIN ตาม pattern ──
  assert.strictEqual(classify('MAC:AABBCCDDEEFF'), 'mac', 'MAC: + hex 12 = MAC');
  assert.strictEqual(classify('mac:aabbccddeeff'), 'mac', 'ตัวพิมพ์เล็กก็ได้');
  assert.strictEqual(classify('MAC:AABBCCDDEEF'), 'other', 'hex 11 ตัว = ไม่ใช่');
  assert.strictEqual(classify('MAC:AABBCCDDEEFF0'), 'other', 'hex 13 ตัว = ไม่ใช่');
  assert.strictEqual(classify('MAC:GGGGGGGGGGGG'), 'other', 'ไม่ใช่ hex = ไม่ใช่');
  assert.strictEqual(classify('PIN-000123'), 'pin', 'PIN-000123 = PIN ปกติ');
  assert.strictEqual(classify('A-1234'), 'pin', 'prefix 1 ตัวก็ได้');
  assert.strictEqual(classify('MQQ9-1234567890'), 'pin', 'prefix 4 + รหัส 10 = ขอบเขตบน');
  assert.strictEqual(classify('MQQ99-1234567890'), 'other', 'prefix 5 ตัว = ไม่ใช่');
  assert.strictEqual(classify('AB-123'), 'other', 'รหัส 3 ตัว = ไม่ใช่');
  assert.strictEqual(classify('AB-12345678901'), 'other', 'รหัส 11 ตัว = ไม่ใช่');

  // ── 13. labelOf / keyOf + การกรองตามโหมด ──
  const mixed = [
    { pin_code: 'MAC:AABBCCDDEEFF', quota_bytes: 10 * G, used_bytes: 9 * G },
    { pin_code: 'PIN-000123', quota_bytes: 10 * G, used_bytes: 9 * G },
    { pin_code: '???', quota_bytes: 10 * G, used_bytes: 9 * G },
  ];
  const prevSubject = cfg.subject;
  cfg.subject = 'mac';
  assert.deepStrictEqual(mixed.filter(matchesSubject).map((r) => r.pin_code), ['MAC:AABBCCDDEEFF']);
  assert.strictEqual(labelOf({ pin_code: 'MAC:AABBCCDDEEFF' }), 'AA:BB:CC:DD:EE:FF', 'ต้องแปลงเป็นรูปแบบมี :');
  assert.strictEqual(keyOf({ pin_code: 'mac:aabbccddeeff' }), 'MAC:AABBCCDDEEFF', 'คีย์ state ต้องเป็นตัวพิมพ์ใหญ่');
  cfg.subject = 'pin';
  assert.deepStrictEqual(mixed.filter(matchesSubject).map((r) => r.pin_code), ['PIN-000123']);
  assert.strictEqual(labelOf({ pin_code: 'PIN-000123' }), 'PIN-000123', 'โหมด pin แสดงรหัสเต็ม');
  cfg.subject = prevSubject;

  console.log('✅ selftest ผ่านทุกข้อ (ระดับ / เกณฑ์หลังเติมโควตา / รีเซ็ตรายเดือน / จำนวนข้อความ / ข้อความ)');
}

// ─────────────────────────────────────────────────────────────────────────────
// Preview: ดูหน้าตาข้อความด้วยข้อมูลสมมติ (ไม่เรียก API, ไม่ส่ง LINE)
//   node quota-alert-line.js --preview
// ─────────────────────────────────────────────────────────────────────────────

function preview() {
  const rows = [
    { pin_code: 'MAC:112233445566', quota_bytes: 10e9, used_bytes: 10e9, vessel_name: 'MANDARIN QUEEN 9', remark: 'ลูกเรือ กะดึก' },
    { pin_code: 'MAC:665544332211', quota_bytes: 10e9, used_bytes: 9.62e9, vessel_name: 'MANDARIN QUEEN 9', remark: null },
    { pin_code: 'MAC:998877665544', quota_bytes: 5e9, used_bytes: 4.3e9, vessel_name: 'SIRIUS STAR', remark: 'ทดสอบ remark ที่ยาวมากจนเกินสี่สิบตัวอักษรจะถูกตัดด้วยปีกกา' },
    { pin_code: 'MAC:221100998877', quota_bytes: 10e9, used_bytes: 8.4e9, vessel_id: 42 },
    { pin_code: 'MAC:AABBCCDDEEFF', quota_bytes: 10e9, used_bytes: 1.2e9, vessel_name: 'MANDARIN QUEEN 9' },
    { pin_code: 'PIN-000123', quota_bytes: 10e9, used_bytes: 10e9, vessel_name: 'MANDARIN QUEEN 9' },
  ];
  const macs = rows.filter(matchesSubject);
  const { transitions } = plan(macs, { version: 2, month: monthKey(), items: {} });
  console.log(buildMessage(transitions, new Date('2026-11-24T07:00:00Z'), [], { sent: 12, max: 300 }));
  console.log(`\n(${transitions.length} รายการจาก ${macs.length} MAC — MAC:AABBCCDDEEFF อยู่ที่ 12% จึงไม่ถูกแจ้ง)`);
  console.log('(PIN-000123 ถูกกรองออกในโหมด mac — ดูได้ด้วย SUBJECT=pin)');

  // ตัวอย่าง "เติมโควตา" ตามสเปก: 7/10 -> +5 -> เตือนรอบที่ 2 ที่ 12.6/15
  const G = 1e9;
  const st = {
    version: 2,
    month: monthKey(),
    items: { 'MAC:112233445566': { level: 'near', quota_bytes: 10 * G, used_bytes: 7 * G, milestone_bytes: 10 * G, fired_warn: true, fired_full: false } },
  };
  const topup = plan([{ pin_code: 'MAC:112233445566', quota_bytes: 15 * G, used_bytes: 7 * G, vessel_name: 'MANDARIN QUEEN 9' }], st);
  console.log('\n── ตัวอย่างหลังเติมโควตา (10 → 15 GB ตอนใช้ 7 GB) ──');
  console.log(`เกณฑ์เตือนถัดไป: ${gb(topup.next.items['MAC:112233445566'].milestone_bytes)} GB (คาดหวัง 12.60)`);
  const hit = plan([{ pin_code: 'MAC:112233445566', quota_bytes: 15 * G, used_bytes: 12.6 * G, vessel_name: 'MANDARIN QUEEN 9' }], topup.next);
  console.log(`เมื่อใช้ถึง 12.6 GB -> แจ้ง ${hit.transitions.length} รายการ:`);
  console.log(buildMessage(hit.transitions, new Date('2026-11-24T08:00:00Z')));
}

// ─────────────────────────────────────────────────────────────────────────────
// ทดสอบ LINE: node quota-alert-line.js --test-line
//   ส่งข้อความสั้น ๆ เข้ากลุ่ม เพื่อยืนยันว่า token + groupId ใช้ได้
//   (ใช้ LINE_CHANNEL_TOKEN / LINE_GROUP_ID จาก .env)
// ─────────────────────────────────────────────────────────────────────────────

async function testLine() {
  const text = [
    '✅ ทดสอบการเชื่อมต่อ quota-alert',
    `เวลา: ${stamp(new Date())}`,
    'ถ้าเห็นข้อความนี้ แปลว่า token + groupId ใช้งานได้',
  ].join('\n');

  log('กำลังส่งข้อความทดสอบ' + (cfg.dryRun ? ' (dry-run)' : ''));
  await pushLine(text);
  if (!cfg.dryRun) log('เสร็จ — ไปดูในกลุ่ม LINE ได้เลย');
}

// ─────────────────────────────────────────────────────────────────────────────
// ตรวจความพร้อม: node quota-alert-line.js --check
//   ตรวจ env → auth → report ใน catalog → ดึงข้อมูลหน้าแรก (ไม่ส่ง LINE)
// ─────────────────────────────────────────────────────────────────────────────

function mask(value) {
  if (!value) return '(ไม่ได้ตั้ง)❌';
  const s = String(value);
  return `...${s.slice(-4)}`;
}

async function check() {
  const problems = [];
  const ok = (label, detail = '') => console.log(`✅ ${label}${detail ? ' — ' + detail : ''}`);
  const skipLine = ['1', 'true', 'yes'].includes((env.SKIP_LINE_CHECK || '').toLowerCase());
  const warn = (label, detail = '') => console.log(`⚠️  ${label}${detail ? ' — ' + detail : ''} (ข้ามการตรวจด้วย SKIP_LINE_CHECK=1)`);
  const bad = (label, detail = '') => {
    console.log(`❌ ${label}${detail ? ' — ' + detail : ''}`);
    problems.push(label);
  };

  console.log('── การตั้งค่า ───────────────────────────────');
  cfg.envFile
    ? ok('โหลด .env', path.basename(cfg.envFile))
    : console.log(`ℹ️  ไม่พบไฟล์ .env ที่ ${ENV_FILE} — ใช้ค่าจาก environment ที่ export ไว้`);
  ok(
    `โหมดแจ้งเตือน = ${cfg.subject}`,
    `${cfg.subject === 'mac' ? 'MAC:xxxxxxxxxxxx' : '{Prefix}-{รหัส}'} · report ${cfg.reportName} · เกณฑ์ ${cfg.nearPct}%`,
  );
  ok(
    'pattern ที่ใช้กรอง',
    `${cfg.subject} = ${cfg.subject === 'mac' ? cfg.patterns.mac : cfg.patterns.pin}`,
  );
  ok(
    'เพดานข้อความเดือนนี้',
    cfg.msg.maxPerMonth > 0 ? `${cfg.msg.maxPerMonth} ข้อความ (ฝั่งเรา)` : 'ไม่จำกัด (ฝั่งเรา)',
  );
  if (cfg.auth === 'db') {
    ok('AUTH = db', 'DATABASE_URL ' + mask(cfg.databaseUrl));
  } else if (cfg.auth === 'refresh') {
    const store = loadTokenStore();
    const hasRefresh = Boolean(store.refresh_token || cfg.refresh.token);
    const left = store.expires_at ? Math.round((store.expires_at - Date.now()) / 1000) : null;
    ok(
      'AUTH = refresh',
      cfg.refresh.via === 'api'
        ? `via API (${cfg.apiBase || '?'})/auth/refresh — ไม่ต้องมี client_secret`
        : `via Logto ${cfg.logto.clientId || '(ไม่ได้ตั้ง)'} ${cfg.refresh.clientSecret ? mask(cfg.refresh.clientSecret) : '(public client)'}`,
    );
    hasRefresh
      ? ok('refresh token', `อยู่ใน ${path.basename(cfg.refresh.tokenFile)}`)
      : bad('refresh token', 'ยังไม่มี — รัน --set-refresh-token <token>');
    console.log(
      left === null
        ? '   access token: ยังไม่มีใน store (จะ refresh รอบนี้)'
        : `   access token: ${left > 0 ? `เหลือ ${left} วินาที (ใช้ซ้ำ)` : 'หมดอายุแล้ว (จะ refresh)'}`,
    );
  } else if (cfg.auth === 'logto') {
    ok('AUTH = logto', `client ${cfg.logto.clientId || '(ไม่ได้ตั้ง)'} ${mask(cfg.logto.clientSecret)}`);
  } else {
    ok('AUTH = token', `token ${mask(cfg.accessToken)}`);
  }

  cfg.auth === 'db'
    ? ok('API_BASE_URL', '(ไม่ใช้ในโหมด db)')
    : (cfg.apiBase ? ok('API_BASE_URL', cfg.apiBase) : bad('API_BASE_URL', 'ต้องตั้ง'));

  console.log('   report =', cfg.reportName, '| page_size =', cfg.pageSize, '| near =', cfg.nearPct + '%');
  cfg.line.token
    ? ok('LINE_CHANNEL_TOKEN', mask(cfg.line.token))
    : (skipLine ? warn('LINE_CHANNEL_TOKEN') : bad('LINE_CHANNEL_TOKEN'));
  cfg.line.groupId
    ? ok('LINE_GROUP_ID', mask(cfg.line.groupId))
    : (skipLine ? warn('LINE_GROUP_ID') : bad('LINE_GROUP_ID'));

  console.log('\n── การเชื่อมต่อ + ข้อมูล ─────────────────────');
  if (cfg.auth !== 'db' && cfg.apiBase) {
    try {
      const me = await whoami(false);
      ok('ตัวตนที่ token ใช้', `${me.email || '-'} · role=${me.role ?? '-'}`);
    } catch (err) {
      bad('ตรวจตัวตน (/admin/get-me)', err.message.slice(0, 160));
    }
  }
  let rows = [];
  try {
    const all = await fetchRows();
    const counts = all.reduce((acc, row) => {
      const kind = classify(row.pin_code);
      acc[kind] = (acc[kind] || 0) + 1;
      return acc;
    }, {});
    rows = all.filter(matchesSubject);
    ok(
      'ดึงข้อมูลจาก report',
      `${all.length} แถว · MAC ${counts.mac || 0} · PIN ${counts.pin || 0} · รูปแบบอื่น ${counts.other || 0}`,
    );
    ok(`แถวที่เข้าโหมด ${cfg.subject}`, `${rows.length} แถว`);
  } catch (err) {
    bad('เรียก API/DB ไม่สำเร็จ', err.message.slice(0, 200));
  }

  if (rows.length) {
    const levels = { ok: 0, near: 0, full: 0, unknown: 0 };
    for (const row of rows) levels[levelOf(row) || 'unknown'] += 1;
    console.log(`   ระดับ: 🔴 full ${levels.full} · 🟠 near ${levels.near} · 🟢 ok ${levels.ok} · ⚪ ไม่มีโควตา ${levels.unknown}`);

    const { transitions, quotaChanges } = plan(rows, loadState());
    console.log(`   ถ้ารัน cron จริงตอนนี้ จะแจ้ง ${transitions.length} รายการ`);
    if (quotaChanges.length) {
      console.log(`   ตรวจพบการเปลี่ยนโควตา ${quotaChanges.length} รายการ${cfg.notifyQuotaChange ? ' (จะแสดงในข้อความ)' : ' (ไม่แสดง — NOTIFY_QUOTA_CHANGE=1 เพื่อเปิด)'}`);
    }
    if (transitions.length || (cfg.notifyQuotaChange && quotaChanges.length)) {
      console.log('\n── ข้อความที่จะส่ง ─────────────────────────────');
      console.log(buildMessage(transitions, new Date(), quotaChanges));
    }
  }

  console.log('\n── สรุป ────────────────────────────────────');
  if (problems.length === 0) {
    console.log('✅ พร้อมใช้งาน — ทดสอบ LINE ด้วย --test-line แล้วใส่ crontab ได้เลย');
    return 0;
  }
  console.log(`❌ ยังมีปัญหา ${problems.length} ข้อ: ${problems.join(', ')}`);
  return 1;
}

// ─────────────────────────────────────────────────────────────────────────────
// ดูข้อมูลใน refresh token: node quota-alert-line.js --token-info
//   ถ้า token เป็น JWT จะถอด claim ได้ (iss/sub/client_id/aud/exp/scope)
//   ถ้าเป็น opaque จะบอกได้แค่มูลฐาน (ใช้ --whoami แทนเพื่อดูตัวตนจริง)
// ─────────────────────────────────────────────────────────────────────────────

function tokenInfo() {
  const store = loadTokenStore();
  const token = store.refresh_token || cfg.refresh.token;
  if (!token) {
    console.log('❌ ยังไม่มี refresh token (ใช้ --set-refresh-token ก่อน)');
    return 1;
  }

  console.log(`ไฟล์: ${path.basename(cfg.refresh.tokenFile)}`);
  console.log(`ความยาว: ${token.length} ตัวอักษร | ขึ้นต้นด้วย: ${token.slice(0, 12)}...`);

  const parts = token.split('.');
  if (parts.length !== 3) {
    console.log('ℹ️  token ไม่ใช่ JWT (opaque) — อ่าน claim ไม่ได้');
    console.log('   ใช้ `--whoami` เพื่อดูว่า token แลกเป็น access token ของ user คนไหน');
    return 0;
  }

  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const pick = ['iss', 'sub', 'client_id', 'aud', 'exp', 'iat', 'scope', 'jti'];
    console.log('\nclaims:');
    for (const key of pick) {
      if (payload[key] === undefined) continue;
      let value = payload[key];
      if (key === 'exp' || key === 'iat') {
        const d = new Date(value * 1000);
        value = `${d.toISOString()} (${Math.round((value * 1000 - Date.now()) / 1000)} วินาที)`;
      }
      if (Array.isArray(value)) value = value.join(', ');
      console.log(`  ${key.padEnd(10)} = ${value}`);
    }
    if (payload.iss) {
      console.log(`\n→ issuer ต้องตรงกับ LOGTO_ENDPOINT (${cfg.logto.endpoint || 'ยังไม่ได้ตั้ง'})`);
    }
    return 0;
  } catch (err) {
    console.log('⚠️  ถอด claim ไม่สำเร็จ:', err.message);
    return 1;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ลงทะเบียนรายงานเข้า DB: node quota-alert-line.js --register-report
//   ต้องมี DATABASE_URL (+ npm install pg) — ทางเลือกแทนการติดตั้ง psql
// ─────────────────────────────────────────────────────────────────────────────

async function registerReport() {
  if (!cfg.databaseUrl) throw new Error('ต้องตั้ง DATABASE_URL (postgres://user:pass@host:5432/db)');

  let pg;
  try {
    pg = require('pg');
  } catch {
    throw new Error('ต้องติดตั้งไดรเวอร์ก่อน: npm install pg');
  }

  const sqlFile = path.join(__dirname, 'register-report.sql');
  const sql = fs.readFileSync(sqlFile, 'utf8');

  const client = new pg.Client({ connectionString: cfg.databaseUrl });
  await client.connect();
  try {
    log('กำลังรัน register-report.sql ...');
    await client.query(sql);

    const { rows } = await client.query(
      'select name, version, is_active, max_range_days from report_query where name = $1',
      [cfg.reportName],
    );
    if (rows.length === 0) {
      log('⚠️  ไม่พบแถวหลังลงทะเบียน — ตรวจว่า DB ที่ต่อคือ DB ที่ API ใช้');
    } else {
      const r = rows[0];
      log(`✅ ลงทะเบียนแล้ว: ${r.name} (version ${r.version}, active=${r.is_active})`);
    }

    // ถ้ามี API ให้ตรวจซ้ำว่ามองเห็นจากภายนอกด้วย
    if (cfg.apiBase) {
      const token = await getAccessToken().catch(() => null);
      if (token) {
        const catalog = await fetchJson(`${cfg.apiBase}/admin/reports/catalog`, {
          headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
        });
        const found = (catalog?.data || []).some((e) => e.name === cfg.reportName);
        log(found ? '✅ API มองเห็นรายงานนี้แล้ว' : '⚠️  API ยังไม่เห็นรายงาน (ตรวจว่า DB เดียวกันจริง)');
      }
    }
  } finally {
    await client.end();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ตั้ง refresh token ครั้งแรก: node quota-alert-line.js --set-refresh-token <token>
// ─────────────────────────────────────────────────────────────────────────────

async function setRefreshToken(token) {
  if (!token) throw new Error('ต้องระบุ token: --set-refresh-token <token>');
  saveTokenStore({ refresh_token: token.trim(), updated_at: new Date().toISOString() });
  log('บันทึก refresh token ลง', cfg.refresh.tokenFile, '(สิทธิ์ 600)');

  try {
    const access = await refreshAccessToken();
    log(`✅ แลก access token สำเร็จ (${access.length} ตัวอักษร) — พร้อมรัน cron`);
  } catch (err) {
    log('⚠️  แลก token ไม่สำเร็จ:', err.message);
    log('');
    log('ตรวจ 3 ข้อนี้:');
    log(`  1) คุณ login ที่ Backoffice ของ environment เดียวกับ API_BASE_URL (${cfg.apiBase || 'ยังไม่ได้ตั้ง'}) หรือไม่`);
    log('     token ของ Prod ใช้กับ Staging ไม่ได้ (คนละ app/client) แม้ Logto tenant เดียวกัน');
    log(`  2) client ที่ออก token ต้องเป็น ${cfg.logto.clientId || '(LOGTO_CLIENT_ID)'} (app ของ Backoffice env นี้)`);
    log('  3) token ต้องไม่ได้ถูกใช้ไปแล้ว — คัดลอกจากแท็บ incognito แล้ว "ปิดแท็บทันที"');
    process.exitCode = 1;
  }
}

// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// CLI dispatch
//
// ⚠️ ห้ามใช้ process.exit() ตรง ๆ: บน Windows (libuv) ถ้ามี console write ค้างอยู่
//    จะเกิด "Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)" และ exit code เพี้ยน
//    -> ใช้ process.exitCode แล้วปล่อยให้ event loop ปิดเอง
// ─────────────────────────────────────────────────────────────────────────────

function finish(code) {
  process.exitCode = Number.isInteger(code) ? code : 1;
}

if (process.argv.includes('--selftest')) {
  selftest();
  finish(0);
} else if (process.argv.includes('--preview')) {
  preview();
  finish(0);
} else if (process.argv.includes('--register-report')) {
  registerReport()
    .then(() => finish(0))
    .catch((err) => {
      log('❌ ลงทะเบียนไม่สำเร็จ:', err.message);
      finish(1);
    });
} else if (process.argv.includes('--token-info')) {
  finish(tokenInfo());
} else if (process.argv.includes('--whoami')) {
  whoami()
    .then(() => finish(0))
    .catch((err) => {
      log('❌ ตรวจตัวตนไม่สำเร็จ:', err.message);
      finish(1);
    });
} else if (process.argv.indexOf('--set-refresh-token') !== -1) {
  const setIdx = process.argv.indexOf('--set-refresh-token');
  setRefreshToken(process.argv[setIdx + 1])
    .then(() => finish(process.exitCode || 0))
    .catch((err) => {
      log('❌ ไม่สำเร็จ:', err.message);
      finish(1);
    });
} else if (process.argv.includes('--check')) {
  check()
    .then((code) => finish(code))
    .catch((err) => {
      log('❌ ตรวจไม่สำเร็จ:', err.message);
      finish(1);
    });
} else if (process.argv.includes('--quota')) {
  showQuota()
    .then((code) => finish(code))
    .catch((err) => {
      log('❌ อ่านโควตาไม่สำเร็จ:', err.message);
      finish(1);
    });
} else if (process.argv.includes('--test-line')) {
  testLine()
    .then(() => finish(0))
    .catch((err) => {
      log('❌ ส่งไม่สำเร็จ:', err.message);
      finish(1);
    });
} else {
  main()
    .then((code) => finish(code))
    .catch((err) => {
      log('❌ ล้มเหลว:', err.message);
      if (cfg.verbose && err.stack) console.error(err.stack);
      finish(1);
    });
}
