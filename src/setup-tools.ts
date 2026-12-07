/**
 * Setup/linking tools over the MCP surface (BEEPER_MCP_SETUP=1; serve mode defaults it on).
 * In read-only mode only `setup_status` and `list_bridges` are registered.
 */

import type { CallToolResult, McpServer } from "@modelcontextprotocol/server"
import { z } from "zod"
import type { Config } from "./config.js"
import type { SetupService } from "./setup.js"

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const
const ONCE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const
const DELETE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true } as const

const bridgeID = z.string().describe("Bridge ID, e.g. sh-whatsapp or local-whatsapp")
const sessionID = z.string().describe("Login session ID from link_account_start")

export function registerSetupTools(mcp: McpServer, config: Config, setup: SetupService): void {
  const run = (work: () => Promise<CallToolResult>) => guard(config, work)

  mcp.registerTool(
    "setup_status",
    {
      title: "Beeper setup status",
      description: "Beeper state (sign-in, verification, E2EE), connected accounts, bridges and bbctl status.",
      inputSchema: z.object({}),
      annotations: READ,
    },
    async () => run(async () => ok({ status: await setup.status() })),
  )

  mcp.registerTool(
    "list_bridges",
    {
      title: "List bridges",
      description: "Bridges that can connect or reconnect chat accounts, with their status and accounts.",
      inputSchema: z.object({}),
      annotations: READ,
    },
    async () => run(async () => ok(await setup.bridges())),
  )

  if (config.readOnly) return

  mcp.registerTool(
    "setup_login_start",
    {
      title: "Start Beeper sign-in",
      description: "Start signing Beeper Server in: sends a code to the email. Then submit it with setup_login_submit_code.",
      inputSchema: z.object({ email: z.string().describe("Beeper account email") }),
      annotations: WRITE,
    },
    async (args) => run(async () => ok({ ...(await setup.loginStart(args.email)) })),
  )

  mcp.registerTool(
    "setup_login_submit_code",
    {
      title: "Submit the sign-in code",
      description: "Complete Beeper sign-in with the emailed code. Then verify the device from another signed-in device.",
      inputSchema: z.object({ setupRequestID: z.string(), code: z.string().describe("Code from the email") }),
      annotations: WRITE,
    },
    async (args) => run(async () => ok({ result: await setup.loginSubmitCode(args.setupRequestID, args.code) })),
  )

  mcp.registerTool(
    "setup_verifications",
    {
      title: "List verifications",
      description: "Active trusted-device verifications, with QR or SAS data and the valid actions.",
      inputSchema: z.object({}),
      annotations: READ,
    },
    async () => run(async () => ok(await setup.verifications())),
  )

  mcp.registerTool(
    "setup_verification_start",
    {
      title: "Start device verification",
      description: "Start a trusted-device verification (QR or emoji comparison).",
      inputSchema: z.object({
        purpose: z.enum(["login", "device"]).optional(),
        userID: z.string().optional().describe("Beeper user ID; defaults to the signed-in user"),
      }),
      annotations: WRITE,
    },
    async (args) => run(async () => ok({ result: await setup.startVerification(args.purpose, args.userID) })),
  )

  mcp.registerTool(
    "setup_verification_action",
    {
      title: "Act on a verification",
      description: "Accept, cancel, confirm a QR scan, or start/confirm the emoji comparison of a verification.",
      inputSchema: z.object({
        verificationID: z.string(),
        action: z.enum(["accept", "cancel", "qr.confirmScanned", "sas.start", "sas.confirm"]),
        code: z.string().optional().describe("Optional cancellation code"),
        reason: z.string().optional().describe("Optional cancellation reason"),
      }),
      annotations: WRITE,
    },
    async (args) =>
      run(async () =>
        ok({
          result: await setup.verificationAction(args.verificationID, args.action, {
            ...(args.code ? { code: args.code } : {}),
            ...(args.reason ? { reason: args.reason } : {}),
          }),
        }),
      ),
  )

  mcp.registerTool(
    "setup_verification_qr_scan",
    {
      title: "Scan a verification QR",
      description: "Send the QR payload scanned from the other device.",
      inputSchema: z.object({ data: z.string() }),
      annotations: WRITE,
    },
    async (args) => run(async () => ok({ result: await setup.verificationQrScan(args.data) })),
  )

  mcp.registerTool(
    "setup_recovery_key",
    {
      title: "Verify with the recovery key",
      description: "Trust this device with the account recovery key when no other device is available.",
      inputSchema: z.object({ recoveryKey: z.string() }),
      annotations: WRITE,
    },
    async (args) => run(async () => ok({ result: await setup.recoveryKey(args.recoveryKey) })),
  )

  if (config.setup === "full") {
    mcp.registerTool(
      "setup_recovery_key_reset",
      {
        title: "Create a new recovery key",
        description: "Start creating a new recovery key (it replaces the old one when confirmed). Returns the new key.",
        inputSchema: z.object({ existingRecoveryKey: z.string().optional() }),
        annotations: DELETE,
      },
      async (args) => run(async () => ok({ result: await setup.recoveryKeyReset(args.existingRecoveryKey) })),
    )

    mcp.registerTool(
      "setup_recovery_key_reset_confirm",
      {
        title: "Confirm the new recovery key",
        description: "Confirm that the new recovery key returned by the reset step was saved.",
        inputSchema: z.object({ recoveryKey: z.string() }),
        annotations: ONCE,
      },
      async (args) => run(async () => ok({ result: await setup.recoveryKeyResetConfirm(args.recoveryKey) })),
    )
  }

  mcp.registerTool(
    "bridge_login_flows",
    {
      title: "Bridge login flows",
      description: "Connection flows available for a bridge (QR, fields, cookies…).",
      inputSchema: z.object({ bridgeID }),
      annotations: READ,
    },
    async (args) => run(async () => ok(await setup.loginFlows(args.bridgeID))),
  )

  mcp.registerTool(
    "link_account_start",
    {
      title: "Start linking an account",
      description: "Create a bridge login session. Then follow its currentStep with link_account_step.",
      inputSchema: z.object({
        bridgeID,
        flowID: z.string().optional(),
        loginID: z.string().optional().describe("Reconnect this existing login"),
        accountID: z.string().optional().describe("Reconnect this existing account"),
      }),
      annotations: WRITE,
    },
    async (args) =>
      run(async () =>
        ok({
          session: await setup.createLoginSession(args.bridgeID, {
            ...(args.flowID ? { flowID: args.flowID } : {}),
            ...(args.loginID ? { loginID: args.loginID } : {}),
            ...(args.accountID ? { accountID: args.accountID } : {}),
          }),
        }),
      ),
  )

  mcp.registerTool(
    "link_account_step",
    {
      title: "Submit a login step",
      description: "Complete the current step of a bridge login session and get the next one.",
      inputSchema: z.object({
        bridgeID,
        loginSessionID: sessionID,
        stepID: z.string(),
        type: z.enum(["user_input", "cookies", "display_and_wait"]),
        fields: z.record(z.string(), z.string()).optional(),
        source: z.enum(["api", "webview", "browser_extension"]).optional(),
        lastURL: z.string().optional(),
      }),
      annotations: WRITE,
    },
    async (args) =>
      run(async () =>
        ok({
          session: await setup.submitLoginStep(args.bridgeID, args.loginSessionID, args.stepID, {
            type: args.type,
            ...(args.fields ? { fields: args.fields } : {}),
            ...(args.source ? { source: args.source } : {}),
            ...(args.lastURL ? { lastURL: args.lastURL } : {}),
          }),
        }),
      ),
  )

  mcp.registerTool(
    "link_account_get",
    {
      title: "Get a login session",
      description: "Current step or result of a bridge login session.",
      inputSchema: z.object({ bridgeID, loginSessionID: sessionID }),
      annotations: READ,
    },
    async (args) => run(async () => ok({ session: await setup.loginSession(args.bridgeID, args.loginSessionID) })),
  )

  mcp.registerTool(
    "link_account_cancel",
    {
      title: "Cancel a login session",
      description: "Cancel an in-progress bridge login session.",
      inputSchema: z.object({ bridgeID, loginSessionID: sessionID }),
      annotations: DELETE,
    },
    async (args) => run(async () => ok({ result: await setup.cancelLoginSession(args.bridgeID, args.loginSessionID) })),
  )

  mcp.registerTool(
    "pair_whatsapp",
    {
      title: "Pair WhatsApp with a code",
      description:
        "Ask a self-hosted WhatsApp bridge for a pairing code for a phone number (Linked devices → Link with phone number). " +
        "Returns the code when it arrives within waitMs; otherwise poll pair_whatsapp_status.",
      inputSchema: z.object({
        bridge: z.string().describe("Bridge id, e.g. sh-whatsapp"),
        phone: z.string().describe("International format, e.g. +15551234567"),
        waitMs: z.number().int().min(0).max(60000).optional().describe("How long to wait before returning (default 15 s)"),
      }),
      annotations: WRITE,
    },
    async (args) => run(async () => ok({ ...(await setup.pairWhatsapp(args.bridge, args.phone, args.waitMs)) })),
  )

  mcp.registerTool(
    "pair_whatsapp_status",
    {
      title: "WhatsApp pairing status",
      description: "Latest pairing job for a bridge: status, code and message.",
      inputSchema: z.object({ bridge: z.string() }),
      annotations: READ,
    },
    async (args) => run(async () => ok({ job: setup.pairStatus(args.bridge) })),
  )

  mcp.registerTool(
    "list_bridge_logins",
    {
      title: "List bridge logins",
      description: "Signed-in identities of a bridge and the accounts they contain.",
      inputSchema: z.object({ bridgeID }),
      annotations: READ,
    },
    async (args) => run(async () => ok(await setup.bridgeLogins(args.bridgeID))),
  )

  if (config.setup === "full") {
    mcp.registerTool(
      "remove_login",
      {
        title: "Remove a bridge login",
        description: "Sign a bridge login out on this device or everywhere.",
        inputSchema: z.object({ bridgeID, loginID: z.string(), scope: z.enum(["current-device", "all-devices"]) }),
        annotations: DELETE,
      },
      async (args) => run(async () => ok({ result: await setup.removeLogin(args.bridgeID, args.loginID, args.scope) })),
    )
  }

  mcp.registerTool(
    "bbctl_login_start",
    {
      title: "Start bbctl sign-in",
      description: "Sign bbctl in (self-hosted bridges) with an emailed code. Not available when bbctl is missing.",
      inputSchema: z.object({ email: z.string() }),
      annotations: WRITE,
    },
    async (args) => run(async () => ok({ ...(await setup.bbctlLoginStart(args.email)) })),
  )

  mcp.registerTool(
    "bbctl_login_submit_code",
    {
      title: "Submit the bbctl code",
      description: "Send the code to the waiting bbctl login and wait for the result.",
      inputSchema: z.object({ code: z.string() }),
      annotations: WRITE,
    },
    async (args) => run(async () => ok({ ...(await setup.bbctlLoginSubmit(args.code)) })),
  )
}

async function guard(config: Config, work: () => Promise<CallToolResult>): Promise<CallToolResult> {
  if (config.tokenProblem) return failure(config.tokenProblem)
  try {
    return await work()
  } catch (error) {
    return failure(`beeper-mcp: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function ok(data: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data }
}

function failure(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true }
}
