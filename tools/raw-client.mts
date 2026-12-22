/** Dump raw global client_list entries: do they say which Deco a client is on? */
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

const r = await api.read<{ client_list: unknown }>("admin/client?form=client_list", { device_mac: "default" })
const list = Array.isArray(r.client_list) ? r.client_list : Object.values(r.client_list ?? {})
console.log(`global entries: ${list.length}\n`)
console.log("first entry keys:", Object.keys(list[0] ?? {}).join(", "))
console.log()
console.log(JSON.stringify(list[0], null, 2)?.slice(0, 1200))
console.log("\n--- does any entry mention a node/device id? ---")
const keys = new Set<string>()
for (const o of list as Record<string, unknown>[]) for (const k of Object.keys(o)) keys.add(k)
console.log([...keys].sort().join(", "))
