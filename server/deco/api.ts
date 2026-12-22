import type {
  BandKey,
  BlockedClient,
  Client,
  DdnsUpdate,
  DecoNode,
  DhcpUpdate,
  FirmwareJob,
  FirmwareNode,
  IotNetwork,
  Ipv6Update,
  LanUpdate,
  LogsResponse,
  ModeChange,
  NetworkSettings,
  Overview,
  Performance,
  PortForward,
  PortForwardInput,
  PortForwardState,
  PortProtocol,
  Reservation,
  TimeSettings,
  VlanUpdate,
  WanInfo,
  WanUpdate,
  ChannelChange,
  ChannelUpdate,
  GuestUpdate,
  LedUpdate,
  SecurityUpdate,
  WifiAdvancedSettings,
  WifiBand,
  WifiNetwork,
  WifiScheduleUpdate,
  WifiUpdate,
  BandwidthUpdate,
  QosMode,
  QosSettings,
  SpeedTestState,
  ParentalInput,
  ParentalState,
  AutoUpdateUpdate,
  MaintenanceSettings,
  RebootScheduleUpdate,
  ClientMesh,
  ClientMeshUpdate,
  MeshSettings,
  RoomUpdate,
  VpnAccountInput,
  VpnClientServerInput,
  VpnClientUpdate,
  VpnServerInput,
  VpnState,
  VpnType,
} from "../../shared/types.ts"
import { dhcpProblem, inSubnet, lanProblem } from "../../shared/network.ts"
import { timezoneOffset } from "../../shared/timezones.ts"
import { b64, toB64 } from "./b64.ts"
import { asArray, DecoError, sleep, type DecoApi } from "./common.ts"
import { DecoTransport } from "./transport.ts"
import {
  EMPTY_NETWORK,
  availableModes,
  ddnsParams,
  dhcpParams,
  dmzParams,
  ipv6Params,
  lanParams,
  mapNetwork,
  vlanParams,
  wanParams,
  type RawNetwork,
} from "./network.ts"
import { Op, TmpChannel, type TmpClient } from "./tmp.ts"
import { SPEEDTEST_START_PARAMS, SPEEDTEST_TIMEOUT_MS, bandwidthParams, mapBandwidth, mapQosMode, mapSpeedTest, priorityParams, qosModeParams, speedTestPhase } from "./qos.ts"
import { addParams, mapParental, modifyParams, pauseParams, removeParams } from "./parental.ts"
import { autoUpdateParams, mapAutoUpdate, mapRebootSchedule, rebootScheduleParams } from "./maintenance.ts"
import { accountBean, clientInfoParams, clientServerParams, enableParams, mapClient as mapVpnClient, mapServerInfo, ovpnFromCert, rawClientServer, rawServer, serverParams, vpnError, wgKeys } from "./vpn.ts"
import { deviceIdOf, findClient, mapWiredAutoAdd, preferredNodeOf, preferredParams, removeParams as removeNodeParams, roamingParams, roleOf, roomParams } from "./mesh.ts"
import { EMPTY_WIFI_ADVANCED, channelParams, guestParams, ledParams, mapWifiAdvanced, securityParams, wifiParams, wifiScheduleParams, type RawWifiAdvanced } from "./wifi.ts"

export { sleep, type DecoApi }

/** Snapshots younger than this are served as they are. */
const FRESH_MS = 2500
/** Older ones are still served while a refresh runs; past this the caller waits. */
const STALE_MS = 30_000
const SLOW_MS = 30_000
/** Network settings change rarely and each read opens the local app channel: keep them this long. */
const NET_MS = 30_000
/**
 * The Deco can take a few seconds to apply a change, so the first read after it may still show the
 * old value. For this long after a change, reads are kept only as long as FRESH_MS.
 */
const SETTLE_MS = 15_000

type Raw = Record<string, any>

const num = (v: unknown) => (typeof v === "number" ? v : Number(v) || 0)
/**
 * Per-node client attribution. It needs one router query PER DECO (~20 s each on
 * an X50, and the router answers them one at a time, so a full pass is ~200 s),
 * which is why it is decoupled from the snapshot:
 *
 *   on          ask every Deco during the snapshot (slow, always correct)
 *   background  snapshot stays fast, attribution is refreshed behind the scenes
 *   off         never attribute, so per-node counts stay 0
 *
 * The mesh-wide client call cannot be used instead: on an X50 every entry
 * carries the same `access_host` ("1"), so it does not say which Deco a client
 * is attached to.
 */
const NODE_SCAN = (process.env.DECO_NODE_CLIENT_SCAN ?? "background").toLowerCase()
/** How long a background attribution stays usable before it is refreshed. */
const NODE_SCAN_TTL_MS = Math.max(60_000, Number(process.env.DECO_NODE_SCAN_TTL_MS ?? 900_000) || 900_000)

const normMac = (m: unknown) => String(m ?? "").toUpperCase().replace(/:/g, "-")

/** The reservation form names its conflicts (IP_CONFLICT, IP_CONFLICT_WITH_LAN_IP, IP_CONFLICT_WITH_RSVR_IP). */
async function reservationErrors<T>(p: Promise<T>): Promise<T> {
  try {
    return await p
  } catch (err) {
    // The X55 answers a duplicate IP with -2401 rather than the IP_CONFLICT name other models use.
    if (err instanceof DecoError && err.key === "router_error" && Number(err.params.code) === -2401) {
      throw new DecoError("ip_conflict", "That IP is already used or reserved", 409)
    }
    if (err instanceof DecoError && err.key === "router_error" && /IP_CONFLICT/.test(String(err.params.code))) {
      const lan = /LAN_IP/.test(String(err.params.code))
      throw new DecoError(lan ? "ip_is_router" : "ip_conflict", lan ? "That IP is the router's own address" : "That IP is already used or reserved", 409)
    }
    throw err
  }
}

function mapPortForward(r: Raw): PortForward {
  const protocol = String(r.protocol ?? "ALL").toUpperCase() as PortProtocol
  return {
    id: String(r.port_forwarding_id ?? ""),
    name: b64(r.service_name) || String(r.service_type ?? ""),
    protocol: ["ALL", "TCP", "UDP"].includes(protocol) ? protocol : "ALL",
    externalPort: String(r.external_port ?? ""),
    internalIp: String(r.internal_ip ?? ""),
    internalPort: String(r.internal_port ?? ""),
  }
}

/** luci gives the room as "Office" or "Living Room"; TMP and the room dialog use "office" / "living_room". */
const roomKey = (v: unknown) => (typeof v === "string" && /^[A-Za-z][A-Za-z _]*$/.test(v) ? v.trim().toLowerCase().replace(/\s+/g, "_") : b64(v))

function mapNode(d: Raw): DecoNode {
  const name = b64(d.custom_nickname) || b64(d.nickname) || d.device_model || "Deco"
  return {
    mac: normMac(d.mac),
    ip: d.device_ip ?? "",
    model: [d.device_model, d.hardware_ver].filter(Boolean).join(" ").trim() || "Deco",
    name: name.replace(/_/g, " "),
    role: d.role === "master" ? "master" : "slave",
    online: d.group_status ? d.group_status === "connected" : true,
    internetOnline: d.inet_status === "online",
    hardwareVersion: d.hardware_ver ?? "",
    firmwareVersion: d.software_ver ?? "",
    signal: d.signal_level ?? {},
    backhaul: Array.isArray(d.connection_type) ? d.connection_type : [],
    parentMac: d.parent_device_id ? normMac(d.parent_device_id) : undefined,
    clientCount: 0,
    newVersion: d.need_to_upgrade || (d.new_version && d.new_version !== d.software_ver) ? String(d.new_version || "") || undefined : undefined,
    ...(d.nickname ? { room: roomKey(d.nickname) } : {}),
  }
}

function mapClient(c: Raw, nodeMac?: string): Client {
  const conn = String(c.connection_type ?? (c.wire_type === "wired" ? "wired" : ""))
  return {
    mac: normMac(c.mac),
    name: b64(c.name) || c.mac,
    ip: c.ip ?? "",
    online: c.online !== false,
    connectionType: conn,
    network: c.interface ?? "main",
    clientType: c.client_type ?? "other",
    wired: c.wire_type === "wired" || conn === "wired",
    upSpeed: num(c.up_speed),
    downSpeed: num(c.down_speed),
    nodeMac,
    ...(c.enable_priority === true ? { priority: typeof c.remain_time === "number" && c.remain_time !== 0 ? c.remain_time : -1 } : {}),
  }
}

function mapWifiNet(n: Raw | undefined): WifiNetwork | undefined {
  if (!n) return undefined
  return {
    enable: Boolean(n.enable),
    ssid: b64(n.ssid),
    password: b64(n.password),
    hidden: n.enable_hide_ssid,
    channel: n.channel,
    channelWidth: n.channel_width,
    mode: n.mode,
  }
}

function mapIot(n: Raw | undefined): IotNetwork | null {
  if (!n) return null
  return {
    enable: Boolean(n.enable),
    ssid: b64(n.ssid),
    password: b64(n.password),
    enable2g: n.enable_2g !== false,
    enable5g: Boolean(n.enable_5g),
  }
}

export class RealDecoApi implements DecoApi {
  readonly demo = false
  private t: DecoTransport
  private cache?: { at: number; data: Overview }
  private inflight?: Promise<Overview>
  /** bumped by every change, so a fetch that started before it is not cached */
  private gen = 0
  private slow?: { at: number; wan: Raw | null; wlan: Raw | null }
  /** Until then a change may still be settling on the router: see SETTLE_MS. */
  private settleUntil = 0
  private perf?: { at: number; value: Raw }
  private perfInflight?: Promise<void>
  /** Deco MACs as the router spells them, from the last device list */
  private nodeMacs: string[] = []
  /** nodeMac -> client MACs, refreshed behind the scenes (see NODE_SCAN) */
  private nodeMap?: { at: number; byNode: Map<string, string[]> }
  private nodeScan?: Promise<void>
  private job: FirmwareJob = { phase: "idle", progress: 0 }

  /** the Deco app's local channel (SSH + TMP): the only way this router manages port forwarding */
  private tmp: TmpChannel

  constructor(host: string, password: string) {
    this.t = new DecoTransport(host, password)
    this.tmp = new TmpChannel(host, password)
  }

  get host() {
    return this.t.base
  }

  login() {
    return this.t.login()
  }

  private read<T = Raw>(path: string, params?: unknown) {
    return this.t.request<T>(path, params ? { operation: "read", params } : { operation: "read" })
  }

  private async optional<T>(p: Promise<T>): Promise<T | null> {
    try {
      return await p
    } catch (err) {
      console.warn("[deco]", (err as Error).message)
      return null
    }
  }

  /**
   * Stale-while-revalidate: the router answers slowly (about a second per request), so the dashboard gets the last snapshot straight away
   * and a refresh runs in the background. Only a missing or old snapshot is waited for.
   */
  overview(): Promise<Overview> {
    const age = this.cache ? Date.now() - this.cache.at : Infinity
    if (age < FRESH_MS) return Promise.resolve(this.cache!.data)
    const refresh = this.refresh()
    if (age < STALE_MS) {
      refresh.catch(() => {})
      return Promise.resolve(this.cache!.data)
    }
    return refresh
  }

  private refresh(): Promise<Overview> {
    if (this.inflight) return this.inflight
    const gen = this.gen
    const p = this.fetchOverview()
      .then((data) => {
        // A change made while this was running may not be in it: keep it out of the cache.
        if (gen === this.gen) this.cache = { at: Date.now(), data }
        return data
      })
      .finally(() => {
        if (this.inflight === p) this.inflight = undefined
      })
    this.inflight = p
    return p
  }

  /** After a change on the router: the next overview waits for fresh data. */
  private invalidate(slowToo = false) {
    this.gen++
    this.cache = undefined
    this.inflight = undefined
    if (slowToo) {
      this.slow = undefined
      this.settleUntil = Date.now() + SETTLE_MS
    }
  }

  private settling() {
    return Date.now() < this.settleUntil
  }

  /** WAN and Wi-Fi settings rarely change: read them every SLOW_MS instead of on every poll. */
  private async slowReads(): Promise<{ wan: Raw | null; wlan: Raw | null }> {
    if (this.slow && Date.now() - this.slow.at < (this.settling() ? FRESH_MS : SLOW_MS)) return this.slow
    const [wan, wlan] = await Promise.all([
      this.optional(this.read<Raw>("admin/network?form=wan_ipv4")),
      this.optional(this.read<Raw>("admin/wireless?form=wlan")),
    ])
    // Don't keep a failed read for long.
    this.slow = { at: wan && wlan ? Date.now() : Date.now() - SLOW_MS + FRESH_MS, wan, wlan }
    return this.slow
  }

  /**
   * CPU/memory: the Deco takes 3-4 s to answer this one (it samples before replying),
   * so it never holds up a snapshot. It is refreshed on its own and the latest value is used.
   */
  private latestPerf(): Raw | null {
    if (!this.perfInflight && (!this.perf || Date.now() - this.perf.at > FRESH_MS)) {
      this.perfInflight = this.optional(this.read<Raw>("admin/network?form=performance"))
        .then((value) => {
          if (value) this.perf = { at: Date.now(), value }
        })
        .finally(() => (this.perfInflight = undefined))
    }
    return this.perf?.value ?? null
  }

  private clientList(mac: string) {
    return this.optional(this.read<Raw>("admin/client?form=client_list", { device_mac: mac }))
  }

  /**
   * nodeMac -> client MACs, served from a cache and refreshed in the background.
   * Returns null until the first pass finishes, so a fresh start reports
   * `attribution: "pending"` rather than silently claiming zero clients.
   */
  private nodeAttribution(): Map<string, string[]> | null {
    const fresh = this.nodeMap !== undefined && Date.now() - this.nodeMap.at < NODE_SCAN_TTL_MS
    if (!fresh && !this.nodeScan) {
      this.nodeScan = this.runNodeScan()
        .catch((err) => console.warn("[deco] per-node client scan failed:", (err as Error).message))
        .finally(() => {
          this.nodeScan = undefined
        })
    }
    return this.nodeMap?.byNode ?? null
  }

  /** One call per Deco. The router serialises them, so this belongs off the request path. */
  private async runNodeScan(): Promise<void> {
    const devices = await this.read<Raw>("admin/device?form=device_list")
    const byNode = new Map<string, string[]>()
    for (const d of asArray<Raw>(devices?.device_list)) {
      const res = await this.optional(this.read<Raw>("admin/client?form=client_list", { device_mac: String(d.mac) }))
      byNode.set(normMac(d.mac), asArray<Raw>(res?.client_list).map((c) => normMac(c.mac)))
    }
    this.nodeMap = { at: Date.now(), byNode }
    console.log("[deco] per-node client attribution refreshed for %d Decos", byNode.size)
  }

  private async fetchOverview(): Promise<Overview> {
    const perfRaw = this.latestPerf()
    const slowP = this.slowReads()
    // The set of Decos rarely changes: ask the ones seen last time for their clients
    // while the device list is still on its way, instead of after it.
    const early = new Map(NODE_SCAN === "on" ? this.nodeMacs.map((mac) => [mac, this.clientList(mac)]) : [])
    const devices = await this.read<Raw>("admin/device?form=device_list").catch((err) => {
      slowP.catch(() => {})
      throw err
    })
    const rawNodes = asArray<Raw>(devices?.device_list)
    const nodes: DecoNode[] = rawNodes.map(mapNode)
    this.nodeMacs = rawNodes.map((d) => String(d.mac))

    const byMac = new Map<string, Client>()
    let attribution: Overview["attribution"] = "off"
    const slow = await slowP
    const wanRaw: Raw | null = slow.wan
    const wlanRaw: Raw | null = slow.wlan

    if (NODE_SCAN === "on") {
      // Ask each Deco for its own clients so we know who is attached where.
      // Expensive on a slow mesh: one query per node, and the router answers them one at a time.
      const perClient = await Promise.all(rawNodes.map((d) => early.get(String(d.mac)) ?? this.clientList(d.mac)))
      rawNodes.forEach((d, i) => {
        for (const c of asArray<Raw>(perClient[i]?.client_list)) byMac.set(normMac(c.mac), mapClient(c, normMac(d.mac)))
      })
      attribution = "ready"
    }
    if (byMac.size === 0) {
      // One call for the whole mesh: the roster, but with no idea which Deco each
      // client is attached to (see NODE_SCAN).
      const res = await this.optional(this.read<Raw>("admin/client?form=client_list", { device_mac: "default" }))
      for (const c of asArray<Raw>(res?.client_list)) byMac.set(normMac(c.mac), mapClient(c))
    }
    if (NODE_SCAN === "background") {
      // Served from cache; the scan itself runs behind the scenes.
      const map = this.nodeAttribution()
      if (map) {
        for (const [nodeMac, macs] of map) {
          for (const m of macs) {
            const c = byMac.get(m)
            if (c) c.nodeMac = nodeMac
          }
        }
        attribution = "ready"
      } else {
        attribution = "pending"
      }
    }
    const clients = [...byMac.values()]
    for (const n of nodes) n.clientCount = clients.filter((c) => c.nodeMac === n.mac && c.online).length

    const master = nodes.find((n) => n.role === "master")
    const wan: WanInfo | null = wanRaw
      ? {
          connected: master ? master.internetOnline : Boolean(wanRaw.wan?.ip_info?.ip),
          dialType: wanRaw.wan?.dial_type ?? "",
          ip: wanRaw.wan?.ip_info?.ip ?? "",
          mask: wanRaw.wan?.ip_info?.mask ?? "",
          gateway: wanRaw.wan?.ip_info?.gateway ?? "",
          dns1: wanRaw.wan?.ip_info?.dns1 ?? "",
          dns2: wanRaw.wan?.ip_info?.dns2 ?? "",
          mac: wanRaw.wan?.ip_info?.mac ?? "",
          lanIp: wanRaw.lan?.ip_info?.ip ?? "",
          lanMask: wanRaw.lan?.ip_info?.mask ?? "",
          lanMac: wanRaw.lan?.ip_info?.mac ?? "",
        }
      : null

    const performance: Performance | null = perfRaw ? { cpu: num(perfRaw.cpu_usage), mem: num(perfRaw.mem_usage) } : null

    const wifi: WifiBand[] = []
    for (const band of ["band2_4", "band5_1", "band5_2", "band6"] as BandKey[]) {
      const b = wlanRaw?.[band]
      if (!b?.host) continue
      wifi.push({ band, host: mapWifiNet(b.host)!, guest: mapWifiNet(b.guest), backhaulChannel: b.backhaul?.channel })
    }

    return { host: this.host, demo: false, fetchedAt: Date.now(), nodes, clients, wan, performance, wifi, attribution, iot: mapIot(wlanRaw?.iot?.host) }
  }

  /**
   * The Deco's own web page only reads its Wi-Fi settings; writing them there fails on newer
   * firmwares (HTTP 500 on the X55). With the TP-Link account known, changes go over the app
   * channel like the Deco app's; without it the web interface is tried, and a refusal asks for the account.
   */
  async updateWifi(u: WifiUpdate) {
    if (this.tmp.account) {
      await this.netChange(async (c) => {
        await c.call(Op.WIRELESS_SET, wifiParams(await this.need(c, Op.WIRELESS_GET), u))
      })
      return
    }
    try {
      await this.luciWifi(u)
    } catch (err) {
      if (err instanceof DecoError && err.key === "unexpected") {
        throw new DecoError("tmp_account_required", "Enter the e-mail of the TP-Link account that owns the Deco", 409)
      }
      throw err
    }
  }

  private async luciWifi(u: WifiUpdate) {
    const current = await this.read<Raw>("admin/wireless?form=wlan")
    if (u.network === "iot") {
      if (!current?.iot?.host) throw new DecoError("no_iot", "This Deco has no IoT network", 400)
      const patch: Raw = {}
      if (u.enable !== undefined) patch.enable = u.enable
      if (u.ssid !== undefined) patch.ssid = toB64(u.ssid)
      if (u.password !== undefined) patch.password = toB64(u.password)
      if (u.enable5g !== undefined) patch.enable_5g = u.enable5g
      await this.t.request("admin/wireless?form=wlan", { operation: "write", params: { iot: { host: patch } } })
      this.invalidate(true)
      return
    }
    const bands = (u.bands ?? (["band2_4", "band5_1", "band5_2", "band6"] as BandKey[])).filter((b) => current?.[b]?.[u.network])
    const patch: Raw = {}
    if (u.enable !== undefined) patch.enable = u.enable
    if (u.ssid !== undefined) patch.ssid = toB64(u.ssid)
    if (u.password !== undefined) patch.password = toB64(u.password)
    if (u.hidden !== undefined) patch.enable_hide_ssid = u.hidden
    const params: Raw = {}
    for (const b of bands) params[b] = { [u.network]: patch }
    await this.t.request("admin/wireless?form=wlan", { operation: "write", params })
    this.invalidate(true)
  }

  async reboot(macs?: string[]) {
    const devices = await this.read<Raw>("admin/device?form=device_list")
    const wanted = macs?.length ? new Set(macs.map(normMac)) : null
    const list: string[] = asArray<Raw>(devices?.device_list).map((d) => String(d.mac)).filter((m) => !wanted || wanted.has(normMac(m)))
    if (!list.length) throw new Error("Nenhum Deco corresponde ao pedido")
    await this.t.request("admin/device?form=system", { operation: "reboot", params: { mac_list: list.map((mac) => ({ mac })) } })
  }

  /**
   * System log, as the Deco's own web UI loads it: "build" prepares the log for a
   * severity level, then it is read in pages of 100.
   */
  async logs(): Promise<LogsResponse> {
    const form = "admin/log_export?form=feedback_log"
    await this.t.request(form, { operation: "build", params: { level: 5 } })
    const res = await this.t.request<Raw>(form, { operation: "read", params: { index: 0, limit: 100 } })
    const list: Raw[] = Array.isArray(res?.logList) ? res.logList : []
    return {
      total: num(res?.totalNum) || list.length,
      entries: list.map((l) => ({
        time: String(l.time ?? ""),
        level: String(l.level ?? ""),
        type: String(l.type ?? ""),
        content: String(l.content ?? ""),
      })),
    }
  }

  async time(): Promise<TimeSettings> {
    const r = await this.read<Raw>("admin/device?form=timesetting")
    return {
      continent: String(r?.continent ?? ""),
      region: String(r?.tz_region ?? ""),
      offset: num(r?.timezone),
      time: String(r?.time ?? ""),
      date: String(r?.date ?? ""),
    }
  }

  /** Same fields the Deco's own "Time settings" page submits. */
  async setTime(continent: string, region: string) {
    const offset = timezoneOffset(continent, region)
    if (offset === undefined) throw new DecoError("bad_request", "Unknown time zone", 400)
    await this.t.request("admin/device?form=timesetting", { operation: "write", params: { timezone: String(offset), continent, tz_region: region } })
  }

  async firmwareCheck(): Promise<FirmwareNode[]> {
    const res = await this.t.request<Raw>("admin/cloud?form=firmware_status", { operation: "check" }, { slow: true })
    this.invalidate()
    const list: Raw[] = Array.isArray(res?.fw_list) ? res.fw_list : []
    return list.map((d) => {
      const node = mapNode(d)
      const need = Boolean(d.need_to_upgrade) && d.group_status !== "disconnected" && d.groupStatus !== "disconnected"
      return { mac: node.mac, name: node.name, current: node.firmwareVersion, newVersion: d.new_version ? String(d.new_version) : undefined, needUpgrade: need }
    })
  }

  firmwareJob(): FirmwareJob {
    return { ...this.job }
  }

  /**
   * The online update as the Deco web UI runs it: "download" on admin/cloud?form=firmware,
   * poll firmware_status until the download reaches 100 %, then send "upgrade". The Decos
   * install the image and reboot on their own.
   */
  async firmwareStart() {
    if (this.job.phase === "downloading" || this.job.phase === "upgrading") throw new DecoError("busy", "A firmware update is already running", 409)
    await this.t.request("admin/cloud?form=firmware", { operation: "download" }, { slow: true })
    this.job = { phase: "downloading", progress: 0, startedAt: Date.now() }
    void this.followFirmware()
  }

  private async followFirmware() {
    const fail = (error: string) => {
      this.job = { ...this.job, phase: "error", error }
    }
    let misses = 0
    const deadline = Date.now() + 20 * 60_000
    for (;;) {
      await sleep(3000)
      if (Date.now() > deadline) return fail("firmware_timeout")
      const st = await this.optional(this.read<Raw>("admin/cloud?form=firmware_status"))
      const status = String(st?.status ?? "")
      if (!st || status === "fail" || status === "preparing") {
        // The web UI gives up after 5 such answers in a row; allow a little more room.
        if (++misses >= 10) return fail("firmware_download_failed")
        continue
      }
      misses = 0
      this.job = { ...this.job, progress: Math.min(100, num(st.download_progress)) }
      if (num(st.download_progress) >= 100) break
    }
    try {
      const res = await this.t.request<Raw>("admin/cloud?form=firmware_status", { operation: "upgrade" }, { slow: true })
      const ms = (num(res?.upgrade_time) + num(res?.reboot_time)) * 1000 || 5 * 60_000
      this.invalidate()
      this.job = { ...this.job, phase: "upgrading", progress: 100, readyAt: Date.now() + ms }
      setTimeout(() => {
        if (this.job.phase === "upgrading") this.job = { ...this.job, phase: "done" }
      }, ms).unref()
    } catch (err) {
      console.error("[deco] firmware upgrade:", (err as Error).message)
      fail("firmware_upgrade_failed")
    }
  }

  // ---- Edits on the router (forms used by the Deco web/app API; payloads as documented
  // by github.com/roquerodrigo/tplink-deco-api and checked on an X55) ----

  async renameClient(mac: string, name: string) {
    const res = await this.read<Raw>("admin/client?form=client_list", { device_mac: "default" })
    const c = asArray<Raw>(res?.client_list).find((x) => normMac(x.mac) === normMac(mac))
    if (!c) throw new DecoError("client_not_online", "The client must be online to rename it on the router", 409)
    // Without user_set_name_type the firmware acknowledges the write but keeps the old name.
    await this.t.request("admin/client?form=client_list", {
      operation: "write",
      params: { client_list: [{ mac: c.mac, name: toB64(name), user_set_name_type: true, client_type: c.client_type ?? "other" }] },
    })
    this.invalidate()
  }

  async blocked(): Promise<BlockedClient[]> {
    const res = await this.t.request<Raw>("admin/client?form=black_list", { operation: "list" })
    // An empty list comes back as {} rather than [].
    const list: unknown[] = Array.isArray(res?.client_list) ? res.client_list : []
    return list.map((x) => {
      const o: Raw = typeof x === "string" ? { mac: x } : ((x ?? {}) as Raw)
      return { mac: normMac(o.mac), name: b64(o.name) || normMac(o.mac), clientType: o.client_type ?? "other" }
    })
  }

  async block(c: BlockedClient) {
    await this.t.request("admin/client?form=black_list", {
      operation: "block",
      params: { client_list: [{ mac: normMac(c.mac), name: toB64(c.name || normMac(c.mac)), client_type: c.clientType || "other" }] },
    })
    this.invalidate()
  }

  async unblock(mac: string) {
    await this.t.request("admin/client?form=black_list", { operation: "unblock", params: { client_list: [normMac(mac)] } })
    this.invalidate()
  }

  private async rawReservations(): Promise<Raw[]> {
    const res = await this.t.request<Raw>("admin/client?form=addr_reservation", { operation: "getlist" })
    return Array.isArray(res?.reservation_list) ? res.reservation_list : []
  }

  async reservations(): Promise<Reservation[]> {
    return (await this.rawReservations()).map((r) => ({ mac: normMac(r.mac), ip: String(r.ip ?? "") }))
  }

  async addReservation(r: Reservation) {
    await reservationErrors(this.t.request("admin/client?form=addr_reservation", { operation: "add", params: { reservation_list: [{ mac: normMac(r.mac), ip: r.ip }] } }))
  }

  async modifyReservation(mac: string, ip: string) {
    const cur = (await this.rawReservations()).find((r) => normMac(r.mac) === normMac(mac))
    if (!cur) throw new DecoError("no_reservation", "This client has no reserved IP", 404)
    await reservationErrors(
      this.t.request("admin/client?form=addr_reservation", {
        operation: "modify",
        params: { mac: cur.mac, ip, original_mac: cur.mac, original_ip: cur.ip },
      }),
    )
  }

  async removeReservation(mac: string) {
    const cur = (await this.rawReservations()).find((r) => normMac(r.mac) === normMac(mac))
    if (!cur) throw new DecoError("no_reservation", "This client has no reserved IP", 404)
    await this.t.request("admin/client?form=addr_reservation", { operation: "remove", params: { reservation_list: [cur.mac] } })
  }

  // ---- Port forwarding (TMP opcodes 16560–16563; bodies as the Deco app's PortForwardingBean) ----

  setAccount(email: string | undefined) {
    this.tmp.setAccount(email)
  }

  private rawPortForwards() {
    return this.tmp.run((c) => c.call<Raw>(Op.PORT_FORWARDING_LIST_GET, null))
  }

  async portForwards(): Promise<PortForwardState> {
    if (!this.tmp.account) return { status: "needs_account", rules: [], max: 16 }
    const res = await this.rawPortForwards()
    const list: Raw[] = Array.isArray(res?.port_forwarding_list) ? res.port_forwarding_list : []
    return { status: "ready", account: this.tmp.account, rules: list.map(mapPortForward), max: num(res?.port_forwarding_list_max_count) || 16 }
  }

  /** service_type spellings to try: the app sends the Gson enum name, which some firmwares (the X55) reject as -2303 */
  private serviceTypes: (string | undefined)[] = ["CUSTOM", "custom", undefined]

  /**
   * Sends an add/modify, trying the next service_type spelling while the router answers
   * -2303 ("Invalid Service Type."). A rejected request changes nothing; the first spelling
   * the router accepts is kept for later calls.
   */
  private async withServiceType(send: (serviceType: string | undefined) => Promise<unknown>) {
    for (let i = 0; i < this.serviceTypes.length; i++) {
      try {
        await send(this.serviceTypes[i])
        if (i > 0) this.serviceTypes = [this.serviceTypes[i]]
        return
      } catch (err) {
        const invalidType = err instanceof DecoError && err.key === "router_error" && Number(err.params.code) === -2303
        if (!invalidType || i === this.serviceTypes.length - 1) throw err
      }
    }
  }

  async addPortForward(r: PortForwardInput) {
    await this.withServiceType((serviceType) =>
      this.tmp.run((c) =>
        c.call(Op.PORT_FORWARDING_ADD, {
          ...(serviceType ? { service_type: serviceType } : {}),
          service_name: toB64(r.name),
          protocol: r.protocol,
          external_port: r.externalPort,
          internal_ip: r.internalIp,
          internal_port: r.internalPort,
        }),
      ),
    )
  }

  async modifyPortForward(id: string, r: PortForwardInput) {
    const res = await this.rawPortForwards()
    const cur = (Array.isArray(res?.port_forwarding_list) ? (res.port_forwarding_list as Raw[]) : []).find((x) => String(x.port_forwarding_id) === id)
    if (!cur) throw new DecoError("no_port_forward", "That rule no longer exists", 404)
    const fields = {
      service_name: toB64(r.name),
      protocol: r.protocol,
      external_port: r.externalPort,
      internal_ip: r.internalIp,
      internal_port: r.internalPort,
    }
    // Keep what the dashboard does not edit (service type as the router spelled it, external IP/subnet on models that have them).
    if (cur.service_type) {
      await this.tmp.run((c) => c.call(Op.PORT_FORWARDING_MODIFY, { ...cur, ...fields }))
      return
    }
    await this.withServiceType((serviceType) =>
      this.tmp.run((c) => c.call(Op.PORT_FORWARDING_MODIFY, { ...cur, ...(serviceType ? { service_type: serviceType } : {}), ...fields })),
    )
  }

  async removePortForward(id: string) {
    await this.tmp.run((c) => c.call(Op.PORT_FORWARDING_DELETE, { port_forwarding_id: id }))
  }

  // ---- Network settings (TMP; requests built like the Deco app's screens, see network.ts) ----

  private net?: { at: number; raw: RawNetwork }
  private netInflight?: Promise<RawNetwork>

  /** A read the router refuses (not offered by this model or in this mode) is null; a dead channel fails the whole read. */
  private async get(c: TmpClient, op: number): Promise<Raw | null> {
    try {
      return await c.call<Raw>(op, null)
    } catch (err) {
      if (err instanceof DecoError && err.key === "router_error") return null
      throw err
    }
  }

  private readNetwork(c: TmpClient): Promise<RawNetwork> {
    const ops: [keyof RawNetwork, number][] = [
      ["mode", Op.OPERATION_MODE_GET],
      ["ipv4", Op.IPV4_GET],
      ["vlan", Op.VLAN_GET],
      ["ipv6", Op.IPV6_GET],
      ["lan", Op.LAN_IP_GET],
      ["dhcp", Op.DHCP_GET],
      ["upnp", Op.UPNP_GET],
      ["dmz", Op.DMZ_GET],
      ["ddns", Op.DDNS_GET],
    ]
    return ops.reduce(
      async (acc, [key, op]) => ({ ...(await acc), [key]: await this.get(c, op) }),
      Promise.resolve({} as RawNetwork),
    )
  }

  async network(): Promise<NetworkSettings> {
    const account = this.tmp.account
    if (!account) return { status: "needs_account", ...EMPTY_NETWORK }
    // While a DDNS name is being registered, or a change is settling, the dashboard polls: don't hold it back.
    const ttl = this.net?.raw.ddns?.ddns_info?.connection_status === "connecting" || this.settling() ? FRESH_MS : NET_MS
    let raw = this.net && Date.now() - this.net.at <= ttl ? this.net.raw : undefined
    if (!raw) {
      if (!this.netInflight) {
        const p = this.tmp
          .run((c) => this.readNetwork(c))
          .then((raw) => {
            if (this.netInflight === p) this.net = { at: Date.now(), raw }
            return raw
          })
          .finally(() => {
            if (this.netInflight === p) this.netInflight = undefined
          })
        this.netInflight = p
      }
      raw = await this.netInflight
    }
    return { status: "ready", account, ...mapNetwork(raw) }
  }

  /**
   * Runs a change on the local channel (reads and write on one connection), then drops the cached
   * settings. A router that stops answering mid-change (it restarts its network for some of them)
   * may well have applied it, so that is reported apart from a refusal.
   */
  private async netChange<T>(fn: (c: TmpClient) => Promise<T>): Promise<T> {
    try {
      return await this.tmp.run(fn)
    } catch (err) {
      // A timeout mid-change is "no reply" (it may have applied), not a refusal.
      if (err instanceof DecoError && err.key !== "tmp_timeout") throw err
      throw new DecoError("router_no_reply", "The router stopped answering; the change may still have been applied", 504)
    } finally {
      this.net = undefined
      this.netInflight = undefined
      this.adv = undefined
      this.advInflight = undefined
      this.invalidate(true)
    }
  }

  private async need(c: TmpClient, op: number): Promise<Raw> {
    const r = await this.get(c, op)
    if (!r) throw new DecoError("not_supported", "This Deco does not offer that setting right now", 409)
    return r
  }

  async setWan(u: WanUpdate) {
    await this.netChange(async (c) => {
      const cur = (await this.need(c, Op.IPV4_GET)).wan
      if (!cur) throw new DecoError("not_supported", "This Deco does not offer that setting right now", 409)
      await c.call(Op.IPV4_SET, wanParams(cur, u))
    })
  }

  async setVlan(u: VlanUpdate) {
    await this.netChange(async (c) => {
      const cur = (await this.need(c, Op.VLAN_GET)).vlan ?? {}
      await c.call(Op.VLAN_SET, vlanParams(cur, u))
    })
  }

  async setIpv6(u: Ipv6Update) {
    await this.netChange(async (c) => {
      const cur = await this.need(c, Op.IPV6_GET)
      for (const params of ipv6Params(cur, u)) await c.call(Op.IPV6_SET, params)
    })
  }

  async setLan(u: LanUpdate) {
    await this.netChange(async (c) => {
      const cur = await this.need(c, Op.LAN_IP_GET)
      const ip = String(cur.lan_ip?.ip ?? "")
      const problem = lanProblem(u, { ip, wanIp: Array.isArray(cur.wan_ip) ? cur.wan_ip[0] : "", dnsServers: Array.isArray(cur.dns_server_ip) ? cur.dns_server_ip : [] })
      if (problem) throw new DecoError(problem, "That LAN address cannot be used", 400)
      if (u.ip === ip && u.mask === cur.lan_ip?.mask) return
      try {
        await c.call(Op.LAN_IP_SET, lanParams(u))
      } catch (err) {
        const code = err instanceof DecoError && err.key === "router_error" ? Number(err.params.code) : 0
        if (code === -4201) throw new DecoError("lan_reserved_conflict", "Some reserved IPs would fall outside the new network", 409)
        if (code === -4202) throw new DecoError("lan_vpn_conflict", "The new network overlaps the VPN subnet", 409)
        throw err
      }
    })
  }

  async setDhcp(u: DhcpUpdate) {
    await this.netChange(async (c) => {
      const lan = (await this.need(c, Op.LAN_IP_GET)).lan_ip ?? {}
      const problem = dhcpProblem(u, { ip: String(lan.ip ?? ""), mask: String(lan.mask ?? "") })
      if (problem) throw new DecoError(problem, "That address pool cannot be used", 400)
      const cur = await this.need(c, Op.DHCP_GET)
      await c.call(Op.DHCP_SET, dhcpParams(cur, u))
    })
  }

  async setUpnp(enable: boolean) {
    await this.netChange((c) => c.call(Op.UPNP_SET, { enable }))
  }

  async setDmz(u: { enable: boolean; ip?: string }) {
    await this.netChange(async (c) => {
      if (u.enable && u.ip) {
        const lan = (await this.get(c, Op.LAN_IP_GET))?.lan_ip
        if (lan?.ip && (!inSubnet(u.ip, lan.ip, lan.mask) || u.ip === lan.ip)) throw new DecoError("dmz_out_of_subnet", "The DMZ device must be on the home network", 400)
      }
      const cur = await this.get(c, Op.DMZ_GET)
      await c.call(Op.DMZ_SET, dmzParams(cur, u))
    })
  }

  async setDdns(u: DdnsUpdate) {
    await this.netChange(async (c) => {
      const cur = (await this.get(c, Op.DDNS_GET))?.ddns_info ?? null
      try {
        await c.call(Op.DDNS_SET, ddnsParams(cur, u))
      } catch (err) {
        // Seen on an X55: {"error_code":-2202,"msg":"domain name has been occupied"}.
        if (err instanceof DecoError && err.key === "router_error" && Number(err.params.code) === -2202)
          throw new DecoError("ddns_domain_taken", "That DDNS name is already taken", 409)
        throw err
      }
    })
  }

  async setMode(mode: string): Promise<ModeChange> {
    return this.netChange(async (c) => {
      const cur = mapNetwork({ mode: await this.need(c, Op.OPERATION_MODE_GET) } as RawNetwork).mode
      if (!availableModes(cur).includes(mode)) throw new DecoError("mode_unsupported", "This Deco does not offer that mode", 400)
      if (cur?.mode === mode) return { rebootSeconds: 0 }
      try {
        const res = await c.call<Raw>(Op.OPERATION_MODE_SET, { mode })
        return { rebootSeconds: Math.max(0, num(res?.reboot_time)) }
      } catch (err) {
        // The app treats -3301 as done (it does not roll the mode back or show a failure).
        if (err instanceof DecoError && err.key === "router_error" && Number(err.params.code) === -3301) return { rebootSeconds: 0 }
        throw err
      }
    })
  }

  // ---- Advanced Wi-Fi (TMP; requests built like the Deco app's screens, see wifi.ts) ----

  private adv?: { at: number; raw: RawWifiAdvanced }
  private advInflight?: Promise<RawWifiAdvanced>

  async wifiAdvanced(): Promise<WifiAdvancedSettings> {
    const account = this.tmp.account
    if (!account) return { status: "needs_account", ...EMPTY_WIFI_ADVANCED }
    const ttl = this.settling() ? FRESH_MS : NET_MS
    let raw = this.adv && Date.now() - this.adv.at <= ttl ? this.adv.raw : undefined
    if (!raw) {
      if (!this.advInflight) {
        const p = this.tmp
          .run(
            async (c): Promise<RawWifiAdvanced> => ({
              wireless: await this.get(c, Op.WIRELESS_GET),
              schedule: await this.get(c, Op.WIFI_SCHEDULE_GET),
              led: await this.get(c, Op.AUTO_LED_GET),
              roaming: await this.get(c, Op.FAST_ROAMING_GET),
              beamforming: await this.get(c, Op.BEAMFORMING_GET),
              channels: await this.get(c, Op.CHANNEL_GET),
            }),
          )
          .then((raw) => {
            if (this.advInflight === p) this.adv = { at: Date.now(), raw }
            return raw
          })
          .finally(() => {
            if (this.advInflight === p) this.advInflight = undefined
          })
        this.advInflight = p
      }
      raw = await this.advInflight
    }
    return { status: "ready", account, ...mapWifiAdvanced(raw) }
  }

  async setWifiSchedule(u: WifiScheduleUpdate) {
    await this.netChange(async (c) => {
      await this.need(c, Op.WIFI_SCHEDULE_GET)
      await c.call(Op.WIFI_SCHEDULE_SET, wifiScheduleParams(u))
    })
  }

  async setLed(u: LedUpdate) {
    await this.netChange(async (c) => {
      const cur = await this.need(c, Op.AUTO_LED_GET)
      // Older firmware takes the switch and the night-mode window as two requests, in this order.
      for (const params of ledParams(cur, u)) await c.call(Op.AUTO_LED_SET, params)
    })
  }

  async setFastRoaming(enable: boolean) {
    await this.netChange(async (c) => {
      await this.need(c, Op.FAST_ROAMING_GET)
      await c.call(Op.FAST_ROAMING_SET, { enable })
    })
  }

  /** Turning beamforming off also turns OFDMA/MU-MIMO off on the firmwares that have it. */
  async setBeamforming(enable: boolean) {
    await this.netChange(async (c) => {
      await this.need(c, Op.BEAMFORMING_GET)
      await c.call(Op.BEAMFORMING_SET, { enable })
    })
  }

  async setChannel(u: ChannelUpdate): Promise<ChannelChange> {
    return this.netChange(async (c) => {
      const params = channelParams(await this.need(c, Op.CHANNEL_GET), u)
      const res = await c.call<Raw>(Op.CHANNEL_SET, params)
      return { countdown: Math.max(0, num(res?.countdown)) }
    })
  }

  async setSecurity(u: SecurityUpdate) {
    await this.netChange(async (c) => {
      await c.call(Op.WIRELESS_SET, securityParams(await this.need(c, Op.WIRELESS_GET), u))
    })
  }

  async setGuest(u: GuestUpdate) {
    await this.netChange(async (c) => {
      await c.call(Op.WIRELESS_SET, guestParams(await this.need(c, Op.WIRELESS_GET), u))
    })
  }

  // ---- Speed test and QoS (TMP; requests built like the Deco app's screens, see qos.ts) ----

  /**
   * A test this dashboard started: the router can still say "idle" for a few seconds before it
   * begins, so (like the app) it counts as running until a new result shows up or 90 s pass.
   */
  private speedStart?: { at: number; prevAt: number | null }

  async speedTest(): Promise<Omit<SpeedTestState, "history">> {
    const account = this.tmp.account
    if (!account) return { status: "needs_account", running: null, latest: null }
    const r = await this.tmp.run((c) => this.need(c, Op.SPEEDTEST_INFO_GET))
    const latest = mapSpeedTest(r)
    let running: SpeedTestState["running"] = speedTestPhase(r)
    const s = this.speedStart
    if (s) {
      const finished = !running && (latest?.at ?? null) !== s.prevAt
      if (finished || Date.now() - s.at > SPEEDTEST_TIMEOUT_MS) this.speedStart = undefined
      else running ??= "start"
    }
    return { status: "ready", account, running, latest }
  }

  /** Starts a test on the router; follow it with speedTest() (the app polls every 3 s). */
  async startSpeedTest() {
    await this.tmp.run(async (c) => {
      const cur = await this.need(c, Op.SPEEDTEST_INFO_GET)
      if (speedTestPhase(cur)) return
      await c.call(Op.SPEEDTEST_START, SPEEDTEST_START_PARAMS)
      this.speedStart = { at: Date.now(), prevAt: mapSpeedTest(cur)?.at ?? null }
    })
  }

  async qos(): Promise<QosSettings> {
    const account = this.tmp.account
    if (!account) return { status: "needs_account", mode: null, bandwidth: null }
    const [mode, bandwidth] = await this.tmp.run(async (c) => [await this.get(c, Op.QOS_MODE_GET), await this.get(c, Op.BANDWIDTH_GET)])
    return { status: "ready", account, mode: mapQosMode(mode), bandwidth: mapBandwidth(bandwidth) }
  }

  async setQosMode(mode: QosMode) {
    await this.netChange(async (c) => {
      await this.need(c, Op.QOS_MODE_GET)
      await c.call(Op.QOS_MODE_SET, qosModeParams(mode))
    })
  }

  async setBandwidth(u: BandwidthUpdate) {
    await this.netChange(async (c) => {
      await c.call(Op.BANDWIDTH_SET, bandwidthParams(await this.need(c, Op.BANDWIDTH_GET), u))
    })
  }

  async setPriority(mac: string, duration: number) {
    const res = await this.optional(this.read<Raw>("admin/client?form=client_list", { device_mac: "default" }))
    const cur = asArray<Raw>(res?.client_list).find((x) => normMac(x.mac) === normMac(mac))
    await this.netChange((c) => c.call(Op.CLIENT_LIST_SET, priorityParams(cur?.mac ?? normMac(mac), cur?.space_id, duration)))
  }

  // ---- Parental controls (TMP; HomeShield profiles, see parental.ts) ----

  async parental(): Promise<ParentalState> {
    const account = this.tmp.account
    if (!account) return { status: "needs_account", profiles: [], maxProfiles: 16, maxClients: 32, maxWebsites: 32 }
    const r = await this.tmp.run((c) => this.need(c, Op.PARENTAL_OWNER_LIST_GET))
    return mapParental(r, account)
  }

  /** A device can only be in one profile: refuse before the router does, with a clearer error. */
  private checkClients(list: Raw, u: ParentalInput, id?: string) {
    const taken = new Set(
      asArray<Raw>(list.owner_list).filter((o) => String(o.owner_id) !== id).flatMap((o) => asArray<unknown>(o.client_list).map(normMac)),
    )
    if (u.clients.some((m) => taken.has(m))) throw new DecoError("client_in_profile", "One of these devices is already in another profile", 409)
  }

  async addProfile(u: ParentalInput) {
    await this.netChange(async (c) => {
      const list = await this.need(c, Op.PARENTAL_OWNER_LIST_GET)
      const max = Number(list.owner_max_count) || 16
      if (asArray<Raw>(list.owner_list).length >= max) throw new DecoError("profiles_full", "This Deco has no room for another profile", 409)
      this.checkClients(list, u)
      const res = await c.call<Raw>(Op.PARENTAL_OWNER_ADD, addParams(u))
      const id = String(res?.owner_id ?? "")
      if (!id) throw new DecoError("router_bad_reply", "The router did not return the new profile", 502)
      // The app creates the profile first and sets its rules in the following screens.
      await c.call(Op.PARENTAL_OWNER_MODIFY, modifyParams(id, u))
    })
  }

  async modifyProfile(id: string, u: ParentalInput) {
    await this.netChange(async (c) => {
      const list = await this.need(c, Op.PARENTAL_OWNER_LIST_GET)
      if (!asArray<Raw>(list.owner_list).some((o) => String(o.owner_id) === id)) throw new DecoError("not_found", "That profile no longer exists", 404)
      this.checkClients(list, u, id)
      await c.call(Op.PARENTAL_OWNER_MODIFY, modifyParams(id, u))
    })
  }

  async pauseProfile(id: string, paused: boolean) {
    await this.netChange((c) => c.call(Op.PARENTAL_OWNER_MODIFY, pauseParams(id, paused)))
  }

  async removeProfile(id: string) {
    await this.netChange((c) => c.call(Op.PARENTAL_OWNER_LIST_REMOVE, removeParams(id)))
  }

  // ---- Scheduled maintenance (TMP; requests built like the Deco app's screens, see maintenance.ts) ----

  async maintenance(): Promise<MaintenanceSettings> {
    const account = this.tmp.account
    if (!account) return { status: "needs_account", reboot: null, autoUpdate: null }
    const [reboot, auto] = await this.tmp.run(async (c) => [await this.get(c, Op.REBOOT_SCHEDULE_GET), await this.get(c, Op.FW_AUTO_UPDATE_GET)])
    return { status: "ready", account, reboot: mapRebootSchedule(reboot), autoUpdate: mapAutoUpdate(auto) }
  }

  async setRebootSchedule(u: RebootScheduleUpdate) {
    await this.netChange(async (c) => {
      await this.need(c, Op.REBOOT_SCHEDULE_GET)
      await c.call(Op.REBOOT_SCHEDULE_SET, rebootScheduleParams(u))
    })
  }

  async setAutoUpdate(u: AutoUpdateUpdate) {
    await this.netChange(async (c) => {
      await this.need(c, Op.FW_AUTO_UPDATE_GET)
      await c.call(Op.FW_AUTO_UPDATE_SET, autoUpdateParams(u))
    })
  }

  // ---- Mesh management (TMP; requests built like the Deco app's screens, see mesh.ts) ----

  private async deviceId(c: TmpClient, mac: string): Promise<{ id: string; role?: string }> {
    const list = await this.need(c, Op.DEVICE_LIST_GET)
    const id = deviceIdOf(list, mac)
    if (!id) throw new DecoError("not_found", "That Deco is not in the network", 404)
    return { id, role: roleOf(list, mac) }
  }

  async setNodeRoom(mac: string, u: RoomUpdate) {
    await this.netChange(async (c) => {
      const { id } = await this.deviceId(c, mac)
      await c.call(Op.NICKNAME_SET, roomParams(id, u))
    })
  }

  /** Satellites only: taking the main Deco out resets it and the network loses the Internet. */
  async removeNode(mac: string) {
    await this.netChange(async (c) => {
      const { id, role } = await this.deviceId(c, mac)
      if (role === "master") throw new DecoError("main_deco", "The main Deco cannot be removed from here", 409)
      await c.call(Op.DEVICE_LIST_REMOVE, removeNodeParams(id))
    })
  }

  async mesh(): Promise<MeshSettings> {
    const account = this.tmp.account
    if (!account) return { status: "needs_account", wiredAutoAdd: null }
    const r = await this.tmp.run((c) => this.get(c, Op.WIRED_QUICK_MESH_CONFIG_GET))
    return { status: "ready", account, wiredAutoAdd: mapWiredAutoAdd(r) }
  }

  async setWiredAutoAdd(enable: boolean) {
    await this.netChange(async (c) => {
      await this.need(c, Op.WIRED_QUICK_MESH_CONFIG_GET)
      await c.call(Op.WIRED_QUICK_MESH_CONFIG_SET, { enable })
    })
  }

  async clientMesh(mac: string): Promise<ClientMesh> {
    const account = this.tmp.account
    if (!account) return { status: "needs_account", roaming: null }
    const [clients, devices] = await this.tmp.run(async (c) => [await this.get(c, Op.CLIENT_LIST_GET), await this.get(c, Op.DEVICE_LIST_GET)])
    const client = findClient(clients, mac)
    if (!client) return { status: "not_found", account, roaming: null }
    const preferred = preferredNodeOf(client, devices)
    return {
      status: "ready",
      account,
      roaming: typeof client.client_mesh === "boolean" ? client.client_mesh : null,
      ...(preferred !== undefined ? { preferredNode: preferred } : {}),
    }
  }

  async setClientMesh(mac: string, u: ClientMeshUpdate) {
    await this.netChange(async (c) => {
      const client = findClient(await this.need(c, Op.CLIENT_LIST_GET), mac)
      if (!client) throw new DecoError("client_offline", "This client is not connected right now", 409)
      if (u.roaming !== undefined) await c.call(Op.CLIENT_LIST_SET, roamingParams(client, u.roaming))
      if (u.preferredNode !== undefined) {
        const id = u.preferredNode ? (await this.deviceId(c, u.preferredNode)).id : null
        // read again: the roaming change above may have touched the same bean
        const fresh = u.roaming !== undefined ? findClient(await this.need(c, Op.CLIENT_LIST_GET), mac) ?? client : client
        await c.call(Op.CLIENT_LIST_SET, preferredParams(fresh, id))
      }
    })
  }

  // ---- VPN server and client (TMP; requests built like the Deco app's screens, see vpn.ts) ----

  async vpn(): Promise<VpnState> {
    const account = this.tmp.account
    if (!account) return { status: "needs_account", server: null, client: null }
    const [info, client, clientServers] = await this.tmp.run(async (c) => [
      await this.get(c, Op.VPN_SERVER_INFO_GET),
      await this.get(c, Op.VPN_CLIENT_INFO_GET),
      await this.get(c, Op.VPN_CLIENT_SERVER_LIST_GET),
    ])
    return { status: "ready", account, server: mapServerInfo(info), client: mapVpnClient(client, clientServers) }
  }

  /** A VPN write: like netChange, with the Deco's VPN error codes turned into messages. */
  private vpnChange<T>(fn: (c: TmpClient) => Promise<T>) {
    return this.netChange(fn).catch(vpnError)
  }

  async saveVpnServer(u: VpnServerInput, isNew: boolean) {
    await this.vpnChange(async (c) => {
      const info = await this.need(c, Op.VPN_SERVER_INFO_GET)
      const cur = rawServer(info, u.type)
      if (isNew && cur) throw new DecoError("vpn_exists", "There is already a server for that protocol", 409)
      if (!isNew && !cur) throw new DecoError("not_found", "That VPN server no longer exists", 404)
      let keys = u.type === "wireguardvpn" ? wgKeys(info) : {}
      if (u.type === "wireguardvpn" && !keys.private_key) keys = (await this.need(c, Op.WIREGUARDVPN_KEY_RENEW)) as typeof keys
      await c.call(isNew ? Op.VPN_SERVER_ADD : Op.VPN_SERVER_MODIFY, serverParams(u, cur, keys))
    })
  }

  private async vpnServer(c: TmpClient, type: VpnType) {
    const cur = rawServer(await this.need(c, Op.VPN_SERVER_INFO_GET), type)
    if (!cur) throw new DecoError("not_found", "That VPN server no longer exists", 404)
    return cur
  }

  async setVpnServerEnabled(type: VpnType, enable: boolean) {
    await this.vpnChange(async (c) => c.call(Op.VPN_SERVER_MODIFY, enableParams(await this.vpnServer(c, type), enable)))
  }

  async removeVpnServer(type: VpnType) {
    await this.vpnChange(async (c) => {
      await this.vpnServer(c, type)
      await c.call(Op.VPN_SERVER_REMOVE, { type })
    })
  }

  async addVpnAccount(type: VpnType, u: VpnAccountInput) {
    await this.vpnChange(async (c) => {
      await this.vpnServer(c, type)
      const def = type === "wireguardvpn" ? await this.get(c, Op.WIREGUARDVPN_ACCOUNT_DEFAULT_GET) : null
      await c.call(Op.VPN_SERVER_ACCOUNT_ADD, { type, account_list: [accountBean(type, u, def)] })
    })
  }

  async modifyVpnAccount(type: VpnType, id: string, u: VpnAccountInput) {
    await this.vpnChange(async (c) => {
      const cur = asArray<Raw>((await this.vpnServer(c, type)).account_list).find((a) => String(a.id) === id)
      if (!cur) throw new DecoError("not_found", "That account no longer exists", 404)
      // The stored bean with the new name (and password): a WireGuard peer keeps its addresses, a login its old password.
      const bean = { ...cur, username: toB64(u.username), ...(u.password !== undefined && type !== "wireguardvpn" ? { password: toB64(u.password) } : {}) }
      await c.call(Op.VPN_SERVER_ACCOUNT_MODIFY, { type, account_list: [bean] })
    })
  }

  async removeVpnAccount(type: VpnType, id: string) {
    await this.vpnChange(async (c) => {
      const r = await c.call<Raw>(Op.VPN_SERVER_ACCOUNT_REMOVE, { type, account_list: [id] })
      const code = Array.isArray(r?.account_list) ? r.account_list[0]?.error_code : 0
      if (code) vpnError(new DecoError("router_error", `The Deco refused (${code})`, 409, code, { code }))
    })
  }

  async disconnectVpn(type: VpnType, connId: string) {
    await this.vpnChange((c) => c.call(Op.VPN_SERVER_CLIENT_DISCONNECT_SET, { type, conn_id: connId }))
  }

  /** OpenVPN: asks the Deco to make the client file, then polls for it like the app (3 s, at most 3 min). */
  async vpnConfig(type: VpnType, accountId?: string): Promise<{ filename: string; text: string }> {
    return this.tmp.run(async (c) => {
      if (type === "wireguardvpn") {
        if (!accountId) throw new DecoError("bad_request", "Pick a WireGuard peer", 400)
        const peer = asArray<Raw>((await this.vpnServer(c, type)).account_list).find((a) => String(a.id) === accountId)
        const conf = await c.call<Raw>(Op.WIREGUARDVPN_CONFIG_GET, { account_id: accountId })
        if (typeof conf?.config !== "string" || !conf.config) throw new DecoError("not_supported", "The Deco gave no configuration for that peer", 409)
        const name = (b64(peer?.username) || "peer").replace(/[^\w.-]+/g, "_")
        return { filename: `${name}.conf`, text: conf.config }
      }
      if (type !== "openvpn") throw new DecoError("bad_request", "Only OpenVPN and WireGuard have a client file", 400)
      await c.call(Op.OPENVPN_CERT_EXPORT_GET, null)
      const deadline = Date.now() + 180_000
      for (;;) {
        const text = ovpnFromCert(await this.get(c, Op.OPENVPN_CERT_GET))
        if (text) return { filename: "OpenVPN-Config.ovpn", text }
        if (Date.now() > deadline) throw new DecoError("vpn_config_timeout", "The Deco took too long to make the OpenVPN file", 504)
        await sleep(3000)
      }
    })
  }

  async saveVpnClientServer(u: VpnClientServerInput, id?: string) {
    await this.vpnChange(async (c) => {
      const cur = id ? rawClientServer(await this.need(c, Op.VPN_CLIENT_SERVER_LIST_GET), id) : undefined
      if (id && !cur) throw new DecoError("not_found", "That VPN no longer exists", 404)
      if (cur && cur.type !== u.type) throw new DecoError("bad_request", "The protocol of a saved VPN cannot change", 400)
      await c.call(id ? Op.VPN_CLIENT_SERVER_MODIFY : Op.VPN_CLIENT_SERVER_ADD, clientServerParams(u, cur, id))
    })
  }

  async removeVpnClientServer(id: string) {
    await this.vpnChange(async (c) => {
      const r = await c.call<Raw>(Op.VPN_CLIENT_SERVER_REMOVE, { vpn_server_list: [id] })
      const code = Array.isArray(r?.vpn_server_list) ? r.vpn_server_list[0]?.error_code : 0
      if (code) vpnError(new DecoError("router_error", `The Deco refused (${code})`, 409, code, { code }))
    })
  }

  async setVpnClient(u: VpnClientUpdate) {
    await this.vpnChange(async (c) => {
      for (const params of clientInfoParams(u)) await c.call(Op.VPN_CLIENT_INFO_SET, params)
    })
  }

  raw(path: string, payload: unknown) {
    return this.t.request(path.replace(/^\/+/, ""), payload)
  }

  /** API console: one TMP command (needs the TP-Link account e-mail, like port forwarding). */
  rawTmp(opcode: number, params: unknown) {
    return this.tmp.run((c) => c.call(opcode, params))
  }

  logout() {
    return this.t.logout()
  }
}
