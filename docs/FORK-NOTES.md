# Fork notes: X50/X55 compatibility

What this fork changes over upstream `PedroGrilo/tplink-deco-dashboard`, why,
and what is worth sending upstream.

Tested against a **Deco X50 1.2 (firmware 1.4.5, AP mode) master with nine
satellites** (X50, X60, P7, E4R) and ~60 clients.

## 1. Empty lists arrive as `{}`, not `[]` (the real bug)

Upstream code reads router lists like this:

```ts
const rawNodes: Raw[] = devices?.device_list ?? []
for (const c of perClient[i]?.client_list ?? []) { ... }
```

On this firmware an **empty list is an empty object**. `??` only catches
`null`/`undefined`, so the `{}` slips through and the `for...of` throws:

```
object is not iterable (cannot read property Symbol(Symbol.iterator))
```

Because most nodes have no clients, `overview()` failed on **every** request —
the dashboard's main page and `/api/v1/overview` were both dead.

Fix: `asArray()` in `server/deco/common.ts`, applied to every router-supplied
list (`device_list`, `client_list`, `owner_list`, `account_list`, …) in
`api.ts` and `mesh.ts`:

```ts
export function asArray<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[]
  if (value && typeof value === "object") return Object.values(value as Record<string, T>)
  return []
}
```

Observed raw shapes on the X50:

```
Laundry   -> client_list = {}      (0 clients)
Attic     -> client_list = {}      (0 clients)
Hall up.  -> client_list = [ ... ] (48 clients)
```

Reproduce upstream with `tools/verify-live.mts`.

## 2. Configurable timeouts and retries

Defaults were 15 s, and this router needs 13–29 s **per call**. Every knob is
now an env var:

| Variable | Default | Why |
|---|---|---|
| `DECO_TIMEOUT_MS` | 15000 | this mesh needs ~45 s |
| `DECO_SLOW_TIMEOUT_MS` | 60000 | firmware/cloud reads |
| `DECO_RETRIES` | 2 | retry transport drops only |
| `DECO_RETRY_BACKOFF_MS` | 1500 | linear backoff |
| `DECO_PARALLEL` | 4 | set 1 here; the router serialises anyway |

Retries fire **only** on transport errors (`unreachable`, `tmp_timeout`) —
never on an auth failure, so a wrong password cannot burn the Deco's
login-attempt budget (it locks local login after too many).

## 3. Per-node client attribution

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

## 4. `package.json`

`npm start` and `npm run mcp` load `.env.local` via
`node --env-file-if-exists` (needs Node ≥ 22.9), so credentials never have to
appear on a command line.

## Files touched

```
server/deco/common.ts      + asArray()
server/deco/api.ts         list handling, NODE_CLIENT_SCAN, timeouts
server/deco/mesh.ts        list handling
server/deco/transport.ts   configurable timeouts, retry loop
server/agent-api.ts        NEW  token API + generated OpenAPI
server/mcp.ts              NEW  MCP stdio server
server/index.ts            mounts /api/v1, agentApi() helper
package.json               env-file loading, build:mcp, mcp
docs/AGENT-API.md          NEW
tools/patch-x50-x55*.py    the patches, re-runnable and idempotent
tools/verify-live.mts      live check for the fix
tools/time-nodes.mts       measures the per-node cost
tools/test-agent-api.sh    live agent API test
tools/test-mcp.sh          live MCP test
```

## Sending it upstream

Patches 1–3 are the ones worth a PR: they are firmware-compatibility fixes
with no behaviour change on firmware that already returns `[]`, and the flags
default to the current behaviour. The agent API and MCP server are additive
and could stay in this fork.

## 5. Mutating actions are tiered, off by default, and audited

Exposing `block`/`reboot` over a token API is the part most likely to bite, so
writes are grouped by blast radius and gated independently of reads:

| Tier | Count | Gate |
|---|---|---|
| safe | 13 | `DECO_AGENT_WRITES=safe` (or `full`) |
| disruptive | 14 | `DECO_AGENT_WRITES=full` |
| dangerous | 14 | `DECO_AGENT_WRITE_DANGEROUS=true` **and** named in `DECO_AGENT_WRITE_ALLOW` |

The allow-list is **additive**: `writes=safe` + `allow=reboot` gives the safe set
plus reboot, rather than replacing the set. (The first cut replaced it, which meant
granting one dangerous action silently switched off every safe one.)

Also added:

- `?dryRun=1` — validates an action, runs the guards, and reports what it *would*
  do without contacting the router.
- Guards: never block a Deco; never block the caller or this server; a whole-mesh
  `reboot` needs `{"confirm":"reboot-all"}`; every dangerous action needs
  `{"confirm":"<name>"}`.
- An audit log at `$DATA_DIR/agent-audit.log`, with fields that look like secrets
  stored as `[redacted]`.

The write paths are tested against the in-memory demo router
(`tools/test-agent-writes-demo.py`), not against a live network.
