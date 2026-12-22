/**
 * Agent-friendly API.
 *
 * A stable, token-authenticated JSON surface meant for scripts and agents rather
 * than for the dashboard's own browser session:
 *
 *   - `Authorization: Bearer <DECO_API_TOKEN>` (or `X-Api-Key`) - no cookies, no CSRF dance.
 *   - Reads are always available. Mutations are tiered (see below) and off by default.
 *   - `?dryRun=1` (or `{"dryRun":true}`) validates an action and reports what it
 *     would do WITHOUT contacting the router.
 *   - Every action is written to an audit log.
 *   - An OpenAPI 3 document is served at /api/v1/openapi.json, generated from the
 *     same tables that register the routes, so it cannot drift.
 *
 * Mounted by index.ts at /api/v1, ahead of the browser session middleware.
 *
 * WRITE TIERS
 *   safe        reversible, targeted         (block, rename, reservations, LED, ...)
 *   disruptive  changes radios/addressing    (wifi, channels, reboot, profiles, ...)
 *   dangerous   can cost you access or       (set-lan, set-wan, set-mode, dmz,
 *               expose you to the internet    port-forward, remove-node, raw, ...)
 *
 *   DECO_AGENT_WRITES=off|safe|full   the ceiling ("true"/"on"/"1" mean "full")
 *   DECO_AGENT_WRITE_ALLOW=a,b,c      EXTRA actions granted on top of the ceiling
 *                                     (e.g. writes=safe + allow=reboot)
 *   DECO_AGENT_WRITE_DANGEROUS=true   required before any dangerous action runs
 *                                     at all, however it was granted
 */
import { appendFile, mkdir } from "node:fs/promises"
import { networkInterfaces } from "node:os"
import { dirname, resolve } from "node:path"
import { Hono, type Context } from "hono"
import type { DecoApi } from "./deco/api.ts"
import { DecoError } from "./deco/transport.ts"
import { RateLimiter } from "./security.ts"

type Api = DecoApi
type Body = Record<string, unknown>
type Runner = (api: Api, body: Body) => Promise<unknown>
type Tier = "safe" | "disruptive" | "dangerous"

interface GuardCtx {
  callerIp: string
  /** addresses of the machine running this server; never block these */
  serverIps: Set<string>
}

interface Action {
  name: string
  summary: string
  tier: Tier
  /** body fields that must be present */
  needs?: string[]
  run: Runner
  /** extra safety checks, run before the call and during a dry run */
  guard?: (api: Api, b: Body, ctx: GuardCtx) => Promise<void>
}

interface ReadRoute {
  path: string
  summary: string
  slow?: boolean
  run: Runner
}

const READ_ROUTES: ReadRoute[] = [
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

// ---- helpers ----------------------------------------------------------------

const str = (b: Body, k: string): string => (typeof b[k] === "string" ? (b[k] as string) : "")
const numOf = (b: Body, k: string): number => (typeof b[k] === "number" ? (b[k] as number) : Number(b[k] ?? 0) || 0)
const bool = (b: Body, k: string, dflt = false): boolean => (typeof b[k] === "boolean" ? (b[k] as boolean) : dflt)
const normMac = (m: unknown) => String(m ?? "").toUpperCase().replace(/:/g, "-")
const bareIp = (s: string) => s.replace(/^::ffff:/, "").trim()

/**
 * Parameter types of Api methods, without importing every update interface.
 * Conditional because Api also has non-function members (`host`, `demo`).
 */
type ApiArgs<K extends keyof Api> = Api[K] extends (...args: infer A) => unknown ? A : never
type P1<K extends keyof Api> = ApiArgs<K>[0]
/** Second parameter: the update object of the (mac|id, update) shaped methods. */
type P2<K extends keyof Api> = ApiArgs<K>[1]

/** Refuse the target that would cut the caller (or this server) off, or a Deco itself. */
async function refuseSelfOrNode(api: Api, mac: string, ctx: GuardCtx, what: string) {
  const target = normMac(mac)
  const ov = await api.overview() // cached inside the client; needed to map MAC -> IP
  const node = ov.nodes.find((n) => normMac(n.mac) === target)
  if (node) {
    throw new DecoError("refuse_node", `Refusing to ${what} ${node.name}: that is a Deco node, and doing so would take part of the mesh down`, 409, undefined, { name: node.name })
  }
  const client = ov.clients.find((c) => normMac(c.mac) === target)
  const ip = bareIp(client?.ip ?? "")
  if (ip && (ip === ctx.callerIp || ctx.serverIps.has(ip))) {
    throw new DecoError("refuse_self", `Refusing to ${what} ${ip}: that is the caller or this server, and you would lose the connection`, 409, undefined, { ip })
  }
}

/** Dangerous actions need an explicit acknowledgement in the body, as well as the flags. */
const confirmGuard = (name: string) => (api: Api, b: Body) => {
  if (str(b, "confirm") !== name) {
    throw new DecoError("confirm_required", `This action can leave the network unreachable. Send {"confirm":"${name}"} to proceed.`, 409)
  }
  return Promise.resolve()
}

// ---- the action registry ----------------------------------------------------

const ACTIONS: Action[] = [
  // ---------- safe: reversible and targeted ----------
  {
    name: "block", summary: "Block a client by MAC.", tier: "safe", needs: ["mac"],
    run: (a, b) => a.block({ mac: str(b, "mac"), name: str(b, "name") || str(b, "mac"), clientType: str(b, "clientType") || "other" }),
    guard: (a, b, ctx) => refuseSelfOrNode(a, str(b, "mac"), ctx, "block"),
  },
  { name: "unblock", summary: "Unblock a client by MAC.", tier: "safe", needs: ["mac"], run: (a, b) => a.unblock(str(b, "mac")) },
  { name: "rename-client", summary: "Rename a client on the router itself (it must be online).", tier: "safe", needs: ["mac", "name"], run: (a, b) => a.renameClient(str(b, "mac"), str(b, "name")) },
  { name: "set-priority", summary: "High-priority a client (seconds; -1 always, 0 off).", tier: "safe", needs: ["mac"], run: (a, b) => a.setPriority(str(b, "mac"), numOf(b, "duration")) },
  { name: "add-reservation", summary: "Reserve an address for a client.", tier: "safe", needs: ["mac", "ip"], run: (a, b) => a.addReservation({ mac: str(b, "mac"), ip: str(b, "ip") }) },
  { name: "modify-reservation", summary: "Give an existing reservation a new address.", tier: "safe", needs: ["mac", "ip"], run: (a, b) => a.modifyReservation(str(b, "mac"), str(b, "ip")) },
  { name: "remove-reservation", summary: "Drop a client's reservation.", tier: "safe", needs: ["mac"], run: (a, b) => a.removeReservation(str(b, "mac")) },
  { name: "set-led", summary: "Turn the Decos' LEDs on or off.", tier: "safe", run: (a, b) => a.setLed({ mode: (str(b, "mode") || "on") as unknown as P1<"setLed">["mode"] }) },
  { name: "set-node-room", summary: "Name a Deco / put it in a room.", tier: "safe", needs: ["mac"], run: (a, b) => a.setNodeRoom(str(b, "mac"), b as unknown as P2<"setNodeRoom">) },
  { name: "set-guest", summary: "Guest network: on/off, SSID, password, local access.", tier: "safe", run: (a, b) => a.setGuest(b as unknown as P1<"setGuest">) },
  { name: "set-qos-mode", summary: "QoS mode (fair, game, streaming_media, social, online_conference, custom).", tier: "safe", needs: ["mode"], run: (a, b) => a.setQosMode(str(b, "mode") as unknown as P1<"setQosMode">) },
  { name: "set-auto-update", summary: "Automatic firmware updates on/off.", tier: "safe", run: (a, b) => a.setAutoUpdate(b as unknown as P1<"setAutoUpdate">) },
  { name: "set-reboot-schedule", summary: "The Decos' scheduled reboot.", tier: "safe", run: (a, b) => a.setRebootSchedule(b as unknown as P1<"setRebootSchedule">) },

  // ---------- disruptive: radios, addressing, or an outage ----------
  { name: "pause-profile", summary: "Pause or resume a parental-control profile.", tier: "disruptive", needs: ["id"], run: (a, b) => a.pauseProfile(str(b, "id"), bool(b, "paused", true)) },
  {
    name: "reboot", summary: "Reboot the whole mesh, or only the given MACs.", tier: "disruptive",
    run: (a, b) => a.reboot(Array.isArray(b.macs) ? (b.macs as string[]) : undefined),
    guard: (api, b) => {
      const macs = b.macs
      if (Array.isArray(macs) && macs.length > 0) return Promise.resolve()
      if (str(b, "confirm") !== "reboot-all") {
        throw new DecoError("confirm_required", 'Rebooting the whole mesh drops every client for minutes. Send {"confirm":"reboot-all"} to proceed.', 409)
      }
      return Promise.resolve()
    },
  },
  { name: "update-wifi", summary: "SSIDs, passwords and band enablement. RESTARTS THE RADIOS: every Wi-Fi client reconnects.", tier: "disruptive", run: (a, b) => a.updateWifi(b as unknown as P1<"updateWifi">) },
  { name: "set-security", summary: "Wi-Fi security mode (WPA2/WPA3). Disconnects clients that cannot use it.", tier: "disruptive", run: (a, b) => a.setSecurity(b as unknown as P1<"setSecurity">) },
  { name: "set-channel", summary: "Wi-Fi channel. Disruptive to the band being changed.", tier: "disruptive", run: (a, b) => a.setChannel(b as unknown as P1<"setChannel">) },
  { name: "set-fast-roaming", summary: "802.11r fast roaming on/off.", tier: "disruptive", needs: ["enable"], run: (a, b) => a.setFastRoaming(bool(b, "enable")) },
  { name: "set-beamforming", summary: "Beamforming on/off.", tier: "disruptive", needs: ["enable"], run: (a, b) => a.setBeamforming(bool(b, "enable")) },
  { name: "set-wifi-schedule", summary: "Wi-Fi off-window (e.g. nights).", tier: "disruptive", run: (a, b) => a.setWifiSchedule(b as unknown as P1<"setWifiSchedule">) },
  { name: "set-bandwidth", summary: "Plan bandwidth. QoS THROTTLES the connection to what you enter.", tier: "disruptive", run: (a, b) => a.setBandwidth(b as unknown as P1<"setBandwidth">) },
  { name: "set-client-mesh", summary: "Pin a client to a specific Deco.", tier: "disruptive", needs: ["mac"], run: (a, b) => a.setClientMesh(str(b, "mac"), b as unknown as P2<"setClientMesh">) },
  { name: "set-wired-auto-add", summary: "Add wired Decos to the mesh automatically.", tier: "disruptive", needs: ["enable"], run: (a, b) => a.setWiredAutoAdd(bool(b, "enable")) },
  { name: "add-profile", summary: "Create a parental-control profile (can cut someone's internet).", tier: "disruptive", run: (a, b) => a.addProfile(b as unknown as P1<"addProfile">) },
  { name: "modify-profile", summary: "Edit a parental-control profile.", tier: "disruptive", needs: ["id"], run: (a, b) => a.modifyProfile(str(b, "id"), b as unknown as P2<"modifyProfile">) },
  { name: "remove-profile", summary: "Delete a parental-control profile.", tier: "disruptive", needs: ["id"], run: (a, b) => a.removeProfile(str(b, "id")) },

  // ---------- dangerous: can cost access or expose the network ----------
  { name: "set-lan", summary: "Change the Deco's own LAN address. The dashboard becomes unreachable and reservations/forwards break.", tier: "dangerous", run: (a, b) => a.setLan(b as unknown as P1<"setLan">), guard: confirmGuard("set-lan") },
  { name: "set-wan", summary: "Static IP / PPPoE / MTU. A wrong value leaves you offline until corrected over the LAN.", tier: "dangerous", run: (a, b) => a.setWan(b as unknown as P1<"setWan">), guard: confirmGuard("set-wan") },
  { name: "set-dhcp", summary: "DHCP pool and DNS handed to every device.", tier: "dangerous", run: (a, b) => a.setDhcp(b as unknown as P1<"setDhcp">), guard: confirmGuard("set-dhcp") },
  { name: "set-vlan", summary: "VLAN tagging on the WAN. Usually breaks the uplink.", tier: "dangerous", run: (a, b) => a.setVlan(b as unknown as P1<"setVlan">), guard: confirmGuard("set-vlan") },
  { name: "set-ipv6", summary: "IPv6 configuration.", tier: "dangerous", run: (a, b) => a.setIpv6(b as unknown as P1<"setIpv6">), guard: confirmGuard("set-ipv6") },
  { name: "set-mode", summary: "Router vs AP mode. The Decos restart and the topology changes.", tier: "dangerous", needs: ["mode"], run: (a, b) => a.setMode(str(b, "mode")), guard: confirmGuard("set-mode") },
  { name: "set-upnp", summary: "UPnP: lets software open its own inbound holes.", tier: "dangerous", needs: ["enable"], run: (a, b) => a.setUpnp(bool(b, "enable")), guard: confirmGuard("set-upnp") },
  { name: "set-dmz", summary: "Expose one host directly to the internet.", tier: "dangerous", run: (a, b) => a.setDmz(b as unknown as P1<"setDmz">), guard: confirmGuard("set-dmz") },
  { name: "add-port-forward", summary: "Publish a service to the internet.", tier: "dangerous", run: (a, b) => a.addPortForward(b as unknown as P1<"addPortForward">), guard: confirmGuard("add-port-forward") },
  { name: "modify-port-forward", summary: "Change a published service.", tier: "dangerous", needs: ["id"], run: (a, b) => a.modifyPortForward(str(b, "id"), b as unknown as P2<"modifyPortForward">), guard: confirmGuard("modify-port-forward") },
  { name: "remove-port-forward", summary: "Stop publishing a service.", tier: "dangerous", needs: ["id"], run: (a, b) => a.removePortForward(str(b, "id")), guard: confirmGuard("remove-port-forward") },
  { name: "remove-node", summary: "Drop a Deco from the mesh; it needs physical re-pairing to come back.", tier: "dangerous", needs: ["mac"], run: (a, b) => a.removeNode(str(b, "mac")), guard: confirmGuard("remove-node") },
  { name: "firmware-start", summary: "Begin the firmware upgrade; multi-minute outage.", tier: "dangerous", run: (a) => a.firmwareStart(), guard: confirmGuard("firmware-start") },
  { name: "raw", summary: "Send an arbitrary authenticated request to the router. Full control, no guard rails.", tier: "dangerous", needs: ["path"], run: (a, b) => a.raw(str(b, "path"), b.payload), guard: confirmGuard("raw") },
]

const byName = new Map(ACTIONS.map((a) => [a.name, a]))

// ---- write gating -----------------------------------------------------------

const RAW_MODE = (process.env.DECO_AGENT_WRITES ?? "").trim().toLowerCase()
const WRITE_MODE: "off" | "safe" | "full" =
  ["1", "true", "yes", "on", "full"].includes(RAW_MODE) ? "full" : RAW_MODE === "safe" ? "safe" : "off"
const DANGEROUS_ENABLED = process.env.DECO_AGENT_WRITE_DANGEROUS === "true"
const ALLOWLIST = (process.env.DECO_AGENT_WRITE_ALLOW ?? "").split(",").map((s) => s.trim()).filter(Boolean)

function isEnabled(a: Action): boolean {
  // Anything that can cost access to the network needs its own opt-in, however
  // it was granted: the flag applies to every dangerous action.
  if (a.tier === "dangerous" && !DANGEROUS_ENABLED) return false
  // The allow-list grants actions on top of the ceiling, it does not replace it.
  if (ALLOWLIST.includes(a.name)) return true
  if (a.tier === "dangerous") return false // never by tier alone
  if (WRITE_MODE === "off") return false
  return a.tier === "safe" || WRITE_MODE === "full"
}

function disabledReason(a: Action): string {
  if (a.tier === "dangerous" && !DANGEROUS_ENABLED) {
    return "dangerous actions are off: set DECO_AGENT_WRITE_DANGEROUS=true and add this action to DECO_AGENT_WRITE_ALLOW"
  }
  if (WRITE_MODE === "off") return "writes are off: set DECO_AGENT_WRITES=safe or =full"
  return `'${a.name}' is tier '${a.tier}': set DECO_AGENT_WRITES=full, or add it to DECO_AGENT_WRITE_ALLOW`
}

// ---- audit log --------------------------------------------------------------

const AUDIT_ON = process.env.DECO_AGENT_AUDIT !== "false"
const AUDIT_FILE = resolve(process.env.DATA_DIR ?? "./data", "agent-audit.log")

async function audit(entry: Record<string, unknown>) {
  if (!AUDIT_ON) return
  try {
    await mkdir(dirname(AUDIT_FILE), { recursive: true })
    await appendFile(AUDIT_FILE, JSON.stringify(entry) + "\n")
  } catch (err) {
    console.warn("[agent-audit]", (err as Error).message)
  }
}

// ---- the app ----------------------------------------------------------------

export interface AgentDeps {
  /** Resolves the shared router connection, or null when the server has no credentials. */
  getApi: () => Promise<Api | null>
}

export function createAgentApi(deps: AgentDeps) {
  const app = new Hono()
  const token = process.env.DECO_API_TOKEN ?? ""
  const limiter = new RateLimiter(600, 60_000)
  const writeLimiter = new RateLimiter(60, 60_000)
  const serverIps = new Set<string>()
  for (const list of Object.values(networkInterfaces())) {
    for (const ni of list ?? []) serverIps.add(bareIp(ni.address))
  }

  const authed = (c: Context): boolean => {
    if (!token) return false
    const h = c.req.header("authorization") ?? ""
    const bearer = h.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : ""
    return (bearer || c.req.header("x-api-key") || "") === token
  }

  const callerIpOf = (c: Context) => bareIp(c.req.header("x-forwarded-for")?.split(",").pop()?.trim() || "") || "unknown"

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
    const wait = limiter.check(callerIpOf(c))
    if (wait) return c.json({ error: "Too many requests", key: "rate_limited", seconds: wait }, 429)
    if (!authed(c)) {
      return c.json({ error: "Unauthorized", key: "unauthorized" }, 401)
    }
    await next()
  })

  const withApi = async <T>(c: Context, fn: (api: Api) => Promise<T>) => {
    const api = await deps.getApi()
    if (!api) {
      return c.json({ error: "No router connected: set DECO_HOST and DECO_PASSWORD.", key: "no_router" }, 503)
    }
    try {
      return c.json({ ok: true, data: await fn(api) })
    } catch (err) {
      return toError(c, err)
    }
  }

  app.get("/health", (c) =>
    c.json({
      ok: true,
      api: "deco-agent",
      version: 2,
      writes: WRITE_MODE,
      dangerous: DANGEROUS_ENABLED,
      allowlist: ALLOWLIST,
      actionsEnabled: ACTIONS.filter(isEnabled).map((a) => a.name),
      audit: AUDIT_ON ? AUDIT_FILE : "off",
    }),
  )

  app.get("/openapi.json", (c) => c.json(openApi()))
  app.get("/actions", (c) =>
    c.json({
      ok: true,
      data: ACTIONS.map((a) => ({ name: a.name, tier: a.tier, enabled: isEnabled(a), summary: a.summary, needs: a.needs ?? [] })),
    }),
  )

  for (const r of READ_ROUTES) app.get(`/${r.path}`, (c) => withApi(c, (api) => r.run(api, {})))

  // ---- actions ----
  app.post("/actions/:name", async (c) => {
    const name = c.req.param("name")
    const body = await readBody(c)
    const dryRun = c.req.query("dryRun") === "1" || body.dryRun === true
    const callerIp = callerIpOf(c)
    const started = Date.now()

    const auditBase = { ts: new Date().toISOString(), ip: callerIp, action: name, dryRun, args: redact(body) }

    const done = async (payload: Record<string, unknown>, status = 200) => {
      await audit({ ...auditBase, ms: Date.now() - started, ...payload })
      return c.json({ ok: status < 400, action: name, dryRun, ...payload }, status as 400)
    }

    const action = byName.get(name)
    if (!action) {
      const known = ACTIONS.map((a) => a.name)
      return done({ error: `Unknown action '${name}'`, key: "unknown_action", known }, 404)
    }

    const api = await deps.getApi()
    if (!api) return done({ error: "No router connected: set DECO_HOST and DECO_PASSWORD.", key: "no_router" }, 503)

    try {
      if (!isEnabled(action)) {
        throw new DecoError("action_disabled", `Action '${name}' (tier: ${action.tier}) is not enabled. ${disabledReason(action)}.`, 403, undefined, { tier: action.tier })
      }
      if (writeLimiter.check(callerIp)) throw new DecoError("rate_limited", "Too many write attempts", 429)
      for (const k of action.needs ?? []) {
        if (body[k] === undefined || body[k] === "") throw new DecoError("missing_field", `Missing required field '${k}'`, 400, undefined, { field: k })
      }
      // Guards run during a dry run too, so it reports refusals as well as validation.
      await action.guard?.(api, body, { callerIp, serverIps })

      if (dryRun) {
        return done({ data: { wouldCall: name, tier: action.tier, args: redact(body), note: "Validated locally; the router was not contacted." } })
      }

      const result = await action.run(api, body)
      return done({ data: result ?? null })
    } catch (err) {
      const res = toError(c, err)
      const payload = (await res.json()) as Record<string, unknown>
      await audit({ ...auditBase, ms: Date.now() - started, ok: false, ...payload })
      return c.json({ ok: false, action: name, dryRun, ...payload }, res.status as 400)
    }
  })

  app.get("/", (c) => c.json({ api: "deco-agent", spec: "/api/v1/openapi.json", health: "/api/v1/health", actions: "/api/v1/actions" }))

  // Answer unknown paths here rather than falling through to the dashboard's
  // session middleware, which would reply 401 and confuse API clients.
  app.all("*", (c) => c.json({ error: "Unknown endpoint", key: "not_found" }, 404))

  return app
}

/** Never write credentials or keys into the audit log. */
function redact(b: Body): Body {
  const out: Body = {}
  for (const [k, v] of Object.entries(b)) {
    out[k] = /pass|secret|key|token|psk|credential/i.test(k) ? "[redacted]" : v
  }
  return out
}

async function readBody(c: Context): Promise<Body> {
  if (c.req.method === "GET" || c.req.method === "HEAD") return {}
  const b = await c.req.json().catch(() => null)
  return b && typeof b === "object" && !Array.isArray(b) ? (b as Body) : {}
}

/** Generated from the same tables that register the routes, so it cannot drift. */
function openApi() {
  const paths: Record<string, unknown> = {
    "/api/v1/health": { get: { summary: "Liveness, write mode and enabled actions.", responses: ok() } },
    "/api/v1/actions": { get: { summary: "Every action with its tier and whether it is enabled.", responses: ok() } },
  }
  for (const r of READ_ROUTES) {
    paths[`/api/v1/${r.path}`] = {
      get: { summary: r.summary, description: r.slow ? "Slow on some meshes (tens of seconds)." : undefined, responses: ok() },
    }
  }
  for (const a of ACTIONS) {
    paths[`/api/v1/actions/${a.name}`] = {
      post: {
        summary: `[${a.tier}] ${a.summary}`,
        description:
          `Tier: ${a.tier}. ${a.needs?.length ? `Required body fields: ${a.needs.join(", ")}. ` : ""}` +
          "Add ?dryRun=1 to validate without contacting the router.",
        responses: ok(),
      },
    }
  }
  return {
    openapi: "3.0.3",
    info: {
      title: "Deco agent API",
      version: "2.0.0",
      description:
        "Token-authenticated JSON surface over a TP-Link Deco mesh. Reads are always available. " +
        "Mutations are tiered (safe / disruptive / dangerous) and off by default; " +
        "dangerous actions additionally need an explicit confirmation field.",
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
    "403": { description: "Action disabled for the current write mode" },
    "409": { description: "Refused by a safety guard, or confirmation required" },
    "503": { description: "No router connected" },
  }
}
