/**
 * The package works bundled into one file, as a Lambda does it: esbuild bundles the root entry, and the bundle
 * answers tools/list and a tool call through `createHttpHandler` with no file of the package beside it (the knowledge
 * is imported as JSON modules, never read from disk).
 */

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";

test("an esbuild single-file bundle serves tools/list and a tool call", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sdk-mcp-bundle-"));
  try {
    const outfile = join(dir, "handler.mjs");
    await build({ entryPoints: [fileURLToPath(new URL("../src/index.ts", import.meta.url))], bundle: true, platform: "node", format: "esm", target: "node22", outfile, logLevel: "silent" });
    assert.deepEqual(readdirSync(dir), ["handler.mjs"], "one file, nothing beside it");
    const { createHttpHandler } = (await import(pathToFileURL(outfile).href)) as typeof import("../src/index.js");
    const handle = createHttpHandler();
    const call = async (body: unknown) => (await handle(new Request("http://localhost/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(body) }))).json() as Promise<{ result: Record<string, any> }>; // eslint-disable-line @typescript-eslint/no-explicit-any
    assert.equal((await call({ jsonrpc: "2.0", id: 1, method: "tools/list" })).result.tools.length, 8);
    const guide = await call({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_framework_guide", arguments: { id: "langgraph-ts" } } });
    assert.equal(guide.result.structuredContent.id, "langgraph-ts");
    assert.ok(guide.result.structuredContent.files.some((f: { code: string }) => f.code.includes("airprompterChatModel")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
