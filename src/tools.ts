/**
 * The tools: 12 read and 14 write, all over the Beeper Client API. With BEEPER_MCP_READONLY=1
 * only the read tools are registered, so an automation can be given a server that can reply
 * but not be used to change anything else.
 *
 * Results are compact JSON in both `content` and `structuredContent`. Errors are tool errors
 * (`isError: true`), never thrown, so the agent sees what Beeper said.
 */

import type { CallToolResult, McpServer } from "@modelcontextprotocol/server"
import { z } from "zod"
import { BeeperError, type BeeperClient } from "./beeper.js"
import type { Config } from "./config.js"
import { allowLocalFile, readLocalFile } from "./files.js"

export interface Services {
  readonly config: Config
  readonly client: BeeperClient
}

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const
const WRITE_ONCE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const
const DELETE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true } as const

const chatID = z.string().describe("Chat ID; the stable ID or Beeper's short localChatID")

export function createTools(services: Services) {
  return {
    register: (mcp: McpServer) => registerTools(mcp, services),
  }
}

function registerTools(mcp: McpServer, services: Services): void {
  const run = (work: () => Promise<CallToolResult>) => guard(services, work)

  // --- read -----------------------------------------------------------------

  mcp.registerTool(
    "get_state",
    {
      title: "Beeper state",
      description: "Beeper server info (app, platform, server) plus a summary of the connected accounts.",
      inputSchema: z.object({}),
      annotations: READ,
    },
    async () => {
      const [info, accounts] = await Promise.allSettled([services.client.info(), services.client.accounts()])
      const summary =
        accounts.status === "fulfilled"
          ? accounts.value.map((account) => ({
              accountID: account.accountID,
              network: account.network,
              status: account.status,
              statusText: account.statusText,
              user: account.user ? { id: account.user.id, username: account.user.username, fullName: account.user.fullName } : undefined,
            }))
          : []
      if (info.status === "rejected" && accounts.status === "rejected") return failureFrom(info.reason)
      return ok({
        info: info.status === "fulfilled" ? info.value : { error: messageOf(info.reason) },
        accounts: summary,
      })
    },
  )

  mcp.registerTool(
    "get_accounts",
    {
      title: "List accounts",
      description: "The chat accounts configured in Beeper (accountID, network, status, user).",
      inputSchema: z.object({}),
      annotations: READ,
    },
    async () => run(async () => ok({ items: await services.client.accounts() })),
  )

  mcp.registerTool(
    "list_chats",
    {
      title: "List chats",
      description: "Chats ordered by last activity (most recent first), with an optional last-message preview.",
      inputSchema: z.object({
        cursor: z.string().optional().describe("Opaque pagination cursor"),
        direction: z.enum(["before", "after"]).optional().describe("Pagination direction with cursor (default before)"),
        limit: z.number().int().positive().optional().describe("Page size"),
        accountIDs: z.array(z.string()).optional().describe("Only these accounts"),
      }),
      annotations: READ,
    },
    async (args) => run(async () => ok({ ...(await services.client.listChats(args)) })),
  )

  mcp.registerTool(
    "search_chats",
    {
      title: "Search chats",
      description: "Search chats by name, inbox, label, unread state, type, last activity or account.",
      inputSchema: z.object({
        query: z.string().optional().describe("Words to look for in the chat title"),
        cursor: z.string().optional(),
        direction: z.enum(["before", "after"]).optional(),
        inbox: z.boolean().optional().describe("Only the inbox"),
        labelID: z.string().optional(),
        unreadOnly: z.boolean().optional(),
        limit: z.number().int().positive().optional(),
        type: z.enum(["single", "group"]).optional(),
        scope: z.string().optional().describe("Beeper's search scope, when it offers one"),
        lastActivityBefore: z.string().optional().describe("ISO-8601"),
        lastActivityAfter: z.string().optional().describe("ISO-8601"),
        accountIDs: z.array(z.string()).optional(),
        includeMuted: z.boolean().optional(),
      }),
      annotations: READ,
    },
    async (args) => run(async () => ok({ ...(await services.client.searchChats(args)) })),
  )

  mcp.registerTool(
    "get_chat",
    {
      title: "Chat details",
      description: "One chat: title, network, type, participants, unread counts, mute/pin/archive flags and draft.",
      inputSchema: z.object({
        chatID,
        maxParticipantCount: z.number().int().nonnegative().optional().describe("Cap on participants returned"),
      }),
      annotations: READ,
    },
    async (args) => run(async () => ok({ chat: await services.client.getChat(args.chatID, args.maxParticipantCount) })),
  )

  mcp.registerTool(
    "search",
    {
      title: "Unified search",
      description: "Beeper's unified search: top chats, top groups by participant match, and messages.",
      inputSchema: z.object({ query: z.string().describe("What to search for") }),
      annotations: READ,
    },
    async (args) => run(async () => ok({ results: (await services.client.search(args.query)).results })),
  )

  mcp.registerTool(
    "list_messages",
    {
      title: "List messages",
      description: "Messages of one chat, oldest to newest (page with cursor and direction).",
      inputSchema: z.object({
        chatID,
        cursor: z.string().optional().describe("Opaque pagination cursor"),
        direction: z.enum(["before", "after"]).optional().describe("Pagination direction with cursor (default before)"),
      }),
      annotations: READ,
    },
    async (args) => run(async () => ok({ ...(await services.client.listMessages(args.chatID, { cursor: args.cursor, direction: args.direction })) })),
  )

  mcp.registerTool(
    "get_message",
    {
      title: "Get a message",
      description: "One message by ID, with its attachments, reactions and edit timestamp.",
      inputSchema: z.object({ chatID, messageID: z.string().describe("Message ID") }),
      annotations: READ,
    },
    async (args) => run(async () => ok({ message: await services.client.getMessage(args.chatID, args.messageID) })),
  )

  mcp.registerTool(
    "search_messages",
    {
      title: "Search messages",
      description: "Search message text across chats, with date, sender, media-type and priority filters.",
      inputSchema: z.object({
        query: z.string().optional().describe("Literal words the user typed"),
        cursor: z.string().optional(),
        direction: z.enum(["before", "after"]).optional(),
        chatIDs: z.array(z.string()).optional(),
        accountIDs: z.array(z.string()).optional(),
        chatType: z.enum(["single", "group"]).optional(),
        mediaTypes: z.array(z.string()).optional().describe("Attachment media types"),
        sender: z.string().optional().describe("'me', 'others', or a user ID"),
        dateAfter: z.string().optional().describe("ISO-8601, strictly after"),
        dateBefore: z.string().optional().describe("ISO-8601, strictly before"),
        limit: z.number().int().min(1).max(20).optional().describe("Messages per page (max 20)"),
        excludeLowPriority: z.boolean().optional().describe("Default true in Beeper; pass false to include"),
        includeMuted: z.boolean().optional().describe("Default true in Beeper"),
      }),
      annotations: READ,
    },
    async (args) =>
      run(async () => {
        const result = await services.client.searchMessages(args)
        return ok({
          items: result.items,
          hasMore: result.hasMore,
          oldestCursor: result.oldestCursor,
          newestCursor: result.newestCursor,
          chats: result.chats,
        })
      }),
  )

  mcp.registerTool(
    "search_contacts",
    {
      title: "Search contacts",
      description: "Find contacts by name, username, phone or email. Without accountID it searches every connected account.",
      inputSchema: z.object({
        query: z.string().describe("Name, username, phone number or email"),
        accountID: z.string().optional().describe("Only this account"),
      }),
      annotations: READ,
    },
    async (args) =>
      run(async () => {
        const accounts = args.accountID ? [args.accountID] : (await services.client.accounts()).map((account) => account.accountID)
        const results = await Promise.allSettled(accounts.map((accountID) => services.client.searchContacts(accountID, args.query)))
        const items: unknown[] = []
        for (const [index, result] of results.entries()) {
          if (result.status === "fulfilled") items.push(...result.value.items.map((user) => ({ accountID: accounts[index], ...user })))
        }
        if (items.length === 0) {
          const first = results.find((result) => result.status === "rejected")
          if (first && first.status === "rejected") return failureFrom(first.reason)
        }
        return ok({ items })
      }),
  )

  mcp.registerTool(
    "list_labels",
    {
      title: "List labels",
      description: "The labels the user created to organize chats.",
      inputSchema: z.object({}),
      annotations: READ,
    },
    async () => run(async () => ok({ items: await services.client.listLabels() })),
  )

  mcp.registerTool(
    "download_attachment",
    {
      title: "Download an attachment",
      description: "Download a Beeper media URL (mxc:// or localmxc://) to a local file; returns its path (srcURL).",
      inputSchema: z.object({ url: z.string().describe("Attachment srcURL from a message") }),
      annotations: READ,
    },
    async (args) =>
      run(async () => {
        if (!/^(mxc|localmxc):\/\//i.test(args.url)) return failure("download_attachment only accepts mxc:// or localmxc:// URLs.")
        const result = await services.client.downloadAsset(args.url)
        return result.error ? failure(`Beeper could not download it: ${result.error}`) : ok({ ...result })
      }),
  )

  if (services.config.readOnly) return

  // --- write ----------------------------------------------------------------

  mcp.registerTool(
    "send_message",
    {
      title: "Send a message",
      description:
        "Send text and/or one uploaded attachment to a chat, optionally as a reply. Replying to a message from a " +
        "message.received event: use its chatID and messageID as replyToMessageID. Returns chatID and pendingMessageID.",
      inputSchema: z.object({
        chatID,
        text: z.string().optional().describe("Plain text or Markdown"),
        replyToMessageID: z.string().optional().describe("Message ID to reply to"),
        attachment: z
          .object({
            uploadID: z.string().describe("uploadID from upload_file"),
            mimeType: z.string().optional(),
            fileName: z.string().optional(),
            type: z.enum(["image", "video", "audio", "file", "gif", "voice-note", "sticker"]).optional(),
            duration: z.number().optional(),
            size: z.object({ width: z.number(), height: z.number() }).optional(),
          })
          .optional(),
      }),
      annotations: WRITE,
    },
    async (args) =>
      run(async () => {
        if (!args.text && !args.attachment) return failure("send_message needs text, an attachment, or both.")
        return ok(await services.client.sendMessage(args.chatID, { text: args.text, replyToMessageID: args.replyToMessageID, attachment: args.attachment }))
      }),
  )

  mcp.registerTool(
    "upload_file",
    {
      title: "Upload a file",
      description:
        "Upload base64 content, or a local file when BEEPER_MCP_UPLOAD_DIR allows it; returns uploadID for send_message.",
      inputSchema: z.object({
        path: z.string().optional().describe("Local file path (only inside BEEPER_MCP_UPLOAD_DIR)"),
        base64: z.string().optional().describe("File content, base64-encoded"),
        fileName: z.string().optional().describe("Name to give it"),
        mimeType: z.string().optional().describe("MIME type (auto-detected if omitted)"),
      }),
      annotations: WRITE,
    },
    async (args) =>
      run(async () => {
        if (!!args.path === !!args.base64) return failure("upload_file needs exactly one of path or base64.")
        let result
        if (args.path) {
          const checked = await readLocalFile(services.config, args.path, "upload_file")
          if ("error" in checked) return failure(checked.error)
          result = await services.client.uploadFileBytes(checked.bytes, args.fileName, args.mimeType)
        } else {
          result = await services.client.uploadBase64(args.base64!, args.fileName, args.mimeType)
        }
        return result.error ? failure(`Beeper could not upload it: ${result.error}`) : ok({ ...result })
      }),
  )

  mcp.registerTool(
    "edit_message",
    {
      title: "Edit a message",
      description: "Replace the text of a message you sent.",
      inputSchema: z.object({ chatID, messageID: z.string(), text: z.string().min(1).describe("New text") }),
      annotations: WRITE_ONCE,
    },
    async (args) => run(async () => ok({ result: await services.client.editMessage(args.chatID, args.messageID, args.text) })),
  )

  mcp.registerTool(
    "delete_message",
    {
      title: "Delete a message",
      description: "Delete a message, for yourself or (forEveryone) for everyone when the network allows it.",
      inputSchema: z.object({
        chatID,
        messageID: z.string(),
        forEveryone: z.boolean().optional().describe("Also remove it for other participants"),
      }),
      annotations: DELETE,
    },
    async (args) => run(async () => ok({ result: await services.client.deleteMessage(args.chatID, args.messageID, args.forEveryone) })),
  )

  mcp.registerTool(
    "add_reaction",
    {
      title: "Add a reaction",
      description: "React to a message with an emoji, shortcode or custom emoji key.",
      inputSchema: z.object({
        chatID,
        messageID: z.string(),
        reactionKey: z.string().describe("Emoji or shortcode, e.g. ❤️"),
      }),
      annotations: WRITE_ONCE,
    },
    async (args) => run(async () => ok({ result: await services.client.addReaction(args.chatID, args.messageID, args.reactionKey) })),
  )

  mcp.registerTool(
    "remove_reaction",
    {
      title: "Remove a reaction",
      description: "Remove your reaction from a message.",
      inputSchema: z.object({ chatID, messageID: z.string(), reactionKey: z.string() }),
      annotations: WRITE_ONCE,
    },
    async (args) => run(async () => ok({ result: await services.client.removeReaction(args.chatID, args.messageID, args.reactionKey) })),
  )

  mcp.registerTool(
    "mark_read",
    {
      title: "Mark a chat read",
      description: "Mark a chat read, optionally only through a message.",
      inputSchema: z.object({ chatID, messageID: z.string().optional() }),
      annotations: WRITE_ONCE,
    },
    async (args) => run(async () => ok({ chat: await services.client.markRead(args.chatID, args.messageID) })),
  )

  mcp.registerTool(
    "mark_unread",
    {
      title: "Mark a chat unread",
      description: "Mark a chat unread, optionally from a message.",
      inputSchema: z.object({ chatID, messageID: z.string().optional() }),
      annotations: WRITE_ONCE,
    },
    async (args) => run(async () => ok({ chat: await services.client.markUnread(args.chatID, args.messageID) })),
  )

  mcp.registerTool(
    "update_chat",
    {
      title: "Update a chat",
      description: "Change a chat's title, description, avatar, mute, pin, archive, low-priority flag, expiry timer or draft.",
      inputSchema: z.object({
        chatID,
        title: z.string().nullable().optional(),
        description: z.string().nullable().optional(),
        imgURL: z.string().nullable().optional().describe("Local path to a new avatar image (inside BEEPER_MCP_UPLOAD_DIR)"),
        isArchived: z.boolean().optional(),
        isLowPriority: z.boolean().optional(),
        isPinned: z.boolean().optional(),
        isMuted: z.boolean().optional(),
        messageExpirySeconds: z.number().int().nonnegative().nullable().optional(),
        draft: z
          .object({ text: z.string(), attachments: z.record(z.string(), z.unknown()).optional() })
          .nullable()
          .optional()
          .describe("Draft text (and draft attachments keyed by ID), or null to clear it"),
      }),
      annotations: WRITE_ONCE,
    },
    async (args) => {
      const { chatID: id, ...input } = args
      return run(async () => {
        if (typeof input.imgURL === "string") {
          const checked = await allowLocalFile(services.config, input.imgURL, "update_chat.imgURL")
          if ("error" in checked) return failure(checked.error)
          input.imgURL = checked.path
        }
        return ok({ chat: await services.client.updateChat(id, input) })
      })
    },
  )

  mcp.registerTool(
    "archive_chat",
    {
      title: "Archive or unarchive a chat",
      description: "Move a chat to the archive (archived=true) or back to the inbox (false).",
      inputSchema: z.object({ chatID, archived: z.boolean().optional().describe("Default true") }),
      annotations: WRITE_ONCE,
    },
    async (args) => run(async () => ok({ result: await services.client.archiveChat(args.chatID, args.archived ?? true) })),
  )

  mcp.registerTool(
    "set_chat_reminder",
    {
      title: "Set a chat reminder",
      description: "Remind the user about a chat at a time, optionally dismissing it when someone writes.",
      inputSchema: z.object({
        chatID,
        remindAt: z.string().describe("ISO-8601 timestamp"),
        dismissOnIncomingMessage: z.boolean().optional(),
      }),
      annotations: WRITE_ONCE,
    },
    async (args) =>
      run(async () =>
        ok({
          result: await services.client.setChatReminder(args.chatID, {
            remindAt: args.remindAt,
            dismissOnIncomingMessage: args.dismissOnIncomingMessage,
          }),
        }),
      ),
  )

  mcp.registerTool(
    "clear_chat_reminder",
    {
      title: "Clear a chat reminder",
      description: "Remove the reminder of a chat.",
      inputSchema: z.object({ chatID }),
      annotations: DELETE,
    },
    async (args) => run(async () => ok({ result: await services.client.clearChatReminder(args.chatID) })),
  )

  mcp.registerTool(
    "start_chat",
    {
      title: "Start a direct chat",
      description: "Start (or find) a direct chat with a user on an account, optionally sending a first message.",
      inputSchema: z.object({
        accountID: z.string().describe("Account to use, from get_accounts"),
        user: z.object({
          id: z.string().optional(),
          username: z.string().optional(),
          phoneNumber: z.string().optional().describe("E.164 preferred"),
          email: z.string().optional(),
          fullName: z.string().optional().describe("Ranking hint only"),
        }),
        messageText: z.string().optional(),
        allowInvite: z.boolean().optional(),
      }),
      annotations: WRITE,
    },
    async (args) =>
      run(async () => {
        const user = args.user
        if (!user.id && !user.username && !user.phoneNumber && !user.email) return failure("start_chat needs at least one of user.id, user.username, user.phoneNumber or user.email.")
        return ok({ chat: await services.client.startChat({ accountID: args.accountID, user, messageText: args.messageText, allowInvite: args.allowInvite }) })
      }),
  )

  mcp.registerTool(
    "focus_app",
    {
      title: "Focus Beeper",
      description: "Open/focus the Beeper app, optionally on a chat or message, with draft text or an image prefilled.",
      inputSchema: z.object({
        chatID: z.string().optional(),
        messageID: z.string().optional(),
        draftText: z.string().optional(),
        draftAttachmentPath: z.string().optional().describe("Local image path (inside BEEPER_MCP_UPLOAD_DIR)"),
      }),
      annotations: WRITE_ONCE,
    },
    async (args) =>
      run(async () => {
        if (args.draftAttachmentPath) {
          const checked = await allowLocalFile(services.config, args.draftAttachmentPath, "focus_app.draftAttachmentPath")
          if ("error" in checked) return failure(checked.error)
          return ok({ result: await services.client.focusApp({ ...args, draftAttachmentPath: checked.path }) })
        }
        return ok({ result: await services.client.focusApp(args) })
      }),
  )
}

async function guard(services: Services, work: () => Promise<CallToolResult>): Promise<CallToolResult> {
  if (services.config.tokenProblem) return failure(services.config.tokenProblem)
  try {
    return await work()
  } catch (error) {
    return failureFrom(error)
  }
}

function ok(data: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data }
}

function failure(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true }
}

function failureFrom(error: unknown): CallToolResult {
  if (error instanceof BeeperError) {
    return failure(`beeper-mcp: ${error.message}${error.detail ? ` (${error.detail})` : ""}`)
  }
  return failure(`beeper-mcp: ${messageOf(error)}`)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
