'use strict';

/**
 * SQLite layer for the Wi-Fi voucher portal.
 * Uses the built-in node:sqlite module (Node 22.5+/24) — no npm packages.
 */

const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data.sqlite');
const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS vouchers (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    code        TEXT    NOT NULL UNIQUE,
    minutes     INTEGER NOT NULL,
    cap_mb      INTEGER NOT NULL,
    used        INTEGER NOT NULL DEFAULT 0,
    used_at     INTEGER,
    created_at  INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    token           TEXT    NOT NULL UNIQUE,
    voucher_id      INTEGER,
    code            TEXT    NOT NULL,
    email           TEXT,
    device          TEXT,
    mac             TEXT,
    ip              TEXT,
    started_at      INTEGER NOT NULL,
    expires_at      INTEGER NOT NULL,
    disconnected_at INTEGER,
    expired_at      INTEGER,
    blocked         INTEGER NOT NULL DEFAULT 0,
    used_mb         REAL    NOT NULL DEFAULT 0,
    FOREIGN KEY (voucher_id) REFERENCES vouchers(id)
  );

  CREATE TABLE IF NOT EXISTS devices (
    mac        TEXT PRIMARY KEY,
    name       TEXT,
    blocked    INTEGER NOT NULL DEFAULT 0,
    last_seen  INTEGER
  );

  CREATE TABLE IF NOT EXISTS admin_tokens (
    token      TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    type       TEXT NOT NULL,
    message    TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_sessions_expires  ON sessions(expires_at);
  CREATE INDEX IF NOT EXISTS idx_sessions_started  ON sessions(started_at);
  CREATE INDEX IF NOT EXISTS idx_vouchers_used     ON vouchers(used);
  CREATE INDEX IF NOT EXISTS idx_events_created    ON events(created_at);
`);

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

/** Uppercase + keep only A-Z / 0-9, so "wifi 4f2a 9c1b" matches too. */
function normalizeCode(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** Codes avoid look-alike characters (no O/0, I/1). */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randomChunk(len = 4) {
  let out = '';
  const bytes = crypto.randomBytes(len * 2);
  for (let i = 0; i < bytes.length && out.length < len; i++) {
    // reject values that would bias the distribution
    if (bytes[i] < 256 - (256 % ALPHABET.length)) {
      out += ALPHABET[bytes[i] % ALPHABET.length];
    }
  }
  return out.padEnd(len, 'X').slice(0, len);
}

function generateCode() {
  return `WIFI-${randomChunk(4)}-${randomChunk(4)}`;
}

function planLabel(minutes, capMB) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  const time = h ? (m ? `${h}h ${m}m` : `${h}h`) : `${m}m`;
  const data = capMB >= 1024 ? `${+(capMB / 1024).toFixed(1)} GB` : `${capMB} MB`;
  return `${time} · ${data}`;
}

function logEvent(type, message) {
  db.prepare('INSERT INTO events (type, message, created_at) VALUES (?, ?, ?)')
    .run(type, message, Date.now());
}

/* ------------------------------------------------------------------ */
/* seed demo data (only on an empty database)                          */
/* ------------------------------------------------------------------ */

const voucherCount = db.prepare('SELECT COUNT(*) AS n FROM vouchers').get().n;

if (voucherCount === 0) {
  const now = Date.now();
  const insert = db.prepare(`
    INSERT INTO vouchers (code, minutes, cap_mb, used, created_at)
    VALUES (?, ?, ?, 0, ?)
  `);
  insert.run('WIFI-4F2A-9C1B', 60, 512, now);
  insert.run('WIFI-7B8D-2E5A', 180, 1024, now);
  logEvent('system', 'Database initialised with demo vouchers');
}

module.exports = {
  db,
  DB_PATH,
  normalizeCode,
  generateCode,
  planLabel,
  logEvent,
};
