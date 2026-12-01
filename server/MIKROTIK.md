# MikroTik Hotspot Setup — Real Access Control

Goal: guests get internet **only after** entering a voucher code, and the
router **cuts them off automatically** when their time or data runs out.

RouterOS does the enforcement. The Node portal only validates codes and talks
to the router over the REST API.

```
        ┌──────────────┐        ┌────────────────────┐
Guest ──┤  MikroTik    ├────────┤  Internet (WAN)     │
 phone  │  hotspot     │        └────────────────────┘
        │ 192.168.88.1 │
        └──────┬───────┘
               │ LAN 192.168.88.0/24
        ┌──────┴──────────────┐
        │  Portal PC           │
        │  192.168.88.10:8000  │  node server/server.js
        └──────────────────────┘
```

Requirements: RouterOS **7.1+** (REST API), a MikroTik with a free Ethernet
port (or a Wi-Fi interface for the hotspot), and a PC/box to run the Node app.

---

## 1. Enable the REST API

```routeros
/ip service print
/ip service enable www
/ip service set www address=192.168.88.0/24
```

For HTTPS instead (recommended once it works):

```routeros
/ip service enable www-ssl
/ip service set www-ssl certificate=<your-cert>
```

Create a dedicated API user (least privilege):

```routeros
/user group add name=portal policy=read,write,api,rest-api
/user add name=portal group=portal password=ChangeMe-Strong
```

> If your RouterOS version rejects `rest-api`, create the group with
> `policy=read,write,api` instead.

Quick check from the portal PC:

```bash
curl -u portal:ChangeMe-Strong http://192.168.88.1/rest/system/resource
```

You should get JSON. If you get `401`, the user/policy is wrong. If it times
out, `www` is disabled or a firewall rule blocks port 80.

---

## 2. Base network (skip if already configured)

Adjust `ether1` (WAN) and `ether2` (hotspot port) to your hardware.

```routeros
# WAN
/ip dhcp-client add interface=ether1 disabled=no
/ip firewall nat add chain=srcnat out-interface=ether1 action=masquerade

# Hotspot LAN
/interface bridge add name=br-hotspot
/interface bridge port add bridge=br-hotspot interface=ether2
/ip address add address=192.168.88.1/24 interface=br-hotspot

/ip pool add name=hs-pool ranges=192.168.88.10-192.168.88.254
/ip dhcp-server add name=hs-dhcp interface=br-hotspot address-pool=hs-pool disabled=no
/ip dhcp-server network add address=192.168.88.0/24 gateway=192.168.88.1 dns-server=192.168.88.1
```

DNS (so `portal.local` resolves for guests):

```routeros
/ip dns set allow-remote-requests=yes servers=1.1.1.1,8.8.8.8
/ip dns static add name=portal.local address=192.168.88.10
```

---

## 3. Hotspot with PAP login

`login-by=http-pap` is what lets the portal log the guest in with a simple
redirect URL.

```routeros
/ip hotspot profile add name=hsprof \
    hotspot-address=192.168.88.1 \
    dns-name=portal.local \
    login-by=http-pap \
    html-directory=hotspot

/ip hotspot add name=hs1 interface=br-hotspot \
    address-pool=hs-pool profile=hsprof disabled=no
```

Guest profile — one device per code, optional speed limit (`tx/rx`):

```routeros
/ip hotspot user profile add name=guest \
    shared-users=1 \
    rate-limit=5M/10M
```

> The `guest` name must match `ROUTER_PROFILE` in the portal config.

---

## 4. Let guests reach the portal before logging in

The portal PC must always be reachable, and the portal host must be in the
walled garden.

```routeros
# The portal PC bypasses the hotspot entirely
/ip hotspot ip-binding add mac-address=XX:XX:XX:XX:XX:XX type=bypassed

# Guests may reach the portal before authenticating
/ip hotspot walled-garden add dst-host=portal.local action=allow
/ip hotspot walled-garden add dst-host=192.168.88.10 action=allow
/ip hotspot walled-garden ip add dst-address=192.168.88.10 action=accept
```

Replace the MAC with the portal PC's LAN MAC (`/ip arp print` or Windows
`getmac`).

**Optional:** make the router's default login page forward to the portal.
In WinBox: **Files → hotspot → login.html**, replace with:

```html
<html><head>
<meta http-equiv="refresh" content="0; url=http://192.168.88.10:8000/voucher.html">
</head><body>Redirecting…</body></html>
```

Guests who open any `http://` site now land on your voucher page.

---

## 5. Configure the portal

Start the Node server with the router settings:

```powershell
# PowerShell
$env:ROUTER_URL="http://192.168.88.1"
$env:ROUTER_USER="portal"
$env:ROUTER_PASS="ChangeMe-Strong"
$env:ROUTER_PROFILE="guest"
$env:HOTSPOT_LOGIN_URL="http://192.168.88.1/login"
$env:ADMIN_PASS="another-strong-password"
node C:\Users\REX JOSEPH FELECIO\server\server.js
```

```bash
# bash
ROUTER_URL=http://192.168.88.1 \
ROUTER_USER=portal \
ROUTER_PASS=ChangeMe-Strong \
ROUTER_PROFILE=guest \
HOTSPOT_LOGIN_URL=http://192.168.88.1/login \
ADMIN_PASS=another-strong-password \
node server/server.js
```

Check `http://localhost:8000/api/health` — it should report
`"router":"configured"`.

---

## 6. What happens when a guest uses a code

1. Admin generates a code in the dashboard.
2. Guest opens `http://portal.local:8000/voucher.html` (or gets redirected).
3. Guest submits the code → portal calls
   `POST /rest/ip/hotspot/user/add` with:
   ```json
   {
     "name": "WIFI-4F2A-9C1B",
     "password": "WIFI-4F2A-9C1B",
     "profile": "guest",
     "limit-uptime": "1:00:00",
     "limit-bytes-total": "536870912"
   }
   ```
4. Portal redirects the browser to
   `http://192.168.88.1/login?username=WIFI-4F2A-9C1B&password=WIFI-4F2A-9C1B`.
5. Router authenticates → internet works.
6. At `limit-uptime` (or `limit-bytes-total`) the router disconnects the
   guest. **This works even if the portal PC is off.**
7. Portal session expires on its own schedule and the dashboard shows offline.

**Disconnect** button → portal deletes `/ip/hotspot/active` + the user.
**Block** button → same, and the MAC is refused on future activations.

---

## 7. Verify on the router

```routeros
/ip hotspot user print
/ip hotspot active print
/ip hotspot cookie print
```

Expect one user per activated code and one active session per logged-in device.

From the portal PC:

```bash
curl -u portal:ChangeMe-Strong \
  -X POST http://192.168.88.1/rest/ip/hotspot/user/add \
  -H "Content-Type: application/json" \
  -d '{"name":"TEST-0001","password":"TEST-0001","profile":"guest","limit-uptime":"0:30:00"}'
```

Then log in with `TEST-0001` from a phone and watch
`/ip hotspot active print` show the uptime counting down.

---

## 8. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `401` from `/rest` | Wrong `ROUTER_USER`/`ROUTER_PASS`, or group lacks `rest-api`/`api` policy |
| `404` from `/rest` | `www` service disabled, or URL should be `http://router/rest/...` |
| Connection timed out | Firewall blocks port 80, or PC is on a different subnet |
| Portal page won't load as guest | Missing walled-garden / `ip-binding` for the portal PC |
| Login redirect loops | `login-by` does not include `http-pap` |
| Logged in but no internet | Missing NAT masquerade or DNS (`allow-remote-requests`) |
| Codes work but no cut-off | `limit-uptime` / `limit-bytes-total` not set (check `/ip hotspot user print detail`) |
| Block doesn't kick instantly | RouterOS REST user removal doesn't always drop the active session; the portal also deletes `/ip hotspot/active` — verify with `active print` |
| iOS private Wi-Fi bypasses MAC block | Use code-based users (default) instead of MAC allow-lists |

---

## 9. Security notes

- `http-pap` sends the code in clear text over the local network. Codes are
  single-use and short-lived, so this is acceptable for a hotspot; use
  `login-by=https` with a certificate if you need to hide them.
- Use HTTPS for the portal itself if guests can reach it from outside.
- Give the REST user only `read,write,api,rest-api` and restrict
  `/ip service www address=` to the portal PC's subnet.
- The admin password is separate from the router password. Never reuse them.
- Keep `data.sqlite` backed up; it holds session history and voucher state.

---

## 10. Alternative: MikroTik's built-in vouchers

If you don't need the custom dashboard, RouterOS can do vouchers alone:

```routeros
/ip hotspot user add name=WIFI-0001 password=WIFI-0001 profile=guest limit-uptime=1h
```

Or use **User Manager** (RouterOS 7) for batch code generation, QR codes and
reports. The Node portal adds: your own branding, email/device logs, CSV
export, and one place to manage both codes and devices.
