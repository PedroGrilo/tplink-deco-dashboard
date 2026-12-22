#!/usr/bin/env python3
"""
Make the write allow-list ADDITIVE rather than a replacement.

Before: setting DECO_AGENT_WRITE_ALLOW=set-lan switched off every safe action
too, so enabling one dangerous action cost you the safe ones. Now the mode sets
a ceiling and the allow-list grants specific actions on top of it.

  enabled = (dangerous ? DANGEROUS_ENABLED : true)
            && (name in ALLOWLIST || tier is within WRITE_MODE)

Idempotent.
"""
from pathlib import Path
import sys

P = Path("server/agent-api.ts")
t = P.read_text(encoding="utf-8")
orig = t

OLD_DOC = """ *   DECO_AGENT_WRITES=off|safe|full   ("true"/"on"/"1" are accepted as "full")
 *   DECO_AGENT_WRITE_ALLOW=a,b,c      explicit allow-list, overrides the tier mode
 *   DECO_AGENT_WRITE_DANGEROUS=true   plus naming the action in the allow-list,
 *                                     required before a dangerous action can run"""

NEW_DOC = """ *   DECO_AGENT_WRITES=off|safe|full   the ceiling ("true"/"on"/"1" mean "full")
 *   DECO_AGENT_WRITE_ALLOW=a,b,c      EXTRA actions granted on top of the ceiling
 *                                     (e.g. writes=safe + allow=reboot)
 *   DECO_AGENT_WRITE_DANGEROUS=true   required before any dangerous action runs
 *                                     at all, however it was granted"""

OLD_FN = """function isEnabled(a: Action): boolean {
  if (a.tier === "dangerous") {
    // Two independent opt-ins for anything that can cost access to the network.
    return DANGEROUS_ENABLED && ALLOWLIST.includes(a.name)
  }
  if (WRITE_MODE === "off") return false
  if (ALLOWLIST.length) return ALLOWLIST.includes(a.name)
  return a.tier === "safe" || WRITE_MODE === "full"
}"""

NEW_FN = """function isEnabled(a: Action): boolean {
  // Anything that can cost access to the network needs its own opt-in, however
  // it was granted: the flag applies to every dangerous action.
  if (a.tier === "dangerous" && !DANGEROUS_ENABLED) return false
  // The allow-list grants actions on top of the ceiling, it does not replace it.
  if (ALLOWLIST.includes(a.name)) return true
  if (a.tier === "dangerous") return false // never by tier alone
  if (WRITE_MODE === "off") return false
  return a.tier === "safe" || WRITE_MODE === "full"
}"""

OLD_REASON = """function disabledReason(a: Action): string {
  if (a.tier === "dangerous") {
    if (!DANGEROUS_ENABLED) return "dangerous actions are off: set DECO_AGENT_WRITE_DANGEROUS=true and name this action in DECO_AGENT_WRITE_ALLOW"
    return `add '${a.name}' to DECO_AGENT_WRITE_ALLOW`
  }
  if (WRITE_MODE === "off") return "writes are off: set DECO_AGENT_WRITES=safe or =full"
  return `'${a.name}' is tier '${a.tier}': set DECO_AGENT_WRITES=full, or name it in DECO_AGENT_WRITE_ALLOW`
}"""

NEW_REASON = """function disabledReason(a: Action): string {
  if (a.tier === "dangerous" && !DANGEROUS_ENABLED) {
    return "dangerous actions are off: set DECO_AGENT_WRITE_DANGEROUS=true and add this action to DECO_AGENT_WRITE_ALLOW"
  }
  if (WRITE_MODE === "off") return "writes are off: set DECO_AGENT_WRITES=safe or =full"
  return `'${a.name}' is tier '${a.tier}': set DECO_AGENT_WRITES=full, or add it to DECO_AGENT_WRITE_ALLOW`
}"""

problems = []
for old, new, label in [
    (OLD_DOC, NEW_DOC, "header doc"),
    (OLD_FN, NEW_FN, "isEnabled"),
    (OLD_REASON, NEW_REASON, "disabledReason"),
]:
    if old in t:
        t = t.replace(old, new, 1)
        print(f"  applied  {label}")
    elif new in t:
        print(f"  skip     {label} (already applied)")
    else:
        problems.append(label)

if t != orig:
    P.write_text(t, encoding="utf-8")

if problems:
    print("PROBLEMS:", ", ".join(problems), file=sys.stderr)
    sys.exit(1)
