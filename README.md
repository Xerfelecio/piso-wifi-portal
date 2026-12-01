# Piso Wi-Fi Portal

A voucher-based Wi-Fi captive portal with a guest page and an admin
dashboard. Built with **Node.js + SQLite and zero npm dependencies**
(uses the built-in `node:sqlite` module and global `fetch`).

Guests enter a voucher code to start a session. The admin dashboard shows
who is connected, generates codes, blocks devices, and exports session
history. Optional **MikroTik RouterOS** integration makes the router
enforce the time/data limit (real internet cut-off on expiry).

## Features

- **Voucher codes** — one code = one session, with time and data caps
- **Guest pages** — login, voucher entry, and a live session timer
- **Admin dashboard** — connected devices, vouchers, activity feed, CSV export
- **LAN scanner** — lists every device on the Wi-Fi (IP + MAC) via
  ping sweep + ARP, with a one-click "Copy MAC"
- **Block / remove / clear** — manage sessions and blocked devices
- **MikroTik integration** — optional; RouterOS enforces the limits so the
  internet is cut even if the portal is offline

## Requirements

- Node.js **22.5+** (tested on Node 24)

## Quick start

```bash
cd server
node server.js
```

On **Windows** you can also just double-click **`start-server.bat`**.

Then open <http://localhost:8000>.

| Page | URL |
|---|---|
| Login | `/wifi-login.html` |
| Voucher entry | `/voucher.html` |
| Guest dashboard | `/dashboard-user.html` |
| Admin dashboard | `/dashboard-admin.html` |

**Default admin password:** `admin123` — change it with the `ADMIN_PASS`
environment variable before using this on a real network.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8000` | HTTP port |
| `DB_PATH` | `server/data.sqlite` | SQLite database file |
| `ADMIN_PASS` | `admin123` | Admin dashboard password |
| `ROUTER_URL` | — | MikroTik REST base URL (e.g. `http://192.168.88.1`) |
| `ROUTER_USER` / `ROUTER_PASS` | — | RouterOS API credentials |
| `ROUTER_PROFILE` | `default` | Hotspot user profile name |
| `HOTSPOT_LOGIN_URL` | — | Hotspot login page for auto-login redirect |

Full API reference: [`server/README.md`](server/README.md).
MikroTik step-by-step setup: [`server/MIKROTIK.md`](server/MIKROTIK.md).

## How enforcement works

Without `ROUTER_URL`, the portal runs in **demo mode**: it validates codes
and tracks sessions, but it cannot cut a guest's internet by itself.
To get a real cut-off, point the portal at a MikroTik hotspot — see
[`server/MIKROTIK.md`](server/MIKROTIK.md).

## Security notes

- The live database (`server/data.sqlite`) is **git-ignored** — never commit
  it, because it contains session history and admin tokens.
- Change `ADMIN_PASS` and use HTTPS if guests can reach the portal.
- Do not reuse the router admin password as the portal admin password.

## Project structure

```
.
├── wifi-login.html
├── voucher.html
├── dashboard-user.html
├── dashboard-admin.html
└── server
    ├── server.js      # API + static server
    ├── db.js          # SQLite schema, vouchers, helpers
    ├── routeros.js    # MikroTik REST client
    ├── test-api.js    # API test suite
    ├── README.md
    └── MIKROTIK.md
```
