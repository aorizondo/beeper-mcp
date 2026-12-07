/**
 * Local file access for `upload_file`, `focus_app.draftAttachmentPath` and `update_chat.imgURL`.
 * It is off unless BEEPER_MCP_UPLOAD_DIR is set; with it, only regular files whose real path is
 * inside that directory are allowed (symlinks resolved, so they cannot escape), up to
 * BEEPER_MCP_MAX_UPLOAD_BYTES. Uploads open the file once, fstat it and read from that fd, so a
 * file swapped after the check is not read through a different path.
 */

import { constants } from "node:fs"
import { open, realpath } from "node:fs/promises"
import { sep } from "node:path"
import { expandHome, type Config } from "./config.js"

export interface AllowedFile {
  readonly path: string
}

export interface AllowedUpload extends AllowedFile {
  readonly bytes: Buffer
}

export interface FileProblem {
  readonly error: string
}

export async function allowLocalFile(config: Config, input: string, what: string): Promise<AllowedFile | FileProblem> {
  return checkFile(config, input, what, false)
}

export async function readLocalFile(config: Config, input: string, what: string): Promise<AllowedUpload | FileProblem> {
  return checkFile(config, input, what, true) as Promise<AllowedUpload | FileProblem>
}

async function checkFile(config: Config, input: string, what: string, read: boolean): Promise<AllowedUpload | AllowedFile | FileProblem> {
  if (!config.uploadDir) {
    return { error: `${what}: local paths are disabled. Set BEEPER_MCP_UPLOAD_DIR to a directory to allow them.` }
  }
  let root: string
  try {
    root = await realpath(expandHome(config.uploadDir))
  } catch {
    return { error: `${what}: BEEPER_MCP_UPLOAD_DIR is not accessible.` }
  }
  let path: string
  try {
    path = await realpath(expandHome(input))
  } catch {
    return { error: `${what}: file not found or not accessible.` }
  }
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`
  if (path !== root && !path.startsWith(prefix)) {
    return { error: `${what}: path is outside BEEPER_MCP_UPLOAD_DIR.` }
  }
  let handle
  try {
    // O_NOFOLLOW closes the swap-to-symlink race between realpath and open.
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch {
    return { error: `${what}: cannot open the file.` }
  }
  try {
    const info = await handle.stat()
    if (!info.isFile()) return { error: `${what}: not a regular file.` }
    if (info.size > config.maxUploadBytes) {
      return { error: `${what}: file is larger than BEEPER_MCP_MAX_UPLOAD_BYTES (${config.maxUploadBytes}).` }
    }
    if (!read) return { path }
    const bytes = await handle.readFile()
    if (bytes.length > config.maxUploadBytes) {
      return { error: `${what}: file is larger than BEEPER_MCP_MAX_UPLOAD_BYTES (${config.maxUploadBytes}).` }
    }
    return { path, bytes }
  } catch {
    return { error: `${what}: cannot read the file.` }
  } finally {
    await handle.close().catch(() => undefined)
  }
}
