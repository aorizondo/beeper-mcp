/**
 * Optional: the same server behind supergateway over HTTP. Runs `npx -y supergateway@4.4.0` in
 * front of the built stdio server and checks that server/discover advertises the events
 * extension and that an events/stream over HTTP receives one event.
 *
 *   npm run test:gateway
 *
 * Needs bun (for the fake Beeper), node and network access for the first npx download.
 */

import { spawn } from "node:child_process"
import { createServer } from "node:net"
import { join } from "node:path"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { z } from "zod"

const ROOT = new URL("..", import.meta.url).pathname
let passed = 0
let failed = 0
const check = (name, ok, detail) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail)?.slice(0, 700)}`}`)
  }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (ok, ms = 10000) => {
  for (let waited = 0; waited < ms && !ok(); waited += 100) await sleep(100)
  return ok()
}

const port = await new Promise((resolve, reject) => {
  const server = createServer()
  server.on("error", reject)
  server.listen(0, "127.0.0.1", () => {
    const address = server.address()
    server.close(() => resolve(address.port))
  })
})

const children = []
const start = (command, args, env = {}) => {
  const child = spawn(command, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] })
  children.push(child)
  return child
}

let exitCode = 1
try {
  console.log("starting the fake Beeper")
  const fakeProcess = start("bun", ["test/fake-server.ts"])
  let output = ""
  fakeProcess.stdout.on("data", (chunk) => (output += chunk))
  const fakeUp = await until(() => /http:\/\/127\.0\.0\.1:\d+/.test(output), 10000)
  const fakeUrl = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]
  check("fake Beeper is up", fakeUp && Boolean(fakeUrl), output)
  if (!fakeUp || !fakeUrl) throw new Error("the fake Beeper did not start")

  console.log("starting supergateway")
  const gateway = start(
    "npx",
    [
      "-y",
      "supergateway@4.4.0",
      "--stdio",
      `node ${join(ROOT, "dist/src/index.js")}`,
      "--outputTransport",
      "streamableHttp",
      "--stateful",
      "--port",
      String(port),
      "--healthEndpoint",
      "/healthz",
    ],
    { BEEPER_URL: fakeUrl, BEEPER_ACCESS_TOKEN: "test-token", BEEPER_MCP_READONLY: "" },
  )
  let gatewayError = ""
  gateway.stderr.on("data", (chunk) => (gatewayError += chunk))
  let healthy = false
  for (let waited = 0; waited < 60000 && !healthy; waited += 250) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/healthz`)
      healthy = response.ok
    } catch {
      // not listening yet
    }
    if (!healthy) await sleep(250)
  }
  check("supergateway is healthy", healthy, gatewayError.slice(-600))
  if (!healthy) throw new Error("supergateway did not become healthy")

  const notes = []
  const client = new Client(
    { name: "gateway-test", version: "1" },
    { capabilities: { extensions: { "io.modelcontextprotocol/events": {} } }, versionNegotiation: { mode: { pin: "2026-07-28" } } },
  )
  client.fallbackNotificationHandler = async (note) => void notes.push(note)
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)))

  const capabilities = client.getServerCapabilities()
  check(
    "server/discover advertises the events extension",
    capabilities?.extensions?.["io.modelcontextprotocol/events"] !== undefined,
    capabilities,
  )
  const tools = (await client.listTools()).tools.length
  check("26 tools over HTTP", tools === 26, tools)

  const controller = new AbortController()
  void client
    .request({ method: "events/stream", params: { name: "message.received", arguments: { chatID: "chat-1" }, heartbeatMs: 5000 } }, z.any(), {
      signal: controller.signal,
      timeout: 1e9,
    })
    .catch(() => undefined)
  const active = await until(() => notes.some((note) => note.method === "notifications/events/active"), 10000)
  check("events/stream is active over HTTP", active, notes)

  const message = {
    id: "gw-1",
    chatID: "chat-1",
    accountID: "acc-1",
    senderID: "@other:test",
    senderName: "Ana",
    timestamp: new Date().toISOString(),
    type: "TEXT",
    text: "over the gateway",
    isSender: false,
  }
  const pushed = await fetch(`${fakeUrl}/__push`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "message.upserted", seq: 1, ts: new Date().toISOString(), chatID: "chat-1", ids: [message.id], entries: [message] }),
  })
  check("the fake pushed a frame", pushed.ok, pushed.status)
  check(
    "one event arrives over HTTP",
    await until(() => notes.some((note) => note.method === "notifications/events/event" && note.params.data.messageID === "gw-1"), 10000),
    notes,
  )
  controller.abort()
  await client.close()
  exitCode = failed ? 1 : 0
} catch (error) {
  check(`no exceptions: ${String(error?.stack ?? error)}`, false)
} finally {
  for (const child of children.reverse()) {
    try {
      child.kill("SIGTERM")
    } catch {
      // already gone
    }
  }
  await sleep(500)
  for (const child of children) {
    try {
      child.kill("SIGKILL")
    } catch {
      // already gone
    }
  }
}
console.log(`\n${passed} ok, ${failed} failed`)
process.exit(exitCode)
