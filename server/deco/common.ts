import type {
  BlockedClient,
  DdnsUpdate,
  DhcpUpdate,
  FirmwareJob,
  FirmwareNode,
  Ipv6Update,
  LanUpdate,
  LogsResponse,
  ModeChange,
  NetworkSettings,
  Overview,
  PortForwardInput,
  PortForwardState,
  Reservation,
  TimeSettings,
  VlanUpdate,
  WanUpdate,
  ChannelChange,
  ChannelUpdate,
  GuestUpdate,
  LedUpdate,
  SecurityUpdate,
  WifiAdvancedSettings,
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

// Shared by the real router, the demo router and the static (browser-only) demo build: no Node imports here.

/** `key` is a stable id the dashboard translates; `message` is the English fallback. */
export class DecoError extends Error {
  constructor(
    public key: string,
    message: string,
    public status = 502,
    public code?: number,
    public params: Record<string, string | number> = {},
  ) {
    super(message)
  }
}

export interface DecoApi {
  readonly host: string
  readonly demo: boolean
  login(): Promise<void>
  overview(): Promise<Overview>
  updateWifi(update: WifiUpdate): Promise<void>
  reboot(macs?: string[]): Promise<void>
  logs(): Promise<LogsResponse>
  time(): Promise<TimeSettings>
  setTime(continent: string, region: string): Promise<void>
  /** asks the router to look for new firmware for every Deco */
  firmwareCheck(): Promise<FirmwareNode[]>
  /** starts downloading and installing the available firmware; follow it with firmwareJob() */
  firmwareStart(): Promise<void>
  firmwareJob(): FirmwareJob
  /** writes the name on the router itself (the Deco app shows it too); the client must be online */
  renameClient(mac: string, name: string): Promise<void>
  blocked(): Promise<BlockedClient[]>
  block(client: BlockedClient): Promise<void>
  unblock(mac: string): Promise<void>
  reservations(): Promise<Reservation[]>
  addReservation(r: Reservation): Promise<void>
  /** gives an existing reservation a new IP */
  modifyReservation(mac: string, ip: string): Promise<void>
  removeReservation(mac: string): Promise<void>
  /** the TP-Link account e-mail the router's local app channel logs in with (needed for port forwarding) */
  setAccount(email: string | undefined): void
  portForwards(): Promise<PortForwardState>
  addPortForward(rule: PortForwardInput): Promise<void>
  modifyPortForward(id: string, rule: PortForwardInput): Promise<void>
  removePortForward(id: string): Promise<void>
  /** WAN, LAN, DHCP, IPv6, UPnP, DMZ, DDNS and operation mode, read over the local app channel */
  network(): Promise<NetworkSettings>
  setWan(u: WanUpdate): Promise<void>
  setVlan(u: VlanUpdate): Promise<void>
  setIpv6(u: Ipv6Update): Promise<void>
  /** moves the router to another address: the dashboard has to sign in again there */
  setLan(u: LanUpdate): Promise<void>
  setDhcp(u: DhcpUpdate): Promise<void>
  setUpnp(enable: boolean): Promise<void>
  setDmz(u: { enable: boolean; ip?: string }): Promise<void>
  setDdns(u: DdnsUpdate): Promise<void>
  /** switches between router and access point mode; the Decos usually restart */
  setMode(mode: string): Promise<ModeChange>
  /** Wi-Fi schedule and LEDs, read over the local app channel */
  wifiAdvanced(): Promise<WifiAdvancedSettings>
  setWifiSchedule(u: WifiScheduleUpdate): Promise<void>
  setLed(u: LedUpdate): Promise<void>
  setFastRoaming(enable: boolean): Promise<void>
  setBeamforming(enable: boolean): Promise<void>
  setChannel(u: ChannelUpdate): Promise<ChannelChange>
  setSecurity(u: SecurityUpdate): Promise<void>
  setGuest(u: GuestUpdate): Promise<void>
  /** the router's speed test: what it is doing and its last result (the dashboard keeps the history) */
  speedTest(): Promise<Omit<SpeedTestState, "history">>
  startSpeedTest(): Promise<void>
  /** QoS mode and the Internet plan's bandwidth */
  qos(): Promise<QosSettings>
  setQosMode(mode: QosMode): Promise<void>
  setBandwidth(u: BandwidthUpdate): Promise<void>
  /** high priority for one client: seconds, -1 = always, 0 = off */
  setPriority(mac: string, duration: number): Promise<void>
  /** parental-control profiles (HomeShield) */
  parental(): Promise<ParentalState>
  addProfile(u: ParentalInput): Promise<void>
  modifyProfile(id: string, u: ParentalInput): Promise<void>
  pauseProfile(id: string, paused: boolean): Promise<void>
  removeProfile(id: string): Promise<void>
  /** reboot schedule and automatic firmware updates, both kept and run by the Deco itself */
  maintenance(): Promise<MaintenanceSettings>
  setRebootSchedule(u: RebootScheduleUpdate): Promise<void>
  setAutoUpdate(u: AutoUpdateUpdate): Promise<void>
  /** the room a Deco is in, as the Deco app names it */
  setNodeRoom(mac: string, u: RoomUpdate): Promise<void>
  /** takes a satellite out of the network (it goes back to factory settings) */
  removeNode(mac: string): Promise<void>
  mesh(): Promise<MeshSettings>
  setWiredAutoAdd(enable: boolean): Promise<void>
  clientMesh(mac: string): Promise<ClientMesh>
  setClientMesh(mac: string, u: ClientMeshUpdate): Promise<void>
  /** the Deco's VPN server and its VPN client */
  vpn(): Promise<VpnState>
  saveVpnServer(u: VpnServerInput, isNew: boolean): Promise<void>
  setVpnServerEnabled(type: VpnType, enable: boolean): Promise<void>
  removeVpnServer(type: VpnType): Promise<void>
  addVpnAccount(type: VpnType, u: VpnAccountInput): Promise<void>
  modifyVpnAccount(type: VpnType, id: string, u: VpnAccountInput): Promise<void>
  removeVpnAccount(type: VpnType, id: string): Promise<void>
  disconnectVpn(type: VpnType, connId: string): Promise<void>
  /** OpenVPN: the .ovpn file for clients; WireGuard: one peer's .conf */
  vpnConfig(type: VpnType, accountId?: string): Promise<{ filename: string; text: string }>
  saveVpnClientServer(u: VpnClientServerInput, id?: string): Promise<void>
  removeVpnClientServer(id: string): Promise<void>
  setVpnClient(u: VpnClientUpdate): Promise<void>
  raw(path: string, payload: unknown): Promise<unknown>
  rawTmp(opcode: number, params: unknown): Promise<unknown>
  logout(): Promise<void>
}

/**
 * Router-supplied lists arrive as `[]` on most firmwares, but as `{}` on some
 * (observed on X50 1.2 fw 1.4.5, also reported on X55). Nullish coalescing
 * does not catch an empty object, so iterating it throws "object is not
 * iterable" and takes the whole snapshot down. Every list field goes through
 * here so a single odd firmware cannot break the overview.
 */
export function asArray<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[]
  if (value && typeof value === "object") return Object.values(value as Record<string, T>)
  return []
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
