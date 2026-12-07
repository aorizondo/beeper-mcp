/**
 * `beeper-mcp serve`: one Node process serving
 *
 *   /v1/mcp    Streamable HTTP MCP (2026-07-28 with events, plus legacy 2025 tools), Bearer only
 *   /api/*     JSON for the web UI and scripts: setup, bridges, accounts, pairing, bbctl
 *   /          the web UI (optional simple login)
 *   /healthz   open health check
 *
 * No framework: node:http plus the SDK's fetch handler. The UI session cookie never authorizes
 * /v1/mcp; that route and /api accept the API key, and only /api also accepts a UI cookie.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { createMcpHandler } from "@modelcontextprotocol/server"
import { toNodeHandler } from "@modelcontextprotocol/node"
import QRCode from "qrcode"
import { loadConfig } from "./config.js"
import { createRuntime, type Runtime } from "./server.js"

const BODY_LIMIT = 1_048_576
const MCP_BODY_LIMIT = 4 * 1024 * 1024
const SESSION_TTL = 12 * 60 * 60 * 1000
const LOGIN_WINDOW = 5 * 60 * 1000
const LOGIN_ATTEMPTS = 10
const LOGIN_ATTEMPTS_MAX = 10_000
const COOKIE = "beeper_session"

interface ServeConfig {
  readonly host: string
  readonly port: number
  readonly apiKey: string
  readonly ui: boolean
  readonly uiPassword?: string
  readonly trustProxy: boolean
  readonly allowedHosts: AllowedHosts
}

interface AllowedHosts {
  readonly hosts: Set<string>
  readonly hostPorts: Set<string>
}

export async function serve(): Promise<void> {
  const parsed = readServeConfig(process.env)
  if (!parsed) {
    process.stderr.write("beeper-mcp serve: BEEPER_MCP_API_KEY is required (refusing to serve unauthenticated)\n")
    process.exit(1)
  }
  const serveConfig = parsed
  const config = loadConfig(process.env)
  const runtime = await createRuntime(config, { hub: true })
  const sessions = new SessionAuth(SESSION_TTL)
  const handler = createMcpHandler(() => runtime.createServer(), {
    legacy: "stateless",
    maxRequestBodySize: MCP_BODY_LIMIT,
    onerror: (error) => process.stderr.write(`beeper-mcp: mcp error: ${error.message}\n`),
  })
  const nodeMcp = toNodeHandler(handler, {
    maxRequestBodySize: MCP_BODY_LIMIT,
    onerror: (error) => process.stderr.write(`beeper-mcp: http error: ${error.message}\n`),
  })

  if (serveConfig.ui && !serveConfig.uiPassword) {
    process.stderr.write("beeper-mcp: UI is open (BEEPER_UI_PASSWORD is not set)\n")
  }

  const server: Server = createServer((request, response) => {
    void route(request, response).catch((error) => {
      if (error instanceof ResponseSent) return
      process.stderr.write(`beeper-mcp: ${error instanceof Error ? error.message : String(error)}\n`)
      if (!response.headersSent) sendJson(response, 500, { error: "internal error" })
      else response.end()
    })
  })

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`)
    const path = url.pathname
    setSecurityHeaders(response)

    if (path === "/healthz") {
      let beeper = false
      try {
        await runtime.services.client.info(AbortSignal.timeout(2_000))
        beeper = true
      } catch {
        beeper = false
      }
      sendJson(response, 200, { ok: true, beeper })
      return
    }

    if (path === "/v1/mcp") {
      if (!apiKeyOk(request, serveConfig.apiKey)) {
        sendJson(response, 401, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer" })
        return
      }
      await nodeMcp(request, response)
      return
    }

    if (path.startsWith("/api/")) {
      // Bearer requests are not Host-restricted; cookies/open access are (DNS rebinding).
      if (!apiKeyOk(request, serveConfig.apiKey) && !hostAllowed(request.headers.host, serveConfig.allowedHosts)) {
        sendJson(response, 421, { error: "host not allowed" })
        return
      }
      await handleApi(request, response, url, serveConfig, runtime, sessions)
      return
    }

    if (path === "/" || path === "/index.html" || path === "/app.js" || path === "/style.css") {
      if (!serveConfig.ui) return notFound(response)
      if (!hostAllowed(request.headers.host, serveConfig.allowedHosts)) {
        sendJson(response, 421, { error: "host not allowed" })
        return
      }
      const file = path === "/" || path === "/index.html" ? "index.html" : path.slice(1)
      const root = uiRoot()
      if (!root) return notFound(response)
      try {
        const body = readFileSync(join(root, file))
        sendFile(response, file, body)
      } catch {
        notFound(response)
      }
      return
    }

    notFound(response)
  }

  await new Promise<void>((resolve) => server.listen(serveConfig.port, serveConfig.host, resolve))
  const address = server.address()
  const shown = typeof address === "object" && address ? address.port : serveConfig.port
  process.stderr.write(`beeper-mcp serve: http://${serveConfig.host}:${shown} (MCP /v1/mcp, UI ${serveConfig.ui ? "on" : "off"})\n`)

  let closing = false
  const shutdown = async () => {
    if (closing) return
    closing = true
    server.close()
    await handler.close().catch(() => undefined)
    await runtime.close()
    process.exit(0)
  }
  process.on("SIGTERM", () => void shutdown())
  process.on("SIGINT", () => void shutdown())
}

function readServeConfig(env: NodeJS.ProcessEnv): ServeConfig | null {
  const apiKey = (env.BEEPER_MCP_API_KEY ?? "").trim()
  if (!apiKey) return null
  const port = Number(env.BEEPER_MCP_PORT ?? 8000)
  const host = env.BEEPER_MCP_HOST || "127.0.0.1"
  const uiPassword = env.BEEPER_UI_PASSWORD || undefined
  const uiRequested = env.BEEPER_UI !== "0"
  const loopback = isLoopbackHost(host)
  const openExplicit = env.BEEPER_UI_OPEN === "1"
  const ui = uiRequested && (Boolean(uiPassword) || loopback || openExplicit)
  if (uiRequested && !uiPassword && !loopback && !openExplicit) {
    process.stderr.write(
      "beeper-mcp: UI disabled: no BEEPER_UI_PASSWORD and the host is not loopback (set BEEPER_UI_PASSWORD or BEEPER_UI_OPEN=1)\n",
    )
  }
  return {
    host,
    port: Number.isInteger(port) && port > 0 && port < 65_536 ? port : 8000,
    apiKey,
    ui,
    ...(uiPassword ? { uiPassword } : {}),
    trustProxy: env.BEEPER_TRUST_PROXY === "1",
    allowedHosts: parseAllowedHosts(env.BEEPER_MCP_ALLOWED_HOSTS),
  }
}

function isLoopbackHost(host: string): boolean {
  const value = host.trim().toLowerCase().replace(/^\[|\]$/g, "")
  return value === "127.0.0.1" || value === "::1" || value === "localhost"
}

function parseAllowedHosts(value: string | undefined): AllowedHosts {
  const hosts = new Set(["localhost", "127.0.0.1", "::1"])
  const hostPorts = new Set<string>()
  for (const raw of (value ?? "").split(",")) {
    const entry = raw.trim().toLowerCase()
    if (!entry) continue
    const parsed = splitHost(entry)
    if (parsed.port) hostPorts.add(`${parsed.host}:${parsed.port}`)
    else hosts.add(parsed.host)
  }
  return { hosts, hostPorts }
}

/** Splits `host`, `host:port`, `[::1]:port` or `::1` without confusing IPv6 colons. */
function splitHost(value: string): { host: string; port?: string } {
  const lower = value.toLowerCase()
  if (lower.startsWith("[")) {
    const end = lower.indexOf("]")
    if (end > 0) {
      const host = lower.slice(1, end)
      const rest = lower.slice(end + 1)
      return { host, ...(rest.startsWith(":") ? { port: rest.slice(1) } : {}) }
    }
  }
  const colons = (lower.match(/:/g) ?? []).length
  if (colons === 1) {
    const index = lower.indexOf(":")
    return { host: lower.slice(0, index), port: lower.slice(index + 1) }
  }
  return { host: lower }
}

function hostAllowed(header: string | undefined, allowed: AllowedHosts): boolean {
  if (!header) return false
  const { host, port } = splitHost(header)
  if (!host) return false
  return allowed.hosts.has(host) || (port !== undefined && allowed.hostPorts.has(`${host}:${port}`))
}

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

function apiKeyOk(request: IncomingMessage, expected: string): boolean {
  const auth = request.headers.authorization
  const xApiKey = request.headers["x-api-key"]
  const given = auth?.startsWith("Bearer ") ? auth.slice(7) : Array.isArray(xApiKey) ? xApiKey[0] : xApiKey
  return typeof given === "string" && given.length > 0 && sameSecret(given, expected)
}

function sameSecret(given: string, expected: string): boolean {
  const a = createHash("sha256").update(given).digest()
  const b = createHash("sha256").update(expected).digest()
  return timingSafeEqual(a, b)
}

class SessionAuth {
  readonly #secret = randomBytes(32)
  readonly #ttl: number
  #epoch = randomBytes(16).toString("hex")

  constructor(ttl: number) {
    this.#ttl = ttl
  }

  issue(): string {
    const payload = Buffer.from(
      JSON.stringify({ iat: Date.now(), exp: Date.now() + this.#ttl, n: randomBytes(8).toString("hex"), e: this.#epoch }),
      "utf8",
    ).toString("base64url")
    return `${payload}.${this.#sign(payload)}`
  }

  revokeAll(): void {
    this.#epoch = randomBytes(16).toString("hex")
  }

  verify(value: string | undefined): boolean {
    if (!value) return false
    const [payload, signature] = value.split(".")
    if (!payload || !signature) return false
    const expected = this.#sign(payload)
    if (expected.length !== signature.length) return false
    if (!timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) return false
    try {
      const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: unknown; e?: unknown }
      return typeof parsed.exp === "number" && parsed.exp > Date.now() && parsed.e === this.#epoch
    } catch {
      return false
    }
  }

  #sign(payload: string): string {
    return createHmac("sha256", this.#secret).update(payload).digest("base64url")
  }
}

interface LoginWindow {
  count: number
  reset: number
}

const loginAttempts = new Map<string, LoginWindow>()

function rateLimited(ip: string): boolean {
  const now = Date.now()
  const entry = loginAttempts.get(ip)
  if (!entry || now > entry.reset) {
    if (loginAttempts.size >= LOGIN_ATTEMPTS_MAX) {
      const oldest = loginAttempts.keys().next().value
      if (oldest !== undefined) loginAttempts.delete(oldest)
    }
    loginAttempts.set(ip, { count: 1, reset: now + LOGIN_WINDOW })
    return false
  }
  entry.count++
  return entry.count > LOGIN_ATTEMPTS
}

function clientIP(request: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = request.headers["x-forwarded-for"]
    const value = Array.isArray(forwarded) ? forwarded.join(",") : forwarded
    const rightmost = value?.split(",").at(-1)?.trim()
    if (rightmost) return rightmost
  }
  return request.socket.remoteAddress || "unknown"
}

type ApiAuth = { readonly kind: "bearer" } | { readonly kind: "cookie" } | { readonly kind: "open" }

function apiAuth(request: IncomingMessage, serveConfig: ServeConfig, sessions: SessionAuth): ApiAuth | null {
  if (apiKeyOk(request, serveConfig.apiKey)) return { kind: "bearer" }
  if (!serveConfig.ui) return null
  if (!serveConfig.uiPassword) return { kind: "open" }
  if (sessions.verify(cookieValue(request))) return { kind: "cookie" }
  return null
}

function cookieValue(request: IncomingMessage): string | undefined {
  const header = request.headers.cookie
  if (!header) return undefined
  for (const part of header.split(";")) {
    const [name, ...rest] = part.trim().split("=")
    if (name === COOKIE) return rest.join("=")
  }
  return undefined
}

function secureRequest(request: IncomingMessage, trustProxy: boolean): boolean {
  if (trustProxy) {
    const proto = request.headers["x-forwarded-proto"]
    const value = Array.isArray(proto) ? proto[0] : proto
    if (value === "https") return true
  }
  return Boolean((request.socket as { encrypted?: boolean }).encrypted)
}

function sessionCookie(value: string, secure: boolean, maxAge: number): string {
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(maxAge / 1000)}${secure ? "; Secure" : ""}`
}

function clearCookie(): string {
  return `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`
}

function csrfOk(request: IncomingMessage, allowed: AllowedHosts): boolean {
  const origin = request.headers.origin
  if (origin) {
    try {
      return hostAllowed(new URL(origin).host, allowed)
    } catch {
      return false
    }
  }
  const site = request.headers["sec-fetch-site"]
  const value = Array.isArray(site) ? site[0] : site
  return value === "same-origin"
}

// ---------------------------------------------------------------------------
// /api
// ---------------------------------------------------------------------------

async function handleApi(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  serveConfig: ServeConfig,
  runtime: Runtime,
  sessions: SessionAuth,
): Promise<void> {
  const path = url.pathname
  const method = request.method ?? "GET"

  if (path === "/api/session" && method === "GET") {
    sendJson(response, 200, {
      ui: serveConfig.ui,
      passwordRequired: Boolean(serveConfig.uiPassword),
      authenticated: !serveConfig.ui || !serveConfig.uiPassword ? serveConfig.ui : sessions.verify(cookieValue(request)),
    })
    return
  }

  if (path === "/api/login" && method === "POST") {
    if (!serveConfig.ui) return notFound(response)
    if (rateLimited(clientIP(request, serveConfig.trustProxy))) return sendJson(response, 429, { error: "too many attempts" })
    const body = await jsonBody(request, response)
    if (!body) return
    if (serveConfig.uiPassword && !sameSecret(String(body.password ?? ""), serveConfig.uiPassword)) {
      return sendJson(response, 401, { error: "wrong password" })
    }
    const token = sessions.issue()
    sendJson(response, 200, { ok: true }, { "Set-Cookie": sessionCookie(token, secureRequest(request, serveConfig.trustProxy), SESSION_TTL) })
    return
  }

  if (path === "/api/logout" && method === "POST") {
    sessions.revokeAll()
    sendJson(response, 200, { ok: true }, { "Set-Cookie": clearCookie() })
    return
  }

  const auth = apiAuth(request, serveConfig, sessions)
  if (!auth) {
    sendJson(response, 401, { error: "unauthorized" })
    return
  }
  // CSRF and JSON-only bodies for cookie-authenticated mutations; Bearer callers are exempt.
  if (auth.kind !== "bearer" && method !== "GET" && method !== "HEAD") {
    if (!csrfOk(request, serveConfig.allowedHosts)) return sendJson(response, 403, { error: "bad origin" })
    const contentType = request.headers["content-type"] ?? ""
    if (!contentType.toLowerCase().startsWith("application/json")) {
      return sendJson(response, 415, { error: "content-type must be application/json" })
    }
  }

  const setup = runtime.setup
  const body = async () => {
    const parsed = await jsonBody(request, response)
    return parsed
  }
  const codeLimited = () => {
    if (!rateLimited(clientIP(request, serveConfig.trustProxy))) return false
    sendJson(response, 429, { error: "too many attempts" })
    return true
  }

  if (path === "/api/status" && method === "GET") {
    return sendJson(response, 200, await setup.status())
  }

  if (path === "/api/accounts" && method === "GET") {
    return sendJson(response, 200, { items: await runtime.services.client.accounts() })
  }

  if (path === "/api/info" && method === "GET") {
    return sendJson(response, 200, await runtime.services.client.info())
  }

  if (path.startsWith("/api/setup/")) {
    if (path === "/api/setup/verifications" && method === "GET") {
      const result = await setup.verifications()
      return sendJson(response, 200, { items: await Promise.all(result.items.map(decorateVerification)) })
    }
    if (path === "/api/setup/verifications" && method === "POST") {
      const input = (await body()) ?? {}
      const result = await setup.startVerification(input.purpose as "login" | "device" | undefined, input.userID as string | undefined)
      return sendJson(response, 200, await decorateVerification(result as Record<string, unknown>))
    }
    if (path === "/api/setup/verifications/qr/scan" && method === "POST") {
      const input = (await body()) ?? {}
      return sendJson(response, 200, { result: await setup.verificationQrScan(String(input.data ?? "")) })
    }
    const verification = /^\/api\/setup\/verifications\/([^/]+)$/.exec(path)
    if (verification && method === "GET") {
      return sendJson(response, 200, await decorateVerification(await setup.verification(decodeURIComponent(verification[1]!))))
    }
    const action = /^\/api\/setup\/verifications\/([^/]+)\/(accept|cancel|qr\.confirmScanned|sas\.start|sas\.confirm)$/.exec(path)
    if (action && method === "POST") {
      const input = (await body()) ?? {}
      const result = await setup.verificationAction(decodeURIComponent(action[1]!), action[2]!, {
        ...(input.code ? { code: String(input.code) } : {}),
        ...(input.reason ? { reason: String(input.reason) } : {}),
      })
      return sendJson(response, 200, await decorateVerification(result as Record<string, unknown>))
    }
    if (path === "/api/setup/login/start" && method === "POST") {
      const input = (await body()) ?? {}
      return sendJson(response, 200, await setup.loginStart(String(input.email ?? "")))
    }
    if (path === "/api/setup/login/code" && method === "POST") {
      if (codeLimited()) return
      const input = (await body()) ?? {}
      return sendJson(response, 200, { result: await setup.loginSubmitCode(String(input.setupRequestID ?? ""), String(input.code ?? "")) })
    }
    if (path === "/api/setup/recovery-key" && method === "POST") {
      const input = (await body()) ?? {}
      return sendJson(response, 200, { result: await setup.recoveryKey(String(input.recoveryKey ?? "")) })
    }
    if (path === "/api/setup/recovery-key/reset" && method === "POST") {
      const input = (await body()) ?? {}
      return sendJson(response, 200, {
        result: await setup.recoveryKeyReset(input.existingRecoveryKey ? String(input.existingRecoveryKey) : undefined),
      })
    }
    if (path === "/api/setup/recovery-key/reset/confirm" && method === "POST") {
      if (codeLimited()) return
      const input = (await body()) ?? {}
      return sendJson(response, 200, { result: await setup.recoveryKeyResetConfirm(String(input.recoveryKey ?? "")) })
    }
    return notFound(response)
  }

  if (path === "/api/bridges" && method === "GET") {
    return sendJson(response, 200, await setup.bridges())
  }

  const bridgeRoute = /^\/api\/bridges\/([^/]+)\/(.+)$/.exec(path)
  if (bridgeRoute) {
    const bridgeID = decodeURIComponent(bridgeRoute[1]!)
    const rest = bridgeRoute[2]!
    if (rest === "flows" && method === "GET") return sendJson(response, 200, await setup.loginFlows(bridgeID))
    if (rest === "sessions" && method === "POST") {
      const input = (await body()) ?? {}
      const result = await setup.createLoginSession(bridgeID, {
        ...(input.flowID ? { flowID: String(input.flowID) } : {}),
        ...(input.loginID ? { loginID: String(input.loginID) } : {}),
        ...(input.accountID ? { accountID: String(input.accountID) } : {}),
      })
      return sendJson(response, 200, await decorateSession(result))
    }
    const session = /^sessions\/([^/]+)$/.exec(rest)
    if (session) {
      if (method === "GET") return sendJson(response, 200, await decorateSession(await setup.loginSession(bridgeID, decodeURIComponent(session[1]!))))
      if (method === "DELETE") return sendJson(response, 200, { result: await setup.cancelLoginSession(bridgeID, decodeURIComponent(session[1]!)) })
    }
    const step = /^sessions\/([^/]+)\/steps\/([^/]+)$/.exec(rest)
    if (step && method === "POST") {
      const input = (await body()) ?? {}
      const result = await setup.submitLoginStep(bridgeID, decodeURIComponent(step[1]!), decodeURIComponent(step[2]!), {
        type: String(input.type ?? "user_input"),
        ...(input.fields && typeof input.fields === "object" ? { fields: input.fields as Record<string, string> } : {}),
        ...(input.source ? { source: String(input.source) } : {}),
        ...(input.lastURL ? { lastURL: String(input.lastURL) } : {}),
      })
      return sendJson(response, 200, await decorateSession(result))
    }
    if (rest === "logins" && method === "GET") return sendJson(response, 200, await setup.bridgeLogins(bridgeID))
    const remove = /^logins\/([^/]+)\/remove$/.exec(rest)
    if (remove && method === "POST") {
      const input = (await body()) ?? {}
      const scope = input.scope === "all-devices" ? "all-devices" : "current-device"
      return sendJson(response, 200, { result: await setup.removeLogin(bridgeID, decodeURIComponent(remove[1]!), scope) })
    }
    return notFound(response)
  }

  if (path === "/api/pair" && method === "POST") {
    const input = (await body()) ?? {}
    return sendJson(response, 200, await setup.pairWhatsapp(String(input.bridge ?? ""), String(input.phone ?? ""), Number(input.waitMs ?? 0)))
  }
  if (path === "/api/pair" && method === "GET") {
    return sendJson(response, 200, { job: setup.pairStatus(url.searchParams.get("bridge") ?? "") })
  }

  if (path === "/api/bbctl" && method === "GET") {
    return sendJson(response, 200, await setup.bbctlStatus())
  }
  if (path === "/api/bbctl/login/start" && method === "POST") {
    const input = (await body()) ?? {}
    return sendJson(response, 200, await setup.bbctlLoginStart(String(input.email ?? "")))
  }
  if (path === "/api/bbctl/login/code" && method === "POST") {
    if (codeLimited()) return
    const input = (await body()) ?? {}
    return sendJson(response, 200, await setup.bbctlLoginSubmit(String(input.code ?? "")))
  }

  notFound(response)
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function setSecurityHeaders(response: ServerResponse): void {
  response.setHeader("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
  response.setHeader("X-Frame-Options", "DENY")
  response.setHeader("X-Content-Type-Options", "nosniff")
  response.setHeader("Referrer-Policy", "no-referrer")
}

async function jsonBody(request: IncomingMessage, response: ServerResponse): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > BODY_LIMIT) {
      sendJson(response, 413, { error: "body too large" })
      throw new ResponseSent()
    }
    chunks.push(buffer)
  }
  if (chunks.length === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    sendJson(response, 400, { error: "invalid JSON" })
    throw new ResponseSent()
  }
}

function sendJson(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body)
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(text),
    ...headers,
  })
  response.end(text)
}

function notFound(response: ServerResponse): void {
  sendJson(response, 404, { error: "not found" })
}

class ResponseSent extends Error {}

function sendFile(response: ServerResponse, file: string, body: Buffer): void {
  const type = file.endsWith(".html") ? "text/html; charset=utf-8" : file.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8"
  response.writeHead(200, { "Content-Type": type, "Cache-Control": "no-cache", "Content-Length": body.length })
  response.end(body)
}

function uiRoot(): string | null {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let index = 0; index < 5; index++) {
    const candidate = join(dir, "ui")
    if (existsSync(join(candidate, "index.html"))) return candidate
    dir = dirname(dir)
  }
  return null
}

async function decorateVerification(value: Record<string, unknown>): Promise<Record<string, unknown>> {
  const qr = (value.qr as { data?: unknown } | undefined)?.data
  return typeof qr === "string" ? { ...value, qrSvg: await qrSvg(qr) } : value
}

async function decorateSession(value: Record<string, unknown>): Promise<Record<string, unknown>> {
  const display = (value.currentStep as { display?: { type?: string; data?: unknown } } | undefined)?.display
  return display?.type === "qr" && typeof display.data === "string" ? { ...value, qrSvg: await qrSvg(display.data) } : value
}

async function qrSvg(text: string): Promise<string | undefined> {
  try {
    return await QRCode.toString(text, { type: "svg", margin: 1, width: 220, errorCorrectionLevel: "M" })
  } catch {
    return undefined
  }
}

function settled(result: PromiseSettledResult<unknown>): unknown {
  return result.status === "fulfilled" ? result.value : { error: result.reason instanceof Error ? result.reason.message : String(result.reason) }
}
