/**
 * Configuration, from environment variables only (an MCP client passes them in the server's `env`).
 *
 * | Variable               | Default                  |
 * | ---------------------- | ------------------------ |
 * | BEEPER_URL             | http://127.0.0.1:23373   |
 * | BEEPER_ACCESS_TOKEN    |                          |
 * | BEEPER_TOKEN_FILE      | ~/.config/beeper-token   |
 * | BEEPER_MCP_READONLY    | (off)                    |
 * | BEEPER_MCP_UPLOAD_DIR  | (off: local paths denied) |
 * | BEEPER_MCP_MAX_UPLOAD_BYTES | 104857600 (100 MB)  |
 * | BEEPER_MCP_MAX_REPLAY_MS | 86400000 (24 h)       |
 * | BEEPER_MCP_SETUP       | off (0; 1 or full)       |
 * | BBCTL_BIN              | (bbctl on PATH)          |
 *
 * The token is read at startup (a file read, no network); nothing is called until a tool or a
 * stream asks for it. The file may hold the plain token or JSON with `accessToken`.
 */

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export interface Config {
  /** Base URL without a trailing slash, e.g. http://127.0.0.1:23373. */
  readonly baseUrl: string
  /** WebSocket URL for /v1/ws. */
  readonly wsUrl: string
  readonly token: string
  /** Why there is no token, or null. */
  readonly tokenProblem: string | null
  readonly readOnly: boolean
  /** Directory local files may be read from; undefined disables `path` inputs. */
  readonly uploadDir?: string
  readonly maxUploadBytes: number
  readonly maxReplayMs: number
  /** Setup tools: off, partial (non-destructive) or full. */
  readonly setup: SetupMode
  readonly bbctlBin?: string
  /** Poll interval for WhatsApp pairing (tests set it lower). */
  readonly pairPollMs: number
}

export type SetupMode = "off" | "partial" | "full"

export interface ConfigDefaults {
  readonly setup?: SetupMode
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, defaults: ConfigDefaults = {}): Config {
  const baseUrl = normalizeBaseUrl(env.BEEPER_URL || "http://127.0.0.1:23373")
  const file = env.BEEPER_TOKEN_FILE || join(homedir(), ".config", "beeper-token")
  const direct = (env.BEEPER_ACCESS_TOKEN || "").trim()
  const fromFile = direct ? undefined : readTokenFile(file)
  const token = direct || fromFile?.token || ""
  return {
    baseUrl,
    wsUrl: `${baseUrl.replace(/^http/i, "ws")}/v1/ws`,
    token,
    tokenProblem: token
      ? null
      : direct || fromFile?.found
        ? `BEEPER_ACCESS_TOKEN or ${expandHome(file)} is empty or has no accessToken.`
        : `No Beeper token: set BEEPER_ACCESS_TOKEN or put the token in ${expandHome(file)} (or point BEEPER_TOKEN_FILE at it).`,
    readOnly: env.BEEPER_MCP_READONLY === "1" || env.BEEPER_MCP_READONLY === "true",
    ...(env.BEEPER_MCP_UPLOAD_DIR ? { uploadDir: expandHome(env.BEEPER_MCP_UPLOAD_DIR) } : {}),
    maxUploadBytes: positiveInt(env.BEEPER_MCP_MAX_UPLOAD_BYTES, 100 * 1024 * 1024),
    maxReplayMs: positiveInt(env.BEEPER_MCP_MAX_REPLAY_MS, 24 * 60 * 60 * 1000),
    setup: setupMode(env.BEEPER_MCP_SETUP, defaults.setup ?? "off"),
    ...(env.BBCTL_BIN ? { bbctlBin: expandHome(env.BBCTL_BIN) } : {}),
    pairPollMs: positiveInt(env.BEEPER_MCP_PAIR_POLL_MS, 5_000),
  }
}

function setupMode(value: string | undefined, fallback: SetupMode): SetupMode {
  if (value === "full") return "full"
  if (value === "1" || value === "true") return "partial"
  if (value === "0" || value === "false") return "off"
  return fallback
}

function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, "").replace(/\/v1$/, "")
}

/** The token, or why the file did not provide one. */
function readTokenFile(file: string): { token?: string; found: boolean } {
  let text: string
  try {
    text = readFileSync(expandHome(file), "utf8").trim()
  } catch {
    return { found: false }
  }
  if (!text) return { found: true }
  if (text.startsWith("{")) {
    try {
      // `{accessToken}`, or a Beeper CLI target file (`~/.beeper/targets/*.json`) with `{auth: {accessToken}}`.
      const parsed = JSON.parse(text) as { accessToken?: unknown; auth?: { accessToken?: unknown } }
      const token = typeof parsed.accessToken === "string" ? parsed.accessToken : parsed.auth?.accessToken
      return { token: typeof token === "string" ? token.trim() : undefined, found: true }
    } catch {
      return { found: true }
    }
  }
  return { token: text, found: true }
}

export function expandHome(path: string): string {
  return path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path
}

function positiveInt(value: string | undefined, fallback: number): number {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 ? n : fallback
}
