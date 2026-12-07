/**
 * `beeper-mcp serve` end to end against the fake Beeper: auth, MCP over HTTP (modern and legacy),
 * events, /api, the UI, setup flows, bbctl and pairing. No real Beeper is contacted.
 */

import { spawn, type ChildProcess } from "node:child_process"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { request as httpRequest } from "node:http"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { z } from "zod"
import { startFakeBeeper, type FakeBeeper } from "./fake-beeper.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail)?.slice(0, 700)}`}`)
  }
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (ok: () => boolean | Promise<boolean>, ms = 8000) => {
  for (let waited = 0; waited < ms; waited += 50) {
    if (await ok()) return true
    await sleep(50)
  }
  return ok()
}

const ROOT = new URL("..", import.meta.url).pathname
const fake = startFakeBeeper()
const work = mkdtempSync(join(tmpdir(), "beeper-serve-"))
const children: ChildProcess[] = []

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as { port: number }
      server.close(() => resolve(address.port))
    })
  })

interface Served {
  readonly url: string
  readonly port: number
  readonly child: ChildProcess
  readonly stop: () => Promise<void>
}

async function startServe(env: Record<string, string> = {}): Promise<Served> {
  const port = await freePort()
  const child = spawn("node", [join(ROOT, "dist/src/index.js"), "serve"], {
    env: {
      ...(process.env as Record<string, string>),
      BEEPER_URL: fake.url,
      BEEPER_ACCESS_TOKEN: fake.token,
      BEEPER_MCP_HOST: "127.0.0.1",
      BEEPER_MCP_PORT: String(port),
      BEEPER_MCP_API_KEY: "test-api-key",
      BEEPER_UI_PASSWORD: "ui-password",
      BEEPER_MCP_SETUP: "full",
      BEEPER_MCP_PAIR_POLL_MS: "50",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  children.push(child)
  let stderr = ""
  child.stderr!.on("data", (chunk) => (stderr += chunk))
  const url = `http://127.0.0.1:${port}`
  const healthy = await until(async () => {
    try {
      return (await fetch(`${url}/healthz`)).ok
    } catch {
      return false
    }
  }, 10000)
  if (!healthy) throw new Error(`serve did not start: ${stderr.slice(-800)}`)
  return {
    url,
    port,
    child,
    stop: async () => {
      if (child.exitCode !== null) return
      child.kill("SIGTERM")
      await Promise.race([new Promise((resolve) => child.once("exit", resolve)), sleep(2000)])
      if (child.exitCode === null) child.kill("SIGKILL")
    },
  }
}

async function api(
  served: Served,
  path: string,
  options: { method?: string; body?: unknown; bearer?: string; cookie?: string; origin?: string; contentType?: string; xff?: string } = {},
): Promise<{ status: number; data: any; cookie?: string }> {
  const headers: Record<string, string> = {}
  if (options.bearer) headers.authorization = `Bearer ${options.bearer}`
  if (options.cookie) headers.cookie = options.cookie
  if (options.origin) headers.origin = options.origin
  if (options.xff) headers["x-forwarded-for"] = options.xff
  if (options.body !== undefined) headers["content-type"] = options.contentType ?? "application/json"
  const response = await fetch(`${served.url}${path}`, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"),
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
  const text = await response.text()
  let data: any = undefined
  try {
    data = text ? JSON.parse(text) : undefined
  } catch {
    data = text
  }
  return { status: response.status, data, cookie: response.headers.get("set-cookie")?.split(";")[0] }
}

const incoming = (id: string, text: string) => ({
  id,
  chatID: "chat-1",
  accountID: "acc-1",
  senderID: "@other:test",
  senderName: "Ana",
  timestamp: new Date().toISOString(),
  type: "TEXT",
  text,
  isSender: false,
})

interface RawResponse {
  readonly status: number
  readonly body: string
}

function raw(served: Served, path: string, headers: Record<string, string>, method = "GET", body?: string): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { hostname: "127.0.0.1", port: served.port, path, method, headers: { ...headers, ...(body ? { "content-length": String(Buffer.byteLength(body)) } : {}) } },
      (response) => {
        let text = ""
        response.on("data", (chunk) => (text += chunk))
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body: text }))
      },
    )
    request.on("error", reject)
    if (body) request.write(body)
    request.end()
  })
}

function pushMessage(message: ReturnType<typeof incoming>) {
  fake.push({ type: "message.upserted", seq: 1, ts: new Date().toISOString(), chatID: message.chatID, ids: [message.id], entries: [message] })
}

async function modernClient(served: Served, apiKey = "test-api-key") {
  const notes: Array<{ method: string; params: any }> = []
  const client = new Client(
    { name: "serve-test", version: "1" },
    { capabilities: { extensions: { "io.modelcontextprotocol/events": {} } }, versionNegotiation: { mode: { pin: "2026-07-28" } } },
  )
  client.fallbackNotificationHandler = async (note) => void notes.push(note as never)
  const transport = new StreamableHTTPClientTransport(new URL(`${served.url}/v1/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${apiKey}` } },
  })
  await client.connect(transport)
  return { client, notes }
}

try {
  console.log("serve refuses to start without an API key")
  const noKey = spawn("node", [join(ROOT, "dist/src/index.js"), "serve"], {
    env: { ...(process.env as Record<string, string>), BEEPER_URL: fake.url, BEEPER_ACCESS_TOKEN: fake.token, BEEPER_MCP_API_KEY: "", BEEPER_MCP_PORT: String(await freePort()) },
    stdio: ["ignore", "pipe", "pipe"],
  })
  children.push(noKey)
  let noKeyErr = ""
  noKey.stderr!.on("data", (chunk) => (noKeyErr += chunk))
  const exited = await Promise.race([
    new Promise<number | null>((resolve) => noKey.once("exit", (code) => resolve(code))),
    sleep(5000).then(() => "timeout" as const),
  ])
  check("without an API key it exits 1 with a clear error", exited === 1 && /BEEPER_MCP_API_KEY/.test(noKeyErr), { exited, noKeyErr })

  console.log("HTTP auth and health")
  const served = await startServe()
  const health = await api(served, "/healthz")
  check("healthz is open and reports Beeper", health.status === 200 && health.data.ok === true && health.data.beeper === true, health)
  check("/v1/mcp without auth is 401", (await fetch(`${served.url}/v1/mcp`, { method: "POST" })).status === 401)
  const wrong = await fetch(`${served.url}/v1/mcp`, { method: "POST", headers: { authorization: "Bearer wrong" }, body: "{}" })
  check("/v1/mcp with a wrong bearer is 401", wrong.status === 401)

  console.log("security headers and Host allowlist")
  const healthResponse = await fetch(`${served.url}/healthz`)
  check(
    "security headers are present",
    /default-src 'self'/.test(healthResponse.headers.get("content-security-policy") ?? "") &&
      healthResponse.headers.get("x-frame-options") === "DENY" &&
      healthResponse.headers.get("x-content-type-options") === "nosniff" &&
      healthResponse.headers.get("referrer-policy") === "no-referrer",
    [...healthResponse.headers],
  )
  check("UI with a foreign Host is 421", (await raw(served, "/", { host: "evil.example" })).status === 421)
  check("/api with bearer and a foreign Host is allowed", (await raw(served, "/api/status", { host: "evil.example", authorization: "Bearer test-api-key" })).status === 200)
  const foreignMcp = await raw(served, "/v1/mcp", { host: "evil.example", authorization: "Bearer test-api-key", "content-type": "application/json" }, "POST", "{}")
  check("/v1/mcp with bearer is not Host-restricted", foreignMcp.status !== 421, foreignMcp.status)

  console.log("UI enable rules")
  const openLoop = await startServe({ BEEPER_UI_PASSWORD: "" })
  check("no password on loopback leaves the UI open", (await fetch(`${openLoop.url}/`)).status === 200 && (await fetch(`${openLoop.url}/api/status`)).status === 200)
  await openLoop.stop()
  const closedWan = await startServe({ BEEPER_UI_PASSWORD: "", BEEPER_MCP_HOST: "0.0.0.0" })
  check("no password on a non-loopback host turns the UI off", (await fetch(`${closedWan.url}/`)).status === 404)
  check("…and /api is Bearer-only", (await api(closedWan, "/api/status")).status === 401 && (await api(closedWan, "/api/status", { bearer: "test-api-key" })).status === 200)
  await closedWan.stop()
  const openWan = await startServe({ BEEPER_UI_PASSWORD: "", BEEPER_MCP_HOST: "0.0.0.0", BEEPER_UI_OPEN: "1" })
  check("BEEPER_UI_OPEN=1 opens the UI on a public bind", (await fetch(`${openWan.url}/`)).status === 200)
  await openWan.stop()

  console.log("MCP tool sets by setup mode")
  const namesFor = async (mode: string) => {
    const instance = await startServe({ BEEPER_MCP_SETUP: mode })
    const mcp = await modernClient(instance)
    const names = (await mcp.client.listTools()).tools.map((tool) => tool.name)
    await mcp.client.close()
    await instance.stop()
    return names
  }
  const setupOff = await namesFor("0")
  check("BEEPER_MCP_SETUP=0 has only chat tools", setupOff.length === 26 && !setupOff.includes("setup_status"), setupOff.length)
  const setupPartial = await namesFor("1")
  check(
    "BEEPER_MCP_SETUP=1 is non-destructive",
    setupPartial.length === 45 && setupPartial.includes("setup_login_start") && !setupPartial.includes("remove_login") && !setupPartial.includes("setup_recovery_key_reset"),
    setupPartial.length,
  )
  const setupFull = await namesFor("full")
  check("BEEPER_MCP_SETUP=full adds resets and removals", setupFull.length === 48 && setupFull.includes("remove_login") && setupFull.includes("setup_recovery_key_reset"), setupFull.length)

  console.log("MCP modern over HTTP")
  const modern = await modernClient(served)
  const capabilities = modern.client.getServerCapabilities() as any
  check("server/discover advertises the events extension", capabilities?.extensions?.["io.modelcontextprotocol/events"] !== undefined, capabilities)
  const toolNames = (await modern.client.listTools()).tools.map((tool) => tool.name)
  check("48 tools (26 chat + 22 setup)", toolNames.length === 48 && toolNames.includes("setup_status") && toolNames.includes("pair_whatsapp"), toolNames.length)
  const setupTool = (await modern.client.callTool({ name: "setup_status", arguments: {} })) as any
  check("setup_status works over MCP", !setupTool.isError && JSON.parse(setupTool.content[0].text).status.setup.state === "ready", setupTool)
  const controller = new AbortController()
  void modern.client
    .request({ method: "events/stream", params: { name: "message.received", arguments: { chatID: "chat-1" }, heartbeatMs: 5000 } }, z.any(), {
      signal: controller.signal,
      timeout: 1e9,
    })
    .catch(() => undefined)
  check("events/stream is active", await until(() => modern.notes.some((note) => note.method === "notifications/events/active"), 10000), modern.notes)
  const message = incoming("serve-1", "over HTTP")
  pushMessage(message)
  check(
    "an event arrives over HTTP",
    await until(() => modern.notes.some((note) => note.method === "notifications/events/event" && note.params.data.messageID === "serve-1"), 10000),
    modern.notes,
  )
  controller.abort()
  await modern.client.close()

  console.log("MCP legacy over HTTP")
  const legacy = new Client(
    { name: "legacy-test", version: "1" },
    { versionNegotiation: { mode: "legacy" } },
  )
  await legacy.connect(
    new StreamableHTTPClientTransport(new URL(`${served.url}/v1/mcp`), { requestInit: { headers: { authorization: "Bearer test-api-key" } } }),
  )
  const legacyTools = (await legacy.listTools()).tools.map((tool) => tool.name)
  check("a 2025 client gets the tools", legacyTools.includes("send_message") && legacyTools.includes("get_state"), legacyTools)
  await legacy.close()

  console.log("API login, cookie and CSRF")
  const bearer = { bearer: "test-api-key" }
  const wrongLogin = await api(served, "/api/login", { method: "POST", body: { password: "nope" }, origin: served.url })
  check("wrong UI password is 401", wrongLogin.status === 401, wrongLogin)
  const login = await api(served, "/api/login", { method: "POST", body: { password: "ui-password" }, origin: served.url })
  check("right UI password sets a cookie", login.status === 200 && /^beeper_session=/.test(login.cookie ?? ""), login)
  const cookie = login.cookie!
  check("/api/status with bearer", (await api(served, "/api/status", bearer)).status === 200)
  check("/api/status with the UI cookie", (await api(served, "/api/status", { cookie })).status === 200)
  const cookieMcp = await fetch(`${served.url}/v1/mcp`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: "{}" })
  check("the UI cookie does not authorize /v1/mcp", cookieMcp.status === 401, cookieMcp.status)
  check("a cookie request with a foreign Host is 421", (await raw(served, "/api/status", { host: "evil.example", cookie })).status === 421)
  const csrf = await api(served, "/api/setup/login/start", { method: "POST", body: { email: "a@b.co" }, cookie, origin: "https://evil.example" })
  check("cross-origin cookie mutation is 403", csrf.status === 403, csrf)
  const noOrigin = await api(served, "/api/setup/login/start", { method: "POST", body: { email: "a@b.co" }, cookie })
  check("cookie mutation without Origin or Sec-Fetch-Site is 403", noOrigin.status === 403, noOrigin)
  const sameSite = await raw(
    served,
    "/api/setup/login/start",
    { host: `127.0.0.1:${served.port}`, cookie, "content-type": "application/json", "sec-fetch-site": "same-origin" },
    "POST",
    JSON.stringify({ email: "a@b.co" }),
  )
  check("…and same-origin Sec-Fetch-Site is accepted", sameSite.status === 200, sameSite.status)
  const noJson = await api(served, "/api/setup/login/start", { method: "POST", body: { email: "a@b.co" }, cookie, origin: served.url, contentType: "text/plain" })
  check("cookie mutation without JSON is 415", noJson.status === 415, noJson)
  const logout = await api(served, "/api/logout", { method: "POST", body: {}, cookie, origin: served.url })
  check("logout invalidates the old cookie", logout.status === 200 && (await api(served, "/api/status", { cookie })).status === 401, logout)

  console.log("setup and bridges API")
  const start = await api(served, "/api/setup/login/start", { ...bearer, method: "POST", body: { email: "me@example.com" } })
  check("setup login start", start.status === 200 && start.data.setupRequestID === "setup-1", start)
  const code = await api(served, "/api/setup/login/code", { ...bearer, method: "POST", body: { setupRequestID: "setup-1", code: "123456" } })
  check("setup code completes and never leaks accessToken", code.status === 200 && !JSON.stringify(code.data).includes("MUST-NOT-LEAK"), code)
  const started = await api(served, "/api/setup/verifications", { ...bearer, method: "POST", body: {} })
  check("start verification", started.status === 200, started)
  const verifications = await api(served, "/api/setup/verifications", bearer)
  check("verification has a server-rendered QR", verifications.status === 200 && String(verifications.data.items?.[0]?.qrSvg ?? "").includes("<svg"), verifications.data)
  const accepted = await api(served, "/api/setup/verifications/ver-1/accept", { ...bearer, method: "POST", body: {} })
  check("verification action", accepted.status === 200 && accepted.data.verification?.state === "done", accepted)
  const bridges = await api(served, "/api/bridges", bearer)
  check("bridges list", bridges.status === 200 && bridges.data.items?.some((bridge: any) => bridge.id === "sh-whatsapp"), bridges.data)
  const session = await api(served, "/api/bridges/sh-whatsapp/sessions", { ...bearer, method: "POST", body: {} })
  check("link a bridge starts a session", session.status === 200 && session.data.loginSessionID === "sess-1", session)
  const complete = await api(served, "/api/bridges/sh-whatsapp/sessions/sess-1/steps/step-1", { ...bearer, method: "POST", body: { type: "user_input", fields: { code: "000000" } } })
  check("link a bridge completes", complete.status === 200 && complete.data.status === "complete", complete)
  const logins = await api(served, "/api/bridges/sh-whatsapp/logins", bearer)
  check("bridge logins", logins.status === 200 && logins.data.items?.[0]?.loginID === "login-1", logins)

  console.log("WhatsApp pairing")
  const pair = await api(served, "/api/pair", { ...bearer, method: "POST", body: { bridge: "sh-whatsapp", phone: "+15551234567", waitMs: 0 } })
  check("pairing starts", pair.status === 200 && pair.data.bridge === "sh-whatsapp", pair)
  let pairJob: any = null
  for (let waited = 0; waited < 10000 && !pairJob?.code; waited += 100) {
    const current = await api(served, "/api/pair?bridge=sh-whatsapp", bearer)
    pairJob = current.data.job
    if (!pairJob?.code) await sleep(100)
  }
  check("pairing returns the code", pairJob?.code === "V4VN-5Z4E", pairJob)
  fake.pairingBot = false
  const refusedPair = await api(served, "/api/pair", { ...bearer, method: "POST", body: { bridge: "sh-telegram", phone: "+15551234567", waitMs: 0 } })
  check("pairing starts for the refusal case", refusedPair.status === 200, refusedPair)
  let refusedJob: any = null
  for (let waited = 0; waited < 5000 && refusedJob?.status !== "failed"; waited += 100) {
    const current = await api(served, "/api/pair?bridge=sh-telegram", bearer)
    refusedJob = current.data.job
    if (refusedJob?.status !== "failed") await sleep(100)
  }
  check("pairing refuses a chat that is not the bridge bot", refusedJob?.status === "failed" && /bot/.test(refusedJob?.message ?? ""), refusedJob)
  fake.pairingBot = true

  await served.stop()

  console.log("bbctl")
  const bbctlScript = join(work, "bbctl")
  writeFileSync(
    bbctlScript,
    `#!/usr/bin/env node\nconst a=process.argv.slice(2)\nif(a[0]==="whoami"){console.log("bbctl test user");process.exit(0)}\nif(a[0]==="login"){process.stdout.write("Enter code: ");process.stdin.once("data",(d)=>{console.log("logged in as "+d.toString().trim());process.exit(0)})}\n`,
  )
  chmodSync(bbctlScript, 0o755)
  const withBbctl = await startServe({ BBCTL_BIN: bbctlScript })
  const status = await api(withBbctl, "/api/bbctl", bearer)
  check("bbctl whoami via BBCTL_BIN", status.status === 200 && status.data.available === true && status.data.signedIn === true, status)
  const bbStart = await api(withBbctl, "/api/bbctl/login/start", { ...bearer, method: "POST", body: { email: "me@example.com" } })
  check("bbctl login asks for the code", bbStart.status === 200 && /code/i.test(bbStart.data.output ?? ""), bbStart)
  const bbCode = await api(withBbctl, "/api/bbctl/login/code", { ...bearer, method: "POST", body: { code: "654321" } })
  check("bbctl code completes and is redacted", bbCode.status === 200 && bbCode.data.status === "ok" && !String(bbCode.data.output).includes("654321"), bbCode)
  await withBbctl.stop()

  console.log("bbctl EPIPE")
  const epipeScript = join(work, "bbctl-epipe")
  writeFileSync(epipeScript, `#!/usr/bin/env node\nconst a=process.argv.slice(2)\nif(a[0]==="whoami"){process.exit(1)}\nif(a[0]==="login"){process.exit(1)}\n`)
  chmodSync(epipeScript, 0o755)
  const withEpipe = await startServe({ BBCTL_BIN: epipeScript })
  const epipeStart = await api(withEpipe, "/api/bbctl/login/start", { ...bearer, method: "POST", body: { email: "me@example.com" } })
  check("bbctl start survives an early exit", epipeStart.status === 200, epipeStart)
  const epipeCode = await api(withEpipe, "/api/bbctl/login/code", { ...bearer, method: "POST", body: { code: "123456" } })
  check("bbctl EPIPE is a failed result, not a crash", epipeCode.status === 200 && epipeCode.data.status === "failed", epipeCode)
  await withEpipe.stop()

  console.log("rate limits and X-Forwarded-For")
  const xffServed = await startServe()
  let xffLimited = false
  for (let attempt = 0; attempt < 12; attempt++) {
    const response = await api(xffServed, "/api/login", { method: "POST", body: { password: "nope" }, origin: xffServed.url, xff: `10.0.0.${attempt}` })
    if (response.status === 429) xffLimited = true
  }
  check("X-Forwarded-For is ignored without BEEPER_TRUST_PROXY", xffLimited)
  await xffServed.stop()
  const trustServed = await startServe({ BEEPER_TRUST_PROXY: "1" })
  let trustLimited = false
  for (let attempt = 0; attempt < 12; attempt++) {
    const response = await api(trustServed, "/api/login", { method: "POST", body: { password: "nope" }, origin: trustServed.url, xff: `10.0.1.${attempt}` })
    if (response.status === 429) trustLimited = true
  }
  check("BEEPER_TRUST_PROXY=1 uses the rightmost X-Forwarded-For hop", !trustLimited)
  await trustServed.stop()

  const codeServed = await startServe()
  let codeLimited = false
  for (let attempt = 0; attempt < 12; attempt++) {
    const response = await api(codeServed, "/api/setup/login/code", { ...bearer, method: "POST", body: { setupRequestID: "setup-1", code: "000000" } })
    if (response.status === 429) codeLimited = true
  }
  check("code submission endpoints are rate-limited", codeLimited)
  await codeServed.stop()

  console.log("UI disabled")
  const noUi = await startServe({ BEEPER_UI: "0" })
  check("UI route is 404", (await fetch(`${noUi.url}/`)).status === 404)
  check("login route is 404", (await api(noUi, "/api/login", { method: "POST", body: { password: "ui-password" } })).status === 404)
  check("/api/status still works with bearer", (await api(noUi, "/api/status", bearer)).status === 200)
  await noUi.stop()
} catch (error) {
  check(`no exceptions: ${String((error as Error)?.stack ?? error)}`, false)
} finally {
  for (const child of children) {
    if (child.exitCode === null) {
      child.kill("SIGKILL")
    }
  }
  fake.stop()
  rmSync(work, { recursive: true, force: true })
}

console.log(`\n${passed} ok, ${failed} failed`)
process.exit(failed ? 1 : 0)
