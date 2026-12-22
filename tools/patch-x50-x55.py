#!/usr/bin/env python3
"""
Upstream-able fix for TP-Link Deco firmware that returns an empty list as `{}`
instead of `[]` (observed on X50 1.2 fw 1.4.5; reported on X55 too).

The dashboard does `devices?.device_list ?? []` and `res?.client_list ?? []`.
`??` only catches null/undefined, so a `{}` slips through and the subsequent
`for...of` / `.map` / `.find` throws "object is not iterable", which takes the
entire overview snapshot down on such a mesh.

Fix: route every router-supplied list field through `asArray()`.
Idempotent: running it twice is a no-op.
"""
from pathlib import Path
import sys

API = Path("server/deco/api.ts")

HELPER = '''/**
 * Router-supplied lists arrive as `[]` on most firmwares, but as `{}` on some
 * (observed on X50 1.2 fw 1.4.5, also reported on X55). Nullish coalescing
 * does not catch an empty object, so iterating it throws "object is not
 * iterable" and takes the whole snapshot down. Every list field goes through
 * here so a single odd firmware cannot break the overview.
 */
function asArray<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[]
  if (value && typeof value === "object") return Object.values(value as Record<string, T>)
  return []
}

function mapNode(d: Raw): DecoNode {'''

REPLACEMENTS: list[tuple[str, str]] = [
    # 0. the helper itself, anchored on mapNode
    ("function mapNode(d: Raw): DecoNode {", HELPER),

    # 1. node list
    ("    const rawNodes: Raw[] = devices?.device_list ?? []",
     "    const rawNodes = asArray<Raw>(devices?.device_list)"),

    # 2. per-node client list (the crash site)
    ("      for (const c of perClient[i]?.client_list ?? []) byMac.set(normMac(c.mac), mapClient(c, normMac(d.mac)))",
     "      for (const c of asArray<Raw>(perClient[i]?.client_list)) byMac.set(normMac(c.mac), mapClient(c, normMac(d.mac)))"),

    # 3. global client list fallback
    ("      for (const c of res?.client_list ?? []) byMac.set(normMac(c.mac), mapClient(c))",
     "      for (const c of asArray<Raw>(res?.client_list)) byMac.set(normMac(c.mac), mapClient(c))"),

    # 4. reboot mac list
    ("    const list: string[] = (devices?.device_list ?? []).map((d: Raw) => d.mac).filter((m: string) => !wanted || wanted.has(normMac(m)))",
     "    const list: string[] = asArray<Raw>(devices?.device_list).map((d) => String(d.mac)).filter((m) => !wanted || wanted.has(normMac(m)))"),

    # 5. rename lookup
    ("    const c = (res?.client_list ?? []).find((x: Raw) => normMac(x.mac) === normMac(mac))",
     "    const c = asArray<Raw>(res?.client_list).find((x) => normMac(x.mac) === normMac(mac))"),

    # 6. client priority lookup
    ("    const cur = ((res?.client_list ?? []) as Raw[]).find((x) => normMac(x.mac) === normMac(mac))",
     "    const cur = asArray<Raw>(res?.client_list).find((x) => normMac(x.mac) === normMac(mac))"),

    # 7. parental: profiles + their clients
    ("      ((list.owner_list ?? []) as Raw[]).filter((o) => String(o.owner_id) !== id).flatMap((o) => ((o.client_list ?? []) as unknown[]).map(normMac)),",
     "      asArray<Raw>(list.owner_list).filter((o) => String(o.owner_id) !== id).flatMap((o) => asArray<unknown>(o.client_list).map(normMac)),"),

    # 8. parental: profile capacity
    ("      if (((list.owner_list ?? []) as Raw[]).length >= max) throw new DecoError(\"profiles_full\", \"This Deco has no room for another profile\", 409)",
     "      if (asArray<Raw>(list.owner_list).length >= max) throw new DecoError(\"profiles_full\", \"This Deco has no room for another profile\", 409)"),

    # 9. parental: profile existence
    ("      if (!((list.owner_list ?? []) as Raw[]).some((o) => String(o.owner_id) === id)) throw new DecoError(\"not_found\", \"That profile no longer exists\", 404)",
     "      if (!asArray<Raw>(list.owner_list).some((o) => String(o.owner_id) === id)) throw new DecoError(\"not_found\", \"That profile no longer exists\", 404)"),

    # 10. vpn: account lookup (modify)
    ("      const cur = ((await this.vpnServer(c, type)).account_list ?? []).find((a: Raw) => String(a.id) === id)",
     "      const cur = asArray<Raw>((await this.vpnServer(c, type)).account_list).find((a) => String(a.id) === id)"),

    # 11. vpn: account lookup (config)
    ("        const peer = ((await this.vpnServer(c, type)).account_list ?? []).find((a: Raw) => String(a.id) === accountId)",
     "        const peer = asArray<Raw>((await this.vpnServer(c, type)).account_list).find((a) => String(a.id) === accountId)"),
]

text = API.read_text(encoding="utf-8")
applied, skipped, missing = 0, 0, []

for old, new in REPLACEMENTS:
    if new in text and old not in text:
        skipped += 1
        continue
    n = text.count(old)
    if n == 0:
        missing.append(old.strip()[:80])
        continue
    text = text.replace(old, new)
    applied += n

API.write_text(text, encoding="utf-8")
print(f"applied={applied}  already-patched={skipped}  missing={len(missing)}")
for m in missing:
    print(f"  MISSING: {m}")
sys.exit(1 if missing else 0)
