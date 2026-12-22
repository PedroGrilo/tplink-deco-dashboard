/**
 * Mesh management over the router's local app channel (TMP). Shapes follow the Deco app's beans
 * (decompiled app 3.10.795):
 * - NICKNAME_SET {device_id, nickname, custom_nickname?}: nickname is the lowercase room key
 *   ("living_room", …) or "custom" with custom_nickname in base64. device_id comes from
 *   DEVICE_LIST_GET, never the MAC. (The old "invalid args" came from sending it without the
 *   {config_version, params} wrapper.)
 * - DEVICE_LIST_REMOVE {device_list: [{device_id}], is_last_device_in_network: false} takes a
 *   satellite out of the network (it goes back to factory settings).
 * - WIRED_QUICK_MESH_CONFIG_GET/SET {enable}: new Decos plugged in by cable join on their own.
 * - CLIENT_LIST_SET {client_list: [ClientBean]}: client_mesh (moves between Decos) as a fresh
 *   partial bean, link_priority {device_auto, device_id, band_auto, band} as the full bean read
 *   back with only link_priority changed.
 * Not yet exercised on real hardware.
 */
import type { ClientMeshUpdate, RoomUpdate } from "../../shared/types.ts"
import { b64, toB64 } from "./b64.ts"
import { asArray } from "./common.ts"

type Raw = Record<string, any>

export const normMac = (m: unknown) => String(m ?? "").toUpperCase().replace(/:/g, "-")

/** The device_id DEVICE_LIST_GET gives the Deco with this MAC. */
export function deviceIdOf(list: Raw | null, mac: string): string | null {
  const d = asArray<Raw>(list?.device_list).find((x) => normMac(x.mac) === normMac(mac))
  return d && typeof d.device_id === "string" && d.device_id ? d.device_id : null
}

export const roleOf = (list: Raw | null, mac: string): string | undefined =>
  asArray<Raw>(list?.device_list).find((x) => normMac(x.mac) === normMac(mac))?.role

/** NICKNAME_SET: a fresh bean, like the app's room picker. */
export function roomParams(deviceId: string, u: RoomUpdate): Raw {
  return u.room === "custom" ? { device_id: deviceId, nickname: "custom", custom_nickname: toB64(u.custom!) } : { device_id: deviceId, nickname: u.room }
}

/** DEVICE_LIST_REMOVE for one satellite. */
export const removeParams = (deviceId: string): Raw => ({ device_list: [{ device_id: deviceId }], is_last_device_in_network: false })

export function mapWiredAutoAdd(r: Raw | null): boolean | null {
  return r && typeof r.enable === "boolean" ? r.enable : null
}

// ---- per-client mesh settings (CLIENT_LIST_GET / CLIENT_LIST_SET) ----

export function findClient(list: Raw | null, mac: string): Raw | null {
  return asArray<Raw>(list?.client_list).find((c) => normMac(c.mac) === normMac(mac)) ?? null
}

/** The Deco a client is pinned to, as a MAC; null = any Deco; undefined = not offered for it. */
export function preferredNodeOf(client: Raw, devices: Raw | null): string | null | undefined {
  const lp = client.link_priority
  if (!lp || typeof lp !== "object") return undefined
  if (lp.device_auto !== false || !lp.device_id) return null
  const d = asArray<Raw>(devices?.device_list).find((x) => x.device_id === lp.device_id)
  return d ? normMac(d.mac) : null
}

/** The fields of the app's ClientBean: anything else the router sends is not sent back. */
const CLIENT_BEAN = [
  "access_time", "brand", "client_mesh", "client_type", "custom_client_type", "default_name", "enable_isolation", "enable_priority",
  "extra_realtime_status", "first_connected", "has_set_client_type", "interface", "ip", "last_online_time", "link_priority",
  "linked_device_info", "mac", "model", "name", "online", "online_time", "owner_id", "remain_time", "space_id", "speed_limit",
  "system_version", "time_period", "user_set_name_type",
]

/** CLIENT_LIST_SET for the "Mesh Technology" switch: a fresh bean with the client's identity fields. */
export function roamingParams(client: Raw, roaming: boolean): Raw {
  return {
    client_list: [
      {
        client_mesh: roaming,
        enable_priority: client.enable_priority === true,
        mac: client.mac,
        client_type: client.client_type,
        owner_id: client.owner_id,
        space_id: client.space_id ?? "",
        // the router gives the name in base64 already; send it back as it came
        name: typeof client.name === "string" ? client.name : toB64(b64(client.name)),
        remain_time: typeof client.remain_time === "number" ? client.remain_time : 0,
        user_set_name_type: false,
      },
    ],
  }
}

/** CLIENT_LIST_SET for the preferred Deco: the client as read, with only the Deco part of link_priority changed. */
export function preferredParams(client: Raw, deviceId: string | null): Raw {
  const bean: Raw = {}
  for (const k of CLIENT_BEAN) if (client[k] !== undefined && client[k] !== null) bean[k] = client[k]
  const lp: Raw = { ...(client.link_priority ?? {}) }
  if (deviceId) {
    lp.device_auto = false
    lp.device_id = deviceId
  } else {
    lp.device_auto = true
    delete lp.device_id
  }
  lp.band_auto ??= true
  bean.link_priority = lp
  bean.space_id ??= ""
  bean.enable_priority = client.enable_priority === true
  bean.remain_time = typeof client.remain_time === "number" ? client.remain_time : 0
  bean.user_set_name_type = client.user_set_name_type === true
  return { client_list: [bean] }
}

export type { ClientMeshUpdate }
