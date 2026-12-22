# Agent API

A token-authenticated JSON surface over the mesh, meant for scripts and agents
rather than for the dashboard's own browser session. It is mounted at `/api/v1`
by the same server, so there is no second process and no second router login
(the Deco allows only **one** local admin session).

## Enable it

```sh
DECO_API_TOKEN=$(openssl rand -hex 32)   # required; without it /api/v1 answers 503
DECO_AGENT_WRITES=true                   # optional; exposes the action endpoints
```

Put them in `.env.local` (loaded by `npm start`) or in the environment.

## Authenticate

```sh
curl -H "Authorization: Bearer $DECO_API_TOKEN" http://127.0.0.1:8899/api/v1/health
curl -H "X-Api-Key: $DECO_API_TOKEN"            http://127.0.0.1:8899/api/v1/clients
```

No cookies, no CSRF origin check, no session — a bad or missing token is a
`401`, an unset `DECO_API_TOKEN` is a `503`.

## Endpoints

Reads (always available):

| Endpoint | Returns |
|---|---|
| `GET /api/v1/health` | liveness + endpoint list |
| `GET /api/v1/openapi.json` | OpenAPI 3.0.3 document |
| `GET /api/v1/overview` | whole mesh in one snapshot |
| `GET /api/v1/nodes` | the Decos |
| `GET /api/v1/clients` | clients (name, IP, MAC, band, online) |
| `GET /api/v1/network` | WAN, LAN, DHCP, IPv6, UPnP, DMZ, DDNS, mode |
| `GET /api/v1/wifi` | schedule, LEDs, roaming, beamforming, channels, security |
| `GET /api/v1/parental` | HomeShield profiles |
| `GET /api/v1/qos` | QoS mode and bandwidth |
| `GET /api/v1/port-forwards` | port-forwarding rules |
| `GET /api/v1/reservations` | DHCP reservations |
| `GET /api/v1/blocked` | blocked clients |
| `GET /api/v1/logs` | router system log (slow) |
| `GET /api/v1/firmware` | firmware per node (slow) |
| `GET /api/v1/maintenance` | reboot schedule, auto-update |
| `GET /api/v1/vpn` | VPN server + client |
| `GET /api/v1/mesh` | mesh settings |
| `GET /api/v1/time` | router time/timezone |

Every response is `{"ok": true, "data": ...}`; errors are
`{"error": "...", "key": "...", "params": {...}}` with a matching HTTP status.

Actions (only when `DECO_AGENT_WRITES=true`), all `POST` with a JSON body:

`/api/v1/actions/{block,unblock,rename-client,reboot,pause-profile,set-priority,add-reservation,remove-reservation,set-led}`

```sh
curl -X POST http://127.0.0.1:8899/api/v1/actions/reboot \
  -H "Authorization: Bearer $DECO_API_TOKEN" -H 'Content-Type: application/json' -d '{}'
```

## MCP server

A thin MCP client of the same API, over stdio — it deliberately does **not**
open its own router session.

```sh
npm run build          # builds dist-mcp/index.js too
npm run mcp            # reads DECO_API_TOKEN / PORT from .env.local
```

Point an MCP client at it:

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
`deco_maintenance`, `deco_vpn`, `deco_mesh`, `deco_time`, plus
`deco_block`, `deco_unblock`, `deco_rename_client`, `deco_reboot` and
`deco_pause_profile` when writes are enabled.

## Testing

```sh
bash tools/test-agent-api.sh    # auth, OpenAPI, every read endpoint (live)
bash tools/test-mcp.sh          # stdio MCP session (live)
```
