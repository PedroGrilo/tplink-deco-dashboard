/**
 * Live verification of the X50/X55 fix.
 * Loads .env.local BEFORE importing the client, because DECO_PARALLEL is read
 * at module load time.
 */
import { readFileSync } from "node:fs"

function loadEnv(file: string) {
  let raw = ""
  try {
    raw = readFileSync(new URL(file, import.meta.url), "utf8")
  } catch {
    console.error(`cannot read ${file}`)
    process.exit(1)
  }
  for (const line of raw.split("\n")) {
    const t = line.trim()
    if (!t || t.startsWith("#")) continue
    const i = t.indexOf("=")
    if (i > 0) process.env[t.slice(0, i).trim()] ??= t.slice(i + 1).trim()
  }
}
loadEnv("../.env.local")

const { RealDecoApi } = await import("../server/deco/api.ts")

const host = process.env.DECO_HOST ?? "192.168.0.181"
const api = new RealDecoApi(host, process.env.DECO_PASSWORD ?? "")
api.setAccount(process.env.DECO_ACCOUNT_EMAIL)

console.log(`host=${host}  parallel=${process.env.DECO_PARALLEL}  timeout=${process.env.DECO_TIMEOUT_MS}ms  retries=${process.env.DECO_RETRIES}\n`)

const t0 = Date.now()
await api.login()
console.log(`login OK in ${Date.now() - t0} ms`)

const t1 = Date.now()
const ov = await api.overview()
console.log(`overview OK in ${Date.now() - t1} ms  (this used to throw "object is not iterable")`)
console.log(`  nodes:   ${ov.nodes.length}`)
console.log(`  clients: ${ov.clients.length}`)

console.log("\n--- nodes ---")
for (const n of ov.nodes) console.log(`  ${n.name.padEnd(22)} ${n.model.padEnd(9)} ${n.ip.padEnd(16)} clients=${n.clientCount} online=${n.online}`)

console.log("\n--- clients ---")
for (const c of ov.clients) {
  const nm = c.name || c.mac
  console.log(`  ${nm.padEnd(26)} ${(c.ip ?? "-").padEnd(16)} ${c.mac} online=${c.online}`)
}

console.log("\n--- wan / wifi summary ---")
console.log(`  wan:  ${ov.wan ? `${ov.wan.dialType} ${ov.wan.ip || "(no ip)"}` : "null"}`)
console.log(`  wifi: ${ov.wifi.map((w) => `${w.band}:${w.host?.ssid ?? "?"}`).join(", ") || "none"}`)
