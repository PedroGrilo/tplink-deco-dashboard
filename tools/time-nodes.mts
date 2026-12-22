/** Time each per-node client query to find what makes overview() slow. */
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

await api.login()
console.log("login OK\n")

const dev = await api.read<{ device_list: Record<string, unknown>[] }>("admin/device?form=device_list")
const nodes = Array.isArray(dev.device_list) ? dev.device_list : Object.values(dev.device_list)
console.log(`${nodes.length} nodes\n`)

let total = 0
for (const d of nodes) {
  const name = Buffer.from(String(d.custom_nickname ?? ""), "base64").toString("utf8").replace(/[^\x20-\x7e]/g, "") || String(d.mac)
  const t = Date.now()
  try {
    const r = await api.read<{ client_list: unknown }>("admin/client?form=client_list", { device_mac: d.mac })
    const cl = r.client_list
    const n = Array.isArray(cl) ? cl.length : cl && typeof cl === "object" ? Object.keys(cl).length : 0
    const ms = Date.now() - t
    total += ms
    console.log(`  ${name.padEnd(20)} ${String(ms).padStart(7)} ms  ${n} clients`)
  } catch (e) {
    const ms = Date.now() - t
    total += ms
    console.log(`  ${name.padEnd(20)} ${String(ms).padStart(7)} ms  FAILED ${(e as Error).message.slice(0, 40)}`)
  }
}

const t = Date.now()
const def = await api.read<{ client_list: unknown }>("admin/client?form=client_list", { device_mac: "default" })
const defN = Array.isArray(def.client_list) ? def.client_list.length : Object.keys(def.client_list ?? {}).length
console.log(`\n  ${"GLOBAL default".padEnd(20)} ${String(Date.now() - t).padStart(7)} ms  ${defN} clients`)
console.log(`\nper-node total: ${total} ms`)
