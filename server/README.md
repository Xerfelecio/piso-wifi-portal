# Piso Wi-Fi Portal — Backend

Voucher-based Wi-Fi captive portal. Node.js + SQLite, **zero npm dependencies**
(uses the built-in `node:sqlite` module and the global `fetch`).

## Requirements

- Node.js **22.5 or newer** (tested on Node 24)

## Run

```bash
cd server
node server.js
```

Open <http://localhost:8000>.

| Page | URL |
|---|---|
| Login | `/wifi-login.html` |
| Voucher entry | `/voucher.html` |
| Guest dashboard | `/dashboard-user.html` |
| Admin dashboard | `/dashboard-admin.html` |

**Admin password:** `admin123` by default. Change it:

```bash
# PowerShell
$env:ADMIN_PASS="my-strong-password"; node server.js

# bash
ADMIN_PASS="my-strong-password" node server.js
```

Other env vars: `PORT` (default `8000`), `DB_PATH` (default `server/data.sqlite`).

To control a MikroTik router (real time/data cut-off), also set `ROUTER_URL`,
`ROUTER_USER`, `ROUTER_PASS`, `ROUTER_PROFILE` and `HOTSPOT_LOGIN_URL`.
Full setup: **[MIKROTIK.md](MIKROTIK.md)**.

## Test

With the server running:

```bash
cd server
node test-api.js
```

23 checks: auth, voucher creation, activation, reuse rejection, expiry,
usage reporting, blocking, CSV export, disconnect.

## How it works

1. Admin signs in and generates a voucher (code + minutes + data cap).
2. Guest enters the code on `/voucher.html`.
3. The server validates it, marks it used, and creates a **session** with a
   random token and an expiry timestamp.
4. The guest dashboard polls the session and shows remaining time / data.
5. The admin dashboard lists live sessions, blocks devices by MAC, and exports CSV.

> **One code = one session.** Reuse is rejected with HTTP 409.

## API

### Guest

| Method | Path | Body | Notes |
|---|---|---|---|
| `POST` | `/api/voucher/activate` | `{ code, device?, mac?, email? }` | → `201 { session }` |
| `GET` | `/api/session?token=…` | — | session status + `remainingSec` |
| `POST` | `/api/session/usage` | `{ token, mb }` | adds usage, capped client-side |
| `POST` | `/api/session/disconnect` | `{ token }` | ends session |

### Admin (send `Authorization: Bearer <token>`)

| Method | Path | Body | Notes |
|---|---|---|---|
| `POST` | `/api/admin/login` | `{ password }` | → `{ token, expiresAt }` (12 h) |
| `GET` | `/api/admin/summary` | — | counts |
| `GET` | `/api/admin/vouchers?status=unused` | — | list |
| `POST` | `/api/admin/vouchers` | `{ minutes, capMB, count }` | 1–50 codes |
| `GET` | `/api/admin/sessions?active=1` | — | live sessions |
| `DELETE` | `/api/admin/sessions/:id` | — | remove one session (kicks it) |
| `POST` | `/api/admin/sessions/clear` | `{ onlyEnded? }` | delete all (or only ended) sessions |
| `POST` | `/api/admin/devices/block` | `{ mac, blocked, name? }` | blocks device + sessions |
| `GET` | `/api/admin/events?limit=20` | — | activity log |
| `GET` | `/api/admin/export.csv` | — | session history CSV |
| `GET` | `/api/admin/network?fresh=1` | — | scan the LAN (ping sweep + ARP) and list every device with IP/MAC |

## Database

`server/data.sqlite` (WAL mode). Tables:

- `vouchers` — code, minutes, cap_mb, used, used_at
- `sessions` — token, code, email, device, mac, ip, started_at, expires_at, used_mb
- `devices` — mac, name, blocked, last_seen
- `admin_tokens` — bearer tokens for admin sessions
- `events` — audit log

Delete `data.sqlite*` to reset (demo vouchers are re-seeded on an empty DB).

## Expiry & enforcement

- A background sweep marks sessions expired every 15 s.
- The API reports `active: false` once a session expires, is disconnected, or
  its MAC is blocked.
- **The server cannot cut the guest's internet by itself.** Real enforcement
  needs the router to authenticate/authorize the MAC (see below).

## Putting it in front of a real hotspot

| Router | Approach |
|---|---|
| **MikroTik** | Hotspot + this portal over the RouterOS REST API. Step-by-step: **[MIKROTIK.md](MIKROTIK.md)** |
| **OpenWrt** | CoovaChilli + FreeRADIUS — the portal sends the code to RADIUS, which authorizes the MAC |
| **Piso Wi-Fi appliance** | Keep the appliance's coin slot; sync codes through its API |

Typical captive-portal flow:

1. Router redirects all unauthenticated HTTP to `/voucher.html`.
2. Guest activates a code → server records the MAC + expiry.
3. Portal (or the router) authorizes the MAC until `expires_at`.
4. A cron/daemon de-authorizes expired MACs.

## Security notes

- No user passwords are ever collected — only the admin password (env var) and
  voucher codes.
- Admin endpoints require a bearer token; login is rate-limited to 10/min per IP.
- Voucher activation is rate-limited to 20/min per IP.
- Admin password comparison is constant-time (SHA-256 + `timingSafeEqual`).
- **Do not expose this over the public internet without HTTPS** and a reverse
  proxy. For production, put it behind Caddy/Nginx with TLS and set
  `ADMIN_PASS` to a long random secret.
- QR codes: encode `http://<portal-ip>/voucher.html` so guests scan and land
  on the code page.
