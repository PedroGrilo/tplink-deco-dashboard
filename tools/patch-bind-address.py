#!/usr/bin/env python3
"""
Add a bind-address option so the dashboard can listen on ONE interface.

On a VPS with a public IP the default 0.0.0.0 means the port is reachable by
whatever the firewall allows. DECO_BIND pins it to a single address (e.g. a
WireGuard address), which is defence in depth on top of the firewall.

Deliberately NOT called HOSTNAME: that is already set by many systems to the
machine's own name and would be picked up by accident.

Idempotent.
"""
from pathlib import Path
import sys

IDX = Path("server/index.ts")

OLD_CONST = 'const STATIC_DIR = process.env.STATIC_DIR ?? "./dist"'
NEW_CONST = '''const STATIC_DIR = process.env.STATIC_DIR ?? "./dist"
/** Address to listen on. Default is every interface; set DECO_BIND to pin it (e.g. a VPN address). */
const BIND = process.env.DECO_BIND ?? "0.0.0.0"'''

OLD_SERVE = """serve({ fetch: app.fetch, port: PORT }, () => {
  console.log(`Deco dashboard listening on http://0.0.0.0:${PORT} (default router: ${DEFAULT_HOST})`)"""

NEW_SERVE = """serve({ fetch: app.fetch, port: PORT, hostname: BIND }, () => {
  console.log(`Deco dashboard listening on http://${BIND}:${PORT} (default router: ${DEFAULT_HOST})`)"""

t = IDX.read_text(encoding="utf-8")
orig = t
problems = []

for old, new, label in [
    (OLD_CONST, NEW_CONST, "DECO_BIND constant"),
    (OLD_SERVE, NEW_SERVE, "serve() hostname"),
]:
    if old in t:
        t = t.replace(old, new, 1)
        print(f"  applied  {label}")
    elif new in t:
        print(f"  skip     {label} (already applied)")
    else:
        problems.append(label)

if t != orig:
    IDX.write_text(t, encoding="utf-8")

if problems:
    print("PROBLEMS:", ", ".join(problems), file=sys.stderr)
    sys.exit(1)
