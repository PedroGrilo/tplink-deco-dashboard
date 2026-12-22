#!/usr/bin/env python3
"""Add a write-gating section to the live checker: with the default settings the
agent API must refuse every mutation on a real network. Idempotent."""
from pathlib import Path
import sys

P = Path("tools/check-agent-api.py")
t = P.read_text(encoding="utf-8")
orig = t

OLD_HELPER = """def brief(v):"""
NEW_HELPER = """def post(path, body, token=None, timeout=60):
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


def brief(v):"""

OLD_TAIL = """print("\\n===== writes are off by default =====")
req = urllib.request.Request(BASE + "/actions/reboot", data=b"{}", method="POST")
req.add_header("Authorization", f"Bearer {TOKEN}")
req.add_header("Content-Type", "application/json")
try:
    with urllib.request.urlopen(req, timeout=20) as r:
        print(f"  POST /actions/reboot -> {r.status}  (unexpected!)")
except urllib.error.HTTPError as e:
    print(f"  POST /actions/reboot -> {e.code}  (404 expected: set DECO_AGENT_WRITES=true to enable)")"""

NEW_TAIL = """print("\\n===== write gating (this is a REAL network: writes must stay off) =====")
code, health, _ = get("/health", TOKEN, timeout=15)
enabled = health.get("actionsEnabled", [])
print(f"  write mode:    {health.get('writes')}")
print(f"  dangerous:     {health.get('dangerous')}")
print(f"  enabled:       {len(enabled)} actions {enabled if enabled else '(none)'}")
print(f"  audit log:     {health.get('audit')}")

print("\\n  every mutation must be refused, and nothing may reach the router:")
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

print("\\n  dry-run must also be refused while writes are off:")
code, resp = post("/actions/set-led?dryRun=1", {"mode": "off"})
print(f"    set-led dryRun {code}  {resp.get('key', '')}")"""

problems = []
for old, new, label in [
    (OLD_HELPER, NEW_HELPER, "post() helper"),
    (OLD_TAIL, NEW_TAIL, "write-gating section"),
]:
    if old in t:
        t = t.replace(old, new, 1)
        print(f"  applied  {label}")
    elif new in t:
        print(f"  skip     {label}")
    else:
        problems.append(label)

if t != orig:
    P.write_text(t, encoding="utf-8")

if problems:
    print("PROBLEMS:", ", ".join(problems), file=sys.stderr)
    sys.exit(1)
