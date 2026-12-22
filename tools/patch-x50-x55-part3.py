#!/usr/bin/env python3
"""
Part 3 of the X50/X55 hardening: make the HTTP timeouts configurable and retry
transport-level failures with backoff. A slow mesh (X50 fw 1.4.5 answers a
single read in 12-15 s) drops the odd request; the default 15 s ceiling plus
4-way parallelism made whole snapshots fail. Idempotent.
"""
from pathlib import Path
import sys

T = Path("server/deco/transport.ts")
P = Path("package.json")

AH = "255.0.0.0.0"  # unused sentinel

OLD_AGENTS = """const insecureAgent = new Agent({ connect: { rejectUnauthorized: false }, headersTimeout: 15_000, bodyTimeout: 15_000 })
/** For requests the router answers only after talking to TP-Link's servers (firmware checks). */
const slowAgent = new Agent({ connect: { rejectUnauthorized: false }, headersTimeout: 60_000, bodyTimeout: 60_000 })"""

NEW_AGENTS = """/**
 * How long to wait for a reply. Some Decos are slow: an X50 (fw 1.4.5) can take
 * 12-15 s to answer a single read, and per-node client queries are slower still,
 * so the 15 s ceiling is configurable.
 */
const TIMEOUT_MS = Math.max(5_000, Number(process.env.DECO_TIMEOUT_MS ?? 15_000) || 15_000)
const SLOW_TIMEOUT_MS = Math.max(TIMEOUT_MS, Number(process.env.DECO_SLOW_TIMEOUT_MS ?? 60_000) || 60_000)

const insecureAgent = new Agent({ connect: { rejectUnauthorized: false }, headersTimeout: TIMEOUT_MS, bodyTimeout: TIMEOUT_MS })
/** For requests the router answers only after talking to TP-Link's servers (firmware checks). */
const slowAgent = new Agent({ connect: { rejectUnauthorized: false }, headersTimeout: SLOW_TIMEOUT_MS, bodyTimeout: SLOW_TIMEOUT_MS })"""

OLD_PARALLEL = "const MAX_PARALLEL = Math.min(8, Math.max(1, Number(process.env.DECO_PARALLEL ?? 4) || 1))"

NEW_PARALLEL = """const MAX_PARALLEL = Math.min(8, Math.max(1, Number(process.env.DECO_PARALLEL ?? 4) || 1))

/**
 * A slow mesh drops the odd read: a request that timed out once usually answers
 * on the next try. Only transport-level failures are retried - never an
 * authentication or a router error, so a wrong password is still reported at
 * once and cannot burn the Deco's login-attempt budget.
 */
const RETRIES = Math.max(0, Number(process.env.DECO_RETRIES ?? 2) || 0)
const RETRY_BACKOFF_MS = Math.max(0, Number(process.env.DECO_RETRY_BACKOFF_MS ?? 1_500) || 0)

function isTransient(err: unknown): boolean {
  return err instanceof DecoError && (err.key === "unreachable" || err.key === "tmp_timeout")
}"""

OLD_IMPORT = 'import { DecoError } from "./common.ts"'
NEW_IMPORT = 'import { DecoError, sleep } from "./common.ts"'

OLD_REQUEST = """      const used = this.session
      try {
        return await this.send<T>(path, payload, opts)
      } catch (err) {
        if (err instanceof DecoError && (err.status === 401 || err.code === -40401)) {
          await this.relogin(used)
          return await this.send<T>(path, payload, opts)
        }
        throw err
      }"""

NEW_REQUEST = """      const used = this.session
      for (let attempt = 0; ; attempt++) {
        try {
          return await this.send<T>(path, payload, opts)
        } catch (err) {
          if (err instanceof DecoError && (err.status === 401 || err.code === -40401)) {
            await this.relogin(used)
            return await this.send<T>(path, payload, opts)
          }
          if (attempt < RETRIES && isTransient(err)) {
            await sleep(RETRY_BACKOFF_MS * (attempt + 1))
            continue
          }
          throw err
        }
      }"""

OLD_START = '"start": "node dist-server/index.js",'
NEW_START = '"start": "node --env-file-if-exists=.env.local dist-server/index.js",'

PATCHES: list[tuple[Path, str, str, str]] = [
    (T, OLD_IMPORT, NEW_IMPORT, "transport: import sleep"),
    (T, OLD_AGENTS, NEW_AGENTS, "transport: configurable timeouts"),
    (T, OLD_PARALLEL, NEW_PARALLEL, "transport: retry constants"),
    (T, OLD_REQUEST, NEW_REQUEST, "transport: retry loop"),
    (P, OLD_START, NEW_START, "package.json: load .env.local"),
]

problems: list[str] = []
cache: dict[Path, str] = {}

for path, old, new, label in PATCHES:
    text = cache.get(path) or path.read_text(encoding="utf-8")
    marker = new.splitlines()[0]
    if old not in text:
        if marker in text:
            print(f"  skip (already applied)  {label}")
        else:
            problems.append(f"{label}: anchor not found in {path}")
        cache[path] = text
        continue
    text = text.replace(old, new, 1)
    cache[path] = text
    print(f"  applied                 {label}")

for path, text in cache.items():
    path.write_text(text, encoding="utf-8")

print()
if problems:
    print("PROBLEMS:")
    for p in problems:
        print("  -", p)
    sys.exit(1)
print("all good")
