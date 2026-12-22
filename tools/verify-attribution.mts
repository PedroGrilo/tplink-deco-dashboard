/**
 * Verify per-node client attribution: the snapshot must stay fast while the
 * counts fill in behind the scenes.
 */
import { readFileSync, rmSync } from "node:fs"

for (const line of readFileSync(new URL("../.env.local", import.meta.url), "utf8").split("\n")) {
  const t = line.trim()
  if (!t || t.startsWith("#")) continue
  const i = t.indexOf("=")
  if (i > 0) process.env[t.slice(0, i).trim()] ??= t.slice(i + 1).trim()
}
process.env.DECO_NODE_CLIENT_SCAN = "background"

const { RealDecoApi } = await import("../server/deco/api.ts")
const api = new RealDecoApi(process.env.DECO_HOST!, process.env.DECO_PASSWORD ?? "")

const show = (o: Awaited<ReturnType<typeof api.overview>>, label: string) => {
  const withClients = o.nodes.filter((n) => n.clientCount > 0)
  const sum = o.nodes.reduce((a, n) => a + n.clientCount, 0)
  console.log(`  ${label}`)
  console.log(`    attribution: ${o.attribution}   total clients: ${o.clients.length}   attributed: ${sum}`)
  for (const n of o.nodes) {
    if (n.clientCount > 0 || o.attribution === "off") {
      console.log(`      ${n.name.padEnd(22)} ${String(n.clientCount).padStart(3)}`)
    }
  }
  if (withClients.length === 0 && o.attribution !== "off") console.log("      (none attributed yet)")
}

await api.login()
console.log("login OK\n")

let t = Date.now()
const first = await api.overview()
console.log(`first snapshot: ${((Date.now() - t) / 1000).toFixed(1)} s`)
show(first, "immediately after start")

console.log("\nwaiting for the background scan (one call per Deco, ~20 s each)...")
for (let i = 0; i < 40; i++) {
  await new Promise((r) => setTimeout(r, 10_000))
  const o = await api.overview()
  if (o.attribution === "ready") {
    console.log(`\nattribution ready after ~${i * 10 + 10} s of polling (snapshot itself: ${((Date.now() - t) / 1000).toFixed(1)} s total elapsed)`)
    show(o, "after the scan")
    const sum = o.nodes.reduce((a, n) => a + n.clientCount, 0)
    console.log(`\n  consistency: ${sum} attributed vs ${o.clients.length} total clients`)
    break
  }
  if (i % 3 === 0) process.stdout.write(".")
}

rmSync(new URL("../.ekko-placeholder", import.meta.url), { force: true })
