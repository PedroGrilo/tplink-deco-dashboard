#!/usr/bin/env python3
"""Mount the agent API in server/index.ts (before the browser session middleware)."""
from pathlib import Path
import sys

IDX = Path("server/index.ts")

OLD_IMPORT = 'import { DecoError } from "./deco/transport.ts"'
NEW_IMPORT = 'import { DecoError } from "./deco/transport.ts"\nimport { createAgentApi } from "./agent-api.ts"'

OLD_PIN = "/** DECO_PASSWORD: sign in to DECO_HOST at start, so alerts keep working after a restart. */"
NEW_PIN = '''/**
 * The router connection the agent API uses.
 *
 * The Deco keeps only ONE local admin session, so opening a second login would
 * kick out whoever is already signed in. Reuse whatever the server already
 * holds: a signed-in browser session, the pinned DECO_PASSWORD connection, or
 * (only if neither exists) a fresh login with DECO_PASSWORD.
 */
async function agentApi(): Promise<DecoApi | null> {
  for (const e of entries.values()) return e.api
  if (!DECO_PASSWORD) return null
  const target = await assertRouterHost(DEFAULT_HOST, ALLOW_PUBLIC_HOSTS)
  const key = `${target}|${createHmac("sha256", PROCESS_KEY).update(DECO_PASSWORD).digest("hex")}`
  const existing = entries.get(key)
  if (existing) return existing.api
  const api = new RealDecoApi(target, DECO_PASSWORD)
  await api.login()
  const entry = makeEntry(api, new RouterMemory(dataFile, target, FORGET_AFTER_DAYS), target)
  api.setAccount(entry.memory.account ?? DEFAULT_ACCOUNT)
  entries.set(key, { ...entry, pinned: true })
  return api
}

/** DECO_PASSWORD: sign in to DECO_HOST at start, so alerts keep working after a restart. */'''

OLD_MOUNT = '''app.use("/api/*", async (c, next) => {
  const wait = apiLimiter.check(clientIp(c))'''

NEW_MOUNT = '''// Agent API: bearer-token, no cookies. Mounted ahead of the browser middleware
// below so it does not inherit the session requirement or the CSRF origin check.
app.route("/api/v1", createAgentApi({ getApi: agentApi }))

app.use("/api/*", async (c, next) => {
  const wait = apiLimiter.check(clientIp(c))'''

problems: list[str] = []
text = IDX.read_text(encoding="utf-8")

for old, new, label in [
    (OLD_IMPORT, NEW_IMPORT, "index: import agent api"),
    (OLD_PIN, NEW_PIN, "index: agentApi() helper"),
    (OLD_MOUNT, NEW_MOUNT, "index: mount /api/v1"),
]:
    if old not in text:
        problems.append(f"{label}: anchor not found")
        continue
    if new.splitlines()[0] in text and old not in text:
        print(f"  skip (applied)  {label}")
        continue
    text = text.replace(old, new, 1)
    print(f"  applied  {label}")

IDX.write_text(text, encoding="utf-8")
print()
if problems:
    print("PROBLEMS:")
    for p in problems:
        print("  -", p)
    sys.exit(1)
print("all good")
