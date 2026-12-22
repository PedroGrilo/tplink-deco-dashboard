#!/usr/bin/env python3
"""
Part 2 of the X50/X55 fix: share one `asArray` helper from common.ts instead of
keeping a private copy in api.ts, and fix the remaining list assumptions in
mesh.ts. Idempotent.
"""
from pathlib import Path
import sys

COMMON = Path("server/deco/common.ts")
API = Path("server/deco/api.ts")
MESH = Path("server/deco/mesh.ts")

HELPER = '''/**
 * Router-supplied lists arrive as `[]` on most firmwares, but as `{}` on some
 * (observed on X50 1.2 fw 1.4.5, also reported on X55). Nullish coalescing
 * does not catch an empty object, so iterating it throws "object is not
 * iterable" and takes the whole snapshot down. Every list field goes through
 * here so a single odd firmware cannot break the overview.
 */
export function asArray<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[]
  if (value && typeof value === "object") return Object.values(value as Record<string, T>)
  return []
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))'''

# api.ts: drop the local copy, import the shared one
API_LOCAL_HELPER_START = "/**\n * Router-supplied lists arrive as `[]` on most firmwares"
API_IMPORT_OLD = 'import { DecoError, sleep, type DecoApi } from "./common.ts"'
API_IMPORT_NEW = 'import { asArray, DecoError, sleep, type DecoApi } from "./common.ts"'

MESH_IMPORT_OLD = 'import { b64, toB64 } from "./b64.ts"'
MESH_IMPORT_NEW = 'import { b64, toB64 } from "./b64.ts"\nimport { asArray } from "./common.ts"'

MESH_REPLACEMENTS: list[tuple[str, str]] = [
    ("  const d = ((list?.device_list ?? []) as Raw[]).find((x) => normMac(x.mac) === normMac(mac))",
     "  const d = asArray<Raw>(list?.device_list).find((x) => normMac(x.mac) === normMac(mac))"),
    ("  ((list?.device_list ?? []) as Raw[]).find((x) => normMac(x.mac) === normMac(mac))?.role",
     "  asArray<Raw>(list?.device_list).find((x) => normMac(x.mac) === normMac(mac))?.role"),
    ("  return ((list?.client_list ?? []) as Raw[]).find((c) => normMac(c.mac) === normMac(mac)) ?? null",
     "  return asArray<Raw>(list?.client_list).find((c) => normMac(c.mac) === normMac(mac)) ?? null"),
    ("  const d = ((devices?.device_list ?? []) as Raw[]).find((x) => x.device_id === lp.device_id)",
     "  const d = asArray<Raw>(devices?.device_list).find((x) => x.device_id === lp.device_id)"),
]

problems: list[str] = []

# --- common.ts: add the exported helper ---
ct = COMMON.read_text(encoding="utf-8")
if "export function asArray" in ct:
    print("common.ts: already has asArray")
else:
    anchor = 'export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))'
    if anchor not in ct:
        problems.append("common.ts: sleep anchor not found")
    else:
        ct = ct.replace(anchor, HELPER, 1)
        COMMON.write_text(ct, encoding="utf-8")
        print("common.ts: asArray added")

# --- api.ts: remove the local copy, add the import ---
at = API.read_text(encoding="utf-8")
if "function asArray<T>" in at and "export function asArray" not in at:
    start = at.find(API_LOCAL_HELPER_START)
    end = at.find("function mapNode(d: Raw): DecoNode {")
    if start != -1 and end != -1 and start < end:
        at = at[:start] + at[end:]
        print("api.ts: local helper removed")
    else:
        problems.append("api.ts: could not locate local helper block")
if API_IMPORT_OLD in at:
    at = at.replace(API_IMPORT_OLD, API_IMPORT_NEW, 1)
    print("api.ts: import updated")
elif API_IMPORT_NEW in at:
    print("api.ts: import already updated")
else:
    problems.append("api.ts: import anchor not found")
API.write_text(at, encoding="utf-8")

# --- mesh.ts: import + fix 4 sites ---
mt = MESH.read_text(encoding="utf-8")
if MESH_IMPORT_NEW in mt:
    print("mesh.ts: import already present")
elif MESH_IMPORT_OLD in mt:
    mt = mt.replace(MESH_IMPORT_OLD, MESH_IMPORT_NEW, 1)
    print("mesh.ts: import added")
else:
    problems.append("mesh.ts: b64 import anchor not found")

for old, new in MESH_REPLACEMENTS:
    if new in mt and old not in mt:
        print(f"mesh.ts: already patched -> {old.strip()[:50]}")
        continue
    if old not in mt:
        problems.append(f"mesh.ts: missing {old.strip()[:60]}")
        continue
    mt = mt.replace(old, new)
    print(f"mesh.ts: patched -> {old.strip()[:50]}")

MESH.write_text(mt, encoding="utf-8")

print()
if problems:
    print("PROBLEMS:")
    for p in problems:
        print("  -", p)
    sys.exit(1)
print("all good")
