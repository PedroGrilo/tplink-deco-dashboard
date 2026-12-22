#!/usr/bin/env python3
"""
Tighten the types in server/agent-api.ts:
  - multi-argument Api methods need the SECOND parameter type (P2), not the first
  - a plain `Body` cast needs `as unknown as` for the update interfaces
  - Hono's c.json wants a ContentfulStatusCode, not a bare number
Idempotent.
"""
from pathlib import Path
import sys

P = Path("server/agent-api.ts")
t = P.read_text(encoding="utf-8")
before = t

# 1. add P2 next to P1
OLD_P1 = "/** The first parameter type of an Api method, without importing every update type. */\ntype P1<K extends keyof Api> = Parameters<Api[K]>[0]"
NEW_P1 = (
    "/** Parameter types of Api methods, without importing every update interface. */\n"
    "type P1<K extends keyof Api> = Parameters<Api[K]>[0]\n"
    "/** Second parameter: the update object of the (mac|id, update) shaped methods. */\n"
    "type P2<K extends keyof Api> = Parameters<Api[K]>[1]"
)
if OLD_P1 in t:
    t = t.replace(OLD_P1, NEW_P1, 1)
    print("  applied  P2 helper")
elif "type P2<" in t:
    print("  skip     P2 helper already present")
else:
    print("  WARN     P1 anchor not found", file=sys.stderr)

# 2. the four (mac|id, update) methods must use P2
for name in ("setNodeRoom", "setClientMesh", "modifyProfile", "modifyPortForward"):
    old = f'as P1<"{name}">'
    new = f'as unknown as P2<"{name}">'
    if old in t:
        t = t.replace(old, new)
        print(f"  applied  P2 for {name}")

# 3. every remaining Body -> update cast needs the unknown hop
n = t.count("as P1<")
t = t.replace("as P1<", "as unknown as P1<")
print(f"  applied  unknown hop on {n} P1 cast(s)")

# 4. Hono wants ContentfulStatusCode
old_status = "return c.json({ ok: false, action: name, dryRun, ...payload }, res.status)"
new_status = "return c.json({ ok: false, action: name, dryRun, ...payload }, res.status as 400)"
if old_status in t:
    t = t.replace(old_status, new_status, 1)
    print("  applied  res.status cast")

if t == before:
    print("  nothing changed")
P.write_text(t, encoding="utf-8")
print("done")
