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

print("\n===== writes are off by default =====")
req = urllib.request.Request(BASE + "/actions/reboot", data=b"{}", method="POST")
req.add_header("Authorization", f"Bearer {TOKEN}")
req.add_header("Content-Type", "application/json")
try:
    with urllib.request.urlopen(req, timeout=20) as r:
        print(f"  POST /actions/reboot -> {r.status}  (unexpected!)")
except urllib.error.HTTPError as e:
    print(f"  POST /actions/reboot -> {e.code}  (404 expected: set DECO_AGENT_WRITES=true to enable)")
