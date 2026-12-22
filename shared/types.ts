// Types shared between the Node server and the React dashboard.

export type BandKey = "band2_4" | "band5_1" | "band5_2" | "band6"

export interface DecoNode {
  mac: string
  ip: string
  model: string
  name: string
  role: "master" | "slave"
  online: boolean
  internetOnline: boolean
  hardwareVersion: string
  firmwareVersion: string
  /** e.g. { band2_4: "good", band5: "fair" } for satellites */
  signal: Record<string, string>
  /** how a satellite reaches the mesh, e.g. ["band5", "wired"] */
  backhaul: string[]
  parentMac?: string
  clientCount: number
  /** set when the router reports a newer firmware for this node */
  newVersion?: string
  /** bytes per second, summed over the clients attached to this node */
  downSpeed?: number
  upSpeed?: number
  /** the router's own name, set only when the dashboard shows a custom one */
  routerName?: string
  /** free-text note kept by the dashboard */
  note?: string
  /** the room the Deco app has it in (e.g. "living_room", "custom") */
  room?: string
}

export interface Client {
  mac: string
  name: string
  ip: string
  online: boolean
  /** band2_4 | band5 | band6 | wired */
  connectionType: string
  /** main | guest | iot */
  network: string
  clientType: string
  wired: boolean
  /** bytes per second */
  upSpeed: number
  downSpeed: number
  nodeMac?: string
  /** estimated bytes transferred since the dashboard server started watching */
  usageDown?: number
  usageUp?: number
  /** the router's own name, set only when the dashboard shows a custom one */
  routerName?: string
  /** free-text note kept by the dashboard */
  note?: string
  /** when an offline client the dashboard remembers was last online (ms since epoch) */
  lastSeen?: number
  /** QoS high priority: seconds left, -1 = always; absent when the client has no priority */
  priority?: number
}

export interface WanInfo {
  connected: boolean
  dialType: string
  ip: string
  mask: string
  gateway: string
  dns1: string
  dns2: string
  mac: string
  lanIp: string
  lanMask: string
  lanMac: string
}

export interface Performance {
  /** 0..1 */
  cpu: number
  /** 0..1 */
  mem: number
}

export interface WifiNetwork {
  enable: boolean
  ssid: string
  password: string
  hidden?: boolean
  channel?: number
  channelWidth?: string
  mode?: string
}

/** The Deco's separate network for smart-home devices (2.4 GHz, optionally 5 GHz). */
export interface IotNetwork {
  enable: boolean
  ssid: string
  password: string
  enable2g: boolean
  enable5g: boolean
}

export interface WifiBand {
  band: BandKey
  host: WifiNetwork
  guest?: WifiNetwork
  backhaulChannel?: number
}

export type NetEventType = "client_join" | "client_leave" | "node_up" | "node_down" | "wan_up" | "wan_down"

/** Derived by the dashboard server from consecutive polls (the Deco has no event API). */
export interface NetEvent {
  id: number
  t: number
  type: NetEventType
  name: string
  mac?: string
  detail?: string
}

export interface LatencyInfo {
  /** latest TCP connect time per target, in ms (null = unreachable) */
  targets: { host: string; ms: number | null }[]
  history: { t: number; ms: number | null }[]
}

export interface LogEntry {
  time: string
  level: string
  type: string
  content: string
}

export interface LogsResponse {
  entries: LogEntry[]
  total: number
}

export interface Overview {
  host: string
  demo: boolean
  fetchedAt: number
  /** when the server started tracking usage/events for this router */
  trackingSince?: number
  events?: NetEvent[]
  latency?: LatencyInfo | null
  nodes: DecoNode[]
  clients: Client[]
  wan: WanInfo | null
  performance: Performance | null
  wifi: WifiBand[]
  /**
   * Whether per-node client counts are populated yet. Attribution needs one
   * router call per Deco, so it is refreshed in the background: "pending" means
   * the counts are not known yet, not that the nodes have no clients.
   */
  attribution?: "ready" | "pending" | "off"
  /** null when the router has no IoT network */
  iot?: IotNetwork | null
}

export interface WifiUpdate {
  network: "host" | "guest" | "iot"
  /** omit to apply to every band (SSID/password are shared across bands on Deco); not used for "iot" */
  bands?: BandKey[]
  enable?: boolean
  ssid?: string
  password?: string
  hidden?: boolean
  /** IoT network only: also broadcast on 5 GHz */
  enable5g?: boolean
}

/** A client on the router's block list (it cannot join the network). */
export interface BlockedClient {
  mac: string
  name: string
  clientType: string
}

/** DHCP address reservation: the router always gives this MAC the same IP. */
export interface Reservation {
  mac: string
  ip: string
}

/** Dashboard-side edits to a client or Deco; null clears the value. */
export interface LabelUpdate {
  name?: string | null
  note?: string | null
}

export interface TimeSettings {
  /** e.g. "Europe" */
  continent: string
  /** e.g. "Lisbon" */
  region: string
  /** standard UTC offset in minutes */
  offset: number
  /** router clock, as the router formats it */
  time: string
  date: string
}

export interface FirmwareNode {
  mac: string
  name: string
  current: string
  newVersion?: string
  needUpgrade: boolean
}

export type FirmwarePhase = "idle" | "downloading" | "upgrading" | "done" | "error"

/** Online firmware update, driven by the dashboard server so it survives closing the tab. */
export interface FirmwareJob {
  phase: FirmwarePhase
  /** download progress, 0–100 */
  progress: number
  startedAt?: number
  /** when the Decos should be back after installing and rebooting (ms since epoch) */
  readyAt?: number
  error?: string
}

export interface SessionInfo {
  authenticated: boolean
  host?: string
  demo?: boolean
  defaultHost: string
  allowDemo: boolean
  /** the router address is fixed by the server (LOCK_HOST) */
  lockHost: boolean
  /** the raw API console is enabled (ALLOW_RAW) */
  rawConsole: boolean
  /** where custom names, notes and remembered clients are kept */
  storage?: "file" | "memory"
  /** version of the running dashboard */
  version?: string
  /** a newer release is out (UPDATE_CHECK) */
  update?: UpdateInfo
}

export interface UpdateInfo {
  version: string
  /** release page on GitHub */
  url: string
}

export type PortProtocol = "ALL" | "TCP" | "UDP"

/** A port forwarding (virtual server) rule: traffic from the Internet to a port goes to a device on the LAN. */
export interface PortForward {
  id: string
  name: string
  protocol: PortProtocol
  /** a port ("8080") or a range ("8000-8010") */
  externalPort: string
  internalIp: string
  /** a port or a range, like externalPort */
  internalPort: string
}

export type PortForwardInput = Omit<PortForward, "id">

export interface PortForwardState {
  /**
   * The router only manages port forwarding over its local app channel, which logs in with
   * the TP-Link account: "needs_account" until the dashboard knows that account's e-mail.
   */
  status: "ready" | "needs_account"
  /** the TP-Link account e-mail in use */
  account?: string
  rules: PortForward[]
  /** how many rules the router holds */
  max: number
}

// ---- Network settings (managed over the router's local app channel, like port forwarding) ----

/** Internet connection types the dashboard can set; others (L2TP, PPTP, DS-Lite…) are shown but not edited. */
export type WanDialType = "dynamic_ip" | "static_ip" | "pppoe"

export interface WanSettings {
  /** dynamic_ip | static_ip | pppoe | l2tp | pptp | … as the router names it */
  dialType: string
  /** dynamic IP and PPPoE: use the DNS servers the provider hands out */
  autoDns: boolean
  ip: string
  mask: string
  gateway: string
  dns1: string
  dns2: string
  /** null when the router does not let the MTU be changed */
  mtu: number | null
  pppoeUsername: string
  /** the router keeps a PPPoE password (never sent to the browser) */
  pppoePassword: boolean
}

export interface WanUpdate {
  dialType: WanDialType
  /** dynamic IP and PPPoE only */
  autoDns: boolean
  /** custom DNS (when autoDns is off) or the static DNS; dns2 may be empty */
  dns1: string
  dns2: string
  /** static IP only */
  ip?: string
  mask?: string
  gateway?: string
  mtu?: number
  pppoeUsername?: string
  /** omit to keep the password the router already has */
  pppoePassword?: string
}

/** Internet VLAN: some providers need the WAN traffic tagged with a VLAN ID. */
export interface VlanSettings {
  enable: boolean
  id: number | null
  priority: number
}

export interface VlanUpdate {
  enable: boolean
  /** 1–4094, required when enabling */
  id?: number
  /** 802.1p priority, 0–7 */
  priority?: number
}

export type Ipv6DialType = "dynamic_ipv6" | "pppoev6" | "6to4" | "bridge"
export type Ipv6AddrType = "auto" | "stateful" | "stateless" | "non_address"
export type Ipv6LanAssign = "slaac" | "dhcpv6" | "rdnss" | "nd_proxy"

export interface Ipv6Settings {
  enable: boolean
  /** dynamic_ipv6 | pppoev6 | 6to4 | bridge | 6rd | … */
  dialType: string
  addrType: string
  autoDns: boolean
  dns1: string
  dns2: string
  prefixDelegation: boolean
  /** PPPoE IPv6 shares the IPv4 PPPoE session */
  shareIpv4: boolean
  pppoeUsername: string
  pppoePassword: boolean
  /** how LAN devices get their IPv6 address */
  lanAssign: string
  /** read-only, as the router reports them */
  wanIp: string
  lanIp: string
  lanPrefix: string
}

export interface Ipv6Update {
  enable: boolean
  dialType?: Ipv6DialType
  addrType?: Ipv6AddrType
  autoDns?: boolean
  dns1?: string
  dns2?: string
  prefixDelegation?: boolean
  shareIpv4?: boolean
  pppoeUsername?: string
  pppoePassword?: string
  lanAssign?: Ipv6LanAssign
}

export interface LanSettings {
  /** the router's own address on the home network */
  ip: string
  mask: string
  /** the Internet-side address: the LAN cannot overlap it */
  wanIp: string
  /** DNS servers the router uses: the LAN cannot overlap them either (except the router itself) */
  dnsServers: string[]
}

export interface LanUpdate {
  ip: string
  mask: string
}

/** The address pool the router hands out, and the DNS servers it gives the devices. */
export interface DhcpSettings {
  start: string
  end: string
  /** "" = the router itself answers DNS (the default) */
  dns1: string
  dns2: string
  /** minutes; null when the router does not report it */
  leaseMinutes: number | null
  /** addresses handed out right now, when the router says */
  inUse: number | null
}

export interface DhcpUpdate {
  start: string
  end: string
  dns1: string
  dns2: string
}

export interface UpnpSettings {
  enable: boolean
}

/** DMZ: every unsolicited connection from the Internet goes to this device. */
export interface DmzSettings {
  enable: boolean
  ip: string
}

export type DdnsProvider = "tp_link" | "no_ip" | "dynamic"

export interface DdnsSettings {
  enable: boolean
  provider: DdnsProvider | ""
  domain: string
  username: string
  /** the router keeps a password for this provider (never sent to the browser) */
  password: boolean
  /** hours between forced updates; -1 = never; null when not set */
  interval: number | null
  /** No-IP: update with the WAN address rather than the public one */
  wanBinding: boolean
  status: "connecting" | "fail" | "success" | ""
  /** the Deco moved to another network since DDNS was set up: it has to be set up again */
  apChanged: boolean
}

export interface DdnsUpdate {
  enable: boolean
  provider?: DdnsProvider
  /** tp_link: the name before .tplinkdns.com (or the full name); others: the full host name */
  domain?: string
  username?: string
  /** omit to keep the password the router already has */
  password?: string
  interval?: number
  wanBinding?: boolean
}

/** "Router" or "AP" (access point) as the router names them; other values on LTE/DSL models. */
export type OperationMode = "Router" | "AP"

export interface ModeSettings {
  mode: string
  /** modes this Deco offers */
  available: string[]
}

export interface NetworkSettings {
  /** like port forwarding: "needs_account" until the dashboard knows the TP-Link account e-mail */
  status: "ready" | "needs_account"
  account?: string
  /** each part is null when the router did not answer it (not offered by this model or in the current mode) */
  wan: WanSettings | null
  vlan: VlanSettings | null
  ipv6: Ipv6Settings | null
  lan: LanSettings | null
  dhcp: DhcpSettings | null
  upnp: UpnpSettings | null
  dmz: DmzSettings | null
  ddns: DdnsSettings | null
  mode: ModeSettings | null
}

export interface ModeChange {
  /** how long the Decos take to restart in the new mode; 0 when they apply it without restarting */
  rebootSeconds: number
}

// ---- Advanced Wi-Fi (also over the local app channel) ----------------------------

/**
 * One daily window in which the Wi-Fi is switched off, for the whole mesh. Times are minutes since
 * midnight in the router's time zone; start >= end means the window ends the next day.
 */
export interface WifiScheduleSettings {
  enable: boolean
  start: number
  end: number
  /** keep 2.4 GHz on during the window (only the other bands go off) */
  keep24: boolean
}

export interface WifiScheduleUpdate {
  enable: boolean
  /** required when enabling */
  start?: number
  end?: number
  keep24?: boolean
}

/** on = always lit, off = always dark, night = dark between start and end every day */
export type LedMode = "on" | "off" | "night"

export interface LedSettings {
  mode: LedMode
  /** minutes since midnight, like the Wi-Fi schedule */
  start: number
  end: number
  /** the Decos have their own LED settings (newer firmware); saving here sets them all alike */
  individual: boolean
}

export interface LedUpdate {
  mode: LedMode
  /** required for "night" */
  start?: number
  end?: number
}

/** Bands as the router's channel settings name them (not the same keys as the Wi-Fi networks). */
export type RadioBand = "band2_4" | "band5" | "band5_2" | "band6" | "band6_2"

export interface ChannelBand {
  band: RadioBand
  /** MHz; null = automatic (2.4 GHz only) */
  width: number | null
  /** the channel in use (with autoChannel, the one the router picked); null when unknown */
  channel: number | null
  autoChannel: boolean
  /** this band offers an automatic width */
  canAutoWidth: boolean
  /** this firmware lets the channel be chosen (otherwise only the width) */
  canPickChannel: boolean
  /** widths the router offers, widest first, each with the channels it allows */
  options: { width: number; channels: number[] }[]
}

export interface ChannelSettings {
  bands: ChannelBand[]
}

export interface ChannelUpdate {
  band: RadioBand
  /** MHz, or null for automatic (2.4 GHz only) */
  width: number | null
  /** omit or null for automatic */
  channel?: number | null
}

export interface ChannelChange {
  /** seconds the Decos take to switch (Wi-Fi may be unstable meanwhile); 0 when applied at once */
  countdown: number
}

/** Security modes as the router names them. "owe" = Enhanced Open (encrypted, no password). */
export type SecurityMode = "wpa2" | "wpa2+wpa" | "wpa3" | "wpa3+wpa2" | "owe" | "none"

export interface WifiSecurity {
  mode: string
  /** modes this Deco offers for this network */
  modes: SecurityMode[]
}

export interface SecurityUpdate {
  network: "host" | "guest"
  mode: SecurityMode
  /** needed when moving from an open network to one with a password */
  password?: string
}

/** Guest network options; each is null when this Deco does not offer it. */
export interface GuestOptions {
  /** guests can reach the devices on the main network */
  localAccess: boolean | null
  /** guests can reach each other */
  seeEachOther: boolean | null
  /** seconds the guest network stays on; -1 = always, 0 = off after about 10 idle minutes */
  duration: number | null
  /** seconds left, when the router says */
  remaining: number | null
}

export interface GuestUpdate {
  localAccess?: boolean
  seeEachOther?: boolean
  duration?: number
}

export interface WifiAdvancedSettings {
  /** like the network settings: "needs_account" until the dashboard knows the TP-Link account e-mail */
  status: "ready" | "needs_account"
  account?: string
  /** each part is null when the router did not answer it (not offered by this model or firmware) */
  schedule: WifiScheduleSettings | null
  led: LedSettings | null
  /** 802.11r */
  fastRoaming: { enable: boolean } | null
  beamforming: { enable: boolean } | null
  channels: ChannelSettings | null
  security: { host: WifiSecurity | null; guest: WifiSecurity | null }
  guest: GuestOptions | null
}

// ---- Speed test and QoS (over the router's local app channel) ----

export interface SpeedTestResult {
  /** when the router finished the test (ms since epoch) */
  at: number
  /** Mbps */
  down: number
  up: number
  /** ms, when the router measured them */
  ping: number | null
  jitter: number | null
}

export interface SpeedTestState {
  /** like the network settings: "needs_account" until the dashboard knows the TP-Link account e-mail */
  status: "ready" | "needs_account"
  account?: string
  /** what the router is doing right now ("start": asked to test, not measuring yet); null when idle */
  running: "start" | "down" | "up" | null
  /** the router's last result (null when it never ran a test) */
  latest: SpeedTestResult | null
  /** results the dashboard has seen, oldest first */
  history: SpeedTestResult[]
}

/** QoS modes as the Deco app names them; which ones a Deco offers depends on its firmware. */
export type QosMode = "fair" | "game" | "media" | "surf" | "chat" | "streaming_media" | "online_conference" | "social" | "custom"

export interface QosBandwidth {
  enable: boolean
  /** Mbps the Internet plan gives */
  up: number
  down: number
  /** highest values the router accepts, Mbps */
  upMax: number
  downMax: number
}

export interface QosSettings {
  status: "ready" | "needs_account"
  account?: string
  /** null when the router did not answer (not offered by this model or in AP mode) */
  mode: { mode: QosMode | string; modes: QosMode[] } | null
  bandwidth: QosBandwidth | null
}

export interface BandwidthUpdate {
  enable: boolean
  up?: number
  down?: number
}

export interface PriorityUpdate {
  /** seconds of high priority, -1 = always, 0 = off */
  duration: number
}

// ---- Parental controls (HomeShield profiles over the local app channel) ----

export interface ParentalLimits {
  /** minutes a day, Monday to Friday; null = no limit */
  workday: number | null
  /** minutes a day, Saturday and Sunday; null = no limit */
  weekend: number | null
}

/** No internet from start to end (minutes since midnight, end may be the next morning), every day. */
export interface ParentalBedtime {
  start: number
  end: number
}

export interface ParentalProfile {
  id: string
  name: string
  /** the profile's devices (MACs, AA-BB-CC-DD-EE-FF) */
  clients: string[]
  /** internet paused for every device in the profile */
  paused: boolean
  /** minutes online today */
  todayOnline: number
  /** minutes allowed today; null = no limit */
  todayAllowed: number | null
  limits: ParentalLimits
  bedtime: ParentalBedtime | null
  /** websites blocked for this profile */
  websites: string[]
}

export interface ParentalState {
  status: "ready" | "needs_account"
  account?: string
  profiles: ParentalProfile[]
  maxProfiles: number
  /** devices across all profiles */
  maxClients: number
  maxWebsites: number
}

export interface ParentalInput {
  name: string
  clients: string[]
  limits: ParentalLimits
  bedtime: ParentalBedtime | null
  websites: string[]
}

// ---- Scheduled maintenance (reboot schedule and automatic firmware updates, on the Deco itself) ----

/** "monthly" is only ever read: newer app versions can set it, the dashboard offers daily and weekly. */
export type RebootRepeat = "daily" | "weekly" | "monthly"

/** The Deco reboots the whole network on its own, at the router's local time. */
export interface RebootSchedule {
  enable: boolean
  repeat: RebootRepeat
  /** 0 = Monday … 6 = Sunday (weekly); the day of the month (monthly) */
  day: number
  /** minutes since midnight */
  time: number
}

export interface RebootScheduleUpdate {
  enable: boolean
  repeat: "daily" | "weekly"
  day: number
  time: number
}

/** The Decos install new firmware on their own inside this window (router's local time, minutes since midnight). */
export interface AutoUpdateSettings {
  enable: boolean
  start: number
  end: number
}

export interface AutoUpdateUpdate {
  enable: boolean
  /** the window starts on the hour and lasts two hours, like in the Deco app */
  start: number
}

export interface MaintenanceSettings {
  status: "ready" | "needs_account"
  account?: string
  /** null when the router did not answer (not offered by this model) */
  reboot: RebootSchedule | null
  autoUpdate: AutoUpdateSettings | null
}

// ---- VPN (server on the Deco, and the Deco as a client of another VPN) ----

/** The Deco app's protocol names, as the router uses them. */
export type VpnType = "openvpn" | "wireguardvpn" | "pptpvpn" | "l2tpvpn"

/** A login on the Deco's VPN server (PPTP / L2TP), or a WireGuard peer. */
export interface VpnAccount {
  id: string
  /** PPTP / L2TP login; a WireGuard peer's name */
  username: string
  /** WireGuard: the peer's tunnel address, e.g. 10.5.5.2/32 */
  clientAddress?: string
}

/** Someone connected to the Deco's VPN server right now. */
export interface VpnConnection {
  id: string
  account: string
  ip: string
  remoteIp: string
}

export interface VpnServer {
  type: VpnType
  name: string
  enable: boolean
  /** OpenVPN / WireGuard: what a connected client may reach */
  access?: "home" | "internet"
  /** OpenVPN */
  protocol?: "udp" | "tcp"
  port?: number
  /** OpenVPN: the clients' network, a.b.c.d/nn */
  subnet?: string
  /** PPTP / L2TP: the clients' address pool, as the router gives it */
  clientIp?: string
  /** PPTP */
  netbios?: boolean
  unencrypted?: boolean
  /** L2TP: IPsec encryption on, and whether a pre-shared key is set */
  ipsec?: boolean
  /** WireGuard */
  tunnelIp?: string
  listenPort?: number
  allowDns?: boolean
  keepAlive?: number
  publicKey?: string
  accounts: VpnAccount[]
  connections: VpnConnection[]
  maxAccounts: number
  maxClients: number
}

export interface VpnServerInput {
  type: VpnType
  name: string
  access?: "home" | "internet"
  protocol?: "udp" | "tcp"
  port?: number
  subnet?: string
  clientIp?: string
  netbios?: boolean
  unencrypted?: boolean
  ipsec?: boolean
  /** L2TP pre-shared key; leave out to keep the current one */
  psk?: string
  tunnelIp?: string
  listenPort?: number
  allowDns?: boolean
  keepAlive?: number
}

export interface VpnAccountInput {
  username: string
  /** PPTP / L2TP; leave out when editing to keep the current one */
  password?: string
}

/** One VPN the Deco can connect out to (it routes some or all devices through it). */
export interface VpnClientServer {
  id: string
  type: VpnType
  name: string
  /** server address (PPTP / L2TP / OpenVPN without a file) or WireGuard endpoint */
  address: string
  /** disconnected | connecting | connected | disconnecting */
  status: string
  /** PPTP / L2TP / OpenVPN login */
  username?: string
  /** PPTP: auto | max | none */
  encryption?: string
  /** OpenVPN: the name of the uploaded .ovpn file */
  filename?: string
}

export interface VpnClientServerInput {
  type: VpnType
  name: string
  /** PPTP / L2TP */
  address?: string
  username?: string
  /** leave out when editing to keep the current one */
  password?: string
  encryption?: "auto" | "max" | "none"
  psk?: string
  /** OpenVPN: the .ovpn file's text and name */
  ovpn?: string
  filename?: string
  /** WireGuard: a wg-quick .conf file's text */
  wgConf?: string
}

export interface VpnClientSettings {
  enable: boolean
  killSwitch: boolean
  /** the server in use */
  serverId: string | null
  /** all devices, or only the ones in `clients` */
  scope: "all" | "list"
  clients: string[]
}

export interface VpnClientUpdate {
  enable?: boolean
  killSwitch?: boolean
  serverId?: string
  scope?: "all" | "list"
  add?: string[]
  remove?: string[]
}

export interface VpnState {
  status: "ready" | "needs_account"
  account?: string
  /** null when the Deco has no VPN server */
  server: {
    /** the address clients connect to */
    address: string
    servers: VpnServer[]
    /** protocols that can still be added */
    available: VpnType[]
  } | null
  /** null when the Deco cannot be a VPN client */
  client: {
    settings: VpnClientSettings
    servers: VpnClientServer[]
    maxServers: number
  } | null
}

// ---- Mesh management ----

/** Room names the Deco app offers, as the router stores them ("custom" = a name of your own). */
export type DecoRoom =
  | "living_room" | "bedroom" | "master_bedroom" | "office" | "kitchen" | "hallway" | "study"
  | "study_room" | "basement" | "garage" | "family_room" | "garden" | "front_door" | "back_yard" | "custom"

export interface RoomUpdate {
  room: DecoRoom
  /** the name, when room is "custom" (1–64 characters) */
  custom?: string
}

export interface MeshSettings {
  status: "ready" | "needs_account"
  account?: string
  /** new Decos plugged in by cable join on their own; null when this Deco has no such option */
  wiredAutoAdd: boolean | null
}

/** How one client uses the mesh. */
export interface ClientMesh {
  status: "ready" | "needs_account" | "not_found"
  account?: string
  /** moves between Decos on its own; null when this Deco or client has no such switch */
  roaming: boolean | null
  /** the Deco it is pinned to (MAC); null = any Deco; undefined = not offered */
  preferredNode?: string | null
}

export interface ClientMeshUpdate {
  roaming?: boolean
  /** a Deco's MAC, or null for any Deco */
  preferredNode?: string | null
}

// ---- Notifications and weekly report ----

export type NotifyChannel = "ntfy" | "telegram" | "webhook"

/** What the dashboard shows: secrets are never sent back, only whether one is saved. */
export interface NotifySettings {
  ntfy: { url: string; hasToken: boolean } | null
  telegram: { chatId: string; hasToken: boolean } | null
  webhook: { url: string } | null
  events: { newDevice: boolean; nodeDown: boolean; wanDown: boolean }
  /** day: 0 = Monday … 6 = Sunday; hour: 0–23 in the server's time zone */
  report: { enable: boolean; day: number; hour: number }
  lang: "pt" | "en"
  /** the server keeps watching with nobody signed in (DECO_PASSWORD is set) */
  unattended: boolean
  /** the server's time zone, as the report hour is read in it */
  timeZone: string
  lastReport: number | null
}

/** Absent = unchanged; a channel set to null is removed; token absent/undefined = keep the saved one. */
export interface NotifyUpdate {
  ntfy?: { url: string; token?: string | null } | null
  telegram?: { chatId: string; token?: string } | null
  webhook?: { url: string } | null
  events?: Partial<NotifySettings["events"]>
  report?: Partial<NotifySettings["report"]>
  lang?: "pt" | "en"
}

export interface NotifyResult {
  channel: NotifyChannel
  ok: boolean
  error?: string
}
