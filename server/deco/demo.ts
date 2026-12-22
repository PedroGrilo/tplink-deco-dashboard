import type {
  BlockedClient,
  Client,
  DdnsSettings,
  DdnsUpdate,
  DecoNode,
  DhcpSettings,
  DhcpUpdate,
  FirmwareJob,
  FirmwareNode,
  IotNetwork,
  Ipv6Settings,
  Ipv6Update,
  LanSettings,
  LanUpdate,
  LogsResponse,
  ModeChange,
  NetworkSettings,
  Overview,
  PortForward,
  PortForwardInput,
  Reservation,
  TimeSettings,
  VlanSettings,
  VlanUpdate,
  WanSettings,
  WanUpdate,
  ChannelBand,
  ChannelChange,
  ChannelUpdate,
  GuestOptions,
  GuestUpdate,
  LedSettings,
  LedUpdate,
  SecurityMode,
  SecurityUpdate,
  WifiAdvancedSettings,
  WifiBand,
  WifiScheduleSettings,
  WifiScheduleUpdate,
  WifiUpdate,
  BandwidthUpdate,
  QosBandwidth,
  QosMode,
  QosSettings,
  SpeedTestResult,
  SpeedTestState,
  ParentalInput,
  ParentalProfile,
  ParentalState,
  AutoUpdateSettings,
  AutoUpdateUpdate,
  MaintenanceSettings,
  RebootSchedule,
  RebootScheduleUpdate,
  ClientMesh,
  ClientMeshUpdate,
  MeshSettings,
  RoomUpdate,
  VpnAccountInput,
  VpnClientServer,
  VpnClientServerInput,
  VpnClientSettings,
  VpnClientUpdate,
  VpnServer,
  VpnServerInput,
  VpnState,
  VpnType,
} from "../../shared/types.ts"
import { VPN_TYPES, parseWgConf } from "../../shared/vpn.ts"
import { autoUpdateEnd } from "../../shared/maintenance.ts"
import { dhcpProblem, hostRange, inSubnet, intToIp, ipToInt, lanProblem, subnetOf } from "../../shared/network.ts"
import { timezoneOffset } from "../../shared/timezones.ts"
import { DecoError, sleep, type DecoApi } from "./common.ts"
import { isOpenMode } from "../../shared/wifi.ts"
import { QOS_MODES_V2 } from "../../shared/qos.ts"

/** Room names as the demo shows them (the real router gives the room key, e.g. "living room"). */
const DEMO_ROOMS: Record<string, string> = {
  living_room: "Sala", bedroom: "Quarto", master_bedroom: "Suite", office: "Escritório", kitchen: "Cozinha", hallway: "Corredor",
  study: "Estúdio", study_room: "Sala de estudo", basement: "Cave", garage: "Garagem", family_room: "Sala de estar",
  garden: "Jardim", front_door: "Entrada", back_yard: "Quintal",
}

/** Fake router used when logging in with host "demo" — handy to try the UI. */
export class DemoDecoApi implements DecoApi {
  readonly host = "demo"
  readonly demo = true
  private wifi: WifiBand[] = [
    {
      band: "band2_4",
      host: { enable: true, ssid: "Casa", password: "supersecreta", channel: 6, channelWidth: "20/40MHz", mode: "11axg" },
      guest: { enable: false, ssid: "Casa-Guest", password: "convidados123" },
    },
    {
      band: "band5_1",
      host: { enable: true, ssid: "Casa", password: "supersecreta", channel: 44, channelWidth: "80MHz", mode: "11axa" },
      guest: { enable: false, ssid: "Casa-Guest", password: "convidados123" },
      backhaulChannel: 44,
    },
  ]
  private iot: IotNetwork = { enable: true, ssid: "Casa-IoT", password: "casainteligente", enable2g: true, enable5g: false }
  private tz = { continent: "Europe", region: "Lisbon" }
  private job: FirmwareJob = { phase: "idle", progress: 0 }
  private nodes: DecoNode[] = [
    {
      mac: "50-91-E3-AA-10-01", ip: "192.168.1.254", model: "X55 3.0", name: "Sala", room: "living_room", role: "master", online: true,
      internetOnline: true, hardwareVersion: "3.0", firmwareVersion: "1.3.2 Build 20250312 Rel. 55712",
      signal: {}, backhaul: [], clientCount: 0,
    },
    {
      mac: "50-91-E3-AA-10-02", ip: "192.168.1.137", model: "X55 3.0", name: "Escritório", room: "office", role: "slave", online: true,
      internetOnline: true, hardwareVersion: "3.0", firmwareVersion: "1.3.2 Build 20250312 Rel. 55712",
      signal: { band2_4: "good", band5: "good" }, backhaul: ["band5"], parentMac: "50-91-E3-AA-10-01", clientCount: 0,
      newVersion: "1.4.0 Build 20260801 Rel. 61203",
    },
  ]
  private clients: Client[] = [
    ["iPhone do Pedro", "phone", "band5", 0], ["MacBook Pro", "pc", "band5", 1], ["Samsung TV", "tv", "band5", 0],
    ["PlayStation 5", "game_console", "wired", 0], ["Servidor Home", "server", "wired", 1], ["Echo Dot", "speaker", "band2_4", 0],
    ["iPad", "tablet", "band5", 1], ["Lâmpada Sala", "iot_device", "band2_4", 0], ["Impressora HP", "printer", "band2_4", 1],
    ["Pixel 8", "phone", "band5", 1], ["Robot Aspirador", "iot_device", "band2_4", 0], ["Apple Watch", "watch", "band2_4", 0],
  ].map(([name, type, conn, node], i) => ({
    mac: `A4-83-E7-${(16 + i).toString(16).toUpperCase()}-${(40 + i * 7).toString(16).toUpperCase()}-${(90 + i * 3).toString(16).toUpperCase()}`,
    name: name as string,
    ip: `192.168.1.${20 + i * 3}`,
    online: i !== 11,
    connectionType: conn as string,
    network: i === 10 ? "guest" : "main",
    clientType: type as string,
    wired: conn === "wired",
    upSpeed: 0,
    downSpeed: 0,
    nodeMac: this.nodes[node as number].mac,
  }))

  private blockList: BlockedClient[] = [{ mac: "3C-22-FB-0A-77-19", name: "Telemóvel desconhecido", clientType: "phone" }]
  private reserved: Reservation[] = []
  private account?: string = "owner@example.com"
  private forwards: PortForward[] = [
    { id: "1", name: "Plex", protocol: "TCP", externalPort: "32400", internalIp: "192.168.1.20", internalPort: "32400" },
    { id: "2", name: "Minecraft", protocol: "ALL", externalPort: "25565", internalIp: "192.168.1.31", internalPort: "25565" },
  ]
  private nextForwardId = 3
  private seeded = false

  async login() {
    if (!this.seeded) {
      this.seeded = true
      this.reserved = [
        { mac: this.clients[4].mac, ip: this.clients[4].ip },
        { mac: this.clients[8].mac, ip: this.clients[8].ip },
      ]
    }
  }

  async overview(): Promise<Overview> {
    const t = Date.now() / 1000
    for (const [i, c] of this.clients.entries()) {
      if (i === 11) c.online = Math.floor(t / 45) % 2 === 0
      if (!c.online) {
        c.downSpeed = c.upSpeed = 0
        continue
      }
      const heavy = i === 2 || i === 1 || i === 4
      const wave = (Math.sin(t / 7 + i) + 1) / 2
      c.downSpeed = Math.round((heavy ? 2_500_000 : 60_000) * wave * (0.6 + Math.random() * 0.8))
      c.upSpeed = Math.round(c.downSpeed * (0.08 + Math.random() * 0.1))
    }
    for (const n of this.nodes) n.clientCount = this.clients.filter((c) => c.nodeMac === n.mac && c.online).length
    return {
      host: "demo",
      demo: true,
      fetchedAt: Date.now(),
      attribution: "ready" as const,
      nodes: structuredClone(this.nodes),
      // Like the real router: only clients that are online right now (the dashboard remembers the rest).
      clients: structuredClone(this.clients.filter((c) => c.online && !this.blockList.some((b) => b.mac === c.mac))).map((c) => this.withPriority(c)),
      wan: this.mode.mode === "AP" ? null : {
        connected: true, dialType: this.wan.dialType, ip: this.wan.ip, mask: this.wan.mask, gateway: this.wan.gateway,
        dns1: this.wan.autoDns ? "1.1.1.1" : this.wan.dns1, dns2: this.wan.autoDns ? "8.8.8.8" : this.wan.dns2,
        mac: "50-91-E3-AA-10-00", lanIp: this.lan.ip, lanMask: this.lan.mask, lanMac: "50-91-E3-AA-10-01",
      },
      performance: { cpu: 0.12 + Math.random() * 0.15, mem: 0.48 + Math.random() * 0.04 },
      wifi: structuredClone(this.wifi),
      iot: { ...this.iot },
    }
  }

  async updateWifi(u: WifiUpdate) {
    if (u.network === "iot") {
      if (u.enable !== undefined) this.iot.enable = u.enable
      if (u.ssid !== undefined) this.iot.ssid = u.ssid
      if (u.password !== undefined) this.iot.password = u.password
      if (u.enable5g !== undefined) this.iot.enable5g = u.enable5g
      return
    }
    for (const b of this.wifi) {
      if (u.bands && !u.bands.includes(b.band)) continue
      const net = u.network === "host" ? b.host : b.guest
      if (!net) continue
      if (u.enable !== undefined) net.enable = u.enable
      if (u.ssid !== undefined) net.ssid = u.ssid
      if (u.password !== undefined) net.password = u.password
      if (u.hidden !== undefined) net.hidden = u.hidden
    }
  }

  async reboot() {}

  async time(): Promise<TimeSettings> {
    const offset = timezoneOffset(this.tz.continent, this.tz.region) ?? 0
    const d = new Date(Date.now() + offset * 60_000)
    const pad = (n: number) => String(n).padStart(2, "0")
    return {
      ...this.tz,
      offset,
      time: `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`,
      date: `${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}/${d.getUTCFullYear()}`,
    }
  }

  async setTime(continent: string, region: string) {
    if (timezoneOffset(continent, region) === undefined) throw new DecoError("bad_request", "Unknown time zone", 400)
    this.tz = { continent, region }
  }

  async firmwareCheck(): Promise<FirmwareNode[]> {
    await sleep(1200)
    return this.nodes.map((n) => ({ mac: n.mac, name: n.name, current: n.firmwareVersion, newVersion: n.newVersion, needUpgrade: Boolean(n.newVersion) }))
  }

  firmwareJob(): FirmwareJob {
    return { ...this.job }
  }

  async firmwareStart() {
    if (this.job.phase === "downloading" || this.job.phase === "upgrading") throw new DecoError("busy", "A firmware update is already running", 409)
    if (!this.nodes.some((n) => n.newVersion)) throw new DecoError("no_update", "No firmware update is available", 409)
    this.job = { phase: "downloading", progress: 0, startedAt: Date.now() }
    void (async () => {
      while (this.job.progress < 100) {
        await sleep(700)
        this.job = { ...this.job, progress: Math.min(100, this.job.progress + 9) }
      }
      this.job = { ...this.job, phase: "upgrading", readyAt: Date.now() + 20_000 }
      await sleep(20_000)
      for (const n of this.nodes) {
        if (n.newVersion) n.firmwareVersion = n.newVersion
        n.newVersion = undefined
      }
      this.job = { ...this.job, phase: "done" }
    })()
  }

  async logs(): Promise<LogsResponse> {
    const samples: [string, string, string][] = [
      ["INFO", "DHCP", "DHCPS: Send ACK to 192.168.1.23"],
      ["NOTICE", "WIFI", "Station A4-83-E7-12-36-60 associated on 5 GHz"],
      ["INFO", "MESH", "Backhaul link quality: good (5 GHz)"],
      ["WARNING", "WAN", "WAN lease renewed, gateway 85.244.31.1"],
      ["INFO", "SYSTEM", "NTP time synchronised"],
      ["NOTICE", "WIFI", "Station A4-83-E7-1B-8F-A1 disassociated"],
      ["ERROR", "CLOUD", "Cloud connection retry in 30s"],
    ]
    const now = Date.now()
    const entries = Array.from({ length: 40 }, (_, i) => {
      const [level, type, content] = samples[i % samples.length]
      return { time: new Date(now - i * 137_000).toISOString().replace("T", " ").slice(0, 19), level, type, content }
    })
    return { entries, total: entries.length }
  }

  async renameClient(mac: string, name: string) {
    const c = this.clients.find((x) => x.mac === mac && x.online)
    if (!c) throw new DecoError("client_not_online", "The client must be online to rename it on the router", 409)
    c.name = name
  }

  async blocked() {
    return structuredClone(this.blockList)
  }

  async block(c: BlockedClient) {
    if (!this.blockList.some((b) => b.mac === c.mac)) this.blockList.push({ ...c })
  }

  async unblock(mac: string) {
    this.blockList = this.blockList.filter((b) => b.mac !== mac)
  }

  async reservations() {
    await this.login()
    return structuredClone(this.reserved)
  }

  private assertFreeIp(ip: string, mac: string) {
    if (this.reserved.some((r) => r.ip === ip && r.mac !== mac)) throw new DecoError("ip_conflict", "That IP is already used or reserved", 409)
  }

  async addReservation(r: Reservation) {
    await this.login()
    if (this.reserved.some((x) => x.mac === r.mac)) throw new DecoError("router_error", "The router returned error -1", 502, -1, { code: -1 })
    this.assertFreeIp(r.ip, r.mac)
    this.reserved.push({ ...r })
  }

  async modifyReservation(mac: string, ip: string) {
    await this.login()
    const cur = this.reserved.find((x) => x.mac === mac)
    if (!cur) throw new DecoError("no_reservation", "This client has no reserved IP", 404)
    this.assertFreeIp(ip, mac)
    cur.ip = ip
  }

  async removeReservation(mac: string) {
    await this.login()
    if (!this.reserved.some((x) => x.mac === mac)) throw new DecoError("no_reservation", "This client has no reserved IP", 404)
    this.reserved = this.reserved.filter((x) => x.mac !== mac)
  }

  setAccount(email: string | undefined) {
    this.account = email
  }

  async portForwards() {
    await this.login()
    if (!this.account) return { status: "needs_account" as const, rules: [], max: 16 }
    return { status: "ready" as const, account: this.account, rules: structuredClone(this.forwards), max: 16 }
  }

  private assertFreePort(r: PortForwardInput, id?: string) {
    const range = (s: string) => s.split("-").map(Number) as [number, number?]
    const [a1, b1 = a1] = range(r.externalPort)
    for (const f of this.forwards) {
      if (f.id === id) continue
      const [a2, b2 = a2] = range(f.externalPort)
      const sameProto = r.protocol === "ALL" || f.protocol === "ALL" || r.protocol === f.protocol
      if (sameProto && a1 <= b2 && a2 <= b1) throw new DecoError("router_error", "The router returned error -1", 502, -1, { code: -1 })
    }
  }

  async addPortForward(r: PortForwardInput) {
    await this.login()
    if (this.forwards.length >= 16) throw new DecoError("router_error", "The router returned error -1", 502, -1, { code: -1 })
    this.assertFreePort(r)
    this.forwards.push({ id: String(this.nextForwardId++), ...r })
  }

  async modifyPortForward(id: string, r: PortForwardInput) {
    await this.login()
    const cur = this.forwards.find((f) => f.id === id)
    if (!cur) throw new DecoError("no_port_forward", "That rule no longer exists", 404)
    this.assertFreePort(r, id)
    Object.assign(cur, r)
  }

  async removePortForward(id: string) {
    await this.login()
    if (!this.forwards.some((f) => f.id === id)) throw new DecoError("no_port_forward", "That rule no longer exists", 404)
    this.forwards = this.forwards.filter((f) => f.id !== id)
  }

  // ---- Network settings -----------------------------------------------------------

  private wan: WanSettings = {
    dialType: "dynamic_ip", autoDns: true, ip: "85.244.31.118", mask: "255.255.255.0", gateway: "85.244.31.1",
    dns1: "", dns2: "", mtu: 1500, pppoeUsername: "", pppoePassword: false,
  }
  private vlan: VlanSettings = { enable: false, id: null, priority: 0 }
  private ipv6: Ipv6Settings = {
    enable: false, dialType: "dynamic_ipv6", addrType: "auto", autoDns: true, dns1: "", dns2: "", prefixDelegation: true,
    shareIpv4: true, pppoeUsername: "", pppoePassword: false, lanAssign: "slaac", wanIp: "", lanIp: "", lanPrefix: "",
  }
  private lan: LanSettings = { ip: "192.168.1.254", mask: "255.255.255.0", wanIp: "85.244.31.118", dnsServers: ["1.1.1.1", "8.8.8.8"] }
  private dhcp: DhcpSettings = { start: "192.168.1.10", end: "192.168.1.199", dns1: "", dns2: "", leaseMinutes: 120, inUse: 11 }
  private upnp = { enable: true }
  private dmz = { enable: false, ip: "" }
  private ddns: DdnsSettings = { enable: false, provider: "", domain: "", username: "", password: false, interval: null, wanBinding: false, status: "", apChanged: false }
  private mode = { mode: "Router", available: ["Router", "AP"] }

  async network(): Promise<NetworkSettings> {
    await this.login()
    if (!this.account) {
      return { status: "needs_account", wan: null, vlan: null, ipv6: null, lan: null, dhcp: null, upnp: null, dmz: null, ddns: null, mode: null }
    }
    const ap = this.mode.mode === "AP"
    const ipv6 = { ...this.ipv6 }
    if (ipv6.enable && ipv6.dialType !== "bridge") Object.assign(ipv6, { wanIp: "2001:8a0:7f1e:c400::1", lanIp: "2001:8a0:7f1e:c4ff::1", lanPrefix: "64" })
    return structuredClone({
      status: "ready" as const,
      account: this.account,
      // In access point mode the main router does all of this; the Deco only bridges.
      wan: ap ? null : this.wan,
      vlan: ap ? null : this.vlan,
      ipv6: ap ? null : ipv6,
      lan: this.lan,
      dhcp: ap ? null : this.dhcp,
      upnp: ap ? null : this.upnp,
      dmz: ap ? null : this.dmz,
      ddns: ap ? null : this.ddns,
      mode: this.mode,
    })
  }

  private routerOnly() {
    if (this.mode.mode === "AP") throw new DecoError("not_supported", "This Deco does not offer that setting right now", 409)
  }

  async setWan(u: WanUpdate) {
    this.routerOnly()
    if (u.dialType === "pppoe" && this.wan.dialType !== "pppoe" && !u.pppoePassword) throw new DecoError("pppoe_password_required", "Enter the PPPoE password", 400)
    const w = this.wan
    w.dialType = u.dialType
    w.autoDns = u.autoDns
    w.dns1 = u.dns1
    w.dns2 = u.dns2
    if (u.mtu !== undefined) w.mtu = u.mtu
    if (u.dialType === "static_ip") Object.assign(w, { ip: u.ip, mask: u.mask, gateway: u.gateway })
    else Object.assign(w, u.dialType === "pppoe" ? { ip: "100.71.12.48", mask: "255.255.255.255", gateway: "100.71.0.1" } : { ip: "85.244.31.118", mask: "255.255.255.0", gateway: "85.244.31.1" })
    if (u.dialType === "pppoe") {
      w.pppoeUsername = u.pppoeUsername ?? ""
      if (u.pppoePassword) w.pppoePassword = true
    }
    this.lan.wanIp = w.ip
  }

  async setVlan(u: VlanUpdate) {
    this.routerOnly()
    this.vlan = u.enable ? { enable: true, id: u.id ?? null, priority: u.priority ?? 0 } : { ...this.vlan, enable: false }
  }

  async setIpv6(u: Ipv6Update) {
    this.routerOnly()
    if (!u.enable) {
      this.ipv6.enable = false
      return
    }
    if (u.dialType === "pppoev6" && u.shareIpv4 === false && !u.pppoePassword && !this.ipv6.pppoePassword) throw new DecoError("pppoe_password_required", "Enter the PPPoE password", 400)
    Object.assign(this.ipv6, {
      enable: true,
      dialType: u.dialType,
      ...(u.addrType ? { addrType: u.addrType } : {}),
      ...(u.lanAssign ? { lanAssign: u.lanAssign } : {}),
      autoDns: u.autoDns ?? true,
      dns1: u.dns1 ?? "",
      dns2: u.dns2 ?? "",
      prefixDelegation: u.prefixDelegation ?? this.ipv6.prefixDelegation,
      shareIpv4: u.shareIpv4 ?? this.ipv6.shareIpv4,
    })
    if (u.pppoeUsername) this.ipv6.pppoeUsername = u.pppoeUsername
    if (u.pppoePassword) this.ipv6.pppoePassword = true
  }

  async setLan(u: LanUpdate) {
    const problem = lanProblem(u, this.lan)
    if (problem) throw new DecoError(problem, "That LAN address cannot be used", 400)
    const outside = this.reserved.some((r) => !inSubnet(r.ip, u.ip, u.mask))
    if (outside) throw new DecoError("lan_reserved_conflict", "Some reserved IPs would fall outside the new network", 409)
    // Like the Deco: the address pool moves with the network, keeping its offsets where it can.
    const range = hostRange(u.ip, u.mask)!
    const { network } = subnetOf(u.ip, u.mask)
    const offset = (ip: string) => ipToInt(ip) - subnetOf(this.lan.ip, this.lan.mask).network
    let start = intToIp(network + offset(this.dhcp.start))
    let end = intToIp(network + offset(this.dhcp.end))
    if (dhcpProblem({ start, end, dns1: "", dns2: "" }, u)) [start, end] = range
    this.dhcp = { ...this.dhcp, start, end }
    if (dhcpProblem(this.dhcp, u) === "dhcp_router_in_pool") this.dhcp.end = intToIp(ipToInt(u.ip) - 1)
    this.lan = { ...this.lan, ip: u.ip, mask: u.mask }
  }

  async setDhcp(u: DhcpUpdate) {
    this.routerOnly()
    const problem = dhcpProblem(u, this.lan)
    if (problem) throw new DecoError(problem, "That address pool cannot be used", 400)
    this.dhcp = { ...this.dhcp, ...u }
  }

  async setUpnp(enable: boolean) {
    this.routerOnly()
    this.upnp = { enable }
  }

  async setDmz(u: { enable: boolean; ip?: string }) {
    this.routerOnly()
    if (u.enable && u.ip && (!inSubnet(u.ip, this.lan.ip, this.lan.mask) || u.ip === this.lan.ip)) throw new DecoError("dmz_out_of_subnet", "The DMZ device must be on the home network", 400)
    this.dmz = { enable: u.enable, ip: u.ip ?? this.dmz.ip }
  }

  async setDdns(u: DdnsUpdate) {
    this.routerOnly()
    if (!u.enable) {
      this.ddns = { ...this.ddns, enable: false, status: "" }
      return
    }
    const sameProvider = this.ddns.provider === u.provider
    if (u.provider !== "tp_link" && !u.password && !(sameProvider && this.ddns.password)) throw new DecoError("ddns_password_required", "Enter the password for this DDNS account", 400)
    this.ddns = {
      enable: true,
      provider: u.provider!,
      domain: u.domain!,
      username: u.provider === "tp_link" ? "" : (u.username ?? ""),
      password: u.provider !== "tp_link" && (Boolean(u.password) || (sameProvider && this.ddns.password)),
      interval: u.provider === "tp_link" ? null : (u.interval ?? 24),
      wanBinding: Boolean(u.wanBinding),
      status: "connecting",
      apChanged: false,
    }
    // The router registers the name in the background; the dashboard polls until it is done.
    setTimeout(() => {
      if (this.ddns.status === "connecting") this.ddns.status = "success"
    }, 4000)
  }

  async setMode(mode: string): Promise<ModeChange> {
    if (!this.mode.available.includes(mode)) throw new DecoError("mode_unsupported", "This Deco does not offer that mode", 400)
    if (this.mode.mode === mode) return { rebootSeconds: 0 }
    this.mode = { ...this.mode, mode }
    return { rebootSeconds: 75 }
  }

  // ---- Advanced Wi-Fi -------------------------------------------------------------

  private schedule: WifiScheduleSettings = { enable: false, start: 0, end: 7 * 60, keep24: false }
  private led: LedSettings = { mode: "on", start: 22 * 60, end: 7 * 60, individual: false }

  private roaming = true
  private beamforming = true
  private channels: ChannelBand[] = [
    {
      band: "band2_4",
      width: null,
      channel: 6,
      autoChannel: true,
      canAutoWidth: true,
      canPickChannel: true,
      options: [
        { width: 40, channels: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13] },
        { width: 20, channels: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13] },
      ],
    },
    {
      band: "band5",
      width: 80,
      channel: 44,
      autoChannel: true,
      canAutoWidth: false,
      canPickChannel: true,
      options: [
        { width: 160, channels: [36, 40, 44, 48, 52, 56, 60, 64] },
        { width: 80, channels: [36, 40, 44, 48, 52, 56, 60, 64, 100, 104, 108, 112] },
        { width: 40, channels: [36, 40, 44, 48, 52, 56, 60, 64, 100, 104, 108, 112, 116, 120] },
        { width: 20, channels: [36, 40, 44, 48, 52, 56, 60, 64, 100, 104, 108, 112, 116, 120, 124, 128, 132, 136, 140] },
      ],
    },
  ]
  private security: Record<"host" | "guest", SecurityMode> = { host: "wpa2", guest: "wpa2" }
  private guestOpts: GuestOptions = { localAccess: false, seeEachOther: false, duration: -1, remaining: null }
  private static readonly MODES: SecurityMode[] = ["wpa3+wpa2", "wpa3", "wpa2", "wpa2+wpa", "none"]

  async wifiAdvanced(): Promise<WifiAdvancedSettings> {
    await this.login()
    if (!this.account) {
      return { status: "needs_account", schedule: null, led: null, fastRoaming: null, beamforming: null, channels: null, security: { host: null, guest: null }, guest: null }
    }
    return structuredClone({
      status: "ready" as const,
      account: this.account,
      schedule: this.schedule,
      led: this.led,
      fastRoaming: { enable: this.roaming },
      beamforming: { enable: this.beamforming },
      channels: { bands: this.channels },
      security: {
        host: { mode: this.security.host, modes: DemoDecoApi.MODES },
        guest: { mode: this.security.guest, modes: DemoDecoApi.MODES },
      },
      guest: this.guestOpts,
    })
  }

  async setFastRoaming(enable: boolean) {
    this.roaming = enable
  }

  async setBeamforming(enable: boolean) {
    this.beamforming = enable
  }

  async setChannel(u: ChannelUpdate): Promise<ChannelChange> {
    const b = this.channels.find((c) => c.band === u.band)
    const opt = u.width === null ? b?.options[0] : b?.options.find((o) => o.width === u.width)
    if (!b || !opt || (u.width === null && !b.canAutoWidth) || (u.channel != null && !opt.channels.includes(u.channel))) {
      throw new DecoError("channel_unsupported", "This Deco does not offer that channel or width", 400)
    }
    b.width = u.width
    b.autoChannel = u.channel == null
    b.channel = u.channel ?? (opt.channels.includes(b.channel ?? -1) ? b.channel : opt.channels[0])
    return { countdown: 60 }
  }

  async setSecurity(u: SecurityUpdate) {
    const was = this.security[u.network]
    const pick = (b: WifiBand) => (u.network === "host" ? b.host : b.guest)
    if (isOpenMode(was) && !isOpenMode(u.mode) && !u.password) {
      throw new DecoError("wifi_password_required", "Choose a password for this network", 400)
    }
    this.security[u.network] = u.mode
    for (const b of this.wifi) {
      const net = pick(b)
      if (!net) continue
      if (isOpenMode(u.mode)) net.password = ""
      else if (u.password) net.password = u.password
    }
  }

  async setGuest(u: GuestUpdate) {
    this.guestOpts = { ...this.guestOpts, ...u, remaining: u.duration !== undefined && u.duration > 0 ? u.duration : this.guestOpts.remaining }
    if (u.duration !== undefined && u.duration <= 0) this.guestOpts.remaining = null
  }

  async setWifiSchedule(u: WifiScheduleUpdate) {
    this.schedule = u.enable ? { enable: true, start: u.start!, end: u.end!, keep24: Boolean(u.keep24) } : { ...this.schedule, enable: false }
  }

  async setLed(u: LedUpdate) {
    this.led = u.mode === "night" ? { ...this.led, mode: "night", start: u.start!, end: u.end! } : { ...this.led, mode: u.mode }
  }

  // ---- Speed test and QoS ----

  /** A test lasts about 20 s: a short start, then download, then upload. */
  private speedStarted = 0
  private lastSpeed: SpeedTestResult | null = { at: Date.now() - 3 * 3600_000, down: 912.4, up: 98.7, ping: 6, jitter: 1.2 }
  private qosMode: QosMode = "fair"
  private bandwidth: QosBandwidth = { enable: false, up: 100, down: 1000, upMax: 10_000, downMax: 10_000 }
  /** MAC -> when the priority ends (ms), -1 = always */
  private priorities = new Map<string, number>([["A4-83-E7-13-3D-63", -1]])

  private withPriority(c: Client): Client {
    const until = this.priorities.get(c.mac)
    if (until === undefined) return c
    if (until !== -1 && until <= Date.now()) {
      this.priorities.delete(c.mac)
      return c
    }
    return { ...c, priority: until === -1 ? -1 : Math.round((until - Date.now()) / 1000) }
  }

  async speedTest(): Promise<Omit<SpeedTestState, "history">> {
    await this.login()
    if (!this.account) return { status: "needs_account", running: null, latest: null }
    const elapsed = Date.now() - this.speedStarted
    if (this.speedStarted && elapsed >= 20_000) {
      this.speedStarted = 0
      this.lastSpeed = {
        at: Date.now(),
        down: Math.round((850 + Math.random() * 90) * 10) / 10,
        up: Math.round((90 + Math.random() * 12) * 10) / 10,
        ping: Math.round(5 + Math.random() * 4),
        jitter: Math.round(Math.random() * 30) / 10,
      }
    }
    // Like the X55, it says "idle" for a moment before it starts measuring.
    const running = !this.speedStarted ? null : elapsed < 3_000 ? "start" : elapsed < 12_000 ? "down" : "up"
    return { status: "ready", account: this.account, running, latest: structuredClone(this.lastSpeed) }
  }

  async startSpeedTest() {
    if (!this.speedStarted) this.speedStarted = Date.now()
  }

  async qos(): Promise<QosSettings> {
    await this.login()
    if (!this.account) return { status: "needs_account", mode: null, bandwidth: null }
    return { status: "ready", account: this.account, mode: { mode: this.qosMode, modes: QOS_MODES_V2 }, bandwidth: { ...this.bandwidth } }
  }

  async setQosMode(mode: QosMode) {
    this.qosMode = mode
  }

  async setBandwidth(u: BandwidthUpdate) {
    this.bandwidth = u.enable ? { ...this.bandwidth, enable: true, up: u.up!, down: u.down! } : { ...this.bandwidth, enable: false }
  }

  async setPriority(mac: string, duration: number) {
    if (!this.clients.some((c) => c.mac === mac && c.online)) throw new DecoError("client_offline", "This client is not connected right now", 409)
    if (duration === 0) this.priorities.delete(mac)
    else this.priorities.set(mac, duration === -1 ? -1 : Date.now() + duration * 1000)
  }

  // ---- Parental controls ----

  private profiles: ParentalProfile[] = [
    {
      id: "1001",
      name: "Crianças",
      clients: [this.clients[6].mac, this.clients[3].mac],
      paused: false,
      todayOnline: 74,
      todayAllowed: 120,
      limits: { workday: 120, weekend: 180 },
      bedtime: { start: 21 * 60 + 30, end: 7 * 60 },
      websites: ["tiktok.com"],
    },
    {
      id: "1002",
      name: "Convidados",
      clients: [this.clients[10].mac],
      paused: true,
      todayOnline: 12,
      todayAllowed: null,
      limits: { workday: null, weekend: null },
      bedtime: null,
      websites: [],
    },
  ]
  private nextProfile = 1003

  async parental(): Promise<ParentalState> {
    await this.login()
    if (!this.account) return { status: "needs_account", profiles: [], maxProfiles: 16, maxClients: 32, maxWebsites: 32 }
    return { status: "ready", account: this.account, profiles: structuredClone(this.profiles), maxProfiles: 16, maxClients: 32, maxWebsites: 32 }
  }

  private checkClients(u: ParentalInput, id?: string) {
    const taken = new Set(this.profiles.filter((p) => p.id !== id).flatMap((p) => p.clients))
    if (u.clients.some((m) => taken.has(m))) throw new DecoError("client_in_profile", "One of these devices is already in another profile", 409)
  }

  private allowedToday(u: ParentalInput) {
    const day = new Date().getDay()
    return (day === 0 || day === 6 ? u.limits.weekend : u.limits.workday) ?? null
  }

  async addProfile(u: ParentalInput) {
    if (this.profiles.length >= 16) throw new DecoError("profiles_full", "This Deco has no room for another profile", 409)
    this.checkClients(u)
    this.profiles.push({ id: String(this.nextProfile++), paused: false, todayOnline: 0, ...u, todayAllowed: this.allowedToday(u) })
  }

  async modifyProfile(id: string, u: ParentalInput) {
    const p = this.profiles.find((x) => x.id === id)
    if (!p) throw new DecoError("not_found", "That profile no longer exists", 404)
    this.checkClients(u, id)
    Object.assign(p, u, { todayAllowed: this.allowedToday(u) })
  }

  async pauseProfile(id: string, paused: boolean) {
    const p = this.profiles.find((x) => x.id === id)
    if (!p) throw new DecoError("not_found", "That profile no longer exists", 404)
    p.paused = paused
  }

  async removeProfile(id: string) {
    this.profiles = this.profiles.filter((p) => p.id !== id)
  }

  // ---- Scheduled maintenance ----

  private rebootSchedule: RebootSchedule = { enable: true, repeat: "weekly", day: 0, time: 4 * 60 }
  private autoUpdate: AutoUpdateSettings = { enable: false, start: 180, end: 300 }

  async maintenance(): Promise<MaintenanceSettings> {
    await this.login()
    if (!this.account) return { status: "needs_account", reboot: null, autoUpdate: null }
    return { status: "ready", account: this.account, reboot: { ...this.rebootSchedule }, autoUpdate: { ...this.autoUpdate } }
  }

  async setRebootSchedule(u: RebootScheduleUpdate) {
    this.rebootSchedule = { ...u }
  }

  async setAutoUpdate(u: AutoUpdateUpdate) {
    this.autoUpdate = { enable: u.enable, start: u.start, end: autoUpdateEnd(u.start) }
  }

  // ---- Mesh management ----

  private wiredAutoAdd = true
  /** MAC -> mesh settings for clients that differ from the defaults (roaming on, any Deco) */
  private clientMeshes = new Map<string, { roaming: boolean; preferredNode: string | null }>()

  async setNodeRoom(mac: string, u: RoomUpdate) {
    const n = this.nodes.find((x) => x.mac === mac)
    if (!n) throw new DecoError("not_found", "That Deco is not in the network", 404)
    n.room = u.room
    n.name = u.room === "custom" ? u.custom! : (DEMO_ROOMS[u.room] ?? u.room.replace(/_/g, " "))
  }

  async removeNode(mac: string) {
    const n = this.nodes.find((x) => x.mac === mac)
    if (!n) throw new DecoError("not_found", "That Deco is not in the network", 404)
    if (n.role === "master") throw new DecoError("main_deco", "The main Deco cannot be removed from here", 409)
    this.nodes = this.nodes.filter((x) => x.mac !== mac)
    for (const c of this.clients) if (c.nodeMac === mac) c.nodeMac = this.nodes[0]?.mac
  }

  async mesh(): Promise<MeshSettings> {
    await this.login()
    if (!this.account) return { status: "needs_account", wiredAutoAdd: null }
    return { status: "ready", account: this.account, wiredAutoAdd: this.wiredAutoAdd }
  }

  async setWiredAutoAdd(enable: boolean) {
    this.wiredAutoAdd = enable
  }

  async clientMesh(mac: string): Promise<ClientMesh> {
    await this.login()
    if (!this.account) return { status: "needs_account", roaming: null }
    const c = this.clients.find((x) => x.mac === mac && x.online)
    if (!c) return { status: "not_found", account: this.account, roaming: null }
    const m = this.clientMeshes.get(mac) ?? { roaming: true, preferredNode: null }
    // Like the real router: wired clients have no mesh switch.
    return { status: "ready", account: this.account, roaming: c.wired ? null : m.roaming, ...(c.wired ? {} : { preferredNode: m.preferredNode }) }
  }

  // ---- VPN ----

  private vpnIds = 100
  private vpnServers: VpnServer[] = [
    {
      type: "wireguardvpn", name: "WireGuard VPN", enable: true, access: "internet", tunnelIp: "10.5.5.1/32", listenPort: 51820, allowDns: true, keepAlive: 25,
      publicKey: "kXv1Jx3s0v7mH0QvW1cFz8Qe0Tnq3pVb6m2yYdL4bGs=",
      accounts: [{ id: "1", username: "telemovel", clientAddress: "10.5.5.2/32" }, { id: "2", username: "portatil", clientAddress: "10.5.5.3/32" }],
      connections: [{ id: "7", account: "telemovel", ip: "10.5.5.2", remoteIp: "85.243.17.9" }],
      maxAccounts: 16, maxClients: 10,
    },
  ]
  private vpnClientServers: VpnClientServer[] = [
    { id: "s1", type: "wireguardvpn", name: "VPN do escritório", address: "vpn.example.com:51820", status: "disconnected" },
    { id: "s2", type: "openvpn", name: "OpenVPN", address: "", status: "disconnected", filename: "client.ovpn" },
  ]
  private vpnClient: VpnClientSettings = { enable: false, killSwitch: false, serverId: "s1", scope: "list", clients: ["A4-83-E7-11-2F-5D"] }

  async vpn(): Promise<VpnState> {
    await this.login()
    if (!this.account) return { status: "needs_account", server: null, client: null }
    const servers = structuredClone(this.vpnServers).sort((a, b) => VPN_TYPES.indexOf(a.type) - VPN_TYPES.indexOf(b.type))
    const settings = structuredClone(this.vpnClient)
    const clientServers = structuredClone(this.vpnClientServers).map((x) => ({ ...x, status: settings.enable && x.id === settings.serverId ? "connected" : "disconnected" }))
    return {
      status: "ready",
      account: this.account,
      server: { address: "85.244.31.118", servers, available: VPN_TYPES.filter((t) => !servers.some((x) => x.type === t)) },
      client: { settings, servers: clientServers, maxServers: 6 },
    }
  }

  private demoServer(type: VpnType) {
    const v = this.vpnServers.find((x) => x.type === type)
    if (!v) throw new DecoError("not_found", "That VPN server no longer exists", 404)
    return v
  }

  async saveVpnServer(u: VpnServerInput, isNew: boolean) {
    const cur = this.vpnServers.find((x) => x.type === u.type)
    if (isNew && cur) throw new DecoError("vpn_exists", "There is already a server for that protocol", 409)
    if (!isNew && !cur) throw new DecoError("not_found", "That VPN server no longer exists", 404)
    const { psk: _psk, ...fields } = u
    const next: VpnServer = {
      ...(cur ?? { enable: true, accounts: [], connections: [], maxAccounts: u.type === "openvpn" ? 0 : 16, maxClients: 10 }),
      ...fields,
      name: u.name.trim() || { openvpn: "OpenVPN", wireguardvpn: "WireGuard VPN", pptpvpn: "PPTP", l2tpvpn: "L2TP" }[u.type],
      ...(u.type === "wireguardvpn" && !cur ? { publicKey: "kXv1Jx3s0v7mH0QvW1cFz8Qe0Tnq3pVb6m2yYdL4bGs=" } : {}),
    }
    this.vpnServers = [...this.vpnServers.filter((x) => x.type !== u.type), next]
  }

  async setVpnServerEnabled(type: VpnType, enable: boolean) {
    const v = this.demoServer(type)
    v.enable = enable
    if (!enable) v.connections = []
  }

  async removeVpnServer(type: VpnType) {
    this.demoServer(type)
    this.vpnServers = this.vpnServers.filter((x) => x.type !== type)
  }

  async addVpnAccount(type: VpnType, u: VpnAccountInput) {
    const v = this.demoServer(type)
    if (v.accounts.length >= v.maxAccounts) throw new DecoError("vpn_accounts_full", "No room for more accounts", 409)
    if (v.accounts.some((a) => a.username === u.username)) throw new DecoError("vpn_username_taken", "That username is already in use", 409)
    const used = new Set(v.accounts.map((a) => a.clientAddress))
    let n = 2
    while (used.has(`10.5.5.${n}/32`)) n++
    v.accounts.push({ id: String(this.vpnIds++), username: u.username, ...(type === "wireguardvpn" ? { clientAddress: `10.5.5.${n}/32` } : {}) })
  }

  async modifyVpnAccount(type: VpnType, id: string, u: VpnAccountInput) {
    const a = this.demoServer(type).accounts.find((x) => x.id === id)
    if (!a) throw new DecoError("not_found", "That account no longer exists", 404)
    a.username = u.username
  }

  async removeVpnAccount(type: VpnType, id: string) {
    const v = this.demoServer(type)
    v.accounts = v.accounts.filter((x) => x.id !== id)
  }

  async disconnectVpn(type: VpnType, connId: string) {
    const v = this.demoServer(type)
    v.connections = v.connections.filter((x) => x.id !== connId)
  }

  async vpnConfig(type: VpnType, accountId?: string) {
    const v = this.demoServer(type)
    if (type === "openvpn") {
      await sleep(1500)
      return { filename: "OpenVPN-Config.ovpn", text: `# demo\nclient\ndev tun\nproto ${v.protocol ?? "udp"}\nremote 85.244.31.118 ${v.port ?? 1194}\n` }
    }
    const a = v.accounts.find((x) => x.id === accountId)
    if (type !== "wireguardvpn" || !a) throw new DecoError("bad_request", "Pick a WireGuard peer", 400)
    return {
      filename: `${a.username}.conf`,
      text: `[Interface]\nPrivateKey = (demo)\nAddress = ${a.clientAddress}\nDNS = 10.5.5.1\n\n[Peer]\nPublicKey = ${v.publicKey}\nAllowedIPs = 0.0.0.0/0\nEndpoint = 85.244.31.118:${v.listenPort}\nPersistentKeepalive = ${v.keepAlive}\n`,
    }
  }

  async saveVpnClientServer(u: VpnClientServerInput, id?: string) {
    const cur = id ? this.vpnClientServers.find((x) => x.id === id) : undefined
    if (id && !cur) throw new DecoError("not_found", "That VPN no longer exists", 404)
    if (!id && this.vpnClientServers.length >= 6) throw new DecoError("vpn_servers_full", "No room for more VPNs", 409)
    const wg = u.wgConf ? parseWgConf(u.wgConf) : null
    const next: VpnClientServer = {
      id: cur?.id ?? `s${this.vpnIds++}`,
      type: u.type,
      name: u.name.trim() || { openvpn: "OpenVPN", wireguardvpn: "WireGuard VPN", pptpvpn: "PPTP", l2tpvpn: "L2TP" }[u.type],
      address: wg ? `${wg.endpointHost}:${wg.endpointPort}` : (u.address ?? cur?.address ?? ""),
      status: "disconnected",
      ...(u.username ? { username: u.username } : {}),
      ...(u.encryption ? { encryption: u.encryption } : {}),
      ...(u.filename ? { filename: u.filename } : cur?.filename ? { filename: cur.filename } : {}),
    }
    this.vpnClientServers = cur ? this.vpnClientServers.map((x) => (x.id === id ? next : x)) : [...this.vpnClientServers, next]
  }

  async removeVpnClientServer(id: string) {
    if (this.vpnClient.enable && this.vpnClient.serverId === id) throw new DecoError("vpn_in_use", "Turn the VPN off before removing the server it uses", 409)
    this.vpnClientServers = this.vpnClientServers.filter((x) => x.id !== id)
    if (this.vpnClient.serverId === id) this.vpnClient.serverId = null
  }

  async setVpnClient(u: VpnClientUpdate) {
    const c = this.vpnClient
    if (u.serverId !== undefined) {
      if (!this.vpnClientServers.some((x) => x.id === u.serverId)) throw new DecoError("not_found", "That VPN no longer exists", 404)
      c.serverId = u.serverId
    }
    if (u.enable !== undefined) {
      if (u.enable && !c.serverId) throw new DecoError("bad_request", "Pick a VPN first", 400)
      c.enable = u.enable
    }
    if (u.killSwitch !== undefined) c.killSwitch = u.killSwitch
    if (u.scope !== undefined) c.scope = u.scope
    if (u.add?.length) c.clients = [...new Set([...c.clients, ...u.add])]
    if (u.remove?.length) c.clients = c.clients.filter((m) => !u.remove!.includes(m))
  }

  async setClientMesh(mac: string, u: ClientMeshUpdate) {
    const c = this.clients.find((x) => x.mac === mac && x.online)
    if (!c) throw new DecoError("client_offline", "This client is not connected right now", 409)
    if (u.preferredNode && !this.nodes.some((n) => n.mac === u.preferredNode)) throw new DecoError("not_found", "That Deco is not in the network", 404)
    const m = { ...(this.clientMeshes.get(mac) ?? { roaming: true, preferredNode: null }), ...u } as { roaming: boolean; preferredNode: string | null }
    this.clientMeshes.set(mac, m)
    if (m.preferredNode) c.nodeMac = m.preferredNode
  }

  async raw(path: string, payload: unknown) {
    return { demo: true, path, echo: payload }
  }

  async rawTmp(opcode: number, params: unknown) {
    return { demo: true, opcode, echo: params }
  }

  async logout() {}
}
