/**
 * The stdio transport: what a coding host (Claude Code, Codex, Cursor, Gemini CLI) launches. It speaks MCP 2026-07-28
 * (`server/discover`, stateless) and falls back to the 2025 `initialize` handshake for older clients. Nothing is
 * written to stdout but MCP messages, and nothing leaves the machine: the server makes no network call of its own.
 *
 * A line on stdin that is not JSON is answered with a JSON-RPC parse error (-32700, id null), as JSON-RPC asks; the
 * SDK's own transport would drop it silently. Every other line passes through unchanged.
 *
 * @example
 * ```ts
 * import { serveStdio } from "./stdio.js";
 *
 * await serveStdio(); // until the host closes stdin
 * ```
 */

import { createInterface } from "node:readline";
import { PassThrough, type Readable, type Writable } from "node:stream";

import { serveStdio as serve, StdioServerTransport } from "@modelcontextprotocol/server/stdio";

import { createSdkMcpServer } from "../server.js";

const PARSE_ERROR = `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error: the line is not JSON." } })}\n`;

/** Lines from `input` that parse as JSON, passed on; any other non-blank line answered on `output` with -32700. */
export function jsonLinesOnly(input: Readable, output: Writable): PassThrough {
  const passed = new PassThrough();
  const lines = createInterface({ input, crlfDelay: Infinity });
  lines.on("line", (line) => {
    if (line.trim() === "") return;
    try {
      JSON.parse(line);
      passed.write(`${line}\n`);
    } catch {
      output.write(PARSE_ERROR);
    }
  });
  lines.on("close", () => passed.end());
  return passed;
}

/** Serves until stdin closes: a fresh server per connection (and per `server/discover` probe), as the SDK asks. */
export async function serveStdio(input: Readable = process.stdin, output: Writable = process.stdout): Promise<void> {
  serve(() => createSdkMcpServer(), { transport: new StdioServerTransport(jsonLinesOnly(input, output), output) });
}
