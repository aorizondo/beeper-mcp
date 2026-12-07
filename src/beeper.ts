/**
 * The Beeper Client API (v1): REST calls and the shapes that matter to this server.
 *
 * Everything is under `${BEEPER_URL}/v1` with `Authorization: Bearer <token>`. The token is
 * never logged or included in an error. Requests time out (30 s; 120 s for uploads) and a 429
 * is retried once after a short pause, since Beeper sends no Retry-After.
 */

export interface BeeperAttachment {
  readonly id?: string
  readonly type?: string
  readonly srcURL?: string
  readonly mimeType?: string
  readonly fileName?: string
  readonly fileSize?: number
  readonly isGif?: boolean
  readonly isSticker?: boolean
  readonly isVoiceNote?: boolean
  readonly duration?: number
  readonly transcription?: { readonly transcription?: string }
  readonly size?: { readonly width?: number; readonly height?: number }
}

export interface BeeperReaction {
  readonly id?: string
  readonly reactionKey?: string
  readonly imgURL?: string
  readonly participantID?: string
  readonly emoji?: boolean
}

export interface BeeperMessage {
  readonly id?: string
  readonly chatID?: string
  readonly accountID?: string
  readonly senderID?: string
  readonly senderName?: string
  readonly timestamp?: string
  readonly sortKey?: string
  readonly type?: string
  readonly text?: string
  readonly fullTitle?: string
  readonly editedTimestamp?: string
  readonly isSender?: boolean
  readonly sendStatus?: string
  readonly isHidden?: boolean
  readonly isDeleted?: boolean
  readonly attachments?: BeeperAttachment[]
  readonly isUnread?: boolean
  readonly linkedMessageID?: string
  readonly mentions?: string[] | null
  readonly links?: unknown[]
  readonly reactions?: BeeperReaction[]
}

export interface BeeperParticipant {
  readonly id?: string
  readonly username?: string
  readonly fullName?: string
  readonly phoneNumber?: string
  readonly email?: string
  readonly isSelf?: boolean
  readonly cannotMessage?: boolean
}

export interface BeeperChat {
  readonly id?: string
  readonly localChatID?: string | null
  readonly accountID?: string
  readonly network?: string
  readonly title?: string
  readonly description?: string | null
  readonly type?: string
  readonly isReadOnly?: boolean
  readonly participants?: { readonly items?: BeeperParticipant[]; readonly hasMore?: boolean; readonly total?: number }
  readonly lastActivity?: string
  readonly unreadCount?: number
  readonly unreadMentionsCount?: number
  readonly isArchived?: boolean
  readonly isMarkedUnread?: boolean
  readonly isMuted?: boolean
  readonly isPinned?: boolean
  readonly isLowPriority?: boolean
  readonly labels?: unknown[]
  readonly mergedIntoChatID?: string | null
  readonly preview?: BeeperMessage
}

export interface BeeperAccount {
  readonly accountID: string
  readonly loginID?: string
  readonly network?: string
  readonly status?: string
  readonly statusText?: string
  readonly user?: BeeperParticipant
  readonly bridge?: { readonly id?: string; readonly type?: string; readonly provider?: string }
}

export interface BeeperPage<T> {
  readonly items: T[]
  readonly hasMore: boolean
  readonly oldestCursor: string | null
  readonly newestCursor: string | null
}

export interface BeeperServerInfo {
  readonly app?: { readonly name?: string; readonly version?: string; readonly bundle_id?: string }
  readonly platform?: { readonly os?: string; readonly arch?: string; readonly release?: string }
  readonly server?: Record<string, unknown>
}

export type QueryValue = string | number | boolean | readonly string[] | undefined

export class BeeperError extends Error {
  readonly status: number
  readonly code?: string
  readonly detail?: string

  constructor(message: string, status: number, code?: string, detail?: string) {
    super(message)
    this.name = "BeeperError"
    this.status = status
    this.code = code
    this.detail = detail
  }

  get forbidden(): boolean {
    return this.status === 401 || this.status === 403
  }
}

interface RequestOptions {
  readonly query?: Record<string, QueryValue>
  readonly body?: unknown
  readonly timeoutMs?: number
  readonly retryRateLimit?: boolean
  readonly signal?: AbortSignal
}

export class BeeperClient {
  readonly #baseUrl: string
  readonly #token: string

  constructor(config: { baseUrl: string; token: string }) {
    this.#baseUrl = config.baseUrl
    this.#token = config.token
  }

  // --- read -----------------------------------------------------------------

  info(signal?: AbortSignal): Promise<BeeperServerInfo> {
    return this.#get<BeeperServerInfo>("/v1/info", undefined, signal)
  }

  accounts(signal?: AbortSignal): Promise<BeeperAccount[]> {
    return this.#get<BeeperAccount[]>("/v1/accounts", undefined, signal)
  }

  listChats(query: { cursor?: string; direction?: "before" | "after"; limit?: number; accountIDs?: readonly string[] } = {}) {
    return this.#get<BeeperPage<BeeperChat>>("/v1/chats", query)
  }

  searchChats(
    query: {
      cursor?: string
      direction?: "before" | "after"
      inbox?: boolean
      labelID?: string
      unreadOnly?: boolean
      limit?: number
      type?: "single" | "group"
      query?: string
      scope?: string
      lastActivityBefore?: string
      lastActivityAfter?: string
      accountIDs?: readonly string[]
      includeMuted?: boolean
    } = {},
  ) {
    return this.#get<BeeperPage<BeeperChat>>("/v1/chats/search", query)
  }

  /** `chatID` may be either the stable ID or the installation's short localChatID. */
  getChat(chatID: string, maxParticipantCount?: number, signal?: AbortSignal): Promise<BeeperChat> {
    return this.#get<BeeperChat>(`/v1/chats/${encodeURIComponent(chatID)}`, { maxParticipantCount }, signal)
  }

  search(query: string): Promise<{ results: { chats: BeeperChat[]; in_groups: BeeperChat[]; messages: unknown } }> {
    return this.#get("/v1/search", { query })
  }

  listMessages(chatID: string, query: { cursor?: string; direction?: "before" | "after" } = {}) {
    return this.#get<BeeperPage<BeeperMessage>>(`/v1/chats/${encodeURIComponent(chatID)}/messages`, query)
  }

  getMessage(chatID: string, messageID: string): Promise<BeeperMessage> {
    return this.#get<BeeperMessage>(`/v1/chats/${encodeURIComponent(chatID)}/messages/${encodeURIComponent(messageID)}`)
  }

  searchMessages(
    query: {
      query?: string
      cursor?: string
      direction?: "before" | "after"
      chatIDs?: readonly string[]
      accountIDs?: readonly string[]
      chatType?: "single" | "group"
      mediaTypes?: readonly string[]
      sender?: string
      dateAfter?: string
      dateBefore?: string
      limit?: number
      excludeLowPriority?: boolean
      includeMuted?: boolean
    } = {},
    signal?: AbortSignal,
  ) {
    return this.#get<BeeperPage<BeeperMessage> & { chats: Record<string, BeeperChat> }>("/v1/messages/search", query, signal)
  }

  searchContacts(accountID: string, query: string): Promise<{ items: BeeperParticipant[] }> {
    return this.#get(`/v1/accounts/${encodeURIComponent(accountID)}/contacts`, { query })
  }

  listLabels(): Promise<Array<{ id: string; name: string }>> {
    return this.#get("/v1/labels")
  }

  // --- setup and bridges ----------------------------------------------------

  appSetup(): Promise<Record<string, unknown>> {
    return this.#get("/v1/app/setup")
  }

  appSetupStart(): Promise<{ setupRequestID: string; signInMethods: string[] }> {
    return this.#post("/v1/app/setup/start", {})
  }

  appSetupEmail(setupRequestID: string, email: string): Promise<unknown> {
    return this.#post("/v1/app/setup/email", { setupRequestID, email })
  }

  appSetupResponse(setupRequestID: string, response: string): Promise<Record<string, unknown>> {
    return this.#post("/v1/app/setup/response", { setupRequestID, response })
  }

  setupRecoveryKey(recoveryKey: string): Promise<unknown> {
    return this.#post("/v1/app/setup/verification/recovery-key", { recoveryKey })
  }

  setupRecoveryKeyReset(existingRecoveryKey?: string): Promise<unknown> {
    return this.#post("/v1/app/setup/verification/recovery-key/reset", existingRecoveryKey ? { existingRecoveryKey } : {})
  }

  setupRecoveryKeyResetConfirm(recoveryKey: string): Promise<unknown> {
    return this.#post("/v1/app/setup/verification/recovery-key/reset/confirm", { recoveryKey })
  }

  listVerifications(): Promise<{ items: Array<Record<string, unknown>> }> {
    return this.#get("/v1/app/setup/verifications")
  }

  startVerification(input: { purpose?: "login" | "device"; userID?: string } = {}): Promise<unknown> {
    return this.#post("/v1/app/setup/verifications", input)
  }

  getVerification(verificationID: string): Promise<Record<string, unknown>> {
    return this.#get(`/v1/app/setup/verifications/${encodeURIComponent(verificationID)}`)
  }

  verificationAction(verificationID: string, action: string, body: Record<string, unknown> = {}): Promise<unknown> {
    return this.#post(`/v1/app/setup/verifications/${encodeURIComponent(verificationID)}/${action}`, body)
  }

  verificationQrScan(data: string): Promise<unknown> {
    return this.#post("/v1/app/setup/verifications/qr/scan", { data })
  }

  listBridges(): Promise<{ items: Array<Record<string, unknown>> }> {
    return this.#get("/v1/bridges")
  }

  getBridge(bridgeID: string): Promise<Record<string, unknown>> {
    return this.#get(`/v1/bridges/${encodeURIComponent(bridgeID)}`)
  }

  bridgeCapabilities(bridgeID: string): Promise<Record<string, unknown>> {
    return this.#get(`/v1/bridges/${encodeURIComponent(bridgeID)}/capabilities`)
  }

  bridgeLoginFlows(bridgeID: string): Promise<{ items: Array<Record<string, unknown>> }> {
    return this.#get(`/v1/bridges/${encodeURIComponent(bridgeID)}/login-flows`)
  }

  createLoginSession(
    bridgeID: string,
    input: { flowID?: string; loginID?: string; accountID?: string } = {},
  ): Promise<Record<string, unknown>> {
    return this.#post(`/v1/bridges/${encodeURIComponent(bridgeID)}/login-sessions`, input)
  }

  getLoginSession(bridgeID: string, loginSessionID: string): Promise<Record<string, unknown>> {
    return this.#get(`/v1/bridges/${encodeURIComponent(bridgeID)}/login-sessions/${encodeURIComponent(loginSessionID)}`)
  }

  cancelLoginSession(bridgeID: string, loginSessionID: string): Promise<Record<string, unknown>> {
    return this.#request("DELETE", `/v1/bridges/${encodeURIComponent(bridgeID)}/login-sessions/${encodeURIComponent(loginSessionID)}`)
  }

  submitLoginStep(
    bridgeID: string,
    loginSessionID: string,
    stepID: string,
    input: { type: string; fields?: Record<string, string>; source?: string; lastURL?: string },
  ): Promise<Record<string, unknown>> {
    return this.#post(
      `/v1/bridges/${encodeURIComponent(bridgeID)}/login-sessions/${encodeURIComponent(loginSessionID)}/steps/${encodeURIComponent(stepID)}`,
      input,
    )
  }

  listBridgeLogins(bridgeID: string): Promise<{ items: Array<Record<string, unknown>> }> {
    return this.#get(`/v1/bridges/${encodeURIComponent(bridgeID)}/logins`)
  }

  removeBridgeLogin(bridgeID: string, loginID: string, scope: "current-device" | "all-devices"): Promise<unknown> {
    return this.#post(`/v1/bridges/${encodeURIComponent(bridgeID)}/logins/${encodeURIComponent(loginID)}/remove`, { scope })
  }

  downloadAsset(url: string): Promise<{ srcURL?: string; error?: string }> {
    return this.#post("/v1/assets/download", { url }, { timeoutMs: 60_000 })
  }

  uploadBase64(content: string, fileName?: string, mimeType?: string): Promise<UploadedAsset> {
    return this.#post(
      "/v1/assets/upload/base64",
      { content, ...(fileName ? { fileName } : {}), ...(mimeType ? { mimeType } : {}) },
      { timeoutMs: 120_000 },
    )
  }

  async uploadFileBytes(bytes: Uint8Array, fileName?: string, mimeType?: string): Promise<UploadedAsset> {
    const form = new FormData()
    form.append("file", new Blob([bytes]), fileName || "file.bin")
    if (fileName) form.append("fileName", fileName)
    if (mimeType) form.append("mimeType", mimeType)
    return this.#request<UploadedAsset>("POST", "/v1/assets/upload", { body: form, timeoutMs: 120_000 })
  }

  // --- write ----------------------------------------------------------------

  sendMessage(chatID: string, input: SendMessageInput): Promise<{ chatID: string; pendingMessageID: string }> {
    return this.#post(`/v1/chats/${encodeURIComponent(chatID)}/messages`, input)
  }

  editMessage(chatID: string, messageID: string, text: string): Promise<unknown> {
    return this.#request("PUT", `/v1/chats/${encodeURIComponent(chatID)}/messages/${encodeURIComponent(messageID)}`, { body: { text } })
  }

  deleteMessage(chatID: string, messageID: string, forEveryone?: boolean): Promise<unknown> {
    return this.#request("DELETE", `/v1/chats/${encodeURIComponent(chatID)}/messages/${encodeURIComponent(messageID)}`, {
      query: { forEveryone },
    })
  }

  addReaction(chatID: string, messageID: string, reactionKey: string, transactionID?: string): Promise<unknown> {
    return this.#post(`/v1/chats/${encodeURIComponent(chatID)}/messages/${encodeURIComponent(messageID)}/reactions`, {
      reactionKey,
      ...(transactionID ? { transactionID } : {}),
    })
  }

  removeReaction(chatID: string, messageID: string, reactionKey: string): Promise<unknown> {
    return this.#request(
      "DELETE",
      `/v1/chats/${encodeURIComponent(chatID)}/messages/${encodeURIComponent(messageID)}/reactions/${encodeURIComponent(reactionKey)}`,
    )
  }

  markRead(chatID: string, messageID?: string): Promise<BeeperChat> {
    return this.#post(`/v1/chats/${encodeURIComponent(chatID)}/read`, messageID ? { messageID } : {})
  }

  markUnread(chatID: string, messageID?: string): Promise<BeeperChat> {
    return this.#post(`/v1/chats/${encodeURIComponent(chatID)}/unread`, messageID ? { messageID } : {})
  }

  updateChat(chatID: string, input: UpdateChatInput): Promise<BeeperChat> {
    return this.#request("PATCH", `/v1/chats/${encodeURIComponent(chatID)}`, { body: input })
  }

  archiveChat(chatID: string, archived = true): Promise<unknown> {
    return this.#post(`/v1/chats/${encodeURIComponent(chatID)}/archive`, { archived })
  }

  setChatReminder(chatID: string, reminder: { remindAt: string; dismissOnIncomingMessage?: boolean }): Promise<unknown> {
    return this.#post(`/v1/chats/${encodeURIComponent(chatID)}/reminders`, { reminder })
  }

  clearChatReminder(chatID: string): Promise<unknown> {
    return this.#request("DELETE", `/v1/chats/${encodeURIComponent(chatID)}/reminders`)
  }

  startChat(input: StartChatInput): Promise<BeeperChat & { chatID?: string; status?: string }> {
    return this.#post("/v1/chats/start", input)
  }

  focusApp(input: FocusAppInput = {}): Promise<unknown> {
    return this.#post("/v1/focus", input)
  }

  // --- plumbing -------------------------------------------------------------

  #get<T>(path: string, query?: Record<string, QueryValue>, signal?: AbortSignal): Promise<T> {
    return this.#request<T>("GET", path, { query, ...(signal ? { signal } : {}) })
  }

  #post<T>(path: string, body?: unknown, options: { timeoutMs?: number } = {}): Promise<T> {
    return this.#request<T>("POST", path, { body, ...options })
  }

  async #request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const url = this.#url(path, options.query)
    const headers: Record<string, string> = { Accept: "application/json", Authorization: `Bearer ${this.#token}` }
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 30_000)
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
    const init: RequestInit = { method, headers, signal }
    if (options.body !== undefined) {
      if (options.body instanceof FormData) init.body = options.body
      else {
        headers["Content-Type"] = "application/json"
        init.body = JSON.stringify(options.body)
      }
    }
    const response = await fetch(url, init)
    const text = await response.text()
    if (response.status === 429 && options.retryRateLimit !== false) {
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      return this.#request<T>(method, path, { ...options, retryRateLimit: false })
    }
    if (!response.ok) throw errorFrom(response, text)
    if (text.length === 0) return undefined as T
    try {
      return JSON.parse(text) as T
    } catch {
      throw new BeeperError(`Beeper returned a non-JSON response (${response.status})`, response.status, undefined, text.slice(0, 300))
    }
  }

  #url(path: string, query: Record<string, QueryValue> = {}): string {
    const url = new URL(`${this.#baseUrl}${path}`)
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined) continue
      if (Array.isArray(value)) for (const item of value) url.searchParams.append(key, item)
      else url.searchParams.set(key, String(value))
    }
    return url.toString()
  }
}

export interface UploadedAsset {
  readonly uploadID: string
  readonly srcURL?: string
  readonly fileName?: string
  readonly mimeType?: string
  readonly fileSize?: number
  readonly width?: number
  readonly height?: number
  readonly duration?: number
  readonly error?: string
}

export interface SendMessageInput {
  readonly text?: string
  readonly replyToMessageID?: string
  readonly attachment?: {
    readonly uploadID: string
    readonly mimeType?: string
    readonly fileName?: string
    readonly type?: string
    readonly size?: { readonly width: number; readonly height: number }
    readonly duration?: number
  }
}

export interface UpdateChatInput {
  readonly draft?: { readonly text: string; readonly attachments?: Record<string, unknown> } | null
  readonly title?: string | null
  readonly description?: string | null
  readonly imgURL?: string | null
  readonly isArchived?: boolean
  readonly isLowPriority?: boolean
  readonly isPinned?: boolean
  readonly isMuted?: boolean
  readonly messageExpirySeconds?: number | null
}

export interface StartChatInput {
  readonly accountID: string
  readonly user: {
    readonly id?: string
    readonly username?: string
    readonly phoneNumber?: string
    readonly email?: string
    readonly fullName?: string
  }
  readonly messageText?: string
  readonly allowInvite?: boolean
}

export interface FocusAppInput {
  readonly chatID?: string
  readonly messageID?: string
  readonly draftText?: string
  readonly draftAttachmentPath?: string
}

function errorFrom(response: Response, text: string): BeeperError {
  let code: string | undefined
  let message = ""
  try {
    const body = JSON.parse(text) as { error?: unknown; code?: unknown; message?: unknown }
    if (typeof body.code === "string") code = body.code
    if (typeof body.message === "string") message = body.message
    else if (typeof body.error === "string") message = body.error
  } catch {
    // Not JSON: keep the raw text in the detail.
  }
  const summary = message || response.statusText || "request failed"
  return new BeeperError(`Beeper ${response.status}: ${summary}`, response.status, code, text.slice(0, 300))
}
