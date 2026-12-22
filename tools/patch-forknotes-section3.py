#!/usr/bin/env python3
"""Replace FORK-NOTES section 3 by span (the arrow character made an exact
match fragile). Idempotent."""
from pathlib import Path
import sys

NOTES = Path("docs/FORK-NOTES.md")
START = "## 3. Optional per-node client scan"
END = "## 4. `package.json`"

NEW = """## 3. Per-node client attribution

`overview()` queried every Deco separately for its clients. Measured here:

```
per-node client queries (10 nodes): 197,919 ms total
mesh-wide client call  (1 call):     26,097 ms
```

The obvious shortcut does not work. The mesh-wide call does return every client
in one request, but on an X50 they all carry the same `access_host` (`"1"`), so
it says nothing about which Deco a client is attached to. Verified by dumping the
raw entries: **one distinct `access_host` value across all 62 clients.**

So attribution is decoupled from the snapshot:

| `DECO_NODE_CLIENT_SCAN` | Behaviour |
|---|---|
| `on` | ask every Deco during the snapshot (slow, ~200 s, always correct) |
| `background` | **default** — snapshot stays fast (~36 s); attribution refreshed behind the scenes, cached for `DECO_NODE_SCAN_TTL_MS` (default 15 min) |
| `off` | never attribute |

`Overview.attribution` reports `ready` / `pending` / `off`, so "counts not known
yet" is distinguishable from "these nodes have no clients" — the ambiguity that
made a 61-client mesh report zero clients on every node.

Measured with `background`: first snapshot 38 s reporting `pending`; ~180 s later
`ready` with Kitchen 1, Hall upstairs 32, Office 9, Dining room 18 — 60 of 61
clients placed (the remainder is a client the router would not attribute).

"""

t = NOTES.read_text(encoding="utf-8")
if "attribution` reports `ready`" in t:
    print("already updated")
    raise SystemExit(0)
i, j = t.find(START), t.find(END)
if i == -1 or j == -1 or j <= i:
    print(f"anchors not found (start={i}, end={j})", file=sys.stderr)
    raise SystemExit(1)
NOTES.write_text(t[:i] + NEW + t[j:], encoding="utf-8")
print(f"replaced section 3 ({j - i} -> {len(NEW)} chars)")
