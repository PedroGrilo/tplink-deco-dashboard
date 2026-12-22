# Agent API

A token-authenticated JSON surface over the mesh, meant for scripts and agents
rather than for the dashboard's own browser session. It is mounted at `/api/v1`
by the same server, so there is no second process and no second router login
(the Deco allows only **one** local admin session).

## Enable it

```sh
DECO_API_TOKEN=$(openssl rand -hex 32)   # required; without it /api/v1 answers 503
```

Put it in `.env.local` (loaded by `npm start`) or in the environment. **Reads are
then available; writes stay off until you ask for them.**

## Authenticate

```sh
curl -H "Authorization: Bearer $DECO_API_TOKEN" http://127.0.0.1:8899/api/v1/health
curl -H "X-Api-Key: $DECO_API_TOKEN"            http://127.0.0.1:8899/api/v1/clients
```

No cookies, no CSRF origin check, no session — a bad or missing token is a
`401`, an unset `DECO_API_TOKEN` is a `503`.

## Read endpoints

`/api/v1/health` · `/api/v1/openapi.json` · `/api/v1/actions` ·
`overview` (carries `attribution: ready|pending|off`) · `nodes` · `clients` · `network` · `wifi` · `parental` · `qos` ·
`port-forwards` · `reservations` · `blocked` · `logs` · `firmware` ·
`maintenance` · `vpn` · `mesh` · `time`

Every response is `{"ok": true, "data": ...}`; errors are
`{"error": "...", "key": "...", "params": {...}}` with a matching HTTP status.

## Write actions — three tiers

Mutations are **off by default** and grouped by blast radius. `GET /api/v1/actions`
lists every action with its tier and whether it is currently enabled.

| Tier | Meaning | Examples |
|---|---|---|
| **safe** (13) | reversible, targeted | `block`, `unblock`, `rename-client`, `set-priority`, `add-reservation`, `modify-reservation`, `remove-reservation`, `set-led`, `set-node-room`, `set-guest`, `set-qos-mode`, `set-auto-update`, `set-reboot-schedule` |
| **disruptive** (14) | changes radios/addressing, or an outage | `pause-profile`, `reboot`, `update-wifi`, `set-security`, `set-channel`, `set-fast-roaming`, `set-beamforming`, `set-wifi-schedule`, `set-bandwidth`, `set-client-mesh`, `set-wired-auto-add`, `add-profile`, `modify-profile`, `remove-profile` |
| **dangerous** (14) | can cost you access or expose you | `set-lan`, `set-wan`, `set-dhcp`, `set-vlan`, `set-ipv6`, `set-mode`, `set-upnp`, `set-dmz`, `add/modify/remove-port-forward`, `remove-node`, `firmware-start`, `raw` |

### Configuration

| Variable | Default | Effect |
|---|---|---|
| `DECO_AGENT_WRITES` | `off` | ceiling: `off`, `safe` or `full` (safe + disruptive). `true`/`on`/`1` mean `full` |
| `DECO_AGENT_WRITE_ALLOW` | *(empty)* | **extra** actions granted on top of the ceiling, comma-separated. It adds; it does not replace |
| `DECO_AGENT_WRITE_DANGEROUS` | `false` | required before **any** dangerous action can run, however it was granted |
| `DECO_AGENT_AUDIT` | `true` | set `false` to stop writing the audit log |

Common shapes:

```sh
# reads only (default)
DECO_API_TOKEN=...

# safe mutations
DECO_AGENT_WRITES=safe

# safe + disruptive
DECO_AGENT_WRITES=full

# safe + disruptive, plus only this one dangerous action
DECO_AGENT_WRITES=full DECO_AGENT_WRITE_DANGEROUS=true DECO_AGENT_WRITE_ALLOW=set-lan

# tightly scoped: block/unblock only, nothing else at all
DECO_AGENT_WRITES=off DECO_AGENT_WRITE_ALLOW=block,unblock
```

## Calling an action

```sh
curl -X POST http://127.0.0.1:8899/api/v1/actions/set-led \
  -H "Authorization: Bearer $DECO_API_TOKEN" -H 'Content-Type: application/json' \
  -d '{"mode":"off"}'
```

Every action answers with the same envelope:

```json
{ "ok": true, "action": "set-led", "dryRun": false, "data": null }
```

### Dry run

Add `?dryRun=1` (or `{"dryRun": true}`) to validate an action **without
contacting the router**. Safety guards run too, so a dry run also reports
refusals:

```json
{
  "ok": true, "action": "reboot", "dryRun": true,
  "data": {
    "wouldCall": "reboot", "tier": "disruptive", "args": {},
    "note": "Validated locally; the router was not contacted."
  }
}
```

### Guards

Independent of the tiers, some actions refuse by design:

- **Never block a Deco.** Blocking a node would take part of the mesh down.
- **Never block the caller or this server.** You would lose the connection you
  are talking over.
- **Confirm a whole-mesh operation.** `reboot` with no `macs` needs
  `{"confirm":"reboot-all"}`; that drops every client for minutes.
- **Confirm anything dangerous.** Each dangerous action needs
  `{"confirm":"<action-name>"}`, so a typo or a wild automation cannot fire one.

Refusals are `409`; a disabled action is `403`.

### Audit log

Every action — including dry runs and refusals — is appended to
`$DATA_DIR/agent-audit.log` as JSON lines:

```json
{"ts":"2026-12-21T07:28:41.123Z","ip":"192.168.0.11","action":"set-led","dryRun":false,
 "args":{"mode":"off"},"ms":812,"ok":true}
```

Fields whose names look like secrets (`pass`, `key`, `token`, `psk`, `secret`,
`credential`) are stored as `"[redacted]"`, so the log never becomes a credential
store.

## MCP server

A thin MCP client of the same API, over stdio — it deliberately does **not**
open its own router session.

```sh
npm run build          # builds dist-mcp/index.js too
npm run mcp            # reads DECO_API_TOKEN / PORT from .env.local
```

```json
{
  "mcpServers": {
    "deco-mesh": {
      "command": "node",
      "args": ["/path/to/deco-webapp/dist-mcp/index.js"],
      "env": { "DECO_API_TOKEN": "...", "DECO_AGENT_URL": "http://127.0.0.1:8899" }
    }
  }
}
```

Tools: `deco_overview`, `deco_nodes`, `deco_clients`, `deco_network`,
`deco_wifi`, `deco_qos`, `deco_parental`, `deco_port_forwards`,
`deco_reservations`, `deco_blocked`, `deco_logs`, `deco_firmware`,
`deco_maintenance`, `deco_vpn`, `deco_mesh`, `deco_time`, plus mutating tools
(`deco_block`, `deco_unblock`, `deco_rename_client`, `deco_reboot`,
`deco_pause_profile`) when writes are enabled.

## Testing

```sh
python3 tools/test-agent-writes-demo.py   # all write paths + gates, on the in-memory DEMO router
bash    tools/test-agent-api.sh           # live: auth, OpenAPI, reads, and that writes stay refused
bash    tools/test-mcp.sh                 # live: MCP stdio session
```

The write tests deliberately run against `DECO_HOST=demo`, so the mutating code
paths are exercised without touching a real network. On a live mesh the checker
asserts that a mutation is **refused**, not applied.
