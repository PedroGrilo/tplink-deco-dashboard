#!/usr/bin/env python3
"""BlockedClient requires clientType; accept it (with a sane default) from the caller."""
from pathlib import Path
import sys

P = Path("server/agent-api.ts")
OLD = '  { path: "block", summary: "Block a client by MAC.", run: (a, b) => a.block({ mac: str(b, "mac"), name: str(b, "name") }) },'
NEW = '  { path: "block", summary: "Block a client by MAC (name/clientType default to the MAC and \\"other\\").", run: (a, b) => a.block({ mac: str(b, "mac"), name: str(b, "name") || str(b, "mac"), clientType: str(b, "clientType") || "other" }) },'

t = P.read_text(encoding="utf-8")
if OLD not in t:
    print("anchor not found" if NEW not in t else "already patched")
    sys.exit(0 if NEW in t else 1)
P.write_text(t.replace(OLD, NEW, 1), encoding="utf-8")
print("patched block action")
