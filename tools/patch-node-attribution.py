#!/usr/bin/env python3
"""
Give per-node client attribution back, without putting ~200 s back on the snapshot.

Why it broke: the mesh-wide `client_list` (device_mac=default) returns every
client in ONE ~26 s call, but on an X50 every entry carries the same
`access_host` ("1"), so it says nothing about which Deco a client is on. The
only source of attribution is one call per Deco (~20 s each, serialised by the
router), which is why DECO_NODE_CLIENT_SCAN=off was set — and that is exactly
why every node showed 0 clients.

Fix: decouple attribution from the snapshot.
  on          ask every Deco during the snapshot (slow, always correct)
  background  snapshot stays fast; attribution refreshed behind the scenes  <- new default
  off         never attribute
and report `attribution` on the overview so a pending state is explicit rather
than looking like "0 clients".
"""
from pathlib import Path
import sys

API = Path("server/deco/api.ts")
TYPES = Path("shared/types.ts")

OLD_CONST = '''/**
 * Per-node client attribution costs one router query per Deco (~20 s each on an
 * X50, serialised by the router). Set DECO_NODE_CLIENT_SCAN=off to read the
 * whole mesh's client list in a single call instead; per-node counts are then 0.
 */
const NODE_CLIENT_SCAN = process.env.DECO_NODE_CLIENT_SCAN !== "off"'''

NEW_CONST = '''/**
 * Per-node client attribution. It needs one router query PER DECO (~20 s each on
 * an X50, and the router answers them one at a time, so a full pass is ~200 s),
 * which is why it is decoupled from the snapshot:
 *
 *   on          ask every Deco during the snapshot (slow, always correct)
 *   background  snapshot stays fast, attribution is refreshed behind the scenes
 *   off         never attribute, so per-node counts stay 0
 *
 * The mesh-wide client call cannot be used instead: on an X50 every entry
 * carries the same `access_host` ("1"), so it does not say which Deco a client
 * is attached to.
 */
const NODE_SCAN = (process.env.DECO_NODE_CLIENT_SCAN ?? "background").toLowerCase()
/** How long a background attribution stays usable before it is refreshed. */
const NODE_SCAN_TTL_MS = Math.max(60_000, Number(process.env.DECO_NODE_SCAN_TTL_MS ?? 900_000) || 900_000)'''

OLD_FIELDS = '''  /** Deco MACs as the router spells them, from the last device list */
  private nodeMacs: string[] = []'''

NEW_FIELDS = '''  /** Deco MACs as the router spells them, from the last device list */
  private nodeMacs: string[] = []
  /** nodeMac -> client MACs, refreshed behind the scenes (see NODE_SCAN) */
  private nodeMap?: { at: number; byNode: Map<string, string[]> }
  private nodeScan?: Promise<void>'''

OLD_EARLY = "    const early = new Map(NODE_CLIENT_SCAN ? this.nodeMacs.map((mac) => [mac, this.clientList(mac)]) : [])"
NEW_EARLY = '    const early = new Map(NODE_SCAN === "on" ? this.nodeMacs.map((mac) => [mac, this.clientList(mac)]) : [])'

OLD_BODY = '''    const byMac = new Map<string, Client>()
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
    }'''

NEW_BODY = '''    const byMac = new Map<string, Client>()
    let attribution: Overview["attribution"] = "off"
    const slow = await slowP
    const wanRaw: Raw | null = slow.wan
    const wlanRaw: Raw | null = slow.wlan

    if (NODE_SCAN === "on") {
      // Ask each Deco for its own clients so we know who is attached where.
      // Expensive on a slow mesh: one query per node, and the router answers them one at a time.
      const perClient = await Promise.all(rawNodes.map((d) => early.get(String(d.mac)) ?? this.clientList(d.mac)))
      rawNodes.forEach((d, i) => {
        for (const c of asArray<Raw>(perClient[i]?.client_list)) byMac.set(normMac(c.mac), mapClient(c, normMac(d.mac)))
      })
      attribution = "ready"
    }
    if (byMac.size === 0) {
      // One call for the whole mesh: the roster, but with no idea which Deco each
      // client is attached to (see NODE_SCAN).
      const res = await this.optional(this.read<Raw>("admin/client?form=client_list", { device_mac: "default" }))
      for (const c of asArray<Raw>(res?.client_list)) byMac.set(normMac(c.mac), mapClient(c))
    }
    if (NODE_SCAN === "background") {
      // Served from cache; the scan itself runs behind the scenes.
      const map = this.nodeAttribution()
      if (map) {
        for (const [nodeMac, macs] of map) {
          for (const m of macs) {
            const c = byMac.get(m)
            if (c) c.nodeMac = nodeMac
          }
        }
        attribution = "ready"
      } else {
        attribution = "pending"
      }
    }'''

OLD_RETURN = "    return { host: this.host, demo: false, fetchedAt: Date.now(), nodes, clients, wan, performance, wifi, iot: mapIot(wlanRaw?.iot?.host) }"
NEW_RETURN = "    return { host: this.host, demo: false, fetchedAt: Date.now(), nodes, clients, wan, performance, wifi, attribution, iot: mapIot(wlanRaw?.iot?.host) }"

OLD_HELPER = '''  private clientList(mac: string) {
    return this.optional(this.read<Raw>("admin/client?form=client_list", { device_mac: mac }))
  }'''
NEW_HELPER = '''  private clientList(mac: string) {
    return this.optional(this.read<Raw>("admin/client?form=client_list", { device_mac: mac }))
  }

  /**
   * nodeMac -> client MACs, served from a cache and refreshed in the background.
   * Returns null until the first pass finishes, so a fresh start reports
   * `attribution: "pending"` rather than silently claiming zero clients.
   */
  private nodeAttribution(): Map<string, string[]> | null {
    const fresh = this.nodeMap !== undefined && Date.now() - this.nodeMap.at < NODE_SCAN_TTL_MS
    if (!fresh && !this.nodeScan) {
      this.nodeScan = this.runNodeScan()
        .catch((err) => console.warn("[deco] per-node client scan failed:", (err as Error).message))
        .finally(() => {
          this.nodeScan = undefined
        })
    }
    return this.nodeMap?.byNode ?? null
  }

  /** One call per Deco. The router serialises them, so this belongs off the request path. */
  private async runNodeScan(): Promise<void> {
    const devices = await this.read<Raw>("admin/device?form=device_list")
    const byNode = new Map<string, string[]>()
    for (const d of asArray<Raw>(devices?.device_list)) {
      const res = await this.optional(this.read<Raw>("admin/client?form=client_list", { device_mac: String(d.mac) }))
      byNode.set(normMac(d.mac), asArray<Raw>(res?.client_list).map((c) => normMac(c.mac)))
    }
    this.nodeMap = { at: Date.now(), byNode }
    console.log("[deco] per-node client attribution refreshed for %d Decos", byNode.size)
  }'''

OLD_TYPE = '''  wifi: WifiBand[]
  /** null when the router has no IoT network */
  iot?: IotNetwork | null
}'''
NEW_TYPE = '''  wifi: WifiBand[]
  /**
   * Whether per-node client counts are populated yet. Attribution needs one
   * router call per Deco, so it is refreshed in the background: "pending" means
   * the counts are not known yet, not that the nodes have no clients.
   */
  attribution?: "ready" | "pending" | "off"
  /** null when the router has no IoT network */
  iot?: IotNetwork | null
}'''

problems: list[str] = []

def apply(path: Path, pairs: list[tuple[str, str, str]]) -> None:
    text = path.read_text(encoding="utf-8")
    orig = text
    for old, new, label in pairs:
        if old in text:
            text = text.replace(old, new, 1)
            print(f"  applied  {label}")
        elif new.splitlines()[0] in text:
            print(f"  skip     {label} (already applied)")
        else:
            problems.append(label)
    if text != orig:
        path.write_text(text, encoding="utf-8")

print("server/deco/api.ts")
apply(API, [
    (OLD_CONST, NEW_CONST, "NODE_SCAN modes + TTL"),
    (OLD_FIELDS, NEW_FIELDS, "class fields"),
    (OLD_EARLY, NEW_EARLY, "prefetch gate"),
    (OLD_BODY, NEW_BODY, "fetchOverview attribution"),
    (OLD_RETURN, NEW_RETURN, "report attribution"),
    (OLD_HELPER, NEW_HELPER, "nodeAttribution + runNodeScan"),
])

print("shared/types.ts")
apply(TYPES, [(OLD_TYPE, NEW_TYPE, "Overview.attribution")])

print()
if problems:
    print("PROBLEMS:")
    for p in problems:
        print("  -", p)
    sys.exit(1)
print("all good")
