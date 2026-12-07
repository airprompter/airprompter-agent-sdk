/**
 * The stdio transport: what a coding host (Claude Code, Codex, Cursor, Gemini CLI) launches. It speaks MCP 2026-07-28
 * (`server/discover`, stateless) and falls back to the 2025 `initialize` handshake for older clients. Nothing is
 * written to stdout but MCP messages, and nothing leaves the machine: the server makes no network call of its own.
 *
 * @example
 * ```ts
 * import { serveStdio } from "./stdio.js";
 *
 * await serveStdio(); // until the host closes stdin
 * ```
 */

import { serveStdio as serve } from "@modelcontextprotocol/server/stdio";

import { createSdkMcpServer } from "../server.js";

/** Serves until stdin closes: a fresh server per connection (and per `server/discover` probe), as the SDK asks. */
export async function serveStdio(): Promise<void> {
  serve(() => createSdkMcpServer());
}
