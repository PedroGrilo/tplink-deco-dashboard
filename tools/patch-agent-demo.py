#!/usr/bin/env python3
"""Let the agent API run against the in-memory demo router (DECO_HOST=demo), so
write paths can be exercised without touching a real network. Idempotent."""
from pathlib import Path
import sys

IDX = Path("server/index.ts")

OLD = """async function agentApi(): Promise<DecoApi | null> {
  for (const e of entries.values()) return e.api
  if (!DECO_PASSWORD) return null"""

NEW = """async function agentApi(): Promise<DecoApi | null> {
  for (const e of entries.values()) return e.api
  // DECO_HOST=demo: the in-memory router. Lets write paths be exercised with no
  // real network attached.
  if (ALLOW_DEMO && DEFAULT_HOST.trim().toLowerCase() === "demo") {
    const existing = entries.get("demo")
    if (existing) return existing.api
    const entry = makeEntry(new DemoDecoApi(), new RouterMemory(demoFile, "demo", FORGET_AFTER_DAYS), "demo")
    entries.set("demo", entry)
    return entry.api
  }
  if (!DECO_PASSWORD) return null"""

t = IDX.read_text(encoding="utf-8")
if OLD in t:
    IDX.write_text(t.replace(OLD, NEW, 1), encoding="utf-8")
    print("applied: demo router for the agent API")
elif "DECO_HOST=demo: the in-memory router" in t:
    print("already applied")
else:
    print("anchor not found", file=sys.stderr)
    sys.exit(1)
