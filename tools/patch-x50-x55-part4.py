#!/usr/bin/env python3
"""
Part 4: make the per-node client scan optional.

On a slow mesh each per-node client query costs 13-29 s and the Deco serialises
them, so a 10-node overview took ~200 s. The whole mesh can be read in ONE call
(`device_mac: "default"`, ~26 s) but the router then does not say which node a
client is attached to. DECO_NODE_CLIENT_SCAN=off skips the per-node pass;
default stays "on" so upstream behaviour is unchanged. Idempotent.
"""
from pathlib import Path
import sys

API = Path("server/deco/api.ts")

OLD = """    // Ask each Deco for its own clients so we know who is attached where (new Decos now).
    const [perClient, { wan: wanRaw, wlan: wlanRaw }] = await Promise.all([
      Promise.all(rawNodes.map((d) => early.get(String(d.mac)) ?? this.clientList(d.mac))),
      slowP,
    ])
    const byMac = new Map<string, Client>()
    rawNodes.forEach((d, i) => {
      for (const c of asArray<Raw>(perClient[i]?.client_list)) byMac.set(normMac(c.mac), mapClient(c, normMac(d.mac)))
    })
    if (byMac.size === 0) {
      const res = await this.optional(this.read<Raw>("admin/client?form=client_list", { device_mac: "default" }))
      for (const c of asArray<Raw>(res?.client_list)) byMac.set(normMac(c.mac), mapClient(c))
    }"""

NEW = """    const byMac = new Map<string, Client>()
    let wanRaw: Raw | null = null
    let wlanRaw: Raw | null = null
    if (NODE_CLIENT_SCAN) {
      // Ask each Deco for its own clients so we know who is attached where.
      // Expensive on a slow mesh: one query per node, and the router answers them one at a time.
      const [perClient, slow] = await Promise.all([
        Promise.all(rawNodes.map((d) => early.get(String(d.mac)) ?? this.clientList(d.mac))),
        slowP,
      ])
      wanRaw = slow.wan
      wlanRaw = slow.wlan
      rawNodes.forEach((d, i) => {
        for (const c of asArray<Raw>(perClient[i]?.client_list)) byMac.set(normMac(c.mac), mapClient(c, normMac(d.mac)))
      })
    } else {
      // One call for the whole mesh. Much faster, but the router does not reveal
      // which node each client is on, so per-node counts stay 0.
      const slow = await slowP
      wanRaw = slow.wan
      wlanRaw = slow.wlan
    }
    if (byMac.size === 0) {
      const res = await this.optional(this.read<Raw>("admin/client?form=client_list", { device_mac: "default" }))
      for (const c of asArray<Raw>(res?.client_list)) byMac.set(normMac(c.mac), mapClient(c))
    }"""

OLD_EARLY = """    // The set of Decos rarely changes: ask the ones seen last time for their clients
    // while the device list is still on its way, instead of after it.
    const early = new Map(this.nodeMacs.map((mac) => [mac, this.clientList(mac)]))"""

NEW_EARLY = """    // The set of Decos rarely changes: ask the ones seen last time for their clients
    // while the device list is still on its way, instead of after it.
    const early = new Map(NODE_CLIENT_SCAN ? this.nodeMacs.map((mac) => [mac, this.clientList(mac)]) : [])"""

OLD_MAXPAR = "const MAX_PARALLEL = Math.min(8, Math.max(1, Number(process.env.DECO_PARALLEL ?? 4) || 1))"
NEW_FLAG = """/**
 * Per-node client attribution costs one router query per Deco (~20 s each on an
 * X50, serialised by the router). Set DECO_NODE_CLIENT_SCAN=off to read the
 * whole mesh's client list in a single call instead; per-node counts are then 0.
 */
const NODE_CLIENT_SCAN = process.env.DECO_NODE_CLIENT_SCAN !== "off\""""

problems: list[str] = []
text = API.read_text(encoding="utf-8")

for old, new, label in [
    (OLD_EARLY, NEW_EARLY, "api: early map gated"),
    (OLD, NEW, "api: node client scan optional"),
]:
    if old not in text:
        problems.append(f"{label}: anchor not found")
        continue
    text = text.replace(old, new, 1)
    print(f"  applied  {label}")

# the flag constant lives with the transport constants; api.ts needs its own copy
if OLD_MAXPAR in text:
    # MAX_PARALLEL is in transport.ts, not api.ts - put the flag next to the cache constants
    print("  note: MAX_PARALLEL not in api.ts (expected)")
if "const NODE_CLIENT_SCAN" not in text:
    anchor = "const normMac = (m: unknown) => String(m ?? \"\").toUpperCase().replace(/:/g, \"-\")"
    if anchor not in text:
        problems.append("api: normMac anchor not found for flag")
    else:
        text = text.replace(anchor, NEW_FLAG + "\n\n" + anchor, 1)
        print("  applied  api: NODE_CLIENT_SCAN flag")

API.write_text(text, encoding="utf-8")

print()
if problems:
    print("PROBLEMS:")
    for p in problems:
        print("  -", p)
    sys.exit(1)
print("all good")
