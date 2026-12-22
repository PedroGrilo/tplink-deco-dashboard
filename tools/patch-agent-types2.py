#!/usr/bin/env python3
"""Api has non-function members (host, demo), so Parameters<Api[K]> fails the
constraint. Use a conditional type to pull the argument tuple off function
members only. Idempotent."""
from pathlib import Path
import sys

P = Path("server/agent-api.ts")
t = P.read_text(encoding="utf-8")

OLD = """/** Parameter types of Api methods, without importing every update interface. */
type P1<K extends keyof Api> = Parameters<Api[K]>[0]
/** Second parameter: the update object of the (mac|id, update) shaped methods. */
type P2<K extends keyof Api> = Parameters<Api[K]>[1]"""

NEW = """/**
 * Parameter types of Api methods, without importing every update interface.
 * Conditional because Api also has non-function members (`host`, `demo`).
 */
type ApiArgs<K extends keyof Api> = Api[K] extends (...args: infer A) => unknown ? A : never
type P1<K extends keyof Api> = ApiArgs<K>[0]
/** Second parameter: the update object of the (mac|id, update) shaped methods. */
type P2<K extends keyof Api> = ApiArgs<K>[1]"""

if OLD in t:
    P.write_text(t.replace(OLD, NEW, 1), encoding="utf-8")
    print("applied: conditional ApiArgs")
elif "type ApiArgs<" in t:
    print("already applied")
else:
    print("anchor not found", file=sys.stderr)
    sys.exit(1)
