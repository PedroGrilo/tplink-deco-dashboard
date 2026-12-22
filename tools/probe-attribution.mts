/**
 * Is per-node client attribution recoverable from the ONE mesh-wide call?
 *
 * The X50 answers `client_list` per node in ~20 s each (10 nodes = ~200 s), which
 * is why DECO_NODE_CLIENT_SCAN=off exists. If the mesh-wide `device_mac=default`
 * response carried a node reference, we could have both speed AND counts.
 */
import { readFileSync } from "node:fs"

for (const line of readFileSync(new URL("../.env.local", import.meta.url), "utf8").split("\n")) {
  const t = line.trim()
  if (!t || t.startsWith("#")) continue
  const i = t.indexOf("=")
  if (i > 0) process.env[t.slice(0, i).trim()] ??= t.slice(i + 1).trim()
}

const { RealDecoApi } = await import("../server/deco/api.ts")

const api = new RealDecoApi(process.env.DECO_HOST!, process.env.DECO_PASSWORD ?? "") as unknown as {
  login(): Promise<void>
  read<T = unknown>(p: string, params?: unknown): Promise<T>
}

const asList = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? v : v && typeof v === "object" ? Object.values(v as object) : []

await api.login()
console.log("login OK\n")

// ---- 1. what does device_list give us? ----
const dev = await api.read<{ device_list: unknown }>("admin/device?form=device_list")
const devices = asList(dev.device_list)
console.log(`device_list: ${devices.length} nodes`)
console.log("  keys on a node:", Object.keys(devices[0] ?? {}).join(", ").slice(0, 200))
for (const d of devices) {
  const nick = Buffer.from(String(d.custom_nickname ?? ""), "base64").toString("utf8").replace(/[^\x20-\x7e]/g, "")
  console.log(`    ${String(d.mac)}  device_id=${String(d.device_id)}  role=${d.role}  name=${nick}`)
}

// ---- 2. the one mesh-wide client call ----
const g = await api.read<{ client_list: unknown }>("admin/client?form=client_list", { device_mac: "default" })
const clients = asList(g.client_list)
console.log(`\nmesh-wide client_list: ${clients.length} clients`)

const distinct = (key: string) => [...new Set(clients.map((c) => String(c[key] ?? "<none>")))]

for (const key of ["access_host", "space_id", "interface", "connection_type", "wire_type"]) {
  const vals = distinct(key)
  console.log(`  ${key.padEnd(16)} ${vals.length} distinct: ${vals.slice(0, 8).join(", ")}${vals.length > 8 ? " ..." : ""}`)
}

console.log("\n  three sample clients (raw):")
for (const c of clients.slice(0, 3)) {
  console.log(`    ${JSON.stringify({ mac: c.mac, ip: c.ip, access_host: c.access_host, space_id: c.space_id, connection_type: c.connection_type, interface: c.interface })}`)
}

// ---- 3. cross-check ONE node: do its clients share an access_host? ----
const target = devices.find((d) => String(d.mac).toUpperCase().startsWith("20-23-51-18-7E-10")) ?? devices[devices.length - 1]
console.log(`\ncross-check against node ${target.mac} (${Buffer.from(String(target.custom_nickname ?? ""), "base64").toString("utf8").replace(/[^\x20-\x7e]/g, "")})`)
try {
  const one = await api.read<{ client_list: unknown }>("admin/client?form=client_list", { device_mac: target.mac })
  const per = asList(one.client_list)
  console.log(`  that node reports ${per.length} clients`)
  if (per.length) {
    console.log(`  their access_host values: ${[...new Set(per.map((c) => String(c.access_host)))].join(", ")}`)
    console.log(`  their space_id values:    ${[...new Set(per.map((c) => String(c.space_id)))].join(", ")}`)
    const sample = per[0]
    const inGlobal = clients.find((c) => String(c.mac) === String(sample.mac))
    console.log(`  sample ${sample.mac}: per-node access_host=${sample.access_host}, in mesh-wide list access_host=${inGlobal?.access_host}`)
  }
} catch (e) {
  console.log(`  per-node call failed: ${(e as Error).message}`)
}
