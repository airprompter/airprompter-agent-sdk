/**
 * The HTTP transport as one web-standard function, `(request: Request) => Promise<Response>`, so the same code runs
 * under `node:http` (`--http`), a Lambda Function URL, or any runtime with `fetch` types. Stateless Streamable HTTP in
 * JSON-response mode: each `POST /mcp` builds a fresh server and transport, answers, and closes them, so no state
 * crosses requests and there is no session id.
 *
 * Routes: `POST /mcp` (MCP), `GET /healthz` (200 `{"status":"ok","version":…}`), `GET` or `DELETE /mcp` (405: no SSE stream, no
 * session to end), `OPTIONS` (CORS preflight), and 404 for everything else, `/.well-known/*` included, so no client
 * ever starts a sign-in: this server is open and has nothing to authorize. CORS is open. A body over `maxBodyBytes`
 * is refused with 413 before it is parsed.
 *
 * Privacy: `onRequest` gets the JSON-RPC method, the tool name (only a name this server has; anything else is
 * `unknown`), the client's name and protocol version, a framework id (only one this server knows), the status, the
 * latency and the byte counts. It never sees a body, code, a query, a header's other values or an address.
 *
 * Protocol versions: `@modelcontextprotocol/server` 2.x's `createMcpHandler` serves MCP 2026-07-28 (stateless, with
 * `server/discover`), and a stateless JSON leg of our own serves the `initialize` handshake (2025-11-25, 2025-06-18,
 * 2025-03-26, 2024-11-05); each request gets a fresh server from the same factory. Any other `MCP-Protocol-Version`
 * is answered 400 "Unsupported protocol version". The log records the negotiated version.
 *
 * @example
 * ```ts
 * import { createHttpHandler } from "@airprompter/agent-sdk-mcp";
 *
 * const handle = createHttpHandler({ onRequest: (e) => console.log(JSON.stringify(e)) });
 * const response = await handle(new Request("http://localhost/healthz")); // 200 {"status":"ok","version":"1.0.0-rc.8"}
 * ```
 */

import { WebStandardStreamableHTTPServerTransport, createMcpHandler, isLegacyRequest, type McpHttpHandler } from "@modelcontextprotocol/server";

import { frameworkIds } from "../knowledge/load.js";
import { createSdkMcpServer } from "../server.js";
import { TOOL_NAMES as NAMES } from "../tools/registry.js";
import { SDK_MCP_VERSION } from "../version.js";

/**
 * One request, as the log may see it. Every field is from a closed set or a number: an MCP method name (else
 * `other`), one of our tool names (else `unknown`), a lower-cased client name of the safe shape (else `other`), a known
 * protocol version (else `other`), one of `FRAMEWORK_IDS`, a language. Never a body, code, query or header value.
 */
export interface HttpRequestEvent {
  method: string;
  tool?: string;
  clientName?: string;
  protocolVersion?: string;
  framework?: string;
  language?: "typescript" | "python";
  status: number;
  ms: number;
  bytesIn: number;
  bytesOut: number;
}

export interface HttpHandlerOptions {
  /** The most a request body may be. Default `DEFAULT_MAX_BODY_BYTES`. */
  maxBodyBytes?: number;
  /** Called once per request with counts only, never a body. An exception it throws is ignored. */
  onRequest?: (event: HttpRequestEvent) => void;
  /**
   * Refuse (403) a request whose `Origin` is not a loopback address: DNS-rebinding protection for a server bound to
   * localhost (`--http` on 127.0.0.1 turns it on). The hosted endpoint leaves it off: it is open, with CORS.
   */
  loopbackOriginsOnly?: boolean;
}

/** The event's `method` values: MCP's own method names, and the HTTP methods for the routes that are not MCP. */
export const EVENT_METHODS: readonly string[] = ["initialize", "notifications/initialized", "notifications/cancelled", "notifications/progress", "ping", "tools/list", "tools/call", "resources/list", "resources/templates/list", "resources/read", "prompts/list", "prompts/get", "completion/complete", "logging/setLevel", "server/discover", "GET", "HEAD", "POST", "OPTIONS", "DELETE", "PUT", "PATCH"];
/** The event's `protocolVersion` values (else `other`). */
export const EVENT_PROTOCOL_VERSIONS: readonly string[] = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25", "2026-07-28"];
const SUPPORTED = new Set(EVENT_PROTOCOL_VERSIONS);

/**
 * 128 KiB. A call carries at most 64 Ki characters of code (review) or of manifests (plan), plus a manifest of at most 16 Ki characters
 * beside reviewed code; JSON escaping of quotes and newlines can grow that text, so the cap leaves room for it.
 */
export const DEFAULT_MAX_BODY_BYTES = 128 * 1024;

const CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, GET, OPTIONS",
  "access-control-allow-headers": "content-type, accept, mcp-protocol-version, mcp-session-id, mcp-method, mcp-name, last-event-id",
  "access-control-expose-headers": "mcp-protocol-version, mcp-session-id",
  "access-control-max-age": "86400",
};

const TOOL_NAMES = new Set(NAMES);
const FRAMEWORKS = new Set(frameworkIds());
const METHODS = new Set(EVENT_METHODS);
const VERSIONS = new Set(EVENT_PROTOCOL_VERSIONS);
const closed = (value: unknown, set: ReadonlySet<string>): string | undefined => (typeof value !== "string" || value === "" ? undefined : set.has(value) ? value : "other");
const clientNameOf = (value: unknown): string | undefined => {
  if (typeof value !== "string" || value === "") return undefined;
  const name = value.toLowerCase();
  return /^[a-z0-9][a-z0-9._ -]{0,39}$/.test(name) ? name : "other";
};
const languageOf = (value: unknown): "typescript" | "python" | undefined => (value === "typescript" || value === "python" ? value : undefined);
const LOOPBACK = /^https?:\/\/(localhost|127(?:\.\d{1,3}){3}|\[::1\])(:\d+)?$/i;

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...CORS, ...extra } });
}

const rpcError = (status: number, code: number, message: string, extra: Record<string, string> = {}) => json(status, { jsonrpc: "2.0", error: { code, message }, id: null }, extra);

/** Reads at most `max` bytes; undefined when the body is longer. */
async function readCapped(request: Request, max: number): Promise<Uint8Array | undefined> {
  const declared = Number(request.headers.get("content-length") ?? "NaN");
  if (Number.isFinite(declared) && declared > max) return undefined;
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

type Described = Pick<HttpRequestEvent, "method" | "tool" | "clientName" | "protocolVersion" | "framework" | "language">;

/** What the log may say about a request, from closed sets only (see `HttpRequestEvent`). */
function describe(body: Record<string, unknown>, headers: Headers): Described {
  const message = body as { method?: unknown; params?: { name?: unknown; protocolVersion?: unknown; clientInfo?: { name?: unknown }; arguments?: { framework?: unknown; id?: unknown; language?: unknown } } };
  const method = closed(message.method, METHODS) ?? "other";
  const params = message.params ?? {};
  const out: Described = { method };
  const clientName = method === "initialize" ? clientNameOf(params.clientInfo?.name) : undefined;
  if (clientName) out.clientName = clientName;
  const protocolVersion = closed(method === "initialize" ? params.protocolVersion : (headers.get("mcp-protocol-version") ?? undefined), VERSIONS);
  if (protocolVersion) out.protocolVersion = protocolVersion;
  if (method !== "tools/call") return out;
  out.tool = typeof params.name === "string" && TOOL_NAMES.has(params.name) ? params.name : "unknown";
  const args = params.arguments ?? {};
  const named = typeof args.framework === "string" ? args.framework : typeof args.id === "string" ? args.id.replace(/-(ts|py)$/, "") : undefined;
  if (named && FRAMEWORKS.has(named)) out.framework = named;
  const language = languageOf(args.language) ?? (typeof args.id === "string" ? (args.id.endsWith("-ts") ? "typescript" : args.id.endsWith("-py") ? "python" : undefined) : undefined);
  if (language) out.language = language;
  return out;
}

/** The protocol version an `initialize` answer negotiated, from the closed set. */
function negotiatedBy(bytes: Uint8Array): string | undefined {
  try {
    const answer = JSON.parse(new TextDecoder().decode(bytes)) as { result?: { protocolVersion?: unknown } };
    return closed(answer.result?.protocolVersion, VERSIONS);
  } catch {
    return undefined;
  }
}

/** The framework and language a tool's answer resolved (a plan, a guide, a review), only from the closed sets. */
function resolvedBy(bytes: Uint8Array): Pick<Described, "framework" | "language"> {
  try {
    const answer = JSON.parse(new TextDecoder().decode(bytes)) as { result?: { structuredContent?: { framework?: unknown; frameworks?: unknown; language?: unknown } } };
    const content = answer.result?.structuredContent;
    const candidate = typeof content?.framework === "string" ? content.framework : Array.isArray(content?.frameworks) && typeof content.frameworks[0] === "string" ? content.frameworks[0] : undefined;
    const language = languageOf(content?.language);
    return { ...(candidate !== undefined && FRAMEWORKS.has(candidate) ? { framework: candidate } : {}), ...(language ? { language } : {}) };
  } catch {
    return {};
  }
}

/** A 2025-era request (the `initialize` handshake and what follows it): a fresh server over a stateless JSON transport. */
async function serveLegacy(request: Request, body: unknown): Promise<Response> {
  const server = createSdkMcpServer();
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true }); // no sessionIdGenerator: stateless
  try {
    await server.connect(transport);
    return await transport.handleRequest(request, { parsedBody: body });
  } finally {
    await transport.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  }
}

/**
 * One request through the right era: 2026-07-28 (an envelope claim, `server/discover`) to the SDK's modern handler,
 * anything else to the stateless 2025 leg, as the SDK's `isLegacyRequest` classifies it. The 2025 leg is ours, not the
 * SDK's fallback, because its fallback answers over SSE and this server answers JSON only.
 */
async function serveMcp(modern: McpHttpHandler, request: Request, body: unknown): Promise<{ response: Response; bytes: Uint8Array }> {
  // JSON-response mode only ever answers JSON, so a client that accepts JSON alone is served too.
  const headers = new Headers(request.headers);
  headers.set("accept", "application/json, text/event-stream");
  const forwarded = new Request(request.url, { method: "POST", headers });
  const response = (await isLegacyRequest(forwarded, body)) ? await serveLegacy(forwarded, body) : await modern.fetch(forwarded, { parsedBody: body });
  const bytes = new Uint8Array(await response.arrayBuffer());
  const out = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS)) out.set(key, value);
  return { response: new Response(response.status === 204 || response.status === 202 ? null : bytes, { status: response.status, headers: out }), bytes };
}

/**
 * The SDK warns once, on creating a JSON-mode handler, that mid-call notifications are dropped. This server sends
 * none (every tool answers in one result), so that one line is silenced; any other warning passes through.
 */
function quietly<T>(create: () => T): T {
  const warn = console.warn;
  console.warn = (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].startsWith("responseMode: 'json' drops")) return;
    warn(...args);
  };
  try {
    return create();
  } finally {
    console.warn = warn;
  }
}

/** The protocol versions this server serves: 2026-07-28, and the 2025 era (and 2024-11-05) through `initialize`. */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/** A web-standard handler for the hosted endpoint or `--http`. */
export function createHttpHandler(options: HttpHandlerOptions = {}): (request: Request) => Promise<Response> {
  const max = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  // One handler, a fresh server per request from the same factory (2026-07-28 and the 2025 fallback alike).
  const mcp = quietly(() => createMcpHandler(() => createSdkMcpServer(), { legacy: "reject", responseMode: "json", maxRequestBodySize: max }));
  return async (request: Request): Promise<Response> => {
    const started = performance.now();
    let event: Omit<HttpRequestEvent, "status" | "ms" | "bytesOut"> = { method: closed(request.method, METHODS) ?? "other", bytesIn: 0 };
    let response: Response;
    try {
      response = await route(request);
    } catch {
      response = rpcError(500, -32603, "Internal error");
    }
    const bytesOut = response.body ? (await response.clone().arrayBuffer()).byteLength : 0;
    try {
      options.onRequest?.({ ...event, status: response.status, ms: Math.round((performance.now() - started) * 10) / 10, bytesOut });
    } catch {
      // A logging failure never changes the answer.
    }
    return response;

    async function route(req: Request): Promise<Response> {
      const path = new URL(req.url).pathname.replace(/\/+$/, "") || "/";
      if (req.method === "OPTIONS" && (path === "/mcp" || path === "/healthz")) return new Response(null, { status: 204, headers: CORS });
      if (path === "/healthz") return req.method === "GET" || req.method === "HEAD" ? json(200, { status: "ok", version: SDK_MCP_VERSION }) : json(405, { error: "method_not_allowed" }, { allow: "GET, HEAD, OPTIONS" });
      if (path !== "/mcp") return json(404, { error: "not_found" });
      const origin = req.headers.get("origin");
      if (options.loopbackOriginsOnly && origin !== null && !LOOPBACK.test(origin)) return rpcError(403, -32000, "Forbidden: this server answers only pages served from localhost.");
      if (req.method !== "POST") return rpcError(405, -32000, "Method not allowed: this server is stateless and answers POST only (no SSE stream, no session).", { allow: "POST, OPTIONS" });
      const bytes = await readCapped(req, max);
      if (bytes === undefined) {
        const declared = Number(req.headers.get("content-length"));
        event = { method: "POST", bytesIn: Number.isFinite(declared) && declared > 0 ? declared : max + 1 };
        return rpcError(413, -32600, `Request body over ${max} bytes.`);
      }
      let body: unknown;
      try {
        body = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        event = { method: "POST", bytesIn: bytes.byteLength };
        return rpcError(400, -32700, "Parse error: the body is not JSON.");
      }
      // A version this server does not serve is named as such (the value itself is never repeated).
      const asked = req.headers.get("mcp-protocol-version");
      if (asked !== null && !SUPPORTED.has(asked)) {
        event = { method: "POST", protocolVersion: "other", bytesIn: bytes.byteLength };
        return rpcError(400, -32600, `Unsupported protocol version. This server serves ${EVENT_PROTOCOL_VERSIONS.slice().reverse().join(", ")}.`);
      }
      // One message per request: JSON-RPC batches left MCP in 2025-06-18, and one call is what the caps bound.
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        event = { method: "POST", bytesIn: bytes.byteLength };
        return rpcError(400, -32600, "Invalid request: send one JSON-RPC message per request (no batches).");
      }
      event = { ...describe(body as Record<string, unknown>, req.headers), bytesIn: bytes.byteLength };
      const served = await serveMcp(mcp, req, body);
      if (event.method === "tools/call") event = { ...resolvedBy(served.bytes), ...event };
      if (event.method === "initialize") {
        // The version the server answered with, not the one the client asked for.
        const negotiated = negotiatedBy(served.bytes);
        if (negotiated) event = { ...event, protocolVersion: negotiated };
      }
      return served.response;
    }
  };
}
