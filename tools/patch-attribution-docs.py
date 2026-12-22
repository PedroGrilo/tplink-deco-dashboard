#!/usr/bin/env python3
"""Demo router: report attribution as ready (it always knows its topology), and
document the attribution change. Idempotent."""
from pathlib import Path
import sys

DEMO = Path("server/deco/demo.ts")
NOTES = Path("docs/FORK-NOTES.md")
AGENT = Path("docs/AGENT-API.md")

problems: list[str] = []

# --- demo.ts: the fake mesh knows its own topology, so attribution is ready ---
t = DEMO.read_text(encoding="utf-8")
OLD = "      fetchedAt: Date.now(),"
NEW = "      fetchedAt: Date.now(),\n      attribution: \"ready\" as const,"
if OLD in t and "attribution:" not in t:
    DEMO.write_text(t.replace(OLD, NEW, 1), encoding="utf-8")
    print("  applied  demo.ts attribution")
elif "attribution:" in t:
    print("  skip     demo.ts already has it")
else:
    problems.append("demo.ts anchor")

# --- FORK-NOTES: replace the section 3 text with the new behaviour ---
n = NOTES.read_text(encoding="utf-8")
OLD3 = """**3. `DECO_NODE_CLIENT_SCAN` — `server/deco/api.ts`**

`overview()` queried every node separately. Measured on this mesh:

```
per-node client queries (10 nodes): 197,919 ms total
mesh-wide client call  (1 call):     26,097 ms
```

`DECO_NODE_CLIENT_SCAN=off` reads the mesh-wide client list in one call.
Trade-off: the router does not say which node a client is attached to, so per-node
`clientCount` stays 0. Net effect here: **229 s → 36 s**. Default is unchanged (`on`)."""

NEW3 = """**3. Per-node client attribution — `server/deco/api.ts`**

`overview()` queried every Deco separately for its clients. Measured here:

```
per-node client queries (10 nodes): 197,919 ms total
mesh-wide client call  (1 call):     26,097 ms
```

The obvious shortcut does not work: the mesh-wide call returns every client, but
on an X50 they all carry the same `access_host` (`"1"`), so it says nothing about
which Deco a client is attached to. Verified by dumping the raw entries — one
distinct value across all 62 clients.

So attribution is decoupled from the snapshot instead:

| `DECO_NODE_CLIENT_SCAN` | Behaviour |
|---|---|
| `on` | ask every Deco during the snapshot (slow, ~200 s, always correct) |
| `background` | **default** — snapshot stays fast (~36 s), attribution refreshed behind the scenes, cached for `DECO_NODE_SCAN_TTL_MS` (15 min) |
| `off` | never attribute |

`Overview.attribution` reports `ready` / `pending` / `off`, so "counts not known
yet" is distinguishable from "these nodes have no clients" — the ambiguity that
made every node read 0.

Measured: first snapshot 38 s with `attribution: "pending"`; ~180 s later
`"ready"` with Kitchen 1, Hall upstairs 32, Office 9, Dining room 18 — 60 of 61
clients attributed (the remainder is a client the router would not place)."""

if OLD3 in n:
    NOTES.write_text(n.replace(OLD3, NEW3, 1), encoding="utf-8")
    print("  applied  FORK-NOTES section 3")
elif "attribution` reports" in n:
    print("  skip     FORK-NOTES already updated")
else:
    problems.append("FORK-NOTES anchor")

# --- AGENT-API: mention the field ---
a = AGENT.read_text(encoding="utf-8")
OLD_A = "`overview` · `nodes` · `clients` ·"
NEW_A = "`overview` (carries `attribution: ready|pending|off`) · `nodes` · `clients` ·"
if OLD_A in a:
    AGENT.write_text(a.replace(OLD_A, NEW_A, 1), encoding="utf-8")
    print("  applied  AGENT-API note")
else:
    print("  skip     AGENT-API already noted")

print()
if problems:
    print("PROBLEMS:", ", ".join(problems), file=sys.stderr)
    sys.exit(1)
print("all good")
