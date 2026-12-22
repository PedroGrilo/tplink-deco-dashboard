/**
 * Agent-friendly API.
 *
 * A stable, token-authenticated JSON surface meant for scripts and agents rather
 * than for the dashboard's own browser session:
 *
 *   - `Authorization: Bearer <DECO_API_TOKEN>` (or `X-Api-Key`) - no cookies, no CSRF dance.
 *   - Read-only by default. Mutating actions need DECO_AGENT_WRITES=true.
 *   - An OpenAPI 3 document is served at /api/v1/openapi.json, generated from the
 *     same tables that register the routes, so it cannot drift.
 *
 * Mounted by index.ts at /api/v1, ahead of the browser session middleware.
 */
import { Hono, type Context } from "hono"
import type { DecoApi } from "./deco/api.ts"
import { DecoError } from "./deco/transport.ts"
import { RateLimiter } from "./security.ts"

type Api = DecoApi
type Body = Record<string, unknown>
type Runner = (api: Api, body: Body) => Promise<unknown>

interface Route {
  /** path under /api/v1 */
  path: string
  summary: string
  /** true when the call makes the router do slow work */
  slow?: boolean
  run: Runner
}

const READ_ROUTES: Route[] = [
  { path: "overview", summary: "Whole mesh in one snapshot: nodes, clients, WAN, Wi-Fi and performance.", run: (a) => a.overview() },
  { path: "nodes", summary: "The Decos in the mesh.", run: async (a) => (await a.overview()).nodes },
  { path: "clients", summary: "Clients the mesh knows, with IP, MAC, band and online state.", run: async (a) => (await a.overview()).clients },
  { path: "network", summary: "WAN, LAN, DHCP, IPv6, UPnP, DMZ, DDNS and the operation mode.", run: (a) => a.network() },
  { path: "wifi", summary: "Wi-Fi schedule, LEDs, fast roaming, beamforming, channels and security modes.", run: (a) => a.wifiAdvanced() },
  { path: "parental", summary: "HomeShield parental-control profiles.", run: (a) => a.parental() },
  { path: "qos", summary: "QoS mode and the plan bandwidth.", run: (a) => a.qos() },
  { path: "port-forwards", summary: "Port-forwarding rules.", run: (a) => a.portForwards() },
  { path: "reservations", summary: "DHCP address reservations.", run: (a) => a.reservations() },
  { path: "blocked", summary: "Clients currently blocked.", run: (a) => a.blocked() },
  { path: "logs", summary: "The router's own system log.", slow: true, run: (a) => a.logs() },
  { path: "firmware", summary: "Firmware per Deco; asks the router to check for updates.", slow: true, run: (a) => a.firmwareCheck() },
  { path: "maintenance", summary: "Reboot schedule and automatic firmware updates.", run: (a) => a.maintenance() },
  { path: "vpn", summary: "The Deco's VPN server and VPN client state.", run: (a) => a.vpn() },
  { path: "mesh", summary: "Mesh settings such as wired auto-add.", run: (a) => a.mesh() },
  { path: "time", summary: "Router time and timezone.", run: (a) => a.time() },
]

const str = (b: Body, k: string): string => (typeof b[k] === "string" ? (b[k] as string) : "")
const numOf = (b: Body, k: string): number => (typeof b[k] === "number" ? (b[k] as number) : Number(b[k] ?? 0) || 0)

/** Mutating actions. Only registered when DECO_AGENT_WRITES=true. */
const WRITE_ROUTES: Route[] = [
  { path: "block", summary: "Block a client by MAC (name/clientType default to the MAC and \"other\").", run: (a, b) => a.block({ mac: str(b, "mac"), name: str(b, "name") || str(b, "mac"), clientType: str(b, "clientType") || "other" }) },
  { path: "unblock", summary: "Unblock a client by MAC.", run: (a, b) => a.unblock(str(b, "mac")) },
  { path: "rename-client", summary: "Rename a client on the router itself (it must be online).", run: (a, b) => a.renameClient(str(b, "mac"), str(b, "name")) },
  { path: "reboot", summary: "Reboot the whole mesh, or only the given MACs.", run: (a, b) => a.reboot(Array.isArray(b.macs) ? (b.macs as string[]) : undefined) },
  { path: "pause-profile", summary: "Pause or resume a parental-control profile.", run: (a, b) => a.pauseProfile(str(b, "id"), b.paused !== false) },
  { path: "set-priority", summary: "High-priority a client (seconds; -1 always, 0 off).", run: (a, b) => a.setPriority(str(b, "mac"), numOf(b, "duration")) },
  { path: "add-reservation", summary: "Reserve an address for a client.", run: (a, b) => a.addReservation({ mac: str(b, "mac"), ip: str(b, "ip") }) },
  { path: "remove-reservation", summary: "Drop a client's reservation.", run: (a, b) => a.removeReservation(str(b, "mac")) },
  { path: "set-led", summary: "Turn the Decos' LEDs on or off.", run: (a, b) => a.setLed({ mode: (str(b, "mode") || "on") as "on" | "off" }) },
]

export interface AgentDeps {
  /** Resolves the shared router connection, or null when the server has no credentials. */
  getApi: () => Promise<Api | null>
}

export function createAgentApi(deps: AgentDeps) {
  const app = new Hono()
  const token = process.env.DECO_API_TOKEN ?? ""
  const writes = process.env.DECO_AGENT_WRITES === "true"
  const limiter = new RateLimiter(600, 60_000)

  const authed = (c: Context): boolean => {
    if (!token) return false
    const h = c.req.header("authorization") ?? ""
    const bearer = h.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : ""
    return (bearer || c.req.header("x-api-key") || "") === token
  }

  const toError = (c: Context, err: unknown) => {
    if (err instanceof DecoError) {
      return c.json({ error: err.message, key: err.key, params: err.params }, (err.status || 502) as 400)
    }
    return c.json({ error: (err as Error).message ?? "Unexpected error", key: "internal" }, 500)
  }

  app.use("*", async (c, next) => {
    if (!token) {
      return c.json({ error: "Agent API is off: set DECO_API_TOKEN in the environment.", key: "agent_disabled" }, 503)
    }
    const wait = limiter.check(c.req.header("x-forwarded-for")?.split(",").pop()?.trim() || "local")
    if (wait) return c.json({ error: "Too many requests", key: "rate_limited", seconds: wait }, 429)
    if (!authed(c)) {
      return c.json({ error: "Unauthorized", key: "unauthorized" }, 401)
    }
    await next()
  })

  const handle = (run: Runner) => async (c: Context) => {
    const api = await deps.getApi()
    if (!api) {
      return c.json({ error: "No router connected: set DECO_HOST and DECO_PASSWORD.", key: "no_router" }, 503)
    }
    try {
      return c.json({ ok: true, data: await run(api, await readBody(c)) })
    } catch (err) {
      return toError(c, err)
    }
  }

  app.get("/health", (c) =>
    c.json({
      ok: true,
      api: "deco-agent",
      version: 1,
      writes,
      endpoints: ["/api/v1/health", "/api/v1/openapi.json", ...READ_ROUTES.map((r) => `/api/v1/${r.path}`)],
    }),
  )

  app.get("/openapi.json", (c) => c.json(openApi(writes)))

  for (const r of READ_ROUTES) app.get(`/${r.path}`, handle(r.run))

  if (writes) {
    for (const r of WRITE_ROUTES) app.post(`/actions/${r.path}`, handle(r.run))
  }

  app.get("/", (c) =>
    c.json({ api: "deco-agent", spec: "/api/v1/openapi.json", health: "/api/v1/health" }),
  )

  // Answer unknown paths here rather than falling through to the dashboard's
  // session middleware, which would reply 401 and confuse API clients.
  app.all("*", (c) => c.json({ error: "Unknown endpoint", key: "not_found" }, 404))

  return app
}

async function readBody(c: Context): Promise<Body> {
  if (c.req.method === "GET" || c.req.method === "HEAD") return {}
  const b = await c.req.json().catch(() => null)
  return b && typeof b === "object" && !Array.isArray(b) ? (b as Body) : {}
}

/** Generated from the same tables that register the routes, so it cannot drift. */
function openApi(writes: boolean) {
  const paths: Record<string, unknown> = {
    "/api/v1/health": { get: { summary: "Liveness and which endpoints exist.", responses: ok() } },
  }
  for (const r of READ_ROUTES) {
    paths[`/api/v1/${r.path}`] = {
      get: { summary: r.summary, description: r.slow ? "Slow on some meshes (tens of seconds)." : undefined, responses: ok() },
    }
  }
  if (writes) {
    for (const r of WRITE_ROUTES) {
      paths[`/api/v1/actions/${r.path}`] = { post: { summary: r.summary, responses: ok() } }
    }
  }
  return {
    openapi: "3.0.3",
    info: {
      title: "Deco agent API",
      version: "1.0.0",
      description:
        "Token-authenticated JSON surface over a TP-Link Deco mesh. Reads are safe and always available; " +
        "actions appear only when DECO_AGENT_WRITES=true.",
    },
    servers: [{ url: "/" }],
    security: [{ bearerAuth: [] }],
    components: { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } } },
    paths,
  }
}

function ok() {
  return {
    "200": { description: "OK" },
    "401": { description: "Missing or wrong token" },
    "503": { description: "No router connected" },
  }
}
