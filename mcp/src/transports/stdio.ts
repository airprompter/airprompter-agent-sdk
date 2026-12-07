/**
 * The stdio transport: what a coding host (Claude Code, Codex, Cursor, Gemini CLI) launches. Nothing is written to
 * stdout but MCP messages, and nothing leaves the machine: the server makes no network call of its own.
 *
 * @example
 * ```ts
 * import { serveStdio } from "./stdio.js";
 *
 * await serveStdio(); // until the host closes stdin
 * ```
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { createSdkMcpServer } from "../server.js";

export async function serveStdio(): Promise<void> {
  const server = createSdkMcpServer();
  await server.connect(new StdioServerTransport());
}
