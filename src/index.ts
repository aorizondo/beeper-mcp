#!/usr/bin/env node
/**
 * beeper-mcp: MCP server over stdio by default. `beeper-mcp serve` serves HTTP instead:
 * /v1/mcp, /api/* and the web UI (see src/http.ts).
 */

const command = process.argv[2]

if (command === "serve") {
  const { serve } = await import("./http.js")
  await serve()
} else {
  const { serveStdio } = await import("@modelcontextprotocol/server/stdio")
  const { createRuntime } = await import("./server.js")
  const runtime = await createRuntime()
  const handle = serveStdio(() => runtime.createServer(), {
    onerror: (error) => process.stderr.write(`beeper-mcp: ${error.message}\n`),
  })

  const shutdown = async () => {
    await runtime.close()
    await handle.close?.()
    process.exit(0)
  }
  process.on("SIGINT", () => void shutdown())
  process.on("SIGTERM", () => void shutdown())
  process.stdin.on("end", () => void shutdown())
}
