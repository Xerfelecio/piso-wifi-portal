'use strict';

/**
 * Minimal MikroTik RouterOS REST client.
 *
 * Enable REST on the router (RouterOS 7+):
 *   /ip service enable www          (plain HTTP — local only)
 *   /ip service enable www-ssl      (HTTPS — recommended)
 *
 * Configure with env vars:
 *   ROUTER_URL=http://192.168.88.1
 *   ROUTER_USER=portal
 *   ROUTER_PASS=secret
 *   ROUTER_PROFILE=guest            (hotspot user profile name)
 *   HOTSPOT_LOGIN_URL=http://192.168.88.1/login
 *
 * If ROUTER_URL is not set, every call is a no-op so the portal still works
 * in demo mode.
 */

const ROUTER_URL = (process.env.ROUTER_URL || '').replace(/\/+$/, '');
const ROUTER_USER = process.env.ROUTER_USER || '';
const ROUTER_PASS = process.env.ROUTER_PASS || '';
const ROUTER_PROFILE = process.env.ROUTER_PROFILE || 'default';
const TIMEOUT_MS = Number(process.env.ROUTER_TIMEOUT_MS) || 5000;

function isConfigured() {
  return Boolean(ROUTER_URL && ROUTER_USER);
}

function authHeader() {
  return 'Basic ' + Buffer.from(`${ROUTER_USER}:${ROUTER_PASS}`).toString('base64');
}

async function rest(path, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const res = await fetch(`${ROUTER_URL}/rest${path}`, {
      ...options,
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: authHeader(),
        ...(options.headers || {}),
      },
    });

    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }

    if (!res.ok) {
      const detail = typeof data === 'string' ? data : JSON.stringify(data);
      throw new Error(`RouterOS ${res.status}: ${detail}`);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

/** RouterOS uptime format: h:mm:ss */
function uptimeSpec(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${h}:${String(m).padStart(2, '0')}:00`;
}

/**
 * Create a hotspot user whose name and password are the voucher code.
 * The router enforces limit-uptime / limit-bytes-total, so internet is cut
 * when the plan runs out even if the portal goes offline.
 */
async function createHotspotUser({ code, minutes, capMB }) {
  if (!isConfigured()) return { skipped: true };

  const body = {
    name: code,
    password: code,
    profile: ROUTER_PROFILE,
    'limit-uptime': uptimeSpec(minutes),
    'limit-bytes-total': String(Math.max(0, Math.round(capMB * 1024 * 1024))),
    comment: `portal ${new Date().toISOString()}`,
  };

  return rest('/ip/hotspot/user/add', { method: 'POST', body: JSON.stringify(body) });
}

async function findUsers(code) {
  if (!isConfigured()) return [];
  try {
    const rows = await rest('/ip/hotspot/user?name=' + encodeURIComponent(code));
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

async function removeHotspotUser(code) {
  if (!isConfigured()) return { skipped: true };
  const rows = await findUsers(code);
  for (const row of rows) {
    await rest('/ip/hotspot/user/' + encodeURIComponent(row['.id']), { method: 'DELETE' });
  }
  return { removed: rows.length };
}

async function setDisabled(code, disabled) {
  if (!isConfigured()) return { skipped: true };
  const rows = await findUsers(code);
  for (const row of rows) {
    await rest('/ip/hotspot/user/' + encodeURIComponent(row['.id']), {
      method: 'PATCH',
      body: JSON.stringify({ disabled: disabled ? 'true' : 'false' }),
    });
  }
  return { updated: rows.length };
}

/** Remove any live hotspot session for this code (used by Block / Disconnect). */
async function kickUser(code) {
  if (!isConfigured()) return { skipped: true };

  try {
    const active = await rest('/ip/hotspot/active?user=' + encodeURIComponent(code));
    if (Array.isArray(active)) {
      for (const row of active) {
        await rest('/ip/hotspot/active/' + encodeURIComponent(row['.id']), { method: 'DELETE' });
      }
    }
  } catch { /* no active session */ }

  return removeHotspotUser(code);
}

/**
 * URL that logs the guest into the hotspot using HTTP PAP.
 * Requires login-by=http-pap on the hotspot profile.
 */
function loginUrlFor(code) {
  if (!isConfigured()) return null;
  const base = process.env.HOTSPOT_LOGIN_URL
    || `${ROUTER_URL}/login`;
  const url = new URL(base);
  url.searchParams.set('username', code);
  url.searchParams.set('password', code);
  return url.toString();
}

module.exports = {
  isConfigured,
  createHotspotUser,
  removeHotspotUser,
  setDisabled,
  kickUser,
  loginUrlFor,
  uptimeSpec,
};
