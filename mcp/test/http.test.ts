/**
 * The HTTP handler as the hosted endpoint uses it: stateless initialize and tools/list in JSON-response mode with no
 * session id, a tool call, the 405 / 404 / 413 routes, `/healthz`, open CORS, and an `onRequest` event that carries
 * counts, names and closed ids but never a body, code, query or header value.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_MAX_BODY_BYTES, SDK_MCP_VERSION, createHttpHandler, type HttpRequestEvent } from "../src/index.js";
import { nodeSupported, parseArgs, serveHttp } from "../src/main.js";
import { EVENT_METHODS, EVENT_PROTOCOL_VERSIONS } from "../src/transports/http.js";

const URL_MCP = "http://localhost/mcp";
const post = (body: unknown, headers: Record<string, string> = {}) => new Request(URL_MCP, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) });
const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "claude-code", version: "2.0.0" } } };

test("stateless: initialize, then tools/list on a new request with no session id, JSON responses", async () => {
  const handle = createHttpHandler();
  const init = await handle(post(INIT));
  assert.equal(init.status, 200);
  assert.match(init.headers.get("content-type") ?? "", /application\/json/);
  assert.equal(init.headers.get("mcp-session-id"), null);
  assert.equal(init.headers.get("access-control-allow-origin"), "*");
  const body = (await init.json()) as { result: { serverInfo: { name: string; version: string }; protocolVersion: string; instructions: string; capabilities: { tools?: { listChanged?: boolean } } } };
  assert.equal(body.result.capabilities.tools?.listChanged, false);
  assert.equal(body.result.serverInfo.name, "airprompter-agent-sdk");
  assert.equal(body.result.serverInfo.version, SDK_MCP_VERSION);
  assert.equal(body.result.protocolVersion, "2025-11-25");
  for (const version of ["2025-06-18", "2025-11-25"]) {
    const list = await handle(post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { "mcp-protocol-version": version }));
    assert.equal(list.status, 200, version);
    const tools = ((await list.json()) as { result: { tools: Array<{ name: string }> } }).result.tools;
    assert.equal(tools[0]?.name, "plan_integration");
    assert.equal(tools.length, 8);
  }
  const asked = await handle(post({ ...INIT, params: { ...INIT.params, protocolVersion: "2026-07-28" } }));
  assert.equal(((await asked.json()) as { result: { protocolVersion: string } }).result.protocolVersion, "2025-11-25", "the 1.x SDK line answers 2026-07-28 with its latest");
});

test("a client that accepts JSON alone is served (JSON-response mode only answers JSON)", async () => {
  const response = await createHttpHandler()(post({ jsonrpc: "2.0", id: 3, method: "tools/list" }, { accept: "application/json" }));
  assert.equal(response.status, 200);
});

test("routes: GET and DELETE /mcp 405, anything else 404 (well-known OAuth paths included), healthz, CORS preflight", async () => {
  const handle = createHttpHandler();
  for (const method of ["GET", "DELETE"]) {
    const r = await handle(new Request(URL_MCP, { method }));
    assert.equal(r.status, 405, method);
    assert.match(r.headers.get("allow") ?? "", /POST/);
  }
  for (const path of ["/", "/mcp/extra", "/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource/mcp", "/sse"]) assert.equal((await handle(new Request(`http://localhost${path}`))).status, 404, path);
  const health = await handle(new Request("http://localhost/healthz"));
  assert.equal(health.status, 200);
  assert.equal(await health.text(), JSON.stringify({ status: "ok", version: SDK_MCP_VERSION }));
  const preflight = await handle(new Request(URL_MCP, { method: "OPTIONS" }));
  assert.equal(preflight.status, 204);
  for (const header of ["mcp-protocol-version", "mcp-method", "mcp-name", "content-type"]) assert.match(preflight.headers.get("access-control-allow-headers") ?? "", new RegExp(`\\b${header}\\b`), header);
});

test("a body over the cap is refused with 413 before it is parsed; the default cap is 128 KiB", async () => {
  assert.equal(DEFAULT_MAX_BODY_BYTES, 128 * 1024);
  const small = createHttpHandler({ maxBodyBytes: 1024 });
  const big = { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "review_integration", arguments: { code: "x".repeat(2048) } } };
  assert.equal((await small(post(big))).status, 413);
  const streamed = new Request(URL_MCP, { method: "POST", headers: { "content-type": "application/json" }, body: new Blob([JSON.stringify(big)]).stream(), duplex: "half" } as RequestInit);
  assert.equal((await small(streamed)).status, 413, "no content-length: counted while reading");
  assert.equal((await createHttpHandler()(new Request(URL_MCP, { method: "POST", body: "{not json" }))).status, 400);
});

test("a JSON array (a batch) is refused with 400 / -32600 before any server runs", async () => {
  const r = await createHttpHandler()(post([{ jsonrpc: "2.0", id: 1, method: "tools/list" }, { jsonrpc: "2.0", id: 2, method: "tools/list" }]));
  assert.equal(r.status, 400);
  assert.equal(((await r.json()) as { error: { code: number } }).error.code, -32600);
});

test("loopback-only origins: another site's page is refused, localhost and no Origin are served", async () => {
  const local = createHttpHandler({ loopbackOriginsOnly: true });
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  assert.equal((await local(post(list, { origin: "https://evil.example" }))).status, 403);
  assert.equal((await local(post(list, { origin: "http://localhost:5173" }))).status, 200);
  assert.equal((await local(post(list, { origin: "http://127.0.0.1:3000" }))).status, 200);
  assert.equal((await local(post(list))).status, 200);
  assert.equal((await createHttpHandler()(post(list, { origin: "https://evil.example" }))).status, 200, "the hosted endpoint is open");
});

test("the Node floor check", () => {
  assert.equal(nodeSupported("22.0.0"), true);
  assert.equal(nodeSupported("20.19.0"), false);
});

test("onRequest: closed-set fields and numbers only; never a body, code, query or header value", async () => {
  const events: HttpRequestEvent[] = [];
  const handle = createHttpHandler({ onRequest: (e) => events.push(e) });
  const SECRET = "const ap = AirPrompterAgent.start({ apiKey: 'apa_live_SECRETSECRET' }); // user@example.com";
  await handle(post(INIT));
  await handle(post({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "review_integration", arguments: { code: SECRET, framework: "langchain", language: "typescript" } } }, { "mcp-protocol-version": "2025-11-25", authorization: "Bearer SECRETTOKEN" }));
  await handle(post({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "plan_integration", arguments: { goal: "Add AirPrompter to my LangGraph agent in Python" } } }));
  await handle(post({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "SECRET_TOOL_NAME", arguments: {} } }));
  await handle(post({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "get_framework_guide", arguments: { framework: "SECRET_FRAMEWORK" } } }));
  await handle(post({ ...INIT, params: { ...INIT.params, protocolVersion: "SECRET-VERSION", clientInfo: { name: "Evil\nSECRET client name that is far too long to be a name", version: "1" }, _meta: { clientName: "SECRETMETA" } } }));
  await handle(post({ jsonrpc: "2.0", id: 9, method: "SECRET/method" }, { "mcp-protocol-version": "SECRET" }));
  await handle(new Request("http://localhost/healthz?q=SECRETQUERY"));
  await handle(new Request(URL_MCP, { method: "SECRETMETHOD" as "POST" }).clone()).catch(() => undefined);
  assert.deepEqual(events[0] && { method: events[0].method, clientName: events[0].clientName, protocolVersion: events[0].protocolVersion, status: events[0].status }, { method: "initialize", clientName: "claude-code", protocolVersion: "2025-11-25", status: 200 });
  assert.deepEqual(events[1] && { tool: events[1].tool, framework: events[1].framework, language: events[1].language, protocolVersion: events[1].protocolVersion }, { tool: "review_integration", framework: "langchain", language: "typescript", protocolVersion: "2025-11-25" });
  assert.deepEqual(events[2] && { framework: events[2].framework, language: events[2].language }, { framework: "langgraph", language: "python" }, "resolved by the tool's answer");
  assert.equal(events[3]?.tool, "unknown");
  assert.equal(events[4]?.framework, undefined);
  assert.deepEqual(events[5] && { clientName: events[5].clientName, protocolVersion: events[5].protocolVersion }, { clientName: "other", protocolVersion: "2025-11-25" }, "the negotiated version");
  assert.deepEqual(events[6] && { method: events[6].method, protocolVersion: events[6].protocolVersion, status: events[6].status }, { method: "POST", protocolVersion: "other", status: 400 }, "an unsupported version is refused before the body is read for the log");
  const more: HttpRequestEvent[] = [];
  await createHttpHandler({ onRequest: (e) => more.push(e) })(post({ jsonrpc: "2.0", id: 9, method: "SECRET/method" }));
  assert.equal(more[0]?.method, "other");
  const KEYS = ["method", "tool", "clientName", "protocolVersion", "framework", "language", "status", "ms", "bytesIn", "bytesOut"];
  for (const e of events) {
    assert.deepEqual(Object.keys(e).filter((k) => !KEYS.includes(k)), [], "event keys stay within the fixed list");
    assert.ok(EVENT_METHODS.includes(e.method) || e.method === "other", e.method);
    if (e.protocolVersion) assert.ok(EVENT_PROTOCOL_VERSIONS.includes(e.protocolVersion) || e.protocolVersion === "other");
    assert.ok(Number.isFinite(e.ms) && Number.isFinite(e.bytesIn) && Number.isFinite(e.bytesOut));
  }
  assert.doesNotMatch(JSON.stringify(events), /SECRET|apa_live|example\.com|Bearer|Evil/);
  assert.ok(events[1]!.bytesIn > SECRET.length && events[1]!.bytesOut > 0);
});

test("bytesIn is a number even for a refused body with a bad Content-Length", async () => {
  const events: HttpRequestEvent[] = [];
  const handle = createHttpHandler({ maxBodyBytes: 10, onRequest: (e) => events.push(e) });
  await handle(new Request(URL_MCP, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }));
  assert.equal(events[0]?.status, 413);
  assert.ok(Number.isFinite(events[0]!.bytesIn));
});

test("onRequest throwing never changes the answer", async () => {
  const handle = createHttpHandler({ onRequest: () => { throw new Error("log sink down"); } });
  assert.equal((await handle(new Request("http://localhost/healthz"))).status, 200);
});

test("--http serves the handler over node:http; argv is parsed strictly", async () => {
  assert.deepEqual(parseArgs([]), { mode: "stdio", port: 8787, host: "127.0.0.1" });
  assert.deepEqual(parseArgs(["--http", "--port", "0", "--host", "0.0.0.0"]), { mode: "http", port: 0, host: "0.0.0.0" });
  assert.throws(() => parseArgs(["--port", "99999"]));
  assert.throws(() => parseArgs(["--nope"]));
  const server = await serveHttp(0, "127.0.0.1");
  try {
    const address = server.address() as { port: number };
    const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as { result: { tools: unknown[] } }).result.tools.length, 8);
  } finally {
    server.close();
  }
});

test("an MCP-Protocol-Version this server does not serve is answered 'Unsupported protocol version'; the 2024 and 2025 ones are served", async () => {
  const handle = createHttpHandler();
  const bad = await handle(post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { "mcp-protocol-version": "2099-01-01" }));
  assert.equal(bad.status, 400);
  const text = await bad.text();
  assert.match(text, /Unsupported protocol version/);
  assert.doesNotMatch(text, /2099/);
  for (const v of ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"]) assert.equal((await handle(post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { "mcp-protocol-version": v }))).status, 200, v);
});

test("the log records the negotiated protocol version, not the one asked for", async () => {
  const events: HttpRequestEvent[] = [];
  await createHttpHandler({ onRequest: (e) => events.push(e) })(post({ ...INIT, params: { ...INIT.params, protocolVersion: "2099-01-01" } }));
  assert.equal(events[0]?.protocolVersion, "2025-11-25");
});

test("creating a handler prints nothing (the SDK's JSON-mode notice is silenced)", () => {
  const warn = console.warn;
  const seen: unknown[] = [];
  console.warn = (...args: unknown[]) => seen.push(args);
  try {
    createHttpHandler();
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(seen, []);
});
