#!/usr/bin/env python3
"""Exercise the deco-webapp agent API and print a clean report."""
import json
import os
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
env = {}
for line in (ROOT / ".env.local").read_text().splitlines():
    line = line.strip()
    if not line or line.startswith("#"):
        continue
    k, _, v = line.partition("=")
    env[k.strip()] = v.strip()

PORT = env.get("PORT", "8899")
TOKEN = env["DECO_API_TOKEN"]
BASE = f"http://127.0.0.1:{PORT}/api/v1"


def get(path, token=None, timeout=150):
    req = urllib.request.Request(BASE + path)
    if token is not None:
        req.add_header("Authorization", f"Bearer {token}")
    t = time.time()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read()), (time.time() - t) * 1000
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}"), (time.time() - t) * 1000
    except Exception as e:  # noqa: BLE001
        return None, {"error": str(e)}, (time.time() - t) * 1000


def post(path, body, token=None, timeout=60):
    req = urllib.request.Request(BASE + path, data=json.dumps(body).encode(), method="POST")
    req.add_header("Authorization", f"Bearer {token or TOKEN}")
    req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")
    except Exception as e:  # noqa: BLE001
        return None, {"error": str(e)}


def brief(v):
    if isinstance(v, list):
        return f"array({len(v)})"
    if isinstance(v, dict):
        return f"object{{{','.join(list(v)[:6])}}}"
    return type(v).__name__


print("===== auth =====")
for label, tok in [("no token", None), ("wrong token", "nope"), ("bearer", TOKEN)]:
    code, _, _ = get("/health", tok, timeout=10)
    print(f"  {label:<12} -> {code}")

print("\n===== openapi =====")
code, spec, _ = get("/openapi.json", TOKEN, timeout=10)
print(f"  HTTP {code}  openapi={spec.get('openapi')}  paths={len(spec.get('paths', {}))}")

print("\n===== live reads =====")
READS = ["nodes", "clients", "network", "wifi", "qos", "mesh", "parental",
         "port-forwards", "reservations", "blocked", "maintenance", "vpn", "time"]
for ep in READS:
    code, body, ms = get("/" + ep, TOKEN)
    if code == 200 and body.get("ok"):
        print(f"  {ep:<15} 200  {brief(body['data']):<34} {ms:7.0f} ms")
    else:
        print(f"  {ep:<15} {code}  {json.dumps(body)[:90]}")

print("\n===== sample clients =====")
code, body, ms = get("/clients", TOKEN)
if code == 200 and body.get("ok"):
    cl = body["data"]
    for c in cl[:5]:
        print(f"  {str(c.get('name') or c['mac']):<26} {str(c.get('ip') or '-'):<16} {c['mac']} online={c.get('online')}")
    print(f"  ... {len(cl)} clients total")
else:
    print("  failed:", body)

print("\n===== write gating (this is a REAL network: writes must stay off) =====")
code, health, _ = get("/health", TOKEN, timeout=15)
enabled = health.get("actionsEnabled", [])
print(f"  write mode:    {health.get('writes')}")
print(f"  dangerous:     {health.get('dangerous')}")
print(f"  enabled:       {len(enabled)} actions {enabled if enabled else '(none)'}")
print(f"  audit log:     {health.get('audit')}")

print("\n  every mutation must be refused, and nothing may reach the router:")
for action, body in [
    ("block", {"mac": "02-DE-C0-00-00-01"}),
    ("reboot", {"confirm": "reboot-all"}),
    ("set-led", {"mode": "off"}),
    ("set-lan", {"confirm": "set-lan", "ip": "192.168.44.1", "mask": "255.255.255.0"}),
    ("remove-node", {"confirm": "remove-node", "mac": "02-DE-C0-00-00-01"}),
    ("update-wifi", {"ssid": "nope"}),
]:
    code, resp = post(f"/actions/{action}", body)
    verdict = "refused" if code in (401, 403) else "!! EXECUTED !!"
    print(f"    {action:<14} {code}  {resp.get('key', ''):<18} {verdict}")

print("\n  dry-run must also be refused while writes are off:")
code, resp = post("/actions/set-led?dryRun=1", {"mode": "off"})
print(f"    set-led dryRun {code}  {resp.get('key', '')}")
