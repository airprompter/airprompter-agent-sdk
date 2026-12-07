/**
 * Each tool's happy path, its bounds and its unknown ids, called through `callTool` (the same path the server uses),
 * and the round trip over MCP for every tool with the client validating each answer against its output schema.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { callTool, toolContext } from "../src/server.js";
import { TOOLS } from "../src/tools/registry.js";
import { connectInMemory } from "./helpers.js";

const ctx = toolContext();
const tool = (name: string) => TOOLS.find((t) => t.name === name)!;
const call = (name: string, input: unknown) => callTool(tool(name), input, ctx);
const text = (r: ReturnType<typeof call>) => (r.content[0] as { text: string }).text;
const data = (r: ReturnType<typeof call>) => r.structuredContent as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const VERSION_LINE = /Content is for the AirPrompter Agent SDK \d/;

const PACKAGE_JSON = JSON.stringify({ dependencies: { "@airprompter/agent-sdk": "1.0.0-rc.7", "@airprompter/datastore-s3": "1.0.0-rc.7", "@langchain/langgraph": "1.7.5", "@langchain/core": "1.5.1" } }, null, 2);
const PYPROJECT = `[project]\nname = "support"\nrequires-python = ">=3.11"\ndependencies = [\n  "airprompter-agent[langchain]>=1.0.0rc5",\n  "langchain==1.4.8",\n  "langgraph==1.2.19",\n]\n`;

export const HAPPY: Record<string, unknown> = {
  plan_integration: { goal: "Add AirPrompter to my LangGraph agent", manifests: [{ filename: "package.json", content: PACKAGE_JSON }] },
  list_frameworks: {},
  get_framework_guide: { id: "langchain-py" },
  get_project_structure: { kind: "new-app", language: "typescript" },
  review_integration: { code: 'from airprompter_agent.frameworks.langchain import airprompter\nagent = create_agent(model, middleware=[airprompter(ap, slots="s"), ModelFallbackMiddleware("x")])\n', manifest: PYPROJECT },
  search_sdk_docs: { query: "rate a run thumbs feedback" },
  read_sdk_doc: { id: "docs/telemetry.md#rate-a-run" },
  get_adapter_contract: {},
};

test("every tool answers its happy path with the version line, structured content and no error", () => {
  for (const t of TOOLS) {
    const r = call(t.name, HAPPY[t.name]);
    assert.notEqual(r.isError, true, `${t.name}: ${text(r).slice(0, 300)}`);
    assert.match(text(r), VERSION_LINE, t.name);
    assert.equal(data(r).sdkVersion.typescript, ctx.knowledge.facts.sdkVersion.typescript, t.name);
  }
});

test("plan_integration: detects TypeScript and LangGraph, flags the rc.7 pin with the exact upgrade line, ships the composition root", () => {
  const r = data(call("plan_integration", HAPPY.plan_integration));
  assert.equal(r.language, "typescript");
  assert.equal(r.framework, "langgraph");
  assert.equal(r.guideId, "langgraph-ts");
  assert.equal(r.versionNotice.theirs, "1.0.0-rc.7");
  assert.equal(r.versionNotice.upgrade, `npm install --save-exact @airprompter/agent-sdk@${ctx.knowledge.facts.sdkVersion.typescript} @airprompter/datastore-s3@${ctx.knowledge.facts.sdkVersion.typescript}`);
  assert.equal(r.versionNotice.matchingServer, "npx -y @airprompter/agent-sdk-mcp@1.0.0-rc.7");
  assert.ok(r.files.some((f: { role: string; code: string }) => f.role === "root" && f.code.includes("AirPrompterAgent.start")));
  assert.ok(r.next.some((n: { tool: string }) => n.tool === "review_integration"));
  assert.equal(r.question, undefined, "the stack was clear: no question");
});

test("plan_integration: Python from a pyproject, a range pin noted; no manifest asks one question and still plans", () => {
  const py = data(call("plan_integration", { goal: "version our agent's prompts", manifests: [{ filename: "pyproject.toml", content: PYPROJECT }] }));
  assert.equal(py.language, "python");
  assert.equal(py.framework, "langchain");
  assert.ok(py.notes.some((n: string) => /not pinned exactly/.test(n)));
  assert.match(py.install.command, /^pip install "airprompter-agent\[langchain\]==1\.0\.0rc\d+"$/);
  const bare = data(call("plan_integration", {}));
  assert.equal(typeof bare.question, "string");
  assert.ok(bare.files.length > 0);
  const fallback = data(call("plan_integration", { framework: "crewai", language: "python" }));
  assert.ok(fallback.notes.some((n: string) => /no AirPrompter adapter yet/.test(n)));
  assert.ok(fallback.next.some((n: { tool: string }) => n.tool === "get_adapter_contract"));
});

test("unknown ids and frameworks come back as isError with the valid ids, never a throw", () => {
  const cases: Array<[string, unknown]> = [
    ["plan_integration", { framework: "haystack" }],
    ["plan_integration", { framework: "mastra", language: "python" }],
    ["get_framework_guide", { id: "nope-ts" }],
    ["get_framework_guide", { framework: "langchain" }],
    ["get_framework_guide", {}],
    ["review_integration", { code: "x = 1", framework: "haystack" }],
    ["read_sdk_doc", { id: "docs/telemetry.md#no-such-anchor" }],
  ];
  for (const [name, input] of cases) {
    const r = call(name, input);
    assert.equal(r.isError, true, `${name} ${JSON.stringify(input)}`);
    assert.ok(Array.isArray(data(r).validIds) && data(r).validIds.length > 0, name);
    assert.match(text(r), VERSION_LINE);
  }
});

test("list_frameworks: every adapter the SDK ships, with its import and promise; fallbacks without an import", () => {
  const all = data(call("list_frameworks", {})).frameworks as Array<{ id: string; kind: string; import?: string; promise: string }>;
  for (const a of [...ctx.knowledge.facts.typescript.adapters, ...ctx.knowledge.facts.python.adapters]) assert.ok(all.some((f) => f.import === a.import), a.id);
  assert.equal(all.find((f) => f.id === "langgraph-ts")?.promise, "outside");
  assert.equal(all.find((f) => f.id === "langchain-ts")?.promise, "inside");
  for (const f of all.filter((x) => x.kind === "fallback")) assert.equal(f.import, undefined, f.id);
  const py = data(call("list_frameworks", { language: "python", kind: "adapter" })).frameworks as Array<{ language: string; kind: string }>;
  assert.ok(py.every((f) => f.language === "python" && f.kind === "adapter"));
});

test("get_framework_guide: the adapter's options come from the source; LangGraph states the argument-order trap", () => {
  const g = data(call("get_framework_guide", { framework: "langgraph", language: "python" }));
  assert.equal(g.id, "langgraph-py");
  assert.deepEqual(g.adapter.options.map((o: { name: string }) => o.name), ["slots", "model_for", "now"]);
  assert.ok(g.traps.some((t: string) => /Argument order/.test(t)));
  const lean = data(call("get_framework_guide", { id: "langchain-ts", includeCode: false }));
  assert.ok(lean.files.every((f: { code: string }) => f.code === ""));
});

test("review_integration: findings carry rule, line and fix; manifest rules without a manifest are 'could not check'", () => {
  const r = data(call("review_integration", HAPPY.review_integration));
  assert.equal(r.heuristic, true);
  assert.ok(r.findings.some((f: { ruleId: string; line: number }) => f.ruleId === "langchain.middleware-last" && f.line === 2));
  assert.ok(r.findings.some((f: { ruleId: string }) => f.ruleId === "sdk.pin-exact"));
  const noManifest = data(call("review_integration", { code: "const x = 1;" }));
  assert.ok(noManifest.couldNotCheck.some((c: { ruleId: string }) => c.ruleId === "sdk.pin-exact"));
  assert.equal(noManifest.language, "typescript");
});

test("search and read: ranked ids that the reader opens, with related ids; a section is cut at maxChars", () => {
  const hits = data(call("search_sdk_docs", { query: "langgraph interrupt resume", limit: 3 })).results as Array<{ id: string }>;
  assert.ok(hits.length > 0 && hits.length <= 3);
  for (const hit of hits) assert.notEqual(call("read_sdk_doc", { id: hit.id }).isError, true, hit.id);
  const filtered = data(call("search_sdk_docs", { query: "langgraph", path: "sdk-python/" })).results as Array<{ path: string }>;
  assert.ok(filtered.every((h) => h.path.startsWith("sdk-python/")));
  const read = data(call("read_sdk_doc", { id: "sdk-typescript/README.md#langgraph", maxChars: 1000 }));
  assert.equal(read.truncated, true);
  assert.ok(read.text.length <= 1010);
  assert.ok(read.related.includes("sdk-python/README.md#langgraph"));
  assert.equal(data(call("search_sdk_docs", { query: "zzqqxx" })).results.length, 0);
});

test("get_adapter_contract: both contracts, the CONTRIBUTING checklist and the guide requirement", () => {
  const r = data(call("get_adapter_contract", {}));
  assert.deepEqual(r.contract.map((c: { language: string }) => c.language), ["typescript", "python"]);
  assert.match(r.checklist, /frameworks\/<name>/);
  assert.match(r.guideRequirement, /mcp\/knowledge\/frameworks/);
  assert.equal(data(call("get_adapter_contract", { language: "python" })).contract.length, 1);
});

test("bounds: over 64 KiB of code, an over-long query or id, five manifests: refused by the input schema over MCP", async () => {
  const { client, close } = await connectInMemory();
  try {
    const big = "x".repeat(64 * 1024 + 1);
    const refused: Array<[string, Record<string, unknown>]> = [
      ["review_integration", { code: big }],
      ["review_integration", { code: "x", manifest: "y".repeat(16 * 1024 + 1) }],
      ["plan_integration", { manifests: Array.from({ length: 5 }, () => ({ content: "{}" })) }],
      ["plan_integration", { manifests: [{ content: "a".repeat(40 * 1024) }, { content: "b".repeat(40 * 1024) }] }],
      ["search_sdk_docs", { query: "q".repeat(501) }],
      ["read_sdk_doc", { id: "i".repeat(301) }],
      ["get_project_structure", { kind: "monolith", language: "typescript" }],
    ];
    for (const [name, args] of refused) {
      const r = await client.callTool({ name, arguments: args });
      assert.equal(r.isError, true, `${name} accepted ${JSON.stringify(args).slice(0, 80)}`);
      assert.match((r.content as Array<{ text: string }>)[0]!.text, /validation/i);
    }
  } finally {
    await close();
  }
});

test("round trip over MCP: every tool, its answer valid against its output schema, text and structured content", async () => {
  const { client, close } = await connectInMemory();
  try {
    await client.listTools(); // the client validates structuredContent against each tool's outputSchema from here on
    for (const t of TOOLS) {
      const r = await client.callTool({ name: t.name, arguments: HAPPY[t.name] as Record<string, unknown> });
      assert.notEqual(r.isError, true, t.name);
      assert.equal((r.content as Array<{ type: string }>)[0]!.type, "text");
      assert.ok(r.structuredContent, t.name);
    }
  } finally {
    await close();
  }
});
