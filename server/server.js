'use strict';

/**
 * Piso Wi-Fi portal — API + static file server.
 * Run:  node server.js
 * No dependencies. Database: ./data.sqlite (built-in node:sqlite).
 */

const http = require('node:http');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const {
  db, DB_PATH, normalizeCode, generateCode, planLabel, logEvent,
} = require('./db');

const routeros = require('./routeros');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT) || 8000;
const ADMIN_PASS = process.env.ADMIN_PASS || 'admin123';
const ADMIN_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

/* ------------------------------------------------------------------ */
/* small helpers                                                       */
/* ------------------------------------------------------------------ */

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) { reject(new Error('Body too large')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) return fwd.split(',')[0].trim();
  return (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
}

const buckets = new Map();

/** Very small fixed-window rate limiter (per key). */
function rateLimit(key, max, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || now > b.reset) { b = { count: 0, reset: now + windowMs }; buckets.set(key, b); }
  b.count += 1;
  return b.count <= max;
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function tx(fn) {
  db.exec('BEGIN');
  try { const out = fn(); db.exec('COMMIT'); return out; }
  catch (err) { db.exec('ROLLBACK'); throw err; }
}

function adminFrom(req) {
  const header = req.headers.authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) return null;
  const row = db.prepare('SELECT * FROM admin_tokens WHERE token = ?').get(match[1]);
  if (!row || row.expires_at < Date.now()) return null;
  return row;
}

/* ------------------------------------------------------------------ */
/* session views                                                       */
/* ------------------------------------------------------------------ */

function getSessionRow(token) {
  return db.prepare(`
    SELECT s.*, v.minutes, v.cap_mb,
           d.name AS device_name, d.blocked AS device_blocked
    FROM sessions s
    LEFT JOIN vouchers v ON v.id = s.voucher_id
    LEFT JOIN devices  d ON d.mac = s.mac
    WHERE s.token = ?
  `).get(token);
}

function sessionView(row) {
  const now = Date.now();
  const blocked = !!row.blocked || !!row.device_blocked;
  const expired = !!row.expired_at || now >= row.expires_at;
  const active = !row.disconnected_at && !expired && !blocked;

  return {
    token: row.token,
    code: row.code,
    email: row.email,
    device: row.device,
    mac: row.mac,
    ip: row.ip,
    startedAt: row.started_at,
    expiresAt: row.expires_at,
    disconnectedAt: row.disconnected_at,
    expiredAt: row.expired_at,
    blocked,
    usedMB: Math.round(row.used_mb * 10) / 10,
    remainingSec: Math.max(0, Math.floor((row.expires_at - now) / 1000)),
    active,
    plan: row.minutes ? {
      minutes: row.minutes,
      capMB: row.cap_mb,
      label: planLabel(row.minutes, row.cap_mb),
    } : null,
  };
}

/* ------------------------------------------------------------------ */
/* API handlers                                                        */
/* ------------------------------------------------------------------ */

async function activateVoucher(req, res) {
  const ip = clientIp(req);
  if (!rateLimit(`activate:${ip}`, 20, 60_000)) {
    return json(res, 429, { error: 'Too many attempts. Wait a minute and try again.' });
  }

  const body = await readBody(req);
  const rawCode = String(body.code || '');
  const code = normalizeCode(rawCode);

  if (code.length < 6) {
    return json(res, 400, { error: 'Enter the full voucher code.' });
  }

  const voucher = db.prepare(
    "SELECT * FROM vouchers WHERE REPLACE(code, '-', '') = ?"
  ).get(code);

  if (!voucher) {
    return json(res, 404, { error: 'Code not found. Check the spelling.' });
  }
  if (voucher.used) {
    return json(res, 409, { error: 'This code is already used. One code = one device.' });
  }

  const mac = String(body.mac || '').trim().toUpperCase() || null;
  if (mac) {
    const device = db.prepare('SELECT * FROM devices WHERE mac = ?').get(mac);
    if (device && device.blocked) {
      return json(res, 403, { error: 'This device is blocked. Ask the admin to unblock it.' });
    }
  }

  const now = Date.now();
  const expiresAt = now + voucher.minutes * 60_000;
  const token = crypto.randomUUID();
  const deviceLabel = String(body.device || req.headers['user-agent'] || 'Unknown device')
    .slice(0, 120);

  // Ask the router to authorise this code. The router enforces the time/data
  // limit, so access is cut even if this portal is offline.
  if (routeros.isConfigured()) {
    try {
      await routeros.createHotspotUser({
        code: voucher.code,
        minutes: voucher.minutes,
        capMB: voucher.cap_mb,
      });
    } catch (err) {
      console.error('RouterOS error:', err.message);
      logEvent('system', `RouterOS create failed for ${voucher.code}`);
      return json(res, 502, {
        error: 'Could not authorise this code on the router. Try again or ask staff.',
      });
    }
  }

  let session;
  try {
    session = tx(() => {
      db.prepare('UPDATE vouchers SET used = 1, used_at = ? WHERE id = ?').run(now, voucher.id);
      db.prepare(`
        INSERT INTO sessions (token, voucher_id, code, email, device, mac, ip, started_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        token, voucher.id, voucher.code,
        String(body.email || '').trim().slice(0, 120) || null,
        deviceLabel, mac, ip, now, expiresAt
      );
      if (mac) {
        db.prepare(`
          INSERT INTO devices (mac, name, blocked, last_seen) VALUES (?, ?, 0, ?)
          ON CONFLICT(mac) DO UPDATE SET name = COALESCE(excluded.name, devices.name),
                                         last_seen = excluded.last_seen
        `).run(mac, deviceLabel, now);
      }
      logEvent('activate', `${voucher.code} activated (${planLabel(voucher.minutes, voucher.cap_mb)})`);
      return getSessionRow(token);
    });
  } catch (err) {
    // The router user was created but the DB write failed — clean it up.
    if (routeros.isConfigured()) {
      routeros.removeHotspotUser(voucher.code).catch(() => {});
    }
    throw err;
  }

  json(res, 201, {
    ok: true,
    message: `Code accepted — ${planLabel(voucher.minutes, voucher.cap_mb)}`,
    loginUrl: routeros.loginUrlFor(voucher.code),
    session: sessionView(session),
  });
}

async function getSession(req, res, url) {
  const token = url.searchParams.get('token');
  if (!token) return json(res, 400, { error: 'Missing token' });

  const row = getSessionRow(token);
  if (!row) return json(res, 404, { error: 'Session not found' });

  if (!row.expired_at && Date.now() >= row.expires_at && !row.disconnected_at) {
    db.prepare('UPDATE sessions SET expired_at = ? WHERE id = ?').run(Date.now(), row.id);
    logEvent('expire', `${row.code} session expired`);
    return json(res, 200, { session: sessionView(getSessionRow(token)) });
  }

  json(res, 200, { session: sessionView(row) });
}

async function reportUsage(req, res) {
  const body = await readBody(req);
  const token = String(body.token || '');
  const row = getSessionRow(token);
  if (!row) return json(res, 404, { error: 'Session not found' });

  const delta = Math.max(0, Math.min(200, Number(body.mb) || 0));
  db.prepare('UPDATE sessions SET used_mb = used_mb + ? WHERE id = ?').run(delta, row.id);

  const fresh = getSessionRow(token);
  const cap = fresh.cap_mb || 0;
  json(res, 200, {
    usedMB: Math.round(fresh.used_mb * 10) / 10,
    remainingMB: cap ? Math.max(0, Math.round((cap - fresh.used_mb) * 10) / 10) : null,
    active: sessionView(fresh).active,
  });
}

async function disconnectSession(req, res) {
  const body = await readBody(req);
  const token = String(body.token || '');
  const row = getSessionRow(token);
  if (!row) return json(res, 404, { error: 'Session not found' });

  if (!row.disconnected_at) {
    db.prepare('UPDATE sessions SET disconnected_at = ? WHERE id = ?').run(Date.now(), row.id);
    logEvent('disconnect', `${row.code} disconnected`);

    // Cut the router session too so the guest goes offline immediately.
    if (routeros.isConfigured()) routeros.kickUser(row.code).catch(() => {});
  }
  json(res, 200, { ok: true, session: sessionView(getSessionRow(token)) });
}

/* ---------------------------- admin -------------------------------- */

async function adminLogin(req, res) {
  const ip = clientIp(req);
  if (!rateLimit(`login:${ip}`, 10, 60_000)) {
    return json(res, 429, { error: 'Too many attempts. Wait a minute.' });
  }

  const body = await readBody(req);
  if (!safeEqual(body.password || '', ADMIN_PASS)) {
    logEvent('security', `Failed admin login from ${ip}`);
    return json(res, 401, { error: 'Wrong password.' });
  }

  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  db.prepare('INSERT INTO admin_tokens (token, created_at, expires_at) VALUES (?, ?, ?)')
    .run(token, now, now + ADMIN_TTL_MS);
  db.prepare('DELETE FROM admin_tokens WHERE expires_at < ?').run(now);
  logEvent('security', `Admin signed in from ${ip}`);

  json(res, 200, { token, expiresAt: now + ADMIN_TTL_MS });
}

function requireAdmin(req, res) {
  const admin = adminFrom(req);
  if (!admin) { json(res, 401, { error: 'Admin login required' }); return null; }
  return admin;
}

function adminSummary(req, res) {
  if (!requireAdmin(req, res)) return;

  const now = Date.now();
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);

  const count = (sql, ...args) => db.prepare(sql).get(...args).n;

  json(res, 200, {
    connected: count(
      `SELECT COUNT(*) AS n FROM sessions
       WHERE disconnected_at IS NULL AND expired_at IS NULL
         AND expires_at > ? AND blocked = 0`, now),
    sessionsToday: count('SELECT COUNT(*) AS n FROM sessions WHERE started_at >= ?', dayStart.getTime()),
    activeVouchers: count('SELECT COUNT(*) AS n FROM vouchers WHERE used = 0'),
    blockedDevices: count('SELECT COUNT(*) AS n FROM devices WHERE blocked = 1'),
    totalVouchers: count('SELECT COUNT(*) AS n FROM vouchers'),
    dataTodayMB: Math.round((db.prepare(
      'SELECT COALESCE(SUM(used_mb), 0) AS n FROM sessions WHERE started_at >= ?'
    ).get(dayStart.getTime()).n) * 10) / 10,
  });
}

function adminListVouchers(req, res, url) {
  if (!requireAdmin(req, res)) return;

  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50));
  const status = url.searchParams.get('status') || 'all';

  let where = '';
  if (status === 'unused') where = 'WHERE used = 0';
  if (status === 'used') where = 'WHERE used = 1';

  const rows = db.prepare(
    `SELECT * FROM vouchers ${where} ORDER BY created_at DESC, id DESC LIMIT ?`
  ).all(limit);

  json(res, 200, {
    vouchers: rows.map((v) => ({
      id: v.id,
      code: v.code,
      minutes: v.minutes,
      capMB: v.cap_mb,
      plan: planLabel(v.minutes, v.cap_mb),
      used: !!v.used,
      usedAt: v.used_at,
      createdAt: v.created_at,
    })),
  });
}

async function adminCreateVouchers(req, res) {
  if (!requireAdmin(req, res)) return;

  const body = await readBody(req);
  const minutes = Math.round(Number(body.minutes));
  const capMB = Math.round(Number(body.capMB));
  const count = Math.round(Number(body.count) || 1);

  if (!Number.isFinite(minutes) || minutes < 5 || minutes > 1440) {
    return json(res, 400, { error: 'minutes must be between 5 and 1440' });
  }
  if (!Number.isFinite(capMB) || capMB < 64 || capMB > 10240) {
    return json(res, 400, { error: 'capMB must be between 64 and 10240' });
  }
  if (count < 1 || count > 50) {
    return json(res, 400, { error: 'count must be between 1 and 50' });
  }

  const now = Date.now();
  const insert = db.prepare(
    'INSERT INTO vouchers (code, minutes, cap_mb, used, created_at) VALUES (?, ?, ?, 0, ?)'
  );
  const exists = db.prepare('SELECT 1 FROM vouchers WHERE code = ?');

  const created = tx(() => {
    const out = [];
    for (let i = 0; i < count; i++) {
      let code;
      do { code = generateCode(); } while (exists.get(code));
      insert.run(code, minutes, capMB, now);
      out.push(code);
    }
    return out;
  });

  logEvent('voucher', `${count} voucher(s) created · ${planLabel(minutes, capMB)}`);
  json(res, 201, {
    ok: true,
    vouchers: created.map((code) => ({
      code, minutes, capMB, plan: planLabel(minutes, capMB), used: false, createdAt: now,
    })),
  });
}

function adminListSessions(req, res, url) {
  if (!requireAdmin(req, res)) return;

  const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100));
  const onlyActive = url.searchParams.get('active') === '1';
  const now = Date.now();

  const rows = db.prepare(`
    SELECT s.*, v.minutes, v.cap_mb, d.name AS device_name, d.blocked AS device_blocked
    FROM sessions s
    LEFT JOIN vouchers v ON v.id = s.voucher_id
    LEFT JOIN devices  d ON d.mac = s.mac
    ${onlyActive ? 'WHERE s.disconnected_at IS NULL AND s.expired_at IS NULL AND s.expires_at > ?' : ''}
    ORDER BY (s.disconnected_at IS NULL AND s.expires_at > s.started_at) DESC, s.started_at DESC
    LIMIT ?
  `).all(...(onlyActive ? [now, limit] : [limit]));

  json(res, 200, {
    sessions: rows.map((row) => {
      const view = sessionView(row);
      return { ...view, id: row.id, deviceName: row.device_name || view.device };
    }),
  });
}

async function adminBlockDevice(req, res) {
  if (!requireAdmin(req, res)) return;

  const body = await readBody(req);
  const mac = String(body.mac || '').trim().toUpperCase();
  const blocked = !!body.blocked;

  if (!/^[0-9A-F:.-]{7,32}$/.test(mac)) {
    return json(res, 400, { error: 'Invalid MAC address' });
  }

  const now = Date.now();
  const activeCodes = db.prepare(
    'SELECT DISTINCT code FROM sessions WHERE mac = ? AND disconnected_at IS NULL'
  ).all(mac).map((row) => row.code);

  tx(() => {
    db.prepare(`
      INSERT INTO devices (mac, name, blocked, last_seen) VALUES (?, ?, ?, ?)
      ON CONFLICT(mac) DO UPDATE SET blocked = excluded.blocked, last_seen = excluded.last_seen
    `).run(mac, String(body.name || '').slice(0, 120) || null, blocked ? 1 : 0, now);

    db.prepare(
      'UPDATE sessions SET blocked = ? WHERE mac = ? AND disconnected_at IS NULL'
    ).run(blocked ? 1 : 0, mac);
  });

  // Kick the device off the router immediately when blocking.
  if (blocked && routeros.isConfigured()) {
    for (const code of activeCodes) routeros.kickUser(code).catch(() => {});
  }

  logEvent('device', `${mac} ${blocked ? 'blocked' : 'unblocked'}`);
  json(res, 200, { ok: true, mac, blocked });
}

async function adminDeleteSession(req, res, url) {
  if (!requireAdmin(req, res)) return;

  const id = Number(url.pathname.split('/').pop());
  const row = db.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
  if (!row) return json(res, 404, { error: 'Session not found' });

  db.prepare('DELETE FROM sessions WHERE id = ?').run(id);

  // If it was still online, kick it off the router too.
  if (!row.disconnected_at && routeros.isConfigured()) {
    routeros.kickUser(row.code).catch(() => {});
  }

  logEvent('session', `Session ${row.code} deleted`);
  json(res, 200, { ok: true, id });
}

async function adminClearSessions(req, res) {
  if (!requireAdmin(req, res)) return;

  const body = await readBody(req).catch(() => ({}));
  const onlyEnded = !!body.onlyEnded;

  const rows = onlyEnded
    ? db.prepare(`
        SELECT id, code, disconnected_at FROM sessions
        WHERE disconnected_at IS NOT NULL OR expired_at IS NOT NULL OR expires_at <= ?
      `).all(Date.now())
    : db.prepare('SELECT id, code, disconnected_at FROM sessions').all();

  const del = db.prepare('DELETE FROM sessions WHERE id = ?');
  tx(() => { for (const row of rows) del.run(row.id); });

  if (routeros.isConfigured()) {
    for (const row of rows) {
      if (!row.disconnected_at) routeros.kickUser(row.code).catch(() => {});
    }
  }

  logEvent('session', `${rows.length} session(s) deleted`);
  json(res, 200, { ok: true, deleted: rows.length });
}

async function adminListEvents(req, res, url) {
  if (!requireAdmin(req, res)) return;

  const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 20));
  const rows = db.prepare('SELECT * FROM events ORDER BY created_at DESC, id DESC LIMIT ?').all(limit);
  json(res, 200, {
    events: rows.map((e) => ({ id: e.id, type: e.type, message: e.message, createdAt: e.created_at })),
  });
}

function adminExportCsv(req, res) {
  if (!requireAdmin(req, res)) return;

  const rows = db.prepare(`
    SELECT s.*, v.minutes, v.cap_mb
    FROM sessions s LEFT JOIN vouchers v ON v.id = s.voucher_id
    ORDER BY s.started_at DESC
  `).all();

  const quote = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const header = ['Ticket', 'Email', 'Device', 'MAC', 'IP', 'Started', 'Expires',
    'Disconnected', 'Status', 'UsedMB', 'Plan'];
  const lines = rows.map((r) => {
    const status = r.disconnected_at ? 'disconnected'
      : (r.blocked || (r.expired_at || Date.now() >= r.expires_at)) ? 'expired' : 'active';
    return [
      r.code, r.email || '', r.device || '', r.mac || '', r.ip || '',
      new Date(r.started_at).toISOString(), new Date(r.expires_at).toISOString(),
      r.disconnected_at ? new Date(r.disconnected_at).toISOString() : '',
      status, Math.round(r.used_mb * 10) / 10,
      r.minutes ? planLabel(r.minutes, r.cap_mb) : '',
    ].map(quote).join(',');
  });

  const csv = '\uFEFF' + [header.map(quote).join(','), ...lines].join('\r\n');
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': 'attachment; filename="wifi-sessions.csv"',
    'Cache-Control': 'no-store',
  });
  res.end(csv);
}

/* ------------------------------------------------------------------ */
/* LAN device discovery (ping sweep + ARP table)                       */
/* ------------------------------------------------------------------ */

/**
 * Find the interface that holds the default gateway — that's the LAN the
 * guests are on (skips VPN adapters like Tailscale / OpenVPN).
 */
function detectLan() {
  return new Promise((resolve) => {
    execFile('route', ['print', '0.0.0.0'], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
      if (err) return resolve(null);
      for (const line of String(stdout).split(/\r?\n/)) {
        const m = /^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+(\d+\.\d+\.\d+\.\d+)\s+(\d+\.\d+\.\d+\.\d+)\s+/.exec(line);
        if (!m) continue;
        const gateway = m[1];
        const ip = m[2];
        if (ip === '0.0.0.0' || gateway === '0.0.0.0') continue;
        const prefix = ip.split('.').slice(0, 3).join('.');
        return resolve({ ip, gateway, prefix, subnet: `${prefix}.0/24` });
      }
      resolve(null);
    });
  });
}

function pingHost(ip) {
  return new Promise((resolve) => {
    execFile('ping', ['-n', '1', '-w', '250', ip], { windowsHide: true, timeout: 1500 }, () => resolve());
  });
}

/** Wake the ARP cache by touching every address on the LAN. */
async function pingSweep(prefix) {
  const ips = [];
  for (let i = 1; i < 255; i++) {
    const ip = `${prefix}.${i}`;
    if (ip !== `${prefix}.255`) ips.push(ip);
  }
  const BATCH = 64;
  for (let i = 0; i < ips.length; i += BATCH) {
    await Promise.all(ips.slice(i, i + BATCH).map(pingHost));
  }
}

function readArp() {
  return new Promise((resolve) => {
    execFile('arp', ['-a'], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
      if (err) return resolve({});
      const out = {};
      let iface = null;
      for (const line of String(stdout).split(/\r?\n/)) {
        const im = /^Interface:\s+(\d+\.\d+\.\d+\.\d+)/.exec(line);
        if (im) { iface = im[1]; continue; }
        const am = /^\s+(\d+\.\d+\.\d+\.\d+)\s+([0-9a-fA-F-]{17})\s+(\w+)/.exec(line);
        if (am && iface) {
          out[am[1]] = { mac: am[2].toUpperCase().replace(/-/g, ':'), type: am[3], iface };
        }
      }
      resolve(out);
    });
  });
}

// A few common vendors so the list is easier to read. Unknown → ''.
const OUI = {
  'B8:27:EB': 'Raspberry Pi', 'DC:A6:32': 'Raspberry Pi', 'E4:5F:01': 'Raspberry Pi',
  '00:1A:2B': 'Apple', '00:26:BB': 'Apple', '3C:22:FB': 'Apple', '6C:4D:73': 'Apple',
  '8C:2F:0A': 'Apple', 'A4:5E:60': 'Apple', 'F0:18:98': 'Apple', '14:4F:8A': 'Apple',
  '00:1D:7E': 'Samsung', '38:2C:4A': 'Samsung', '4C:49:E3': 'Samsung', '84:38:35': 'Samsung',
  '9C:1C:12': 'Samsung', 'D0:22:BE': 'Samsung', 'F0:79:95': 'Samsung', '28:C6:8E': 'Samsung',
  '00:1A:2D': 'Huawei', '48:5D:60': 'Huawei', '7C:2E:0B': 'Huawei', 'D8:55:A4': 'Huawei',
  '00:0C:29': 'VMware', '00:15:5D': 'Microsoft', '00:50:56': 'VMware',
  '10:A5:D0': 'Xiaomi', '20:82:C0': 'Xiaomi', '64:64:4A': 'Xiaomi', '78:11:DC': 'Xiaomi',
  '00:1B:FC': 'TP-Link', '14:CC:20': 'TP-Link', '50:C7:BF': 'TP-Link', 'EC:71:DB': 'TP-Link',
  '00:1E:58': 'LG', '20:7D:74': 'LG', '34:36:3B': 'LG',
  '00:23:AE': 'Sony', '7C:BB:8A': 'Sony', 'A0:DE:6B': 'Sony',
  '00:1F:3B': 'Intel', 'A4:34:D9': 'Intel', '3C:52:82': 'Intel',
  '00:25:AB': 'Cisco', 'C8:1F:0E': 'Cisco', 'F0:29:B7': 'Cisco',
};

function vendorFromMac(mac) {
  return OUI[mac.slice(0, 8)] || '';
}

let scanCache = null;

async function scanNetwork(force = false) {
  if (!force && scanCache && Date.now() - scanCache.at < 10_000) return scanCache.data;

  const lan = await detectLan();
  if (!lan) {
    return { error: 'Could not detect the LAN interface. Check that the PC is connected.', devices: [] };
  }

  await pingSweep(lan.prefix);
  const arp = await readArp();

  const sessions = db.prepare('SELECT code, mac, ip, device, expires_at, disconnected_at FROM sessions').all();
  const byMac = new Map(sessions.filter((s) => s.mac).map((s) => [s.mac.toUpperCase(), s]));
  const byIp = new Map(sessions.filter((s) => s.ip).map((s) => [s.ip, s]));

  const devices = [];
  for (const [ip, info] of Object.entries(arp)) {
    if (info.iface !== lan.ip) continue;                       // ignore VPN adapters
    if (/^2(2[4-9]|3[0-9])\./.test(ip)) continue;               // multicast
    if (ip.endsWith('.255') || ip === '255.255.255.255') continue;
    if (/^(0|127)\./.test(ip)) continue;

    const s = byMac.get(info.mac) || byIp.get(ip) || null;
    devices.push({
      ip,
      mac: info.mac,
      vendor: vendorFromMac(info.mac),
      type: info.type,
      isGateway: ip === lan.gateway,
      isThisPc: ip === lan.ip,
      voucher: s ? s.code : null,
      device: s ? s.device : null,
      active: s ? (!s.disconnected_at && Date.now() < s.expires_at) : null,
      blocked: s ? !!db.prepare('SELECT blocked FROM devices WHERE mac = ?').get(s.mac)?.blocked : false,
    });
  }

  devices.sort((a, b) => a.ip.localeCompare(b.ip, undefined, { numeric: true }));

  const data = {
    subnet: lan.subnet,
    gateway: lan.gateway,
    selfIp: lan.ip,
    scannedAt: Date.now(),
    devices,
  };
  scanCache = { at: Date.now(), data };
  return data;
}

async function adminScanNetwork(req, res, url) {
  if (!requireAdmin(req, res)) return;
  const data = await scanNetwork(url.searchParams.get('fresh') === '1');
  json(res, 200, data);
}

/* ------------------------------------------------------------------ */
/* static files                                                        */
/* ------------------------------------------------------------------ */

async function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? 'wifi-login.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  if (rel.startsWith('server/') || /\.(sqlite|db|sqlite3)$/i.test(rel) || rel.startsWith('.')) {
    return json(res, 404, { error: 'Not found' });
  }

  const file = path.resolve(ROOT, rel);
  if (!file.startsWith(ROOT + path.sep)) return json(res, 403, { error: 'Forbidden' });

  try {
    const stat = await fsp.stat(file);
    if (!stat.isFile()) throw new Error('not a file');
    const data = await fsp.readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'no-store',
    });
    res.end(data);
  } catch {
    json(res, 404, { error: 'Not found' });
  }
}

/* ------------------------------------------------------------------ */
/* router                                                              */
/* ------------------------------------------------------------------ */

const routes = {
  'GET /api/health': async (req, res) => json(res, 200, {
    ok: true,
    time: Date.now(),
    router: routeros.isConfigured() ? 'configured' : 'not configured (demo mode)',
  }),

  // guest
  'POST /api/voucher/activate': activateVoucher,
  'GET /api/session': getSession,
  'POST /api/session/usage': reportUsage,
  'POST /api/session/disconnect': disconnectSession,

  // admin
  'POST /api/admin/login': adminLogin,
  'GET /api/admin/summary': adminSummary,
  'GET /api/admin/vouchers': adminListVouchers,
  'POST /api/admin/vouchers': adminCreateVouchers,
  'GET /api/admin/sessions': adminListSessions,
  'POST /api/admin/sessions/clear': adminClearSessions,
  'POST /api/admin/devices/block': adminBlockDevice,
  'GET /api/admin/events': adminListEvents,
  'GET /api/admin/export.csv': adminExportCsv,
  'GET /api/admin/network': adminScanNetwork,
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const key = `${req.method} ${url.pathname}`;

  if (url.pathname.startsWith('/api/')) {
    let handler = routes[key];

    // DELETE /api/admin/sessions/:id
    if (!handler && req.method === 'DELETE') {
      if (/^\/api\/admin\/sessions\/\d+$/.test(url.pathname)) handler = adminDeleteSession;
    }

    if (!handler) return json(res, 404, { error: 'Unknown API endpoint' });
    try {
      await handler(req, res, url);
    } catch (err) {
      const status = err.message === 'Invalid JSON' || err.message === 'Body too large' ? 400 : 500;
      if (status === 500) console.error(err);
      json(res, status, { error: status === 400 ? err.message : 'Server error' });
    }
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return json(res, 405, { error: 'Method not allowed' });
  }

  await serveStatic(req, res, url.pathname);
});

/* Expire stale sessions in the background. */
setInterval(() => {
  const now = Date.now();
  const result = db.prepare(`
    UPDATE sessions SET expired_at = ?
    WHERE expires_at <= ? AND expired_at IS NULL AND disconnected_at IS NULL
  `).run(now, now);
  if (result.changes > 0) logEvent('expire', `${result.changes} session(s) expired`);
}, 15_000).unref();

server.listen(PORT, () => {
  console.log(`\n  Piso Wi-Fi portal running`);
  console.log(`  → http://localhost:${PORT}`);
  console.log(`  → admin password: ${ADMIN_PASS === 'admin123' ? 'admin123 (change with ADMIN_PASS env var)' : '(from ADMIN_PASS)'}`);
  console.log(`  → database: ${DB_PATH}\n`);
});

process.on('SIGINT', () => { server.close(() => process.exit(0)); });
