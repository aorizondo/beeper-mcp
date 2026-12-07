/**
 * Beeper Server setup: sign-in, device verification, bridges and accounts, plus the pieces that
 * only exist in the container (bbctl, self-hosted bridges and WhatsApp pairing over the bridge
 * bot). Used by the MCP setup tools and by `/api/*`.
 *
 * All Beeper operations go through the Client API. `bbctl` is an optional external binary:
 * feature-detected with BBCTL_BIN or PATH, never required.
 */

import { accessSync, constants } from "node:fs"
import { delimiter, join } from "node:path"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import type { BeeperChat, BeeperClient, BeeperPage, BeeperMessage } from "./beeper.js"
import type { Config } from "./config.js"

const LOGIN_TIMEOUT = 120_000
const BBCTL_STATUS_TIMEOUT = 10_000
const PAIR_MAX_MS = 200_000

export interface SetupStatus {
  readonly server?: unknown
  readonly setup?: unknown
  readonly accounts?: unknown
  readonly bridges?: unknown
  readonly bbctl: { readonly available: boolean; readonly signedIn?: boolean; readonly output?: string; readonly error?: string }
}

interface PairJob {
  readonly bridge: string
  readonly phone: string
  readonly startedAt: number
  status: "starting" | "waiting" | "success" | "failed" | "timeout"
  chatID?: string
  code?: string
  message?: string
  updatedAt: number
}

interface BbctlLogin {
  readonly child: ChildProcessWithoutNullStreams
  output: string
  exited: boolean
  timer?: ReturnType<typeof setTimeout>
}

export class SetupService {
  readonly #config: Config
  readonly #client: BeeperClient
  readonly #rooms = new Map<string, string>()
  readonly #pairs = new Map<string, PairJob>()
  #bbctlLogin: BbctlLogin | undefined

  constructor(config: Config, client: BeeperClient) {
    this.#config = config
    this.#client = client
  }

  async status(): Promise<SetupStatus> {
    const [server, setup, accounts, bridges] = await Promise.allSettled([
      this.#client.info(),
      this.#client.appSetup(),
      this.#client.accounts(),
      this.#client.listBridges(),
    ])
    const bbctl = await this.bbctlStatus()
    return {
      server: settled(server),
      setup: settled(setup),
      accounts: settled(accounts),
      bridges: settled(bridges),
      bbctl,
    }
  }

  async loginStart(email: string): Promise<{ setupRequestID: string; signInMethods: string[] }> {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("a valid email is required")
    const start = await this.#client.appSetupStart()
    await this.#client.appSetupEmail(start.setupRequestID, email)
    return start
  }

  async loginSubmitCode(setupRequestID: string, code: string): Promise<unknown> {
    if (!setupRequestID || !code.trim()) throw new Error("setupRequestID and code are required")
    return sanitize(await this.#client.appSetupResponse(setupRequestID, code.trim()))
  }

  async verifications(): Promise<{ items: Array<Record<string, unknown>> }> {
    return this.#client.listVerifications()
  }

  async verification(verificationID: string): Promise<Record<string, unknown>> {
    return this.#client.getVerification(verificationID)
  }

  startVerification(purpose?: "login" | "device", userID?: string): Promise<unknown> {
    return this.#client.startVerification({ ...(purpose ? { purpose } : {}), ...(userID ? { userID } : {}) })
  }

  async verificationAction(verificationID: string, action: string, body: Record<string, unknown> = {}): Promise<unknown> {
    const allowed = ["accept", "cancel", "qr.confirmScanned", "sas.start", "sas.confirm"]
    if (!allowed.includes(action)) throw new Error(`unknown verification action ${action}`)
    return this.#client.verificationAction(verificationID, action, body)
  }

  async verificationQrScan(data: string): Promise<unknown> {
    if (!data.trim()) throw new Error("data is required")
    return this.#client.verificationQrScan(data)
  }

  recoveryKey(recoveryKey: string): Promise<unknown> {
    return this.#client.setupRecoveryKey(recoveryKey)
  }

  recoveryKeyReset(existingRecoveryKey?: string): Promise<unknown> {
    return this.#client.setupRecoveryKeyReset(existingRecoveryKey)
  }

  recoveryKeyResetConfirm(recoveryKey: string): Promise<unknown> {
    return this.#client.setupRecoveryKeyResetConfirm(recoveryKey)
  }

  bridges(): Promise<{ items: Array<Record<string, unknown>> }> {
    return this.#client.listBridges()
  }

  loginFlows(bridgeID: string): Promise<{ items: Array<Record<string, unknown>> }> {
    return this.#client.bridgeLoginFlows(bridgeID)
  }

  createLoginSession(bridgeID: string, input: { flowID?: string; loginID?: string; accountID?: string }): Promise<Record<string, unknown>> {
    return this.#client.createLoginSession(bridgeID, input)
  }

  loginSession(bridgeID: string, loginSessionID: string): Promise<Record<string, unknown>> {
    return this.#client.getLoginSession(bridgeID, loginSessionID)
  }

  cancelLoginSession(bridgeID: string, loginSessionID: string): Promise<Record<string, unknown>> {
    return this.#client.cancelLoginSession(bridgeID, loginSessionID)
  }

  submitLoginStep(
    bridgeID: string,
    loginSessionID: string,
    stepID: string,
    input: { type: string; fields?: Record<string, string>; source?: string; lastURL?: string },
  ): Promise<Record<string, unknown>> {
    const allowed = ["user_input", "cookies", "display_and_wait"]
    if (!allowed.includes(input.type)) throw new Error(`unknown login step type ${input.type}`)
    return this.#client.submitLoginStep(bridgeID, loginSessionID, stepID, input)
  }

  bridgeLogins(bridgeID: string): Promise<{ items: Array<Record<string, unknown>> }> {
    return this.#client.listBridgeLogins(bridgeID)
  }

  removeLogin(bridgeID: string, loginID: string, scope: "current-device" | "all-devices"): Promise<unknown> {
    return this.#client.removeBridgeLogin(bridgeID, loginID, scope)
  }

  // --- WhatsApp pairing over the bridge bot ---------------------------------

  async pairWhatsapp(bridge: string, phone: string, waitMs = 15_000): Promise<PairJob> {
    if (!/^[a-z0-9_-]+$/i.test(bridge)) throw new Error("bridge must be a bridge id like sh-whatsapp")
    if (!/^\+\d{6,15}$/.test(phone)) throw new Error("phone must be international format, e.g. +15551234567")
    const job: PairJob = { bridge, phone, startedAt: Date.now(), updatedAt: Date.now(), status: "starting" }
    this.#pairs.set(bridge, job)
    void this.#runPair(job)
    const until = Date.now() + Math.max(0, Math.min(60_000, waitMs))
    while (job.status === "starting" || (job.status === "waiting" && !job.code && Date.now() < until)) {
      if (Date.now() >= until) break
      await sleep(100)
    }
    return { ...job }
  }

  pairStatus(bridge: string): PairJob | null {
    const job = this.#pairs.get(bridge)
    return job ? { ...job } : null
  }

  async #runPair(job: PairJob): Promise<void> {
    try {
      const chat = await this.#botChat(job.bridge)
      const chatID = chat.id
      if (!chatID) throw new Error("Beeper did not return the bridge bot chat id")
      job.chatID = chatID
      const before = await this.#lastText(chatID)
      await this.#client.sendMessage(chatID, { text: "login phone" })
      await sleep(Math.min(3_000, this.#config.pairPollMs))
      await this.#client.sendMessage(chatID, { text: job.phone })
      job.status = "waiting"
      job.updatedAt = Date.now()
      const deadline = job.startedAt + PAIR_MAX_MS
      while (Date.now() < deadline) {
        await sleep(this.#config.pairPollMs)
        const text = (await this.#lastText(chatID)).trim()
        if (!text) continue
        if (!job.code && /<code>|pairing code/i.test(text)) {
          const inner = /<code>([\s\S]*?)<\/code>/i.exec(text)?.[1] ?? text
          job.code = inner.replace(/<[^>]+>/g, "").trim()
          job.message = text
          job.updatedAt = Date.now()
        }
        if (/Successfully logged in/i.test(text) && job.code) {
          job.status = "success"
          job.message = text
          job.updatedAt = Date.now()
          return
        }
        if (text !== before && /(failed|failed|error|invalid|expired)/i.test(text)) {
          job.status = "failed"
          job.message = text
          job.updatedAt = Date.now()
          return
        }
      }
      job.status = "timeout"
      job.updatedAt = Date.now()
    } catch (error) {
      job.status = "failed"
      job.message = messageOf(error)
      job.updatedAt = Date.now()
    }
  }

  async #botChat(bridge: string): Promise<BeeperChat> {
    const bot = `@${bridge}bot:`
    const saved = this.#rooms.get(bridge)
    if (saved) {
      try {
        const chat = await this.#client.getChat(saved)
        if (isBotChat(chat, bot)) return chat
      } catch {
        // Fall through and look it up again.
      }
      this.#rooms.delete(bridge)
    }
    try {
      const chat = await this.#client.startChat({ accountID: "matrix", user: { id: `${bot}beeper.local` } })
      if (isBotChat(chat, bot)) {
        if (chat.id) this.#rooms.set(bridge, chat.id)
        return chat
      }
    } catch {
      // The bot chat already exists (start answers 404) or start is unsupported: look it up.
    }
    const found = await this.#client.searchChats({ query: `${bridge}bot`, limit: 10 })
    const chat = found.items.find((item) => isBotChat(item, bot))
    if (!chat?.id) throw new Error(`could not find a chat with ${bot}beeper.local (is ${bridge} running?)`)
    this.#rooms.set(bridge, chat.id)
    return chat
  }

  async #lastText(chatID: string): Promise<string> {
    const page: BeeperPage<BeeperMessage> = await this.#client.listMessages(chatID)
    const last = page.items.at(-1)
    return last?.text ?? ""
  }

  // --- bbctl ----------------------------------------------------------------

  bbctlBin(): string | null {
    if (this.#config.bbctlBin) return isExecutable(this.#config.bbctlBin) ? this.#config.bbctlBin : null
    for (const dir of (process.env.PATH ?? "").split(delimiter)) {
      if (!dir) continue
      const candidate = join(dir, "bbctl")
      if (isExecutable(candidate)) return candidate
    }
    return null
  }

  async bbctlStatus(): Promise<SetupStatus["bbctl"]> {
    const bin = this.bbctlBin()
    if (!bin) return { available: false }
    const result = await run(bin, ["whoami"], BBCTL_STATUS_TIMEOUT)
    return {
      available: true,
      signedIn: result.code === 0,
      output: redact(result.output).trim().slice(-2000),
      ...(result.code === 0 ? {} : { error: `bbctl whoami exited with ${result.code}` }),
    }
  }

  async bbctlLoginStart(email: string): Promise<{ started: boolean; output: string }> {
    const bin = this.bbctlBin()
    if (!bin) throw new Error("bbctl is not available here")
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("a valid email is required")
    this.#bbctlLogin?.child.kill()
    const child = spawn(bin, ["login", "--no-desktop", "--email", email], { stdio: ["pipe", "pipe", "pipe"] })
    const login: BbctlLogin = { child, output: "", exited: false }
    this.#bbctlLogin = login
    child.stdin.on("error", () => undefined)
    const collect = (chunk: Buffer) => {
      login.output = (login.output + chunk.toString("utf8")).slice(-8000)
    }
    child.stdout.on("data", collect)
    child.stderr.on("data", collect)
    child.on("exit", () => {
      login.exited = true
      if (login.timer) clearTimeout(login.timer)
    })
    await Promise.race([
      new Promise<void>((resolve) => {
        const check = setInterval(() => {
          if (login.exited || /code|verif|password|[:>]\s*$/i.test(login.output)) {
            clearInterval(check)
            resolve()
          }
        }, 100)
        login.timer = setTimeout(() => {
          clearInterval(check)
          resolve()
        }, 2_000)
      }),
      sleep(2_500),
    ])
    return { started: !login.exited, output: redact(login.output).trim().slice(-4000) }
  }

  async bbctlLoginSubmit(code: string): Promise<{ status: string; output: string }> {
    const login = this.#bbctlLogin
    if (!login || login.exited) {
      this.#bbctlLogin = undefined
      return { status: "failed", output: "bbctl is not waiting for a code (it exited; start it again)." }
    }
    if (!code.trim()) throw new Error("code is required")
    const redactedCode = code.trim()
    try {
      login.child.stdin.write(`${redactedCode}\n`)
    } catch {
      this.#bbctlLogin = undefined
      return { status: "failed", output: redact(login.output).trim().slice(-4000) }
    }
    const result = await waitExit(login.child, LOGIN_TIMEOUT)
    this.#bbctlLogin = undefined
    const output = redact(login.output).replaceAll(redactedCode, "[redacted]").trim().slice(-4000)
    return { status: result.code === 0 ? "ok" : "failed", output }
  }

  close(): void {
    this.#bbctlLogin?.child.kill()
    this.#bbctlLogin = undefined
  }
}

function settled(result: PromiseSettledResult<unknown>): unknown {
  return result.status === "fulfilled" ? result.value : { error: messageOf(result.reason) }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Never hand a Beeper access token to a tool or the browser. */
function sanitize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitize)
  if (value && typeof value === "object") {
    const copy: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      if (key === "accessToken") continue
      copy[key] = sanitize(item)
    }
    return copy
  }
  return value
}

function redact(text: string): string {
  return text.replace(/(accessToken|password|secret)\s*[:=]\s*\S+/gi, "$1: [redacted]")
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

interface RunResult {
  readonly code: number | null
  readonly output: string
}

function run(bin: string, args: string[], timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] })
    let output = ""
    const collect = (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-8000)
    }
    child.stdout.on("data", collect)
    child.stderr.on("data", collect)
    const timer = setTimeout(() => {
      child.kill()
      resolve({ code: null, output })
    }, timeoutMs)
    child.on("exit", (code) => {
      clearTimeout(timer)
      resolve({ code, output })
    })
    child.on("error", (error) => {
      clearTimeout(timer)
      resolve({ code: null, output: `${output}\n${error.message}` })
    })
  })
}

function waitExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<{ code: number | null }> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill()
      resolve({ code: null })
    }, timeoutMs)
    child.on("exit", (code) => {
      clearTimeout(timer)
      resolve({ code })
    })
    child.on("error", () => {
      clearTimeout(timer)
      resolve({ code: null })
    })
  })
}

function isBotChat(chat: BeeperChat, bot: string): boolean {
  if ((chat.id ?? "").includes(bot)) return true
  return (chat.participants?.items ?? []).some((participant) => (participant.id ?? "").includes(bot))
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    ;(timer as { unref?: () => void }).unref?.()
  })
}
