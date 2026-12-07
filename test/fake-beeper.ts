/**
 * A fake Beeper Client API for the tests: the REST endpoints the server calls and a WebSocket
 * that speaks the protocol (`ready`, `subscriptions.set` -> `subscriptions.updated`, then
 * frames the test pushes).
 */

import type { ServerWebSocket } from "bun"

export interface FakeMessage {
  id: string
  chatID: string
  accountID?: string
  senderID?: string
  senderName?: string
  timestamp: string
  sortKey?: string
  type?: string
  text?: string
  editedTimestamp?: string
  isSender?: boolean
  isHidden?: boolean
  isDeleted?: boolean
  linkedMessageID?: string
  mentions?: string[] | null
  attachments?: unknown[]
  reactions?: unknown[]
}

export interface FakeChat {
  id: string
  localChatID?: string
  accountID?: string
  network?: string
  title?: string
  type?: string
  isMuted?: boolean
  isLowPriority?: boolean
  participants?: { items: Array<{ id: string; fullName?: string; isSelf?: boolean }>; hasMore: boolean; total: number }
}

export interface FakeBeeper {
  url: string
  port: number
  readonly token: string
  /** POST /v1/chats/{id}/messages bodies, in order. */
  readonly sent: Array<{ chatID: string; body: Record<string, unknown> }>
  /** GET /v1/messages/search queries, in order. */
  readonly searches: URLSearchParams[]
  readonly requests: string[]
  /** Messages the REST reconciliation should return (the ones the WS "missed"). */
  missed: FakeMessage[]
  /** The next N GET /v1/messages/search requests fail with 500. */
  searchFailures: number
  /** Chats by ID (also serves short localChatIDs). */
  readonly chats: FakeChat[]
  /** Messages by chat ID, for list_messages and pairing. */
  readonly messagesByChat: Record<string, FakeMessage[]>
  /** App setup state returned by GET /v1/app/setup. */
  setupState: string
  /** Active verifications. */
  readonly verifications: Array<Record<string, unknown>>
  /** Bridge logins per bridge. */
  readonly bridgeLogins: Record<string, Array<Record<string, unknown>>>
  /** Jobs created through /v1/chats/start, for pairing tests. */
  readonly pairingRooms: Set<string>
  /** When false, /v1/chats/start returns a chat without the bridge bot (pairing must refuse). */
  pairingBot: boolean
  /** Frames pushed to connected sockets; a test can add subscribers first. */
  push(frame: unknown): void
  /** Number of `subscriptions.set` received so far. */
  subscriptions(): number
  waitForSubscribed(min: number, ms?: number): Promise<boolean>
  stop(): void
}

const CHAT: FakeChat = {
  id: "chat-1",
  localChatID: "local-1",
  accountID: "acc-1",
  network: "WhatsApp",
  title: "Ana",
  type: "single",
  isMuted: false,
  isLowPriority: false,
  participants: {
    items: [
      { id: "@self:test", fullName: "Me", isSelf: true },
      { id: "@other:test", fullName: "Ana", isSelf: false },
    ],
    hasMore: false,
    total: 2,
  },
}

export function startFakeBeeper(options: { token?: string } = {}): FakeBeeper {
  const token = options.token ?? "test-token"
  const sockets = new Set<ServerWebSocket<unknown>>()
  const sent: Array<{ chatID: string; body: Record<string, unknown> }> = []
  const searches: URLSearchParams[] = []
  const requests: string[] = []
  const chats: FakeChat[] = [CHAT, { ...CHAT, id: "chat-2", localChatID: "local-2", title: "Grupo", type: "group" }]
  const messagesByChat: Record<string, FakeMessage[]> = {}
  const verifications: Array<Record<string, unknown>> = []
  const bridgeLogins: Record<string, Array<Record<string, unknown>>> = {
    "sh-whatsapp": [
      { loginID: "login-1", bridgeID: "sh-whatsapp", accountIDs: ["acc-1"], user: { id: "@self:test", fullName: "Me" }, status: "connected", removeScopes: ["current-device", "all-devices"] },
    ],
  }
  const pairingRooms = new Set<string>()
  const bridges = [
    { id: "sh-whatsapp", type: "whatsapp", provider: "self-hosted", displayName: "WhatsApp (self-hosted)", network: "WhatsApp", activeAccountCount: 0, supportsMultipleAccounts: true, status: "available", accounts: [] },
    { id: "local-whatsapp", type: "whatsapp", provider: "local", displayName: "WhatsApp", network: "WhatsApp", activeAccountCount: 1, supportsMultipleAccounts: true, status: "connected", accounts: [] },
  ]
  let subscriptionCount = 0
  const fake: FakeBeeper = {
    url: "",
    port: 0,
    token,
    sent,
    searches,
    requests,
    missed: [],
    searchFailures: 0,
    chats,
    messagesByChat,
    setupState: "ready",
    verifications,
    bridgeLogins,
    pairingRooms,
    pairingBot: true,
    push: (frame) => {
      const raw = JSON.stringify(frame)
      for (const socket of sockets) socket.send(raw)
    },
    subscriptions: () => subscriptionCount,
    waitForSubscribed: async (min, ms = 5000) => {
      for (let waited = 0; waited < ms; waited += 25) {
        if (subscriptionCount >= min) return true
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      return subscriptionCount >= min
    },
    stop: () => server.stop(true),
  }

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request, srv) {
      const url = new URL(request.url)
      requests.push(`${request.method} ${url.pathname}`)
      // Test-only control channel: the gateway test runs the fake in another process.
      if (url.pathname === "/__push" && request.method === "POST") {
        fake.push(await request.json())
        return Response.json({ ok: true, sockets: sockets.size })
      }
      if (url.pathname === "/v1/ws") {
        if (request.headers.get("authorization") !== `Bearer ${token}`) return new Response("unauthorized", { status: 401 })
        if (srv.upgrade(request)) return undefined
        return new Response("upgrade failed", { status: 400 })
      }
      if (request.headers.get("authorization") !== `Bearer ${token}`) return new Response("unauthorized", { status: 401 })
      if (url.pathname === "/v1/info") {
        return Response.json({ app: { name: "Beeper", version: "test", bundle_id: "fake" }, server: { status: "running", port: url.port } })
      }
      if (url.pathname === "/v1/accounts") {
        return Response.json([{ accountID: "acc-1", network: "WhatsApp", status: "connected", user: { id: "@self:test", fullName: "Me", isSelf: true } }])
      }
      if (url.pathname === "/v1/labels") return Response.json([{ id: "l1", name: "Work" }])
      if (url.pathname === "/v1/app/setup" && request.method === "GET") {
        return Response.json({
          state: fake.setupState,
          ...(fake.setupState === "ready" ? { matrix: { userID: "@self:test", deviceID: "dev-1", homeserver: "https://matrix.test" } } : {}),
          e2ee: { initialized: true, secretStorage: true, crossSigning: true, verified: fake.setupState === "ready" },
        })
      }
      if (url.pathname === "/v1/app/setup/start" && request.method === "POST") {
        return Response.json({ setupRequestID: "setup-1", signInMethods: ["email"] })
      }
      if (url.pathname === "/v1/app/setup/email" && request.method === "POST") return new Response(null, { status: 204 })
      if (url.pathname === "/v1/app/setup/response" && request.method === "POST") {
        const body = (await request.json()) as { response?: string }
        if (body.response !== "123456") return Response.json({ error: "bad code" }, { status: 401 })
        fake.setupState = "needs-verification"
        return Response.json({
          session: { state: "needs-verification", matrix: { userID: "@self:test", deviceID: "dev-1", homeserver: "https://matrix.test" } },
          matrix: { userID: "@self:test", deviceID: "dev-1", homeserver: "https://matrix.test", accessToken: "MUST-NOT-LEAK" },
        })
      }
      if (url.pathname === "/v1/app/setup/verifications" && request.method === "GET") {
        return Response.json({ items: fake.verifications })
      }
      if (url.pathname === "/v1/app/setup/verifications" && request.method === "POST") {
        fake.setupState = "needs-verification"
        fake.verifications.push({
          id: "ver-1",
          purpose: "device",
          direction: "outgoing",
          state: "ready",
          methods: ["qr", "sas"],
          availableActions: ["accept", "sas.start", "cancel"],
          otherDevice: { id: "dev-other", name: "Phone" },
          qr: { data: "beeper://verify/ver-1" },
          sas: { emojis: "🐱 🚀 🍕", decimals: "123 456 789" },
        })
        return Response.json({ verification: fake.verifications.at(-1) })
      }
      if (url.pathname === "/v1/app/setup/verifications/qr/scan" && request.method === "POST") {
        return Response.json({ ok: true })
      }
      const verificationMatch = /^\/v1\/app\/setup\/verifications\/([^/]+)(?:\/(accept|cancel|qr\.confirmScanned|sas\.start|sas\.confirm))?$/.exec(url.pathname)
      if (verificationMatch) {
        const verification = fake.verifications.find((item) => item.id === verificationMatch[1])
        if (!verification) return new Response("not found", { status: 404 })
        if (request.method === "GET") return Response.json(verification)
        const action = verificationMatch[2]
        if (action === "sas.start") {
          verification.state = "sas_ready"
          verification.availableActions = ["sas.confirm", "cancel"]
        } else if (action) {
          verification.state = action === "cancel" ? "cancelled" : "done"
          verification.availableActions = []
        }
        return Response.json({ verification })
      }
      if (url.pathname === "/v1/app/setup/verification/recovery-key" && request.method === "POST") {
        fake.setupState = "ready"
        return Response.json({ ok: true })
      }
      if (url.pathname === "/v1/app/setup/verification/recovery-key/reset" && request.method === "POST") {
        return Response.json({ recoveryKey: "NEW-KEY-123" })
      }
      if (url.pathname === "/v1/app/setup/verification/recovery-key/reset/confirm" && request.method === "POST") {
        return Response.json({ ok: true })
      }
      if (url.pathname === "/v1/bridges" && request.method === "GET") return Response.json({ items: bridges })
      if (/^\/v1\/bridges\/[^/]+\/login-flows$/.test(url.pathname) && request.method === "GET") {
        return Response.json({ items: [{ id: "qr", name: "Scan a QR code" }, { id: "fields", name: "Use fields" }] })
      }
      if (/^\/v1\/bridges\/[^/]+\/logins$/.test(url.pathname) && request.method === "GET") {
        const bridgeID = decodeURIComponent(url.pathname.split("/")[3] ?? "")
        return Response.json({ items: fake.bridgeLogins[bridgeID] ?? [] })
      }
      if (/^\/v1\/bridges\/[^/]+\/logins\/[^/]+\/remove$/.test(url.pathname) && request.method === "POST") {
        return Response.json({ ok: true })
      }
      if (/^\/v1\/bridges\/[^/]+\/login-sessions$/.test(url.pathname) && request.method === "POST") {
        const bridgeID = decodeURIComponent(url.pathname.split("/")[3] ?? "")
        return Response.json({
          loginSessionID: "sess-1",
          bridgeID,
          status: "waiting_for_input",
          currentStep: {
            type: "user_input",
            stepID: "step-1",
            instructions: "Enter the code from the other app.",
            fields: [{ id: "code", type: "text", label: "Code" }],
          },
        })
      }
      const stepMatch = /^\/v1\/bridges\/([^/]+)\/login-sessions\/([^/]+)\/steps\/([^/]+)$/.exec(url.pathname)
      if (stepMatch && request.method === "POST") {
        const bridgeID = decodeURIComponent(stepMatch[1]!)
        const sessionID = decodeURIComponent(stepMatch[2]!)
        const input = (await request.json()) as { fields?: Record<string, string> }
        if (input.fields?.code === "000000") {
          return Response.json({ loginSessionID: sessionID, bridgeID, status: "complete", account: { accountID: "acc-2", network: "WhatsApp", status: "connected" } })
        }
        return Response.json({
          loginSessionID: sessionID,
          bridgeID,
          status: "waiting_for_input",
          currentStep: { type: "user_input", stepID: "step-2", instructions: "Try again.", fields: [{ id: "code", type: "text", label: "Code" }] },
        })
      }
      const sessionMatch = /^\/v1\/bridges\/([^/]+)\/login-sessions\/([^/]+)$/.exec(url.pathname)
      if (sessionMatch) {
        const bridgeID = decodeURIComponent(sessionMatch[1]!)
        const sessionID = decodeURIComponent(sessionMatch[2]!)
        if (request.method === "DELETE") return Response.json({ bridgeID, loginSessionID: sessionID, status: "cancelled" })
        if (request.method === "GET") return Response.json({ loginSessionID: sessionID, bridgeID, status: "complete" })
      }
      if (url.pathname === "/v1/chats/start" && request.method === "POST") {
        const body = (await request.json()) as { user?: { id?: string } }
        const id = body.user?.id ?? ""
        const room = `room-${id.replace(/[^a-z0-9]+/gi, "-")}`
        fake.pairingRooms.add(room)
        const participants = fake.pairingBot ? { items: [{ id, isSelf: false }], hasMore: false, total: 1 } : { items: [], hasMore: false, total: 0 }
        if (!chats.some((candidate) => candidate.id === room)) {
          chats.push({ id: room, accountID: "matrix", network: "Beeper", title: id, type: "single", participants })
        }
        return Response.json({ id: room, chatID: room, accountID: "matrix", network: "Beeper", title: id, type: "single", participants })
      }
      if (url.pathname === "/v1/chats") return Response.json({ items: chats, hasMore: false, oldestCursor: null, newestCursor: null })
      if (url.pathname === "/v1/chats/search") return Response.json({ items: chats, hasMore: false, oldestCursor: null, newestCursor: null })
      if (url.pathname === "/v1/messages/search") {
        searches.push(url.searchParams)
        if (fake.searchFailures > 0) {
          fake.searchFailures--
          return new Response("search unavailable", { status: 500 })
        }
        const after = url.searchParams.get("dateAfter")
        const items = fake.missed.filter((message) => !after || Date.parse(message.timestamp) > Date.parse(after))
        return Response.json({ items, hasMore: false, oldestCursor: null, newestCursor: null, chats: {} })
      }
      if (url.pathname === "/v1/assets/download" && request.method === "POST") {
        return Response.json({ srcURL: "file:///tmp/fake-download" })
      }
      if (url.pathname === "/v1/assets/upload/base64" && request.method === "POST") {
        const body = (await request.json()) as { fileName?: string; mimeType?: string }
        return Response.json({ uploadID: "up-1", fileName: body.fileName ?? "file.bin", mimeType: body.mimeType ?? "application/octet-stream", fileSize: 2 })
      }
      if (url.pathname === "/v1/assets/upload" && request.method === "POST") {
        const form = await request.formData()
        const file = form.get("file")
        const name = typeof file === "object" && file !== null && "name" in file ? String((file as File).name) : "file.bin"
        const size = typeof file === "object" && file !== null && "size" in file ? Number((file as File).size) : 0
        return Response.json({ uploadID: "up-file", fileName: name, fileSize: size })
      }
      const segments = url.pathname.split("/")
      const chatKey = decodeURIComponent(segments[3] ?? "")
      const chat = chats.find((candidate) => candidate.id === chatKey || candidate.localChatID === chatKey)
      if (chat && segments.length === 4) {
        const max = url.searchParams.get("maxParticipantCount")
        if (max === null) return Response.json(chat)
        const limit = Math.max(0, Number(max) || 0)
        return Response.json({
          ...chat,
          participants: chat.participants ? { ...chat.participants, items: chat.participants.items.slice(0, limit) } : undefined,
        })
      }
      if (chat && segments.length === 5 && segments[4] === "messages" && request.method === "GET") {
        return Response.json({ items: fake.messagesByChat[chat.id] ?? [], hasMore: false, oldestCursor: null, newestCursor: null })
      }
      if (chat && segments.length === 5 && segments[4] === "messages" && request.method === "POST") {
        const body = (await request.json()) as Record<string, unknown>
        sent.push({ chatID: chat.id, body })
        const text = String(body.text ?? "")
        const list = fake.messagesByChat[chat.id] ?? []
        list.push({ id: `sent-${sent.length}`, chatID: chat.id, timestamp: new Date().toISOString(), type: "TEXT", text, isSender: true })
        if (/^\+\d{6,15}$/.test(text)) {
          list.push({
            id: "bot-code",
            chatID: chat.id,
            timestamp: new Date(Date.now() + 1000).toISOString(),
            type: "NOTICE",
            text: "<code>V4VN-5Z4E</code> Successfully logged in",
            isSender: false,
          })
        }
        fake.messagesByChat[chat.id] = list
        return Response.json({ chatID: chat.id, pendingMessageID: "pending-1" })
      }
      if (chat && segments.length === 6 && segments[4] === "messages") {
        return Response.json({ id: segments[5], chatID: chat.id, timestamp: new Date().toISOString(), type: "TEXT", text: "fake" })
      }
      return new Response("not found", { status: 404 })
    },
    websocket: {
      open(socket) {
        sockets.add(socket)
        socket.send(JSON.stringify({ type: "ready", seq: 1, ts: new Date().toISOString() }))
      },
      message(socket, raw) {
        let frame: { type?: string }
        try {
          frame = JSON.parse(String(raw)) as { type?: string }
        } catch {
          return
        }
        if (frame.type === "subscriptions.set") {
          subscriptionCount++
          socket.send(JSON.stringify({ type: "subscriptions.updated", requestID: "r1" }))
        }
      },
      close(socket) {
        sockets.delete(socket)
      },
    },
  })

  fake.url = `http://127.0.0.1:${server.port}`
  fake.port = server.port!
  return fake
}
