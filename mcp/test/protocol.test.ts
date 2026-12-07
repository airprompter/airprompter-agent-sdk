/**
 * Both protocol eras, end to end, with the SDK's own 2.x client: a client pinned to MCP 2026-07-28 (stateless,
 * `server/discover`) and a 2025 client (`initialize`, negotiating 2025-11-25 or 2025-06-18), over the HTTP handler, list
 * the same tools and get the same answers. (In memory, the tests in tools.test.ts speak 2025.)
 */

import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { serveHttp } from "../src/main.js";
import { createHttpHandler, type HttpRequestEvent } from "../src/transports/http.js";

async function overHttp(mode: "legacy" | { pin: string }) {
  const server = await serveHttp(0, "127.0.0.1");
  const { port } = server.address() as { port: number };
  const client = new Client({ name: "sdk-mcp-test", version: "0.0.0" }, { versionNegotiation: { mode } });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
  return { client, close: async () => { await client.close(); server.close(); } };
}

for (const mode of [{ pin: "2026-07-28" }, "legacy"] as const) {
  test(`HTTP, ${typeof mode === "string" ? "2025 initialize" : "2026-07-28 server/discover"}: tools/list and a tool call`, async () => {
    const { client, close } = await overHttp(mode);
    try {
      const { tools } = await client.listTools();
      assert.equal(tools.length, 8);
      assert.equal(tools[0]?.name, "plan_integration");
      const r = await client.callTool({ name: "get_framework_guide", arguments: { id: "langgraph-ts", includeCode: false } });
      assert.equal((r.structuredContent as { id: string }).id, "langgraph-ts");
    } finally {
      await close();
    }
  });
}

test("a 2026-07-28 client is served statelessly; the log names server/discover and the version, never a session", async () => {
  const events: HttpRequestEvent[] = [];
  const handle = createHttpHandler({ onRequest: (e) => events.push(e) });
  const client = new Client({ name: "claude-code", version: "2.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  await client.connect(new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), { fetch: async (url, init) => handle(new Request(url, init)) }));
  try {
    await client.callTool({ name: "list_frameworks", arguments: { language: "python" } });
  } finally {
    await client.close();
  }
  const discover = events.find((e) => e.method === "server/discover");
  assert.ok(discover, JSON.stringify(events));
  assert.equal(discover.protocolVersion, "2026-07-28");
  assert.equal(discover.status, 200);
  assert.ok(events.some((e) => e.method === "tools/call" && e.tool === "list_frameworks" && e.language === "python"));
  assert.ok(!events.some((e) => e.method === "initialize"), "no 2025 handshake");
});

for (const mode of [{ pin: "2026-07-28" }, "legacy"] as const) {
  test(`stdio, ${typeof mode === "string" ? "2025 initialize" : "2026-07-28 server/discover"}: the binary lists the tools`, async () => {
    const { StdioClientTransport } = await import("@modelcontextprotocol/client/stdio");
    const client = new Client({ name: "sdk-mcp-test", version: "0.0.0" }, { versionNegotiation: { mode } });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", "tsx", fileURLToPath(new URL("../src/main.ts", import.meta.url))], stderr: "ignore" }));
    try {
      assert.equal((await client.listTools()).tools.length, 8);
    } finally {
      await client.close();
    }
  });
}

test("stdio: a line that is not JSON is answered with -32700 and the next line is served", async () => {
  const { PassThrough } = await import("node:stream");
  const { jsonLinesOnly } = await import("../src/transports/stdio.js");
  const input = new PassThrough();
  const output = new PassThrough();
  const passed = jsonLinesOnly(input, output);
  const written: string[] = [];
  output.on("data", (chunk: Buffer) => written.push(chunk.toString()));
  const forwarded: string[] = [];
  passed.on("data", (chunk: Buffer) => forwarded.push(chunk.toString()));
  input.end('not json\n{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
  await new Promise((resolve) => passed.on("end", resolve));
  assert.deepEqual(JSON.parse(written.join("")), { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error: the line is not JSON." } });
  assert.equal(forwarded.join(""), '{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
});
