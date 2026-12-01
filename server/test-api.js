'use strict';

/** End-to-end API smoke test. Run with: node test-api.js */

const BASE = process.env.BASE || 'http://localhost:8000';
const crypto = require('node:crypto');

// Unique device per run so a leftover block from an earlier run can't break the test.
const TEST_MAC = '02:00:00:' + crypto.randomBytes(3).toString('hex').match(/../g).join(':').toUpperCase();

let pass = 0, fail = 0;

function check(name, condition, detail) {
  if (condition) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' — ' + JSON.stringify(detail) : ''}`); }
}

async function call(method, path, { body, token } = {}) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(BASE + path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

(async () => {
  console.log('\nHealth');
  let r = await call('GET', '/api/health');
  check('GET /api/health', r.status === 200 && r.data.ok === true, r.data);

  console.log('\nAdmin auth');
  r = await call('POST', '/api/admin/login', { body: { password: 'wrong' } });
  check('wrong password rejected (401)', r.status === 401, r.data);

  r = await call('POST', '/api/admin/login', { body: { password: process.env.ADMIN_PASS || 'admin123' } });
  check('login works', r.status === 200 && typeof r.data.token === 'string', r.data);
  const admin = r.data.token;

  r = await call('GET', '/api/admin/summary');
  check('summary requires auth (401)', r.status === 401, r.data);

  console.log('\nVoucher creation');
  r = await call('POST', '/api/admin/vouchers',
    { token: admin, body: { minutes: 30, capMB: 256, count: 2 } });
  check('creates 2 vouchers', r.status === 201 && r.data.vouchers.length === 2, r.data);
  const [v1, v2] = r.data.vouchers || [];
  check('code format WIFI-XXXX-XXXX', /^WIFI-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(v1.code), v1);

  r = await call('POST', '/api/admin/vouchers',
    { token: admin, body: { minutes: 2, capMB: 256, count: 1 } });
  check('rejects minutes < 5 (400)', r.status === 400, r.data);

  console.log('\nVoucher activation');
  r = await call('POST', '/api/voucher/activate', { body: { code: 'NOPE-0000-0000' } });
  check('unknown code → 404', r.status === 404, r.data);

  r = await call('POST', '/api/voucher/activate',
    { body: { code: v1.code.toLowerCase().replace(/-/g, ' '), device: 'Test Phone', mac: TEST_MAC } });
  check('activates with messy formatting', r.status === 201 && r.data.session.active === true, r.data);
  const token1 = r.data.session?.token;
  check('plan matches (30m · 256 MB)', r.data.session?.plan?.label === '30m · 256 MB', r.data.session?.plan);
  check('expiry ≈ 30 min', Math.abs((r.data.session?.expiresAt - Date.now()) - 30 * 60000) < 5000, r.data.session?.expiresAt);

  r = await call('POST', '/api/voucher/activate', { body: { code: v1.code } });
  check('reusing code → 409', r.status === 409, r.data);

  console.log('\nSession');
  r = await call('GET', `/api/session?token=${encodeURIComponent(token1)}`);
  check('session readable', r.status === 200 && r.data.session.remainingSec > 0, r.data);

  r = await call('POST', '/api/session/usage', { body: { token: token1, mb: 12.5 } });
  check('usage reported', r.status === 200 && r.data.usedMB === 12.5, r.data);

  console.log('\nAdmin views');
  r = await call('GET', '/api/admin/summary', { token: admin });
  check('summary has counts', r.status === 200 && r.data.connected >= 1 && r.data.activeVouchers >= 1, r.data);

  r = await call('GET', '/api/admin/sessions?active=1', { token: admin });
  check('active sessions listed', r.status === 200 && r.data.sessions.some(s => s.token === token1), r.data);

  r = await call('POST', '/api/admin/devices/block',
    { token: admin, body: { mac: TEST_MAC, blocked: true } });
  check('device blocked', r.status === 200 && r.data.blocked === true, r.data);

  r = await call('GET', `/api/session?token=${encodeURIComponent(token1)}`);
  check('blocked session is inactive', r.status === 200 && r.data.session.active === false && r.data.session.blocked === true, r.data);

  r = await call('POST', '/api/voucher/activate',
    { body: { code: v2.code, mac: TEST_MAC } });
  check('blocked MAC cannot activate (403)', r.status === 403, r.data);

  r = await call('POST', '/api/admin/devices/block',
    { token: admin, body: { mac: TEST_MAC, blocked: false } });
  check('device unblocked', r.status === 200 && r.data.blocked === false, r.data);

  r = await call('GET', '/api/admin/events', { token: admin });
  check('events logged', r.status === 200 && r.data.events.length > 0, r.data.events?.length);

  const res = await fetch(BASE + '/api/admin/export.csv', { headers: { Authorization: `Bearer ${admin}` } });
  const csv = await res.text();
  check('CSV export', res.status === 200 && csv.includes('Ticket') && csv.includes(v1.code), csv.slice(0, 60));

  console.log('\nDisconnect');
  r = await call('POST', '/api/session/disconnect', { body: { token: token1 } });
  check('disconnect works', r.status === 200 && r.data.session.active === false, r.data);

  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
})().catch((err) => {
  console.error('\nTest run failed:', err.message);
  process.exit(1);
});
