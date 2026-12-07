/**
 * End to end over stdio: the built server (`node dist/src/index.js`, run `npm run build` first),
 * the official MCP client in the 2026-07-28 era, and a fake Beeper on loopback. No real Beeper
 * is contacted. The fake's WebSocket lets the test push frames at the moment it wants.
 */

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"
import { z } from "zod"
import { encodeCursor } from "../src/events.js"
import { startFakeBeeper, type FakeBeeper, type FakeMessage } from "./fake-beeper.js"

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
const until = async (ok: () => boolean, ms = 5000) => {
  for (let waited = 0; waited < ms && !ok(); waited += 25) await sleep(25)
  return ok()
}

const ROOT = new URL("..", import.meta.url).pathname
const fake = startFakeBeeper()

const workspace = mkdtempSync(join(tmpdir(), "beeper-files-"))
const uploadRoot = join(workspace, "allowed")
mkdirSync(uploadRoot)
const insideFile = join(uploadRoot, "inside.txt")
writeFileSync(insideFile, "hi")
const outsideFile = join(workspace, "outside.txt")
writeFileSync(outsideFile, "outside")
const escapeLink = join(uploadRoot, "escape.txt")
symlinkSync(outsideFile, escapeLink)
const bigFile = join(uploadRoot, "big.txt")
writeFileSync(bigFile, "abc")

type Note = { method: string; params: any }

async function connect(env: Record<string, string> = {}) {
  const notes: Note[] = []
  const client = new Client(
    { name: "test", version: "1" },
    {
      capabilities: { extensions: { "io.modelcontextprotocol/events": {} } },
      versionNegotiation: { mode: { pin: "2026-07-28" } },
    } as never,
  )
  client.fallbackNotificationHandler = async (note) => void notes.push(note as never)
  const transport = new StdioClientTransport({
    command: "node",
    args: [join(ROOT, "dist/src/index.js")],
    env: { ...(process.env as Record<string, string>), BEEPER_URL: fake.url, BEEPER_ACCESS_TOKEN: fake.token, ...env },
    stderr: process.env.BM_DEBUG ? "inherit" : "ignore",
  })
  await client.connect(transport)
  return { client, notes }
}

function openStream(client: Client, notes: Note[], params: Record<string, unknown>) {
  const from = notes.length
  const controller = new AbortController()
  void client.request({ method: "events/stream", params } as never, z.any() as never, { signal: controller.signal, timeout: 1e9 } as never).catch(() => undefined)
  const mine = () => notes.slice(from)
  return {
    controller,
    mine,
    events: () => mine().filter((note) => note.method === "notifications/events/event"),
    wait: (predicate: (notes: Note[]) => boolean, ms = 5000) => until(() => predicate(mine()), ms),
  }
}

let sequence = 0
const incoming = (over: Partial<FakeMessage> = {}): FakeMessage => ({
  id: `m-${++sequence}`,
  chatID: "chat-1",
  accountID: "acc-1",
  senderID: "@other:test",
  senderName: "Ana",
  timestamp: new Date().toISOString(),
  sortKey: String(sequence),
  type: "TEXT",
  text: "hola",
  isSender: false,
  ...over,
})

function push(fake: FakeBeeper, entries: FakeMessage[]) {
  fake.push({ type: "message.upserted", seq: 1, ts: new Date().toISOString(), chatID: entries[0]?.chatID, ids: entries.map((entry) => entry.id), entries })
}

const decodeCursorJson = (cursor: string) => JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { t: string; ids: string[] }
const encodeCursorJson = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url")

try {
  console.log("tools")
  const main = await connect()
  const info = main.client.getServerVersion()
  check("server name and instructions", info?.name === "beeper" && /third-party data/i.test(main.client.getInstructions() ?? ""), info)
  const allTools = (await main.client.listTools()).tools
  const names = allTools.map((tool) => tool.name).sort()
  const expected = [
    "add_reaction",
    "archive_chat",
    "clear_chat_reminder",
    "delete_message",
    "download_attachment",
    "edit_message",
    "focus_app",
    "get_accounts",
    "get_chat",
    "get_message",
    "get_state",
    "list_chats",
    "list_labels",
    "list_messages",
    "mark_read",
    "mark_unread",
    "remove_reaction",
    "search",
    "search_chats",
    "search_contacts",
    "search_messages",
    "send_message",
    "set_chat_reminder",
    "start_chat",
    "update_chat",
    "upload_file",
  ]
  check("26 tools", names.join() === expected.join(), names)
  check("read tools are readOnly", allTools.find((tool) => tool.name === "list_chats")?.annotations?.readOnlyHint === true)
  check("send_message is not", allTools.find((tool) => tool.name === "send_message")?.annotations?.readOnlyHint === false)

  const chat = (await main.client.callTool({ name: "get_chat", arguments: { chatID: "local-1" } })) as any
  check("get_chat resolves the local chat ID", JSON.parse(chat.content[0].text).chat.title === "Ana", chat)
  const sent = (await main.client.callTool({ name: "send_message", arguments: { chatID: "chat-1", text: "hola!" } })) as any
  check("send_message hits Beeper", fake.sent[0]?.body.text === "hola!" && JSON.parse(sent.content[0].text).pendingMessageID === "pending-1", {
    sent: fake.sent,
    result: sent,
  })
  const refused = (await main.client.callTool({ name: "send_message", arguments: { chatID: "chat-1" } })) as any
  check("send_message without text or attachment is a tool error", refused.isError === true, refused)
  const uploaded = (await main.client.callTool({ name: "upload_file", arguments: { base64: "aGk=", fileName: "hi.txt" } })) as any
  check("upload_file returns an uploadID", JSON.parse(uploaded.content[0].text).uploadID === "up-1", uploaded)
  const disabled = (await main.client.callTool({ name: "upload_file", arguments: { path: insideFile } })) as any
  check("path uploads are disabled without BEEPER_MCP_UPLOAD_DIR", disabled.isError === true && /BEEPER_MCP_UPLOAD_DIR/.test(disabled.content[0].text), disabled)
  const badDownload = (await main.client.callTool({ name: "download_attachment", arguments: { url: "https://example.com/x" } })) as any
  check("download_attachment only accepts mxc/localmxc", badDownload.isError === true, badDownload)

  console.log("events/list")
  const listed = (await main.client.request({ method: "events/list", params: {} } as never, z.any() as never)) as any
  const eventTypes = (listed as { events: Array<{ name: string; delivery: string[] }> }).events
  check(
    "five push event types",
    eventTypes.length === 5 &&
      eventTypes.every((event) => event.delivery.includes("push")) &&
      eventTypes.map((event) => event.name).sort().join() === "beeper.state,call.incoming,message.edited,message.reaction,message.received",
    listed,
  )

  console.log("events/stream message.received")
  let subscribed = fake.subscriptions()
  const received = openStream(main.client, main.notes, {
    name: "message.received",
    arguments: { chatID: "chat-1" },
    heartbeatMs: 5000,
  })
  check("active arrives first", await received.wait((notes) => notes.length > 0 && notes[0]?.method === "notifications/events/active"), received.mine())
  check("active honours heartbeatMs", received.mine()[0]?.params?.heartbeatMs === 5000, received.mine()[0])
  check("subscribes on the WebSocket", await fake.waitForSubscribed(subscribed + 1))

  const first = incoming({ text: "hola desde WhatsApp" })
  push(fake, [first])
  check(
    "an incoming message becomes an event",
    await received.wait((notes) =>
      notes.some((note) => note.method === "notifications/events/event" && note.params.data.messageID === first.id && note.params.data.text === "hola desde WhatsApp"),
    ),
    received.mine(),
  )
  const event = received.events()[0]
  check("…with stable chatID, metadata and cursor", event?.params.data.chatID === "chat-1" && event?.params.data.chatType === "single" && typeof event?.params.cursor === "string", event)

  push(fake, [incoming({ isSender: true, text: "my own" })])
  push(fake, [first])
  push(fake, [incoming({ type: "REACTION", text: "❤️", linkedMessageID: first.id })])
  push(fake, [incoming({ chatID: "chat-2", text: "other chat" })])
  await sleep(400)
  check("own messages, echoes, reactions and other chats are ignored", received.events().length === 1, received.events())
  check("heartbeat arrives", await received.wait((notes) => notes.some((note) => note.method === "notifications/events/heartbeat"), 7000))
  received.controller.abort()

  console.log("events/stream mentionsOnly, reaction, call, state")
  subscribed = fake.subscriptions()
  const mentions = openStream(main.client, main.notes, { name: "message.received", arguments: { mentionsOnly: true }, heartbeatMs: 5000 })
  await mentions.wait((notes) => notes.some((note) => note.method === "notifications/events/active"))
  await fake.waitForSubscribed(subscribed + 1)
  push(fake, [incoming({ text: "no mention" })])
  await sleep(300)
  check("mentionsOnly drops messages without a mention", mentions.events().length === 0, mentions.events())
  push(fake, [incoming({ text: "@me mira", mentions: ["@self:test"] })])
  check(
    "mentionsOnly lets a mention through",
    await mentions.wait((notes) => notes.some((note) => note.method === "notifications/events/event" && note.params.data.isMention === true)),
    mentions.mine(),
  )
  check("direct mention resolved from /v1/accounts (chat participants were capped at 0)", fake.requests.includes("GET /v1/accounts"))
  mentions.controller.abort()

  subscribed = fake.subscriptions()
  const edits = openStream(main.client, main.notes, { name: "message.edited", arguments: { chatID: "chat-1" }, heartbeatMs: 5000 })
  await edits.wait((notes) => notes.some((note) => note.method === "notifications/events/active"))
  await fake.waitForSubscribed(subscribed + 1)
  const editedAt = new Date().toISOString()
  push(fake, [incoming({ text: "corregido", editedTimestamp: editedAt })])
  check(
    "message.edited carries editedTimestamp",
    await edits.wait((notes) => notes.some((note) => note.method === "notifications/events/event" && note.params.data.editedTimestamp === editedAt)),
    edits.mine(),
  )
  edits.controller.abort()

  subscribed = fake.subscriptions()
  const reactions = openStream(main.client, main.notes, { name: "message.reaction", arguments: {}, heartbeatMs: 5000 })
  await reactions.wait((notes) => notes.some((note) => note.method === "notifications/events/active"))
  await fake.waitForSubscribed(subscribed + 1)
  push(fake, [incoming({ type: "REACTION", text: "🔥", linkedMessageID: first.id })])
  check(
    "message.reaction carries key and target",
    await reactions.wait((notes) => notes.some((note) => note.method === "notifications/events/event" && note.params.data.reactionKey === "🔥" && note.params.data.targetMessageID === first.id)),
    reactions.mine(),
  )
  reactions.controller.abort()

  subscribed = fake.subscriptions()
  const calls = openStream(main.client, main.notes, { name: "call.incoming", arguments: {}, heartbeatMs: 5000 })
  await calls.wait((notes) => notes.some((note) => note.method === "notifications/events/active"))
  await fake.waitForSubscribed(subscribed + 1)
  push(fake, [incoming({ type: "NOTICE", text: "Incoming video call" })])
  check(
    "call.incoming from a notice",
    await calls.wait((notes) => notes.some((note) => note.method === "notifications/events/event" && note.params.data.callType === "video")),
    calls.mine(),
  )
  push(fake, [incoming({ type: "TEXT", text: "Incoming voice call" })])
  await sleep(300)
  check("a TEXT that looks like a call is not call.incoming", calls.events().length === 1, calls.events())
  calls.controller.abort()

  subscribed = fake.subscriptions()
  const state = openStream(main.client, main.notes, { name: "beeper.state", arguments: {}, heartbeatMs: 5000 })
  await state.wait((notes) => notes.some((note) => note.method === "notifications/events/active"))
  await fake.waitForSubscribed(subscribed + 1)
  fake.push({ type: "app.state.updated", seq: 1, ts: new Date().toISOString(), appState: { state: "needs-login" } })
  check(
    "beeper.state",
    await state.wait((notes) => notes.some((note) => note.method === "notifications/events/event" && note.params.data.state === "needs-login")),
    state.mine(),
  )
  state.controller.abort()

  console.log("live timestamps, metadata caps and unknown chats")
  subscribed = fake.subscriptions()
  const live = openStream(main.client, main.notes, { name: "message.received", arguments: {}, heartbeatMs: 5000 })
  await live.wait((notes) => notes.some((note) => note.method === "notifications/events/active"))
  await fake.waitForSubscribed(subscribed + 1)

  const newer = incoming({ chatID: "chat-1", text: "newer" })
  push(fake, [newer])
  await live.wait((notes) => notes.some((note) => note.method === "notifications/events/event" && note.params.data.messageID === newer.id))
  const olderLive = incoming({ chatID: "chat-2", text: "older live", timestamp: new Date(Date.now() - 60_000).toISOString() })
  push(fake, [olderLive])
  check(
    "a live message older than a delivered one is still delivered",
    await live.wait((notes) => notes.some((note) => note.method === "notifications/events/event" && note.params.data.messageID === olderLive.id)),
    live.mine(),
  )
  const beforeStart = incoming({ chatID: "chat-1", text: "before start", timestamp: new Date(Date.now() - 3_600_000).toISOString() })
  push(fake, [beforeStart])
  check(
    "a live message timestamped before the stream started is delivered",
    await live.wait((notes) => notes.some((note) => note.method === "notifications/events/event" && note.params.data.messageID === beforeStart.id)),
    live.mine(),
  )
  const textCall = incoming({ chatID: "chat-1", type: "TEXT", text: "Incoming voice call" })
  push(fake, [textCall])
  check(
    "a TEXT call notice is a normal message.received",
    await live.wait((notes) =>
      notes.some((note) => note.method === "notifications/events/event" && note.params.name === "message.received" && note.params.data.messageID === textCall.id),
    ),
    live.mine(),
  )

  const unknownChat = incoming({ chatID: "chat-missing", text: "no metadata" })
  push(fake, [unknownChat])
  check(
    "unknown chat metadata omits chatType",
    await live.wait((notes) => {
      const event = notes.find((note) => note.method === "notifications/events/event" && note.params.data.messageID === unknownChat.id)
      return event !== undefined && !("chatType" in event.params.data)
    }),
    live.mine(),
  )

  const longChat = { id: "chat-long", accountID: "acc-1", network: "WhatsApp", title: "T".repeat(300), type: "single" }
  fake.push({ type: "chat.upserted", seq: 1, ts: new Date().toISOString(), entries: [longChat] })
  const big = incoming({
    chatID: "chat-long",
    senderName: "N".repeat(300),
    attachments: Array.from({ length: 12 }, () => ({ type: "img", transcription: { transcription: "x".repeat(3000) } })),
  })
  push(fake, [big])
  const capped = await live.wait((notes) => {
    const event = notes.find((note) => note.method === "notifications/events/event" && note.params.data.messageID === big.id)
    return event !== undefined
  })
  const cappedEvent = live.events().find((note) => note.params.data.messageID === big.id)
  check(
    "sender, title, transcription and attachment count are capped",
    capped &&
      cappedEvent?.params.data.senderName.length === 200 &&
      cappedEvent?.params.data.chatTitle.length === 200 &&
      cappedEvent?.params.data.attachments.length === 10 &&
      cappedEvent?.params.data.attachments[0]?.transcription.length === 2000,
    cappedEvent,
  )
  live.controller.abort()

  console.log("resume with a cursor")
  subscribed = fake.subscriptions()
  const before = openStream(main.client, main.notes, { name: "message.received", arguments: { chatID: "chat-1" }, heartbeatMs: 5000 })
  await before.wait((notes) => notes.some((note) => note.method === "notifications/events/active"))
  await fake.waitForSubscribed(subscribed + 1)
  const anchor = incoming({ text: "anchor" })
  push(fake, [anchor])
  await before.wait((notes) => notes.some((note) => note.method === "notifications/events/event" && note.params.data.messageID === anchor.id))
  const cursor = before.events().find((note) => note.params.data.messageID === anchor.id)?.params.cursor as string
  before.controller.abort()
  await sleep(200)

  const missed = incoming({ id: "missed-1", text: "the WS missed this one", timestamp: new Date(Date.now() + 1000).toISOString() })
  fake.missed = [missed]
  subscribed = fake.subscriptions()
  const resumed = openStream(main.client, main.notes, {
    name: "message.received",
    arguments: { chatID: "chat-1" },
    cursor,
    heartbeatMs: 5000,
  })
  await resumed.wait((notes) => notes.some((note) => note.method === "notifications/events/active"))
  await fake.waitForSubscribed(subscribed + 1)
  check(
    "the cursor reconciles the missed message",
    await resumed.wait((notes) => notes.some((note) => note.method === "notifications/events/event" && note.params.data.messageID === "missed-1")),
    resumed.mine(),
  )
  check("…using /v1/messages/search with dateAfter", fake.searches.length > 0 && fake.searches.at(-1)?.get("dateAfter") !== null, fake.searches.at(-1)?.toString())
  push(fake, [missed])
  await sleep(400)
  check(
    "…and the live copy is not delivered twice",
    resumed.events().filter((note) => note.params.data.messageID === "missed-1").length === 1,
    resumed.events(),
  )
  resumed.controller.abort()

  console.log("cursor boundary, bounds and failure")
  const anchorAt = decodeCursorJson(cursor)
  fake.missed = [incoming({ id: "equal-1", text: "exactly at cursor t", timestamp: anchorAt.t })]
  subscribed = fake.subscriptions()
  const equalStream = openStream(main.client, main.notes, {
    name: "message.received",
    arguments: { chatID: "chat-1" },
    cursor: encodeCursorJson({ t: anchorAt.t, ids: [] }),
    heartbeatMs: 5000,
  })
  await equalStream.wait((notes) => notes.some((note) => note.method === "notifications/events/active"))
  await fake.waitForSubscribed(subscribed + 1)
  check(
    "a message exactly at cursor t (not in ids) is recovered",
    await equalStream.wait((notes) => notes.some((note) => note.method === "notifications/events/event" && note.params.data.messageID === "equal-1")),
    equalStream.mine(),
  )
  push(fake, [fake.missed[0]!])
  await sleep(400)
  check(
    "…and its live copy is not delivered twice",
    equalStream.events().filter((note) => note.params.data.messageID === "equal-1").length === 1,
    equalStream.events(),
  )
  equalStream.controller.abort()

  const longIDs = Array.from({ length: 50 }, (_, index) => `beeper:${"x".repeat(250)}:${index}`)
  const encodedLong = encodeCursor({ t: Date.now(), ids: longIDs })
  check("encodeCursor bounds the output to 4096 bytes", Buffer.byteLength(encodedLong, "utf8") <= 4096, Buffer.byteLength(encodedLong, "utf8"))
  const oversizedCursor = encodeCursorJson({ t: new Date().toISOString(), ids: Array.from({ length: 200 }, (_, index) => `beeper:${"y".repeat(100)}:${index}`) })
  check("an oversized but valid cursor is accepted by decodeCursor", Buffer.byteLength(oversizedCursor, "utf8") > 4096)
  fake.missed = []
  subscribed = fake.subscriptions()
  const bounded = openStream(main.client, main.notes, { name: "message.received", arguments: {}, cursor: oversizedCursor, heartbeatMs: 5000 })
  check(
    "…and the stream starts",
    await bounded.wait((notes) => notes.some((note) => note.method === "notifications/events/active")),
    bounded.mine(),
  )
  await fake.waitForSubscribed(subscribed + 1)
  bounded.controller.abort()

  console.log("reconcile failure keeps the stream live")
  fake.missed = []
  fake.searchFailures = 1
  subscribed = fake.subscriptions()
  const degraded = openStream(main.client, main.notes, {
    name: "message.received",
    arguments: { chatID: "chat-1" },
    cursor,
    heartbeatMs: 5000,
  })
  check(
    "the reconcile failure is reported",
    await degraded.wait((notes) => notes.some((note) => note.method === "notifications/events/error")),
    degraded.mine(),
  )
  await fake.waitForSubscribed(subscribed + 1)
  const afterFailure = incoming({ text: "live after a failed reconcile" })
  push(fake, [afterFailure])
  check(
    "live messages keep flowing after a failed reconcile",
    await degraded.wait((notes) => notes.some((note) => note.method === "notifications/events/event" && note.params.data.messageID === afterFailure.id)),
    degraded.mine(),
  )
  const gap = incoming({ id: "gap-1", text: "the failed reconcile retried", timestamp: new Date().toISOString() })
  fake.missed = [gap]
  for (let index = 0; index < 3; index++) fake.push({ type: "error", code: "boom", message: "bad frame" })
  check(
    "the reconcile is retried on the next reconnect",
    await degraded.wait(
      (notes) => notes.some((note) => note.method === "notifications/events/event" && note.params.data.messageID === "gap-1"),
      10000,
    ),
    degraded.mine(),
  )
  degraded.controller.abort()

  console.log("WS protocol errors")
  subscribed = fake.subscriptions()
  const flaky = openStream(main.client, main.notes, { name: "message.received", arguments: {}, heartbeatMs: 5000 })
  await flaky.wait((notes) => notes.some((note) => note.method === "notifications/events/active"))
  await fake.waitForSubscribed(subscribed + 1)
  for (let index = 0; index < 3; index++) fake.push({ type: "error", code: "boom", message: "bad frame" })
  check("three consecutive error frames force a reconnect", await fake.waitForSubscribed(subscribed + 2, 10000))
  flaky.controller.abort()

  console.log("errors")
  try {
    await main.client.request({ method: "events/stream", params: { name: "message.received", arguments: { bogus: true } } } as never, z.any() as never, { timeout: 5000 } as never)
    check("invalid arguments are rejected", false)
  } catch (error) {
    check("invalid arguments are rejected with -32602", (error as { code?: number }).code === -32602, error)
  }
  try {
    await main.client.request({ method: "events/stream", params: { name: "nope" } } as never, z.any() as never, { timeout: 5000 } as never)
    check("unknown event name is rejected", false)
  } catch (error) {
    check("unknown event name is rejected with -32023", (error as { code?: number }).code === -32023, error)
  }

  await main.client.close()

  console.log("read-only mode")
  const readOnly = await connect({ BEEPER_MCP_READONLY: "1" })
  const readNames = (await readOnly.client.listTools()).tools.map((tool) => tool.name)
  check("only the 12 read tools", readNames.length === 12 && !readNames.includes("send_message"), readNames.sort())
  const readChat = (await readOnly.client.callTool({ name: "get_chat", arguments: { chatID: "chat-1" } })) as any
  check("read tools still work", !readChat.isError, readChat)
  await readOnly.client.close()

  console.log("no token")
  const noToken = await connect({ BEEPER_ACCESS_TOKEN: "", BEEPER_TOKEN_FILE: "/nonexistent/beeper-token" })
  const noTokenChat = (await noToken.client.callTool({ name: "get_chat", arguments: { chatID: "chat-1" } })) as any
  check("a missing token is explained", noTokenChat.isError === true && /BEEPER_ACCESS_TOKEN/.test(noTokenChat.content[0].text), noTokenChat)
  await noToken.client.close()

  console.log("token file")
  const tokenFile = join(tmpdir(), `beeper-token-${process.pid}.json`)
  writeFileSync(tokenFile, JSON.stringify({ accessToken: fake.token }))
  const fromFile = await connect({ BEEPER_ACCESS_TOKEN: "", BEEPER_TOKEN_FILE: tokenFile })
  const fromFileChat = (await fromFile.client.callTool({ name: "get_chat", arguments: { chatID: "chat-1" } })) as any
  check("a JSON token file with accessToken works", !fromFileChat.isError, fromFileChat)
  await fromFile.client.close()
  writeFileSync(tokenFile, JSON.stringify({ id: "x", baseURL: fake.url, auth: { accessToken: fake.token, source: "manual" } }))
  const fromTarget = await connect({ BEEPER_ACCESS_TOKEN: "", BEEPER_TOKEN_FILE: tokenFile })
  const fromTargetChat = (await fromTarget.client.callTool({ name: "get_chat", arguments: { chatID: "chat-1" } })) as any
  check("a Beeper CLI target file (auth.accessToken) works", !fromTargetChat.isError, fromTargetChat)
  await fromTarget.client.close()
  rmSync(tokenFile, { force: true })

  console.log("local file allowlist")
  const uploads = await connect({ BEEPER_MCP_UPLOAD_DIR: uploadRoot })
  const allowedUpload = (await uploads.client.callTool({ name: "upload_file", arguments: { path: insideFile } })) as any
  check("an allowed path uploads", !allowedUpload.isError && JSON.parse(allowedUpload.content[0].text).uploadID === "up-file", allowedUpload)
  const traversal = (await uploads.client.callTool({ name: "upload_file", arguments: { path: join(uploadRoot, "..", "outside.txt") } })) as any
  check("traversal outside the upload dir is rejected", traversal.isError === true && /outside/.test(traversal.content[0].text), traversal)
  const symlink = (await uploads.client.callTool({ name: "upload_file", arguments: { path: escapeLink } })) as any
  check("a symlink escaping the upload dir is rejected", symlink.isError === true && /outside/.test(symlink.content[0].text), symlink)
  const directory = (await uploads.client.callTool({ name: "upload_file", arguments: { path: uploadRoot } })) as any
  check("a directory is not a regular file", directory.isError === true && /regular file/.test(directory.content[0].text), directory)
  const badImage = (await uploads.client.callTool({ name: "update_chat", arguments: { chatID: "chat-1", imgURL: outsideFile } })) as any
  check("update_chat.imgURL is allowlisted", badImage.isError === true && /outside/.test(badImage.content[0].text), badImage)
  const badDraft = (await uploads.client.callTool({ name: "focus_app", arguments: { draftAttachmentPath: outsideFile } })) as any
  check("focus_app.draftAttachmentPath is allowlisted", badDraft.isError === true && /outside/.test(badDraft.content[0].text), badDraft)
  await uploads.client.close()

  const limited = await connect({ BEEPER_MCP_UPLOAD_DIR: uploadRoot, BEEPER_MCP_MAX_UPLOAD_BYTES: "2" })
  const tooBig = (await limited.client.callTool({ name: "upload_file", arguments: { path: bigFile } })) as any
  check("BEEPER_MCP_MAX_UPLOAD_BYTES is enforced", tooBig.isError === true && /larger than/.test(tooBig.content[0].text), tooBig)
  await limited.client.close()

  console.log("max replay clamp")
  const replay = await connect({ BEEPER_MCP_MAX_REPLAY_MS: "60000" })
  fake.missed = []
  const oldCursor = encodeCursorJson({ t: new Date(Date.now() - 3_600_000).toISOString(), ids: [] })
  const clamped = openStream(replay.client, replay.notes, {
    name: "message.received",
    arguments: {},
    cursor: oldCursor,
    maxAgeMs: 999_999_999,
    heartbeatMs: 5000,
  })
  check("a clamped maxAgeMs marks the active notification truncated", await clamped.wait((notes) => notes[0]?.method === "notifications/events/active" && notes[0]?.params?.truncated === true), clamped.mine())
  clamped.controller.abort()
  await replay.client.close()
} catch (error) {
  check(`no exceptions: ${String((error as Error)?.stack ?? error)}`, false)
} finally {
  fake.stop()
  rmSync(workspace, { recursive: true, force: true })
}

console.log(`\n${passed} ok, ${failed} failed`)
process.exit(failed ? 1 : 0)
