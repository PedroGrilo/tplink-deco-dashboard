import { createHmac, randomBytes } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { serve } from "@hono/node-server"
import { getConnInfo } from "@hono/node-server/conninfo"
import { serveStatic } from "@hono/node-server/serve-static"
import { Hono, type Context } from "hono"
import { bodyLimit } from "hono/body-limit"
import { deleteCookie, getCookie, setCookie } from "hono/cookie"
import { secureHeaders } from "hono/secure-headers"
import { parseDdnsUpdate, parseDhcpUpdate, parseDmzUpdate, parseIpv6Update, parseLanUpdate, parseMode, parseVlanUpdate, parseWanUpdate } from "../shared/network.ts"
import { parseAccountEmail, parsePortForward } from "../shared/portforward.ts"
import { parseParentalInput, parsePause } from "../shared/parental.ts"
import { parseBandwidthUpdate, parsePriorityUpdate, parseQosMode } from "../shared/qos.ts"
import { parseAutoUpdateUpdate, parseRebootScheduleUpdate } from "../shared/maintenance.ts"
import { parseClientMeshUpdate, parseRoomUpdate } from "../shared/mesh.ts"
import { isVpnType, parseVpnAccountInput, parseVpnClientServerInput, parseVpnClientUpdate, parseVpnServerInput } from "../shared/vpn.ts"
import { parseChannelUpdate, parseEnable, parseGuestUpdate, parseLedUpdate, parseSecurityUpdate, parseWifiScheduleUpdate } from "../shared/wifi.ts"
import type { SessionInfo } from "../shared/types.ts"
import { RealDecoApi, type DecoApi } from "./deco/api.ts"
import { DemoDecoApi } from "./deco/demo.ts"
import { DecoError } from "./deco/transport.ts"
import { createAgentApi } from "./agent-api.ts"
import { HostError, RateLimiter, RAW_PATH, RAW_TMP_PATH, assertRouterHost, parseLanIp, parseMac, parseMacs, parseRouterName, parseWifiUpdate } from "./security.ts"
import { DataFile, RouterMemory, parseLabel } from "./store.ts"
import { Tracker } from "./tracker.ts"
import { Notifier } from "./notify.ts"
import { applyNotifyUpdate, parseNotifyUpdate, publicNotify } from "../shared/notify.ts"
import { APP_VERSION, UpdateChecker } from "./version.ts"

const PORT = Number(process.env.PORT ?? 8080)
const DEFAULT_HOST = process.env.DECO_HOST ?? "192.168.1.254"
/** E-mail of the TP-Link account that owns the Deco; port forwarding needs it (it can also be entered in the dashboard). */
const DEFAULT_ACCOUNT = parseAccountEmail(process.env.DECO_ACCOUNT_EMAIL ?? "") ?? undefined
const ALLOW_DEMO = process.env.ALLOW_DEMO !== "false"
const ALLOW_PUBLIC_HOSTS = process.env.ALLOW_PUBLIC_HOSTS === "true"
const TRUST_PROXY = process.env.TRUST_PROXY === "true"
const COOKIE_SECURE = process.env.COOKIE_SECURE === "true"
const SESSION_TTL = Number(process.env.SESSION_TTL_HOURS ?? 12) * 3600_000
const COOKIE = "deco_session"
const STATIC_DIR = process.env.STATIC_DIR ?? "./dist"
/** Address to listen on. Default is every interface; set DECO_BIND to pin it (e.g. a VPN address). */
const BIND = process.env.DECO_BIND ?? "0.0.0.0"
/** Only the configured router may be used (closes the "connect to any LAN address" surface of the login form). */
const LOCK_HOST = process.env.LOCK_HOST === "true"
/** The raw API console can send any request to the router; turn it off if you do not need it. */
const ALLOW_RAW = process.env.ALLOW_RAW !== "false"
/** Optional Host header allow-list (comma separated), e.g. "deco.lan,192.168.1.10:8080". Blocks DNS-rebinding pages. */
const ALLOWED_HOSTS = (process.env.ALLOWED_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean)
/** Folder for custom names, notes and remembered clients; "" keeps them in memory only. */
const DATA_DIR = process.env.DATA_DIR ?? "./data"
/** Offline clients the dashboard remembers are dropped after this many days (0 = never). */
const FORGET_AFTER_DAYS = Math.max(0, Number(process.env.FORGET_AFTER_DAYS ?? 30) || 0)
const MAX_SESSIONS = 500
/** Check GitHub for newer releases and tell dashboard users (no data about this install is sent). */
const UPDATE_CHECK = process.env.UPDATE_CHECK !== "false"
/** Optional: the router password, so the server can watch it for alerts with nobody signed in (also after a restart). */
const DECO_PASSWORD = process.env.DECO_PASSWORD ?? ""
/** How often the server reads the router itself while alerts are on. */
const WATCH_EVERY = 60_000
const updates = new UpdateChecker()
if (UPDATE_CHECK) updates.start()
/** Per-process key: router passwords are only ever kept as a keyed digest in the lookup table. */
const PROCESS_KEY = randomBytes(32)

// One API instance per router+password, shared by every browser session:
// Deco only keeps one admin session alive, so separate logins would kick each other out.
interface Entry {
  api: DecoApi
  tracker: Tracker
  memory: RouterMemory
  notifier: Notifier
  /** the DECO_PASSWORD router: kept with no session */
  pinned?: boolean
  lastSnapshot?: number
}

function makeEntry(api: DecoApi, memory: RouterMemory, router: string): Entry {
  return { api, tracker: new Tracker(), memory, notifier: new Notifier(memory, router, api.demo) }
}

/** One read of the router through memory and tracker; feeds the alerts too. */
async function snapshot(e: Entry) {
  const o = e.memory.relabelEvents(e.tracker.apply(e.memory.apply(await e.api.overview())))
  e.lastSnapshot = Date.now()
  e.notifier.observe(o, e.memory.takeFresh()).catch((err) => console.warn("[notify]", (err as Error).message))
  return o
}
const entries = new Map<string, Entry>()
const dataFile = new DataFile(DATA_DIR ? resolve(DATA_DIR, "dashboard.json") : null)
// Demo visitors share one fake router; never write what they type to disk.
const demoFile = new DataFile(null)
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.once(sig, () => {
    dataFile.flushIfDirty()
    process.exit(0)
  })
}
const sessions = new Map<string, { key: string; lastSeen: number }>()
const loginLimiter = new RateLimiter(8, 5 * 60_000)
const apiLimiter = new RateLimiter(600, 60_000)
/** Requests that make the router do real work or change its configuration. */
const heavyLimiter = new RateLimiter(30, 60_000)

setInterval(() => {
  const now = Date.now()
  for (const [id, s] of sessions) if (now - s.lastSeen > SESSION_TTL) sessions.delete(id)
  const used = new Set([...sessions.values()].map((s) => s.key))
  for (const [key, e] of entries) {
    // With alerts on, the server keeps the router (and its password) to watch it with nobody signed in.
    if (!used.has(key) && !e.pinned && !e.notifier.active()) {
      e.api.logout().catch(() => {})
      entries.delete(key)
    }
  }
}, 60_000).unref()

function current(c: Context): Entry | null {
  const id = getCookie(c, COOKIE)
  const s = id ? sessions.get(id) : undefined
  if (!s) return null
  s.lastSeen = Date.now()
  return entries.get(s.key) ?? null
}

function clientIp(c: Context): string {
  if (TRUST_PROXY) {
    // Rightmost entry: the one appended by our own proxy. Anything to its left is client-supplied.
    const fwd = c.req.header("x-forwarded-for")?.split(",").pop()?.trim()
    if (fwd) return fwd
  }
  return getConnInfo(c).remote.address ?? "unknown"
}

const fail = (c: Context, status: number, key: string, error: string, params?: Record<string, string | number>) =>
  c.json({ error, key, params }, status as 400)

const app = new Hono()

app.use(
  secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:"],
      fontSrc: ["'self'", "data:"],
      connectSrc: ["'self'"],
      frameAncestors: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      objectSrc: ["'none'"],
    },
    xFrameOptions: "DENY",
    referrerPolicy: "no-referrer",
    // Plain-HTTP LAN deployments are the norm; HSTS belongs on the reverse proxy.
    strictTransportSecurity: false,
  }),
)

app.onError((err, c) => {
  if (err instanceof DecoError) {
    if (err.status !== 401) console.error("[api]", err.message)
    return fail(c, err.status, err.key, err.message, err.params)
  }
  if (err instanceof HostError) return fail(c, 400, err.key, err.message)
  console.error("[api]", err)
  return fail(c, 500, "internal", "Internal error")
})

if (ALLOWED_HOSTS.length) {
  app.use(async (c, next) => {
    const host = ((TRUST_PROXY && c.req.header("x-forwarded-host")) || c.req.header("host") || "").toLowerCase()
    if (!ALLOWED_HOSTS.includes(host)) return c.text("Misdirected request", 421)
    await next()
  })
}

// Agent API: bearer-token, no cookies. Mounted ahead of the browser middleware
// below so it does not inherit the session requirement or the CSRF origin check.
app.route("/api/v1", createAgentApi({ getApi: agentApi }))

app.use("/api/*", async (c, next) => {
  const wait = apiLimiter.check(clientIp(c))
  if (wait) return fail(c, 429, "rate_limited", "Too many requests", { seconds: wait })
  await next()
})

app.use("/api/*", bodyLimit({ maxSize: 64 * 1024, onError: (c) => fail(c, 413, "too_large", "Request too large") }))

// CSRF: state-changing requests must be same-origin JSON (a cross-site form can do neither).
app.use("/api/*", async (c, next) => {
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    const origin = c.req.header("origin")
    const host = (TRUST_PROXY && c.req.header("x-forwarded-host")) || c.req.header("host")
    if (origin) {
      let originHost = ""
      try {
        originHost = new URL(origin).host
      } catch {
        /* malformed origin */
      }
      if (originHost !== host) return fail(c, 403, "forbidden", "Cross-origin request blocked")
    }
    if (!/^application\/json\b/i.test(c.req.header("content-type") ?? "")) {
      return fail(c, 415, "bad_request", "Content-Type must be application/json")
    }
  }
  c.header("Cache-Control", "no-store")
  await next()
})

const jsonBody = async (c: Context): Promise<Record<string, unknown>> => {
  const b = await c.req.json().catch(() => null)
  return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : {}
}

app.get("/api/session", (c) => {
  const e = current(c)
  const info: SessionInfo = {
    authenticated: !!e,
    host: e?.api.host,
    demo: e?.api.demo,
    defaultHost: DEFAULT_HOST,
    allowDemo: ALLOW_DEMO,
    lockHost: LOCK_HOST,
    rawConsole: ALLOW_RAW,
    storage: e?.api.demo || !dataFile.persistent ? "memory" : "file",
    version: APP_VERSION,
    update: e && !e.api.demo ? updates.info() : undefined,
  }
  return c.json(info)
})

app.post("/api/login", async (c) => {
  const wait = loginLimiter.check(clientIp(c))
  if (wait) return fail(c, 429, "rate_limited", "Too many login attempts", { seconds: wait })

  const body = await jsonBody(c)
  const host = typeof body.host === "string" && body.host.trim() ? body.host : DEFAULT_HOST
  const password = typeof body.password === "string" ? body.password : ""
  let key: string
  let entry: Entry | undefined
  if (host.trim().toLowerCase() === "demo") {
    if (!ALLOW_DEMO) return fail(c, 403, "demo_disabled", "Demo mode is disabled")
    key = "demo"
    entry = entries.get(key) ?? makeEntry(new DemoDecoApi(), new RouterMemory(demoFile, "demo", FORGET_AFTER_DAYS), "demo")
  } else {
    if (!password || password.length > 128) return fail(c, 400, "password_required", "Enter the Deco password")
    const target = await assertRouterHost(LOCK_HOST ? DEFAULT_HOST : host, ALLOW_PUBLIC_HOSTS)
    key = `${target}|${createHmac("sha256", PROCESS_KEY).update(password).digest("hex")}`
    entry = entries.get(key)
    if (!entry) {
      const api = new RealDecoApi(target, password)
      await api.login()
      // Labels belong to the router, not to the password: keep them when the password changes.
      entry = makeEntry(api, new RouterMemory(dataFile, target, FORGET_AFTER_DAYS), target)
      api.setAccount(entry.memory.account ?? DEFAULT_ACCOUNT)
    }
  }
  entries.set(key, entry)
  // Start reading the router now: the dashboard asks for this right after signing in.
  entry.api.overview().catch(() => {})
  if (sessions.size >= MAX_SESSIONS) {
    // Drop the least recently used session rather than growing without bound.
    const oldest = [...sessions].sort((a, b) => a[1].lastSeen - b[1].lastSeen)[0]
    if (oldest) sessions.delete(oldest[0])
  }
  const id = randomBytes(32).toString("hex")
  sessions.set(id, { key, lastSeen: Date.now() })
  const https = COOKIE_SECURE || (TRUST_PROXY && c.req.header("x-forwarded-proto") === "https")
  setCookie(c, COOKIE, id, { httpOnly: true, sameSite: "Strict", secure: https, path: "/", maxAge: SESSION_TTL / 1000 })
  return c.json({ ok: true, host: entry.api.host, demo: entry.api.demo })
})

app.post("/api/logout", (c) => {
  const id = getCookie(c, COOKIE)
  if (id) sessions.delete(id)
  deleteCookie(c, COOKIE, { path: "/" })
  return c.json({ ok: true })
})

// Everything below requires a session.
app.use("/api/*", async (c, next) => {
  if (!current(c)) return fail(c, 401, "unauthenticated", "Not signed in")
  await next()
})

app.get("/api/overview", async (c) => {
  const e = current(c)!
  return c.json(await snapshot(e))
})

const heavy = async (c: Context, next: () => Promise<void>) => {
  const wait = heavyLimiter.check(clientIp(c))
  if (wait) return fail(c, 429, "rate_limited", "Too many requests", { seconds: wait })
  await next()
}
for (const path of [
  "/api/logs", "/api/wifi", "/api/reboot", "/api/raw", "/api/time", "/api/firmware/check", "/api/firmware/upgrade",
  "/api/clients/:mac/rename", "/api/clients/:mac/block", "/api/clients/:mac/unblock", "/api/blocked", "/api/reservations", "/api/reservations/:mac",
  "/api/port-forwarding", "/api/port-forwarding/*", "/api/account", "/api/network", "/api/network/*", "/api/wifi/*", "/api/maintenance/*", "/api/mesh/*", "/api/nodes/:mac/room", "/api/vpn/*", "/api/notify", "/api/notify/*",
]) app.use(path, heavy)

app.get("/api/logs", async (c) => c.json(await current(c)!.api.logs()))

app.post("/api/wifi", async (c) => {
  const update = parseWifiUpdate(await jsonBody(c))
  if (!update) return fail(c, 400, "bad_request", "Invalid Wi-Fi update")
  await current(c)!.api.updateWifi(update)
  return c.json({ ok: true })
})

app.post("/api/reboot", async (c) => {
  const macs = parseMacs((await jsonBody(c)).macs)
  if (macs === null) return fail(c, 400, "bad_request", "Invalid device list")
  await current(c)!.api.reboot(macs)
  return c.json({ ok: true })
})

// ---- Edits on the router itself ----------------------------------------------

/** Renames the client on the Deco (the TP-Link app shows the new name too). */
app.post("/api/clients/:mac/rename", async (c) => {
  const mac = parseMac(c.req.param("mac"))
  const name = parseRouterName((await jsonBody(c)).name)
  if (!mac || !name) return fail(c, 400, "bad_request", "Invalid name")
  const e = current(c)!
  await e.api.renameClient(mac, name)
  // The router now holds the name, so a dashboard-side one would only hide it.
  e.memory.labelClient(mac, { name: null })
  return c.json({ ok: true })
})

app.get("/api/blocked", async (c) => c.json(await current(c)!.api.blocked()))

const bare = (ip: string) => ip.replace(/^::ffff:/i, "")

app.post("/api/clients/:mac/block", async (c) => {
  const mac = parseMac(c.req.param("mac"))
  if (!mac) return fail(c, 400, "bad_request", "Invalid MAC address")
  const e = current(c)!
  // The overview includes the offline clients the dashboard remembers, with the names shown in the UI.
  const known = e.memory.apply(await e.api.overview()).clients.find((x) => x.mac === mac)
  // Blocking the device this page is open on would cut the user off from the dashboard.
  if (known?.online && known.ip && bare(known.ip) === bare(clientIp(c))) return fail(c, 409, "block_self", "You cannot block the device you are using")
  await e.api.block({ mac, name: known?.routerName ?? known?.name ?? mac, clientType: known?.clientType ?? "other" })
  return c.json({ ok: true })
})

app.post("/api/clients/:mac/unblock", async (c) => {
  const mac = parseMac(c.req.param("mac"))
  if (!mac) return fail(c, 400, "bad_request", "Invalid MAC address")
  await current(c)!.api.unblock(mac)
  return c.json({ ok: true })
})

app.get("/api/reservations", async (c) => c.json(await current(c)!.api.reservations()))

app.post("/api/reservations", async (c) => {
  const body = await jsonBody(c)
  const mac = parseMac(body.mac)
  const ip = parseLanIp(body.ip)
  if (!mac || !ip) return fail(c, 400, "bad_request", "Invalid MAC or IP address")
  await current(c)!.api.addReservation({ mac, ip })
  return c.json({ ok: true })
})

app.put("/api/reservations/:mac", async (c) => {
  const mac = parseMac(c.req.param("mac"))
  const ip = parseLanIp((await jsonBody(c)).ip)
  if (!mac || !ip) return fail(c, 400, "bad_request", "Invalid MAC or IP address")
  await current(c)!.api.modifyReservation(mac, ip)
  return c.json({ ok: true })
})

app.delete("/api/reservations/:mac", async (c) => {
  const mac = parseMac(c.req.param("mac"))
  if (!mac) return fail(c, 400, "bad_request", "Invalid MAC address")
  await current(c)!.api.removeReservation(mac)
  return c.json({ ok: true })
})

// ---- Port forwarding (over the router's local app channel) ----------------------

app.get("/api/port-forwarding", async (c) => c.json(await current(c)!.api.portForwards()))

/**
 * Sets (and checks) the TP-Link account e-mail the local app channel logs in with; null forgets it.
 * Only kept once the router accepts it. Port forwarding and the network settings both use it.
 */
const setAccount = async (c: Context) => {
  const body = await jsonBody(c)
  const email = body.email === null ? null : parseAccountEmail(body.email)
  if (email === null && body.email !== null) return fail(c, 400, "bad_request", "Invalid e-mail address")
  const e = current(c)!
  if (email === null) {
    e.api.setAccount(undefined)
    if (!e.api.demo) e.memory.account = undefined
    return c.json(await e.api.portForwards())
  }
  const previous = e.memory.account ?? DEFAULT_ACCOUNT
  e.api.setAccount(email)
  try {
    const state = await e.api.portForwards()
    if (!e.api.demo) e.memory.account = email
    return c.json(state)
  } catch (err) {
    e.api.setAccount(previous)
    throw err
  }
}
app.put("/api/port-forwarding/account", setAccount)
app.put("/api/account", setAccount)

const PF_ID = /^[A-Za-z0-9_-]{1,64}$/

app.post("/api/port-forwarding", async (c) => {
  const rule = parsePortForward(await jsonBody(c), parseLanIp)
  if (!rule) return fail(c, 400, "bad_request", "Invalid port forwarding rule")
  await current(c)!.api.addPortForward(rule)
  return c.json({ ok: true })
})

app.put("/api/port-forwarding/:id", async (c) => {
  const id = c.req.param("id")
  const rule = parsePortForward(await jsonBody(c), parseLanIp)
  if (!PF_ID.test(id) || !rule) return fail(c, 400, "bad_request", "Invalid port forwarding rule")
  await current(c)!.api.modifyPortForward(id, rule)
  return c.json({ ok: true })
})

app.delete("/api/port-forwarding/:id", async (c) => {
  const id = c.req.param("id")
  if (!PF_ID.test(id)) return fail(c, 400, "bad_request", "Invalid rule")
  await current(c)!.api.removePortForward(id)
  return c.json({ ok: true })
})

// ---- Network settings (over the router's local app channel) ---------------------

app.get("/api/network", async (c) => c.json(await current(c)!.api.network()))

/** PUT /api/network/<part>: each body is checked by the same parser the static demo uses. */
const networkRoutes: [string, (body: Record<string, unknown>) => unknown, (api: DecoApi, v: any) => Promise<unknown>][] = [
  ["wan", parseWanUpdate, (api, v) => api.setWan(v)],
  ["vlan", parseVlanUpdate, (api, v) => api.setVlan(v)],
  ["ipv6", parseIpv6Update, (api, v) => api.setIpv6(v)],
  ["lan", parseLanUpdate, (api, v) => api.setLan(v)],
  ["dhcp", parseDhcpUpdate, (api, v) => api.setDhcp(v)],
  ["upnp", (b) => (typeof b.enable === "boolean" ? b.enable : null), (api, v) => api.setUpnp(v)],
  ["dmz", parseDmzUpdate, (api, v) => api.setDmz(v)],
  ["ddns", parseDdnsUpdate, (api, v) => api.setDdns(v)],
  ["mode", parseMode, (api, v) => api.setMode(v)],
]
for (const [part, parse, apply] of networkRoutes) {
  app.put(`/api/network/${part}`, async (c) => {
    const value = parse(await jsonBody(c))
    if (value === null) return fail(c, 400, "bad_request", "Invalid settings")
    const result = await apply(current(c)!.api, value)
    return c.json(result ?? { ok: true })
  })
}

// ---- Advanced Wi-Fi (over the router's local app channel) -----------------------

app.get("/api/wifi/advanced", async (c) => c.json(await current(c)!.api.wifiAdvanced()))

const wifiRoutes: [string, (body: Record<string, unknown>) => unknown, (api: DecoApi, v: any) => Promise<unknown>][] = [
  ["schedule", parseWifiScheduleUpdate, (api, v) => api.setWifiSchedule(v)],
  ["led", parseLedUpdate, (api, v) => api.setLed(v)],
  ["roaming", parseEnable, (api, v) => api.setFastRoaming(v)],
  ["beamforming", parseEnable, (api, v) => api.setBeamforming(v)],
  ["channel", parseChannelUpdate, (api, v) => api.setChannel(v)],
  ["security", parseSecurityUpdate, (api, v) => api.setSecurity(v)],
  ["guest", parseGuestUpdate, (api, v) => api.setGuest(v)],
]
for (const [part, parse, apply] of wifiRoutes) {
  app.put(`/api/wifi/${part}`, async (c) => {
    const value = parse(await jsonBody(c))
    if (value === null) return fail(c, 400, "bad_request", "Invalid settings")
    return c.json((await apply(current(c)!.api, value)) ?? { ok: true })
  })
}

// ---- Speed test and QoS (over the router's local app channel) -----------------

app.get("/api/speedtest", async (c) => {
  const e = current(c)!
  return c.json(e.memory.speedTests(await e.api.speedTest()))
})

app.post("/api/speedtest", async (c) => {
  await current(c)!.api.startSpeedTest()
  return c.json({ ok: true })
})

app.get("/api/qos", async (c) => c.json(await current(c)!.api.qos()))

app.put("/api/qos/mode", async (c) => {
  const mode = parseQosMode(await jsonBody(c))
  if (!mode) return fail(c, 400, "bad_request", "Invalid QoS mode")
  await current(c)!.api.setQosMode(mode)
  return c.json({ ok: true })
})

app.put("/api/qos/bandwidth", async (c) => {
  const u = parseBandwidthUpdate(await jsonBody(c))
  if (!u) return fail(c, 400, "bad_request", "Invalid bandwidth")
  await current(c)!.api.setBandwidth(u)
  return c.json({ ok: true })
})

app.put("/api/clients/:mac/priority", async (c) => {
  const mac = parseMac(c.req.param("mac"))
  const u = parsePriorityUpdate(await jsonBody(c))
  if (!mac || !u) return fail(c, 400, "bad_request", "Invalid priority")
  await current(c)!.api.setPriority(mac, u.duration)
  return c.json({ ok: true })
})

// ---- Parental controls (HomeShield profiles over the local app channel) --------

const PROFILE_ID = /^[A-Za-z0-9_-]{1,40}$/

app.get("/api/parental", async (c) => c.json(await current(c)!.api.parental()))

app.post("/api/parental", async (c) => {
  const u = parseParentalInput(await jsonBody(c))
  if (!u) return fail(c, 400, "bad_request", "Invalid profile")
  await current(c)!.api.addProfile(u)
  return c.json({ ok: true })
})

app.put("/api/parental/:id", async (c) => {
  const id = c.req.param("id")
  const u = parseParentalInput(await jsonBody(c))
  if (!PROFILE_ID.test(id) || !u) return fail(c, 400, "bad_request", "Invalid profile")
  await current(c)!.api.modifyProfile(id, u)
  return c.json({ ok: true })
})

app.put("/api/parental/:id/pause", async (c) => {
  const id = c.req.param("id")
  const paused = parsePause(await jsonBody(c))
  if (!PROFILE_ID.test(id) || paused === null) return fail(c, 400, "bad_request", "Invalid profile")
  await current(c)!.api.pauseProfile(id, paused)
  return c.json({ ok: true })
})

app.delete("/api/parental/:id", async (c) => {
  const id = c.req.param("id")
  if (!PROFILE_ID.test(id)) return fail(c, 400, "bad_request", "Invalid profile")
  await current(c)!.api.removeProfile(id)
  return c.json({ ok: true })
})

// ---- Scheduled maintenance (kept and run by the Deco itself) --------------------

app.get("/api/maintenance", async (c) => c.json(await current(c)!.api.maintenance()))

app.put("/api/maintenance/reboot", async (c) => {
  const u = parseRebootScheduleUpdate(await jsonBody(c))
  if (!u) return fail(c, 400, "bad_request", "Invalid reboot schedule")
  await current(c)!.api.setRebootSchedule(u)
  return c.json({ ok: true })
})

app.put("/api/maintenance/auto-update", async (c) => {
  const u = parseAutoUpdateUpdate(await jsonBody(c))
  if (!u) return fail(c, 400, "bad_request", "Invalid update window")
  await current(c)!.api.setAutoUpdate(u)
  return c.json({ ok: true })
})

// ---- Mesh management (over the router's local app channel) ---------------------

app.put("/api/nodes/:mac/room", async (c) => {
  const mac = parseMac(c.req.param("mac"))
  const u = parseRoomUpdate(await jsonBody(c))
  if (!mac || !u) return fail(c, 400, "bad_request", "Invalid room")
  await current(c)!.api.setNodeRoom(mac, u)
  return c.json({ ok: true })
})

app.delete("/api/nodes/:mac", async (c) => {
  const mac = parseMac(c.req.param("mac"))
  if (!mac) return fail(c, 400, "bad_request", "Invalid MAC")
  await current(c)!.api.removeNode(mac)
  return c.json({ ok: true })
})

app.get("/api/mesh", async (c) => c.json(await current(c)!.api.mesh()))

app.put("/api/mesh/wired-auto", async (c) => {
  const enable = parseEnable(await jsonBody(c))
  if (enable === null) return fail(c, 400, "bad_request", "Invalid setting")
  await current(c)!.api.setWiredAutoAdd(enable)
  return c.json({ ok: true })
})

app.get("/api/clients/:mac/mesh", async (c) => {
  const mac = parseMac(c.req.param("mac"))
  if (!mac) return fail(c, 400, "bad_request", "Invalid MAC")
  return c.json(await current(c)!.api.clientMesh(mac))
})

app.put("/api/clients/:mac/mesh", async (c) => {
  const mac = parseMac(c.req.param("mac"))
  const u = parseClientMeshUpdate(await jsonBody(c))
  if (!mac || !u) return fail(c, 400, "bad_request", "Invalid mesh setting")
  await current(c)!.api.setClientMesh(mac, u)
  return c.json({ ok: true })
})

// ---- VPN server and client (over the router's local app channel) ---------------

/** Account and server ids are small numbers; connection ids are base64 keys (may hold + / =). */
const VPN_ID = /^[\w.+/=-]{1,64}$/
const vpnType = (c: Context) => {
  const t = c.req.param("type")
  return isVpnType(t) ? t : null
}

app.get("/api/vpn", async (c) => c.json(await current(c)!.api.vpn()))

app.post("/api/vpn/servers", async (c) => {
  const u = parseVpnServerInput(await jsonBody(c), 253)
  if (!u) return fail(c, 400, "bad_request", "Invalid VPN server")
  await current(c)!.api.saveVpnServer(u, true)
  return c.json({ ok: true })
})

app.put("/api/vpn/servers/:type", async (c) => {
  const type = vpnType(c)
  const u = parseVpnServerInput(await jsonBody(c), 253)
  if (!type || !u || u.type !== type) return fail(c, 400, "bad_request", "Invalid VPN server")
  await current(c)!.api.saveVpnServer(u, false)
  return c.json({ ok: true })
})

app.put("/api/vpn/servers/:type/enable", async (c) => {
  const type = vpnType(c)
  const enable = parseEnable(await jsonBody(c))
  if (!type || enable === null) return fail(c, 400, "bad_request", "Invalid setting")
  await current(c)!.api.setVpnServerEnabled(type, enable)
  return c.json({ ok: true })
})

app.delete("/api/vpn/servers/:type", async (c) => {
  const type = vpnType(c)
  if (!type) return fail(c, 400, "bad_request", "Invalid VPN server")
  await current(c)!.api.removeVpnServer(type)
  return c.json({ ok: true })
})

app.post("/api/vpn/servers/:type/accounts", async (c) => {
  const type = vpnType(c)
  const u = type && parseVpnAccountInput(await jsonBody(c), type !== "wireguardvpn")
  if (!type || !u) return fail(c, 400, "bad_request", "Invalid account")
  await current(c)!.api.addVpnAccount(type, u)
  return c.json({ ok: true })
})

app.put("/api/vpn/servers/:type/accounts/:id", async (c) => {
  const type = vpnType(c)
  const id = c.req.param("id")
  const u = parseVpnAccountInput(await jsonBody(c), false)
  if (!type || !VPN_ID.test(id) || !u) return fail(c, 400, "bad_request", "Invalid account")
  await current(c)!.api.modifyVpnAccount(type, id, u)
  return c.json({ ok: true })
})

app.delete("/api/vpn/servers/:type/accounts/:id", async (c) => {
  const type = vpnType(c)
  const id = c.req.param("id")
  if (!type || !VPN_ID.test(id)) return fail(c, 400, "bad_request", "Invalid account")
  await current(c)!.api.removeVpnAccount(type, id)
  return c.json({ ok: true })
})

app.delete("/api/vpn/servers/:type/connections/:id", async (c) => {
  const type = vpnType(c)
  const id = c.req.param("id")
  if (!type || !VPN_ID.test(id)) return fail(c, 400, "bad_request", "Invalid connection")
  await current(c)!.api.disconnectVpn(type, id)
  return c.json({ ok: true })
})

app.get("/api/vpn/servers/:type/config", async (c) => {
  const type = vpnType(c)
  const account = c.req.query("account")
  if (!type || (account !== undefined && !VPN_ID.test(account))) return fail(c, 400, "bad_request", "Invalid request")
  return c.json(await current(c)!.api.vpnConfig(type, account))
})

app.post("/api/vpn/client/servers", async (c) => {
  const u = parseVpnClientServerInput(await jsonBody(c), false)
  if (!u) return fail(c, 400, "bad_request", "Invalid VPN")
  await current(c)!.api.saveVpnClientServer(u)
  return c.json({ ok: true })
})

app.put("/api/vpn/client/servers/:id", async (c) => {
  const id = c.req.param("id")
  const u = parseVpnClientServerInput(await jsonBody(c), true)
  if (!VPN_ID.test(id) || !u) return fail(c, 400, "bad_request", "Invalid VPN")
  await current(c)!.api.saveVpnClientServer(u, id)
  return c.json({ ok: true })
})

app.delete("/api/vpn/client/servers/:id", async (c) => {
  const id = c.req.param("id")
  if (!VPN_ID.test(id)) return fail(c, 400, "bad_request", "Invalid VPN")
  await current(c)!.api.removeVpnClientServer(id)
  return c.json({ ok: true })
})

app.put("/api/vpn/client", async (c) => {
  const u = parseVpnClientUpdate(await jsonBody(c))
  if (!u) return fail(c, 400, "bad_request", "Invalid VPN setting")
  await current(c)!.api.setVpnClient(u)
  return c.json({ ok: true })
})

// ---- Alerts and weekly report (ntfy, Telegram, webhook) ---------------------

const notifyView = (e: Entry) =>
  publicNotify(e.memory.notify, { unattended: !!e.pinned, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone })

app.get("/api/notify", (c) => c.json(notifyView(current(c)!)))

app.put("/api/notify", async (c) => {
  const e = current(c)!
  const u = parseNotifyUpdate(await jsonBody(c))
  const next = u && applyNotifyUpdate(e.memory.notify, u)
  if (!next) return fail(c, 400, "bad_request", "Invalid alert settings")
  e.memory.setNotify(next)
  return c.json(notifyView(e))
})

app.post("/api/notify/test", async (c) => c.json({ results: await current(c)!.notifier.test() }))

app.post("/api/notify/report", async (c) => {
  const e = current(c)!
  return c.json({ results: await e.notifier.report(await snapshot(e)) })
})

// While alerts are on, read each router every minute even with no dashboard open.
setInterval(() => {
  for (const e of entries.values()) {
    if (e.api.demo || !e.notifier.active() || Date.now() - (e.lastSnapshot ?? 0) < WATCH_EVERY - 5000) continue
    snapshot(e).catch((err) => console.warn("[watch]", (err as Error).message))
  }
}, WATCH_EVERY).unref()

/**
 * The router connection the agent API uses.
 *
 * The Deco keeps only ONE local admin session, so opening a second login would
 * kick out whoever is already signed in. Reuse whatever the server already
 * holds: a signed-in browser session, the pinned DECO_PASSWORD connection, or
 * (only if neither exists) a fresh login with DECO_PASSWORD.
 */
async function agentApi(): Promise<DecoApi | null> {
  for (const e of entries.values()) return e.api
  // DECO_HOST=demo: the in-memory router. Lets write paths be exercised with no
  // real network attached.
  if (ALLOW_DEMO && DEFAULT_HOST.trim().toLowerCase() === "demo") {
    const existing = entries.get("demo")
    if (existing) return existing.api
    const entry = makeEntry(new DemoDecoApi(), new RouterMemory(demoFile, "demo", FORGET_AFTER_DAYS), "demo")
    entries.set("demo", entry)
    return entry.api
  }
  if (!DECO_PASSWORD) return null
  const target = await assertRouterHost(DEFAULT_HOST, ALLOW_PUBLIC_HOSTS)
  const key = `${target}|${createHmac("sha256", PROCESS_KEY).update(DECO_PASSWORD).digest("hex")}`
  const existing = entries.get(key)
  if (existing) return existing.api
  const api = new RealDecoApi(target, DECO_PASSWORD)
  await api.login()
  const entry = makeEntry(api, new RouterMemory(dataFile, target, FORGET_AFTER_DAYS), target)
  api.setAccount(entry.memory.account ?? DEFAULT_ACCOUNT)
  entries.set(key, { ...entry, pinned: true })
  return api
}

/** DECO_PASSWORD: sign in to DECO_HOST at start, so alerts keep working after a restart. */
async function pinRouter() {
  try {
    const target = await assertRouterHost(DEFAULT_HOST, ALLOW_PUBLIC_HOSTS)
    const key = `${target}|${createHmac("sha256", PROCESS_KEY).update(DECO_PASSWORD).digest("hex")}`
    if (entries.get(key)?.pinned) return
    const api = new RealDecoApi(target, DECO_PASSWORD)
    await api.login()
    const entry = makeEntry(api, new RouterMemory(dataFile, target, FORGET_AFTER_DAYS), target)
    api.setAccount(entry.memory.account ?? DEFAULT_ACCOUNT)
    entries.set(key, { ...entry, pinned: true })
    console.log(`[watch] signed in to ${target} with DECO_PASSWORD`)
  } catch (err) {
    // A wrong password must not lock the router: try again much later, not in a loop.
    console.warn(`[watch] could not sign in with DECO_PASSWORD: ${(err as Error).message}; next try in 30 minutes`)
    setTimeout(pinRouter, 30 * 60_000).unref()
  }
}
if (DECO_PASSWORD) void pinRouter()

// ---- Dashboard-side labels (names and notes the router does not keep) ----

app.patch("/api/clients/:mac", async (c) => {
  const mac = parseMac(c.req.param("mac"))
  const label = parseLabel(await jsonBody(c))
  if (!mac || !label) return fail(c, 400, "bad_request", "Invalid name or note")
  current(c)!.memory.labelClient(mac, label)
  return c.json({ ok: true })
})

app.patch("/api/nodes/:mac", async (c) => {
  const mac = parseMac(c.req.param("mac"))
  const label = parseLabel(await jsonBody(c))
  if (!mac || !label) return fail(c, 400, "bad_request", "Invalid name or note")
  current(c)!.memory.labelNode(mac, label)
  return c.json({ ok: true })
})

/** Forgets the given offline clients, or every offline client when "macs" is omitted. */
app.post("/api/clients/forget", async (c) => {
  const macs = parseMacs((await jsonBody(c)).macs)
  if (macs === null) return fail(c, 400, "bad_request", "Invalid device list")
  const e = current(c)!
  const online = new Set((await e.api.overview()).clients.filter((x) => x.online).map((x) => x.mac))
  const forgotten = e.memory.forget(macs?.map((m) => parseMac(m)!), online)
  return c.json({ ok: true, forgotten })
})

app.delete("/api/events", (c) => {
  current(c)!.tracker.clearEvents()
  return c.json({ ok: true })
})

// ---- Router settings -------------------------------------------------------

app.get("/api/time", async (c) => c.json(await current(c)!.api.time()))

app.post("/api/time", async (c) => {
  const { continent, region } = await jsonBody(c)
  if (typeof continent !== "string" || typeof region !== "string") return fail(c, 400, "bad_request", "Invalid time zone")
  await current(c)!.api.setTime(continent, region)
  return c.json({ ok: true })
})

app.get("/api/firmware", (c) => c.json(current(c)!.api.firmwareJob()))

app.post("/api/firmware/check", async (c) => c.json({ nodes: await current(c)!.api.firmwareCheck() }))

app.post("/api/firmware/upgrade", async (c) => {
  await current(c)!.api.firmwareStart()
  return c.json({ ok: true })
})

app.post("/api/raw", async (c) => {
  if (!ALLOW_RAW) return fail(c, 403, "raw_disabled", "The API console is disabled")
  const { path, payload } = await jsonBody(c)
  const tmpOp = typeof path === "string" ? RAW_TMP_PATH.exec(path) : null
  if (tmpOp) {
    const op = Number(tmpOp[1])
    if (op < 1 || op > 65535) return fail(c, 400, "bad_request", "Opcode out of range")
    // An empty object means "no params", which is how the app sends its reads.
    const params = payload && typeof payload === "object" && Object.keys(payload).length ? payload : null
    return c.json({ result: await current(c)!.api.rawTmp(op, params) })
  }
  if (typeof path !== "string" || !RAW_PATH.test(path)) return fail(c, 400, "bad_request", "Path must look like admin/<module>?form=<name> or tmp/<opcode>")
  const body = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : { operation: "read" }
  return c.json({ result: await current(c)!.api.raw(path, body) })
})

app.all("/api/*", (c) => fail(c, 404, "not_found", "Not found"))

// Static dashboard (production build) with SPA fallback.
if (existsSync(STATIC_DIR)) {
  const indexHtml = readFileSync(resolve(STATIC_DIR, "index.html"), "utf8")
  app.use("/*", serveStatic({ root: STATIC_DIR }))
  app.get("*", (c) => c.html(indexHtml))
}

serve({ fetch: app.fetch, port: PORT, hostname: BIND }, () => {
  console.log(`Deco dashboard listening on http://${BIND}:${PORT} (default router: ${DEFAULT_HOST})`)
})
