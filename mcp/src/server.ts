/**
 * The only file that touches the MCP server API. `createSdkMcpServer()` builds an `McpServer` named
 * `airprompter-agent-sdk` with the server instructions and every tool in `TOOLS`, in order, each annotated read-only,
 * non-destructive, idempotent and closed-world. A tool's `run` is pure; this file turns its answer into a
 * `CallToolResult` (a text block plus structured content) and turns anything unexpected into an error result, so
 * nothing ever throws to the host. The knowledge and the search index are loaded once per process and shared by
 * every server built here (the HTTP handler builds one per request).
 *
 * @example
 * ```ts
 * import { serveStdio } from "@modelcontextprotocol/server/stdio";
 * import { createSdkMcpServer } from "./server.js";
 *
 * serveStdio(() => createSdkMcpServer()); // a fresh server per connection, and per `server/discover` probe
 * ```
 */

import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";

import { loadKnowledge } from "./knowledge/load.js";
import { buildIndex, type SearchIndex } from "./knowledge/search.js";
import { SERVER_INSTRUCTIONS } from "./instructions.js";
import { TOOLS } from "./tools/registry.js";
import type { ToolContext, ToolDefinition } from "./tools/types.js";
import { SDK_MCP_VERSION } from "./version.js";

export const SERVER_NAME = "airprompter-agent-sdk";

export const TOOL_ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

let index: SearchIndex | undefined;

/** The shared, read-only context every tool call gets. */
export function toolContext(): ToolContext {
  const knowledge = loadKnowledge();
  index ??= buildIndex(knowledge.docs);
  return { knowledge, index };
}

/** Runs a tool and shapes its answer for MCP. Never throws. */
export function callTool(tool: ToolDefinition, input: unknown, ctx: ToolContext = toolContext()): CallToolResult {
  try {
    const result = tool.run(input as never, ctx);
    return { content: [{ type: "text", text: result.text }], structuredContent: result.structured as Record<string, unknown>, ...(result.isError ? { isError: true } : {}) };
  } catch (error) {
    // A bug in this server, not the caller's mistake: say so plainly, without a stack or the input.
    const name = typeof error === "object" && error !== null && "name" in error ? String((error as { name: unknown }).name) : "Error";
    return { content: [{ type: "text", text: `${tool.name} failed inside the server (${name}). Nothing was changed anywhere; try again, or report it at https://github.com/airprompter/airprompter-agent-sdk/issues.` }], isError: true };
  }
}

/** A new server with every tool registered. Cheap: the knowledge is shared. */
export function createSdkMcpServer(): McpServer {
  const ctx = toolContext();
  const server = new McpServer({ name: SERVER_NAME, title: "AirPrompter Agent SDK", version: SDK_MCP_VERSION }, { instructions: SERVER_INSTRUCTIONS, capabilities: { tools: { listChanged: false } } });
  for (const tool of TOOLS) {
    server.registerTool(
      tool.name,
      { title: tool.title, description: tool.description, inputSchema: z.object(tool.inputSchema), outputSchema: z.object(tool.outputSchema), annotations: { title: tool.title, ...TOOL_ANNOTATIONS } },
      async (input: unknown) => callTool(tool, input, ctx),
    );
  }
  // The tool list is fixed for a version: registering tools turns listChanged on, so it is set back before connect.
  server.server.registerCapabilities({ tools: { listChanged: false } });
  return server;
}
