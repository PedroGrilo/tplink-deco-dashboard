#!/usr/bin/env python3
"""
Exercise the agent API write paths against the IN-MEMORY DEMO ROUTER.

Nothing here touches a real network: the server runs with DECO_HOST=demo, so
every call lands on DemoDecoApi. Fixtures are read from the demo mesh itself, so
the assertions do not depend on guessed MACs or ids.
"""
import json
import os
import subprocess
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PORT = "8877"
BASE = f"http://127.0.0.1:{PORT}/api/v1"
TOKEN = "demo-token"
AUDIT_DIR = ROOT / "logs" / "demo-data"

env = dict(os.environ)
env.update({
    "PORT": PORT,
    "DECO_HOST": "demo",
    "DECO_PASSWORD": "",
    "DECO_API_TOKEN": TOKEN,
    "DECO_AGENT_WRITES": "full",              # ceiling: safe + disruptive
    "DECO_AGENT_WRITE_DANGEROUS": "true",
    "DECO_AGENT_WRITE_ALLOW": "reboot,set-lan,remove-node",  # granted on top
    "DATA_DIR": str(AUDIT_DIR),
    "ALLOW_DEMO": "true",
})
if (AUDIT_DIR / "agent-audit.log").exists():
    (AUDIT_DIR / "agent-audit.log").unlink()

proc = subprocess.Popen(["node", "dist-server/index.js"], cwd=ROOT, env=env,
                        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
time.sleep(6)

PASS, FAIL = [], []


def call(method, path, body=None):
    req = urllib.request.Request(BASE + path, method=method)
    req.add_header("Authorization", f"Bearer {TOKEN}")
    if body is not None:
        req.add_header("Content-Type", "application/json")
        req.data = json.dumps(body).encode()
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")
    except Exception as e:  # noqa: BLE001
        return None, {"error": str(e)}


def check(label, method, path, body, expect):
    code, resp = call(method, path, body)
    want = expect if isinstance(expect, (tuple, list)) else (expect,)
    good = code in want
    (PASS if good else FAIL).append(label)
    key = resp.get("key", "")
    print(f"  {'PASS' if good else 'FAIL':<4} {label:<40} {code}{'' if good else f' (want {want})'}  {key}")


def get(path):
    _, r = call("GET", path)
    return r.get("data")


try:
    print("=== configured ===")
    _, h = call("GET", "/health")
    print(f"  writes={h['writes']} dangerous={h['dangerous']} audit={h['audit']}")
    print(f"  enabled: {len(h['actionsEnabled'])} of 41 actions")

    # ---- fixtures straight from the demo mesh ----
    nodes = get("/nodes") or []
    clients = get("/clients") or []
    node = nodes[1] if len(nodes) > 1 else nodes[0]
    online = next((c for c in clients if c.get("online")), None)
    print(f"\n  fixture node:   {node.get('name')} {node.get('mac')}")
    print(f"  fixture client: {online.get('name')} {online.get('mac')}" if online else "  no online client")

    print("\n=== dry run: no router contact ===")
    check("dry-run set-led", "POST", "/actions/set-led?dryRun=1", {"mode": "off"}, 200)
    check("dry-run reboot-all, no confirm", "POST", "/actions/reboot?dryRun=1", {}, 409)
    check("dry-run reboot-all, confirmed", "POST", "/actions/reboot?dryRun=1", {"confirm": "reboot-all"}, 200)
    _, dr = call("POST", "/actions/set-led?dryRun=1", {"mode": "off"})
    note = dr.get("data", {}).get("note", "")
    print(f"       note: {note}")

    print("\n=== validation ===")
    check("missing required field", "POST", "/actions/rename-client", {"mac": "AA-BB"}, 400)
    check("unknown action", "POST", "/actions/not-a-thing", {}, 404)

    print("\n=== guards ===")
    check("block a Deco node (refused)", "POST", "/actions/block", {"mac": node["mac"]}, 409)
    check("reboot without confirm", "POST", "/actions/reboot", {}, 409)

    print("\n=== real writes on the DEMO router ===")
    check("set-led off", "POST", "/actions/set-led", {"mode": "off"}, 200)
    if online:
        check("block the client", "POST", "/actions/block", {"mac": online["mac"], "name": online.get("name") or "x"}, 200)
        check("unblock the client", "POST", "/actions/unblock", {"mac": online["mac"]}, 200)
    check("add reservation", "POST", "/actions/add-reservation",
          {"mac": (online or node)["mac"], "ip": "192.168.68.77"}, 200)
    check("remove reservation", "POST", "/actions/remove-reservation", {"mac": (online or node)["mac"]}, 200)
    check("set-auto-update", "POST", "/actions/set-auto-update", {"enable": True}, 200)
    check("set-qos-mode", "POST", "/actions/set-qos-mode", {"mode": "game"}, 200)
    check("set-node-room", "POST", "/actions/set-node-room", {"mac": node["mac"], "room": "attic"}, 200)
    check("disruptive: set-beamforming", "POST", "/actions/set-beamforming", {"enable": True}, 200)
    check("disruptive: set-fast-roaming", "POST", "/actions/set-fast-roaming", {"enable": False}, 200)

    print("\n=== dangerous: gate + confirm (demo only) ===")
    check("set-lan without confirm", "POST", "/actions/set-lan", {"ip": "192.168.44.1", "mask": "255.255.255.0"}, 409)
    check("set-wan (not allow-listed)", "POST", "/actions/set-wan", {"confirm": "set-wan"}, 403)
    # 200 = applied, 409 = the router refused because reservations would fall
    # outside the new subnet. Either proves the gate opened and the router was reached.
    check("set-lan with confirm (reaches router)", "POST", "/actions/set-lan",
          {"confirm": "set-lan", "ip": "192.168.44.1", "mask": "255.255.255.0"}, (200, 409))
    check("raw (not allow-listed)", "POST", "/actions/raw", {"confirm": "raw", "path": "admin/device?form=device_list"}, 403)

    print("\n=== audit redaction ===")
    check("dry-run update-wifi with a password", "POST", "/actions/update-wifi?dryRun=1",
          {"ssid": "Test", "password": "hunter2", "psk": "also-secret"}, 200)

    print("\n=== audit log ===")
    audit = AUDIT_DIR / "agent-audit.log"
    if audit.exists():
        lines = [json.loads(x) for x in audit.read_text().strip().splitlines() if x.strip()]
        print(f"  {len(lines)} entries")
        for e in lines[-4:]:
            print(f"    {e['ts'][11:19]}  {e['action']:<18} dryRun={str(e.get('dryRun')):<5} ok={e.get('ok', True)}")
        redacted = [e for e in lines if "[redacted]" in json.dumps(e.get("args", {}))]
        print(f"  entries with redacted fields: {len(redacted)}")
    else:
        print("  NO AUDIT FILE")
        FAIL.append("audit log")

    print(f"\n=== {len(PASS)} passed, {len(FAIL)} failed ===")
    for f in FAIL:
        print(f"  FAILED: {f}")
finally:
    proc.terminate()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()
