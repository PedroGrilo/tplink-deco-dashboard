#!/usr/bin/env node
/**
 * MCP (Model Context Protocol) server for a TP-Link Deco mesh, over stdio.
 *
 * It is a thin client of the local agent API rather than a second router
 * connection: the Deco allows only ONE local admin session, so opening our own
 * would kick the dashboard out. Start deco-webapp first, then point an MCP
 * client at this process.
 *
 *   DECO_AGENT_URL   base URL of the agent API   (default http://127.0.0.1:$PORT)
 *   DECO_API_TOKEN   bearer token                (required)
 *   DECO_AGENT_WRITES=true exposes the action tools as well
 *
 * JSON-RPC 2.0, newline-delimited, as the stdio transport specifies.
 */
import { createInterface } from "node:readline"

const PROTOCOL_VERSION = "2024-11-05"
const BASE = (process.env.DECO_AGENT_URL ?? `http://127.0.0.1:${process.env.PORT ?? 8080}`).replace(/\/+$/, "")
const TOKEN = process.env.DECO_API_TOKEN ?? ""
const WRITES = process.env.DECO_AGENT_WRITES === "true"

interface Tool {
  name: string
  description: string
  /** path under /api/v1, or an action name when write */
  path: string
  write?: boolean
  inputSchema: Record<string, unknown>
}

const noArgs = { type: "object", properties: {}, additionalProperties: false }

const READS: Tool[] = [
  ["deco_overview", "Whole mesh in one snapshot: nodes, clients, WAN, Wi-Fi, performance. Slow (tens of seconds).", "overview"],
  ["deco_nodes", "List the Decos in the mesh (model, firmware, IP, role, client count).", "nodes"],
  ["deco_clients", "List the clients the mesh knows: name, IP, MAC, band, online.", "clients"],
  ["deco_network", "WAN/LAN/DHCP/IPv6/UPnP/DMZ/DDNS and the router/AP operation mode.", "network"],
  ["deco_wifi", "Wi-Fi schedule, LEDs, fast roaming, beamforming, channels, security modes.", "wifi"],
  ["deco_qos", "QoS mode and plan bandwidth.", "qos"],
  ["deco_parental", "HomeShield parental-control profiles.", "parental"],
  ["deco_port_forwards", "Port-forwarding rules.", "port-forwards"],
  ["deco_reservations", "DHCP address reservations.", "reservations"],
  ["deco_blocked", "Clients currently blocked.", "blocked"],
  ["deco_logs", "The router's own system log. Slow.", "logs"],
  ["deco_firmware", "Firmware per Deco; asks the router to check. Slow.", "firmware"],
  ["deco_maintenance", "Reboot schedule and automatic firmware updates.", "maintenance"],
  ["deco_vpn", "The Deco's VPN server and VPN client state.", "vpn"],
  ["deco_mesh", "Mesh settings such as wired auto-add.", "mesh"],
  ["deco_time", "Router time and timezone.", "time"],
].map(([name, description, path]) => ({ name, description, path, inputSchema: noArgs }))

const mac = { type: "string", description: "Client MAC, e.g. 9C-53-22-E0-A9-C2" }
const WRITE_TOOLS: Tool[] = [
  { name: "deco_block", description: "Block a client by MAC.", path: "block", write: true,
    inputSchema: { type: "object", required: ["mac"], properties: { mac, name: { type: "string" }, clientType: { type: "string" } }, additionalProperties: false } },
  { name: "deco_unblock", description: "Unblock a client by MAC.", path: "unblock", write: true,
    inputSchema: { type: "object", required: ["mac"], properties: { mac }, additionalProperties: false } },
  { name: "deco_rename_client", description: "Rename a client on the router itself (must be online).", path: "rename-client", write: true,
    inputSchema: { type: "object", required: ["mac", "name"], properties: { mac, name: { type: "string" } }, additionalProperties: false } },
  { name: "deco_reboot", description: "Reboot the whole mesh, or only the given node MACs.", path: "reboot", write: true,
    inputSchema: { type: "object", properties: { macs: { type: "array", items: { type: "string" } } }, additionalProperties: false } },
  { name: "deco_pause_profile", description: "Pause or resume a parental-control profile.", path: "pause-profile", write: true,
    inputSchema: { type: "object", required: ["id"], properties: { id: { type: "string" }, paused: { type: "boolean" } }, additionalProperties: false } },
]

const TOOLS: Tool[] = WRITES ? [...READS, ...WRITE_TOOLS] : READS
const byName = new Map(TOOLS.map((t) => [t.name, t]))

async function callTool(tool: Tool, args: Record<string, unknown>) {
  const url = tool.write ? `${BASE}/api/v1/actions/${tool.path}` : `${BASE}/api/v1/${tool.path}`
  const init: RequestInit = { method: tool.write ? "POST" : "GET", headers: { Authorization: `Bearer ${TOKEN}` } }
  if (tool.write) {
    init.headers = { ...(init.headers as Record<string, string>), "Content-Type": "application/json" }
    init.body = JSON.stringify(args ?? {})
  }
  try {
    const res = await fetch(url, init)
    const text = await res.text()
    if (!res.ok) return { isError: true, text: `HTTP ${res.status}: ${text.slice(0, 600)}` }
    let parsed: unknown = text
    try {
      parsed = JSON.parse(text)
    } catch {
      /* not json */
    }
    const data = (parsed as { data?: unknown })?.data ?? parsed
    return { text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }
  } catch (err) {
    return { isError: true, text: `Could not reach the agent API at ${url}: ${(err as Error).message}` }
  }
}

const send = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + "\n")

async function handle(req: { id?: unknown; method?: string; params?: Record<string, unknown> }) {
  const { id, method, params } = req
  switch (method) {
    case "initialize":
      return send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "deco-mesh", version: "1.0.0" },
        },
      })
    case "notifications/initialized":
      return
    case "tools/list":
      return send({
        jsonrpc: "2.0",
        id,
        result: {
          tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
        },
      })
    case "tools/call": {
      const name = String(params?.name ?? "")
      const tool = byName.get(name)
      if (!tool) {
        return send({ jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool: ${name}` } })
      }
      const out = await callTool(tool, (params?.arguments ?? {}) as Record<string, unknown>)
      return send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: out.text }], isError: out.isError ?? false },
      })
    }
    case "ping":
      return send({ jsonrpc: "2.0", id, result: {} })
    default:
      if (id !== undefined) {
        return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } })
      }
  }
}

if (!TOKEN) {
  process.stderr.write("deco-mesh: DECO_API_TOKEN is not set; the agent API will refuse every call.\n")
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const t = line.trim()
  if (!t) return
  let req: { id?: unknown; method?: string; params?: Record<string, unknown> }
  try {
    req = JSON.parse(t)
  } catch {
    return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })
  }
  void handle(req)
})

process.stderr.write(`deco-mesh MCP server ready (agent API: ${BASE}, tools: ${TOOLS.length}, writes: ${WRITES})\n`)
