/**
 * `@airprompter/agent-sdk-mcp`: an open, read-only MCP server for coding agents adding the AirPrompter Agent SDK to an
 * app or agent. The binary (`airprompter-sdk-mcp`) serves it over stdio or `--http`; this entry is for embedding:
 * `createSdkMcpServer()` for any MCP transport, and `createHttpHandler()` for a web-standard HTTP endpoint (the
 * hosted one imports exactly this).
 *
 * @example
 * ```ts
 * import { createHttpHandler, createSdkMcpServer, FRAMEWORK_IDS, TOOL_NAMES } from "@airprompter/agent-sdk-mcp";
 *
 * export const handler = createHttpHandler({ onRequest: (e) => console.log(JSON.stringify(e)) }); // counts only
 * ```
 */

export { createSdkMcpServer, SERVER_NAME } from "./server.js";
export { createHttpHandler, DEFAULT_MAX_BODY_BYTES } from "./transports/http.js";
export type { HttpHandlerOptions, HttpRequestEvent } from "./transports/http.js";
export { KNOWLEDGE_SDK_VERSION, SDK_MCP_VERSION } from "./version.js";
export { TOOL_NAMES } from "./tools/registry.js";

import { frameworkIds } from "./knowledge/load.js";

/** The framework ids the knowledge covers (adapters and fallbacks), sorted: what `onRequest`'s `framework` can be. */
export const FRAMEWORK_IDS: readonly string[] = frameworkIds();
