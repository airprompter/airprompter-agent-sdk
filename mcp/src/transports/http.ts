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
 * Protocol versions: whatever `@modelcontextprotocol/sdk` negotiates (2025-06-18 and 2025-11-25 on the 1.x line this
 * package pins). 2026-07-28 and `server/discover` arrive with the SDK's 2.x server packages; a client asking for
 * 2026-07-28 at initialize is answered with 2025-11-25, and a request carrying `MCP-Protocol-Version: 2026-07-28`
 * without initializing is refused by the SDK (400). See README.md › Protocol versions.
 *
 * @example
 * ```ts
 * import { createHttpHandler } from "@airprompter/agent-sdk-mcp";
 *
 * const handle = createHttpHandler({ onRequest: (e) => console.log(JSON.stringify(e)) });
 * const response = await handle(new Request("http://localhost/healthz")); // 200 {"status":"ok","version":"1.0.0-rc.8"}
 * ```
 */

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

import { frameworkIds } from "../knowledge/load.js";
import { createSdkMcpServer } from "../server.js";
import { TOOL_NAMES as NAMES } from "../tools/registry.js";
import { SDK_MCP_VERSION } from "../version.js";

export interface HttpRequestEvent {
  method: string;
  tool?: string;
  /** The client's own name (initialize `clientInfo.name`, or `params._meta.clientName`), raw, at most 64 characters. */
  clientName?: string;
  /** The protocol version the client asked for (initialize `protocolVersion`, else the `MCP-Protocol-Version` header). */
  protocolVersion?: string;
  /** The framework id a tool call resolved, only ever one of `FRAMEWORK_IDS`. */
  framework?: string;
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
}

/**
 * 128 KiB. A call carries at most 64 KiB of code (review) or of manifests (plan), plus a manifest of at most 16 KiB
 * beside reviewed code; JSON escaping of quotes and newlines can grow that text, so the cap leaves room for it.
 */
export const DEFAULT_MAX_BODY_BYTES = 128 * 1024;

const CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, GET, OPTIONS",
  "access-control-allow-headers": "content-type, accept, mcp-protocol-version, mcp-session-id, last-event-id",
  "access-control-expose-headers": "mcp-protocol-version, mcp-session-id",
  "access-control-max-age": "86400",
};

const TOOL_NAMES = new Set(NAMES);
const FRAMEWORKS = new Set(frameworkIds());
const short = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 ? value.slice(0, 64) : undefined);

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

type Described = Pick<HttpRequestEvent, "method" | "tool" | "clientName" | "protocolVersion" | "framework">;

/**
 * What the log may say about a request: the JSON-RPC method; for a tool call, the tool's name if it is one of ours;
 * the client's name and protocol version; and a framework id only when it is one of ours. Nothing else is read.
 */
function describe(body: unknown, headers: Headers): Described {
  const first = Array.isArray(body) ? body[0] : body;
  const message = (typeof first === "object" && first !== null ? first : {}) as { method?: unknown; params?: { name?: unknown; protocolVersion?: unknown; clientInfo?: { name?: unknown }; _meta?: { clientName?: unknown }; arguments?: { framework?: unknown; id?: unknown } } };
  const method = Array.isArray(body) ? "batch" : typeof message.method === "string" && message.method.length <= 64 ? message.method : "unknown";
  const params = message.params ?? {};
  const out: Described = { method };
  const clientName = short(params.clientInfo?.name) ?? short(params._meta?.clientName);
  if (clientName) out.clientName = clientName;
  const protocolVersion = short(method === "initialize" ? params.protocolVersion : undefined) ?? short(headers.get("mcp-protocol-version") ?? undefined);
  if (protocolVersion) out.protocolVersion = protocolVersion;
  if (method !== "tools/call") return out;
  out.tool = typeof params.name === "string" && TOOL_NAMES.has(params.name) ? params.name : "unknown";
  const args = params.arguments ?? {};
  const named = typeof args.framework === "string" ? args.framework : typeof args.id === "string" ? args.id.replace(/-(ts|py)$/, "") : undefined;
  if (named && FRAMEWORKS.has(named)) out.framework = named;
  return out;
}

/** The framework a tool's answer resolved (plan_integration, a guide, a review), if it is one of ours. */
function frameworkOf(bytes: Uint8Array): string | undefined {
  try {
    const answer = JSON.parse(new TextDecoder().decode(bytes)) as { result?: { structuredContent?: { framework?: unknown; frameworks?: unknown } } };
    const content = answer.result?.structuredContent;
    const candidate = typeof content?.framework === "string" ? content.framework : Array.isArray(content?.frameworks) && typeof content.frameworks[0] === "string" ? content.frameworks[0] : undefined;
    return candidate !== undefined && FRAMEWORKS.has(candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

async function serveMcp(request: Request, body: unknown): Promise<{ response: Response; bytes: Uint8Array }> {
  const server = createSdkMcpServer();
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true }) // no sessionIdGenerator: stateless;
  try {
    await server.connect(transport);
    // JSON-response mode only ever answers JSON, so a client that accepts JSON alone is served too.
    const headers = new Headers(request.headers);
    headers.set("accept", "application/json, text/event-stream");
    const response = await transport.handleRequest(new Request(request.url, { method: "POST", headers }), { parsedBody: body });
    const bytes = new Uint8Array(await response.arrayBuffer());
    const out = new Headers(response.headers);
    for (const [key, value] of Object.entries(CORS)) out.set(key, value);
    return { response: new Response(response.status === 204 || response.status === 202 ? null : bytes, { status: response.status, headers: out }), bytes };
  } finally {
    await transport.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  }
}

/** A web-standard handler for the hosted endpoint or `--http`. */
export function createHttpHandler(options: HttpHandlerOptions = {}): (request: Request) => Promise<Response> {
  const max = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  return async (request: Request): Promise<Response> => {
    const started = performance.now();
    let event: Omit<HttpRequestEvent, "status" | "ms" | "bytesOut"> = { method: request.method, bytesIn: 0 };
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
      if (req.method !== "POST") return rpcError(405, -32000, "Method not allowed: this server is stateless and answers POST only (no SSE stream, no session).", { allow: "POST, OPTIONS" });
      const bytes = await readCapped(req, max);
      if (bytes === undefined) {
        event = { method: "POST", bytesIn: Number(req.headers.get("content-length") ?? max + 1) };
        return rpcError(413, -32600, `Request body over ${max} bytes.`);
      }
      let body: unknown;
      try {
        body = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        event = { method: "POST", bytesIn: bytes.byteLength };
        return rpcError(400, -32700, "Parse error: the body is not JSON.");
      }
      event = { ...describe(body, req.headers), bytesIn: bytes.byteLength };
      const served = await serveMcp(req, body);
      if (event.method === "tools/call" && !event.framework) {
        const framework = frameworkOf(served.bytes);
        if (framework) event = { ...event, framework };
      }
      return served.response;
    }
  };
}
