import { Agent, fetch, type Headers } from "undici"
import { DecoError, sleep } from "./common.ts"
import { aesDecrypt, aesEncrypt, md5Hex, parseRsaKey, randomDigits, rsaEncrypt, type RsaKey } from "./crypto.ts"

// Deco routers serve the local API over HTTPS with a self-signed certificate.
/**
 * How long to wait for a reply. Some Decos are slow: an X50 (fw 1.4.5) can take
 * 12-15 s to answer a single read, and per-node client queries are slower still,
 * so the 15 s ceiling is configurable.
 */
const TIMEOUT_MS = Math.max(5_000, Number(process.env.DECO_TIMEOUT_MS ?? 15_000) || 15_000)
const SLOW_TIMEOUT_MS = Math.max(TIMEOUT_MS, Number(process.env.DECO_SLOW_TIMEOUT_MS ?? 60_000) || 60_000)

const insecureAgent = new Agent({ connect: { rejectUnauthorized: false }, headersTimeout: TIMEOUT_MS, bodyTimeout: TIMEOUT_MS })
/** For requests the router answers only after talking to TP-Link's servers (firmware checks). */
const slowAgent = new Agent({ connect: { rejectUnauthorized: false }, headersTimeout: SLOW_TIMEOUT_MS, bodyTimeout: SLOW_TIMEOUT_MS })

export { DecoError }

export interface RequestOptions {
  /** allow up to 60 s for the answer instead of 15 s */
  slow?: boolean
}

/** Normalises "192.168.1.254", "http://x" or "https://x/" into a base URL. */
export function normaliseHost(input: string): string {
  let h = input.trim().replace(/\/+$/, "")
  if (!/^https?:\/\//i.test(h)) h = "https://" + h
  return h
}

/** Requests in flight at once; the Deco answers each one slowly, so a few in parallel cut the wait. */
const MAX_PARALLEL = Math.min(8, Math.max(1, Number(process.env.DECO_PARALLEL ?? 4) || 1))

/**
 * A slow mesh drops the odd read: a request that timed out once usually answers
 * on the next try. Only transport-level failures are retried - never an
 * authentication or a router error, so a wrong password is still reported at
 * once and cannot burn the Deco's login-attempt budget.
 */
const RETRIES = Math.max(0, Number(process.env.DECO_RETRIES ?? 2) || 0)
const RETRY_BACKOFF_MS = Math.max(0, Number(process.env.DECO_RETRY_BACKOFF_MS ?? 1_500) || 0)

function isTransient(err: unknown): boolean {
  return err instanceof DecoError && (err.key === "unreachable" || err.key === "tmp_timeout")
}

const FORM = "application/x-www-form-urlencoded; charset=UTF-8"

interface LoginState {
  stok: string
  cookie: string
}

/**
 * Low-level transport: handles the RSA/AES handshake, the session token (stok)
 * and transparent re-login when the router expires the session.
 */
export class DecoTransport {
  readonly base: string
  private aesKey = randomDigits()
  private aesIv = randomDigits()
  private passwordKey?: RsaKey
  private signKey?: RsaKey
  private seq = 0
  private session?: LoginState
  private loggingIn?: Promise<void>
  private active = 0
  private waiting: (() => void)[] = []

  constructor(
    host: string,
    private password: string,
  ) {
    this.base = normaliseHost(host)
  }

  private url(path: string, stok = "") {
    return `${this.base}/cgi-bin/luci/;stok=${stok}/${path}`
  }

  /**
   * The Deco web UI (jQuery) sends encrypted bodies form-encoded but labelled
   * application/json, while the unauthenticated key endpoints get a real form.
   */
  private async postForm(url: string, body: string, cookie?: string, contentType = "application/json", slow = false) {
    let res
    try {
      res = await fetch(url, {
        method: "POST",
        dispatcher: slow ? slowAgent : insecureAgent,
        redirect: "manual",
        headers: {
          "Content-Type": contentType,
          Accept: "application/json, text/javascript, */*; q=0.01",
          "X-Requested-With": "XMLHttpRequest",
          ...(cookie ? { Cookie: cookie } : {}),
        },
        body,
      })
    } catch (err) {
      const cause = (err as { cause?: { code?: string } }).cause?.code
      throw new DecoError("unreachable", `Could not reach the router at ${this.base}${cause ? ` (${cause})` : ""}`, 504, undefined, { host: this.base, cause: cause ?? "" })
    }
    if (res.status >= 300 && res.status < 400) {
      throw new DecoError("redirect", `The router redirected to ${res.headers.get("location")}`, 502, undefined, { location: res.headers.get("location") ?? "" })
    }
    const text = await res.text()
    if (res.status === 401 || res.status === 403 || /Session ID is invalid/i.test(text)) {
      throw new DecoError("session_expired", "Session expired", 401, -40401)
    }
    let json: Record<string, unknown>
    try {
      json = JSON.parse(text)
    } catch {
      const path = url.slice(url.indexOf(";stok=")).replace(/^;stok=[^/]*\//, "")
      throw new DecoError("unexpected", `Unexpected router response (HTTP ${res.status}) at ${path}`, 502, undefined, { status: res.status, path })
    }
    return { json, headers: res.headers }
  }

  private async fetchKeys() {
    const keys = await this.postForm(this.url("login?form=keys"), "operation=read", undefined, FORM)
    const pw = (keys.json.result as { password?: [string, string] })?.password
    if (!pw) throw new DecoError("not_deco", "The router did not return a password key (is it a Deco?)")
    this.passwordKey = parseRsaKey(pw)

    const auth = await this.postForm(this.url("login?form=auth"), "operation=read", undefined, FORM)
    const r = auth.json.result as { key?: [string, string]; seq?: number }
    if (!r?.key) throw new DecoError("not_deco", "The router did not return a signing key")
    this.signKey = parseRsaKey(r.key)
    this.seq = Number(r.seq)
  }

  private encode(payload: unknown, forLogin = false): string {
    const data = aesEncrypt(this.aesKey, this.aesIv, JSON.stringify(payload))
    const hash = md5Hex("admin" + this.password)
    let signText = `h=${hash}&s=${this.seq + data.length}`
    if (forLogin) signText = `k=${this.aesKey}&i=${this.aesIv}&` + signText
    const sign = rsaEncrypt(this.signKey!, signText)
    return `sign=${sign}&data=${encodeURIComponent(data)}`
  }

  private decode(json: Record<string, unknown>): { error_code?: number; result?: unknown; [k: string]: unknown } {
    if (typeof json.data !== "string") {
      // Unencrypted error responses look like {"error_code": -40401, ...}
      return json as { error_code?: number }
    }
    // {"data":""} is what the router sends when the stok/cookie session is not valid.
    if (json.data === "") throw new DecoError("session_expired", "Session expired", 401, -40401)
    try {
      return JSON.parse(aesDecrypt(this.aesKey, this.aesIv, json.data))
    } catch {
      throw new DecoError("session_expired", "Could not decrypt the router response", 401, -40401)
    }
  }

  async login(): Promise<void> {
    this.aesKey = randomDigits()
    this.aesIv = randomDigits()
    // Like the web UI: newer firmwares say whether they accept the owner's
    // TP-Link ID password and/or a "Device Local Password" set in the app.
    let types: (string | undefined)[] = [undefined]
    try {
      const fd = await this.postForm(this.url("login?form=check_factory_default"), "operation=read", undefined, FORM)
      const r = (fd.json.result ?? {}) as { tplinkid_password?: boolean; device_password?: boolean }
      if (r.tplinkid_password !== undefined || r.device_password !== undefined) {
        types = []
        if (r.tplinkid_password) types.push("tplinkid_password")
        if (r.device_password !== false) types.push("device_password")
      }
    } catch {
      /* older firmware: no login type */
    }
    await this.fetchKeys()
    const encrypted = rsaEncrypt(this.passwordKey!, this.password)
    // The web UI's proxy API methods wrap the model data in "params" before adding
    // the operation: {"params":{"password":…,"type"?:…},"operation":"login"}.
    // A flat {"password":…} is read as "no password" and answered with error_code 1.
    let json: Record<string, unknown> = {}
    let headers: Headers | undefined
    let data: ReturnType<DecoTransport["decode"]> = {}
    for (const [i, type] of types.entries()) {
      if (i > 0) await this.fetchKeys() // fresh seq for every attempt
      const payload = { params: { password: encrypted, ...(type ? { type } : {}) }, operation: "login" }
      ;({ json, headers } = await this.postForm(this.url("login?form=login"), this.encode(payload, true)))
      data = this.decode(json)
      // Only fall through to the next login type when the password was rejected.
      if (Number(data.error_code) !== -5002) break
    }
    const result = data.result as { stok?: string; attemptsAllowed?: number; failureCount?: number } | undefined
    if (data.error_code !== 0 || !result?.stok) {
      const left = result?.attemptsAllowed
      const hint = left !== undefined ? ` (attempts left: ${left})` : ""
      if ([-5002, -40411, -40401].includes(Number(data.error_code))) {
        throw new DecoError("wrong_password", `Incorrect password${hint}`, 401, data.error_code, left !== undefined ? { left } : {})
      }
      if (Number(data.error_code) === 1) {
        // Answered when the login body is malformed (e.g. password missing from "params").
        throw new DecoError("bad_login_format", "The Deco rejected the login request format (unsupported firmware?)", 502, 1)
      }
      if (data.error_code === -5003 || data.error_code === -5007) {
        throw new DecoError("locked", "Too many failed attempts: the Deco has temporarily locked login", 429, data.error_code)
      }
      if (data.error_code === -5001) {
        throw new DecoError("conflict", "Another user is signed in to the Deco local interface", 409, data.error_code)
      }
      throw new DecoError("login_failed", `Login failed (code ${data.error_code})${hint}`, 401, data.error_code, { code: Number(data.error_code) })
    }
    // Keep every cookie the router sets (sysauth, sysauth_https, …) like a browser would.
    const raw: string[] = headers?.getSetCookie?.() ?? (headers?.get("set-cookie") ? [headers.get("set-cookie")!] : [])
    const pairs = raw.flatMap((c) => c.split(/,(?=\s*[A-Za-z0-9_-]+=)/)).map((c) => c.split(";")[0].trim()).filter((c) => c.includes("="))
    this.session = { stok: result.stok, cookie: pairs.join("; ") }
    console.log(`[deco] login OK em ${this.base}; cookies: ${pairs.map((p) => p.split("=")[0]).join(", ") || "(nenhum)"}`)
  }

  /** Shared by every request that finds no session, so a burst of them logs in once. */
  private relogin(stale?: LoginState): Promise<void> {
    // Someone else already replaced the session we failed with: just use theirs.
    if (stale && this.session && this.session !== stale) return Promise.resolve()
    this.loggingIn ??= this.login().finally(() => (this.loggingIn = undefined))
    return this.loggingIn
  }

  private async acquire() {
    if (this.active < MAX_PARALLEL) {
      this.active++
      return
    }
    await new Promise<void>((r) => this.waiting.push(r))
  }

  private release() {
    const next = this.waiting.shift()
    if (next) next()
    else this.active--
  }

  /**
   * Sends an encrypted request, with one automatic re-login on expiry. Up to
   * MAX_PARALLEL run at once (DECO_PARALLEL=1 sends them one by one).
   */
  async request<T = unknown>(path: string, payload: unknown, opts: RequestOptions = {}): Promise<T> {
    await this.acquire()
    try {
      if (this.loggingIn) await this.loggingIn
      if (!this.session) await this.relogin()
      const used = this.session
      for (let attempt = 0; ; attempt++) {
        try {
          return await this.send<T>(path, payload, opts)
        } catch (err) {
          if (err instanceof DecoError && (err.status === 401 || err.code === -40401)) {
            await this.relogin(used)
            return await this.send<T>(path, payload, opts)
          }
          if (attempt < RETRIES && isTransient(err)) {
            await sleep(RETRY_BACKOFF_MS * (attempt + 1))
            continue
          }
          throw err
        }
      }
    } finally {
      this.release()
    }
  }

  private async send<T>(path: string, payload: unknown, opts: RequestOptions = {}): Promise<T> {
    const { json } = await this.postForm(this.url(path, this.session!.stok), this.encode(payload), this.session!.cookie, undefined, opts.slow)
    const data = this.decode(json)
    if (data.error_code === -40401 || data.error_code === -40402) {
      throw new DecoError("session_expired", "Session expired", 401, data.error_code)
    }
    if (data.error_code !== 0 && data.error_code !== undefined) {
      // Most codes are numbers; some forms answer with names such as "IP_CONFLICT".
      const code = typeof data.error_code === "number" ? data.error_code : String(data.error_code)
      throw new DecoError("router_error", `The router returned error ${code} at ${path}`, 502, typeof code === "number" ? code : undefined, { code, path })
    }
    return data.result as T
  }

  async logout() {
    if (!this.session) return
    try {
      await this.send("admin/system?form=logout", { operation: "logout" })
    } catch {
      /* ignore */
    }
    this.session = undefined
  }
}
