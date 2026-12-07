/**
 * The registry, the inventory and the server agree: the same tools in the same order, every one read-only with the
 * same four annotations, descriptions and instructions inside their caps, and the root exports derived from them.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import test from "node:test";

import { FRAMEWORK_IDS, KNOWLEDGE_SDK_VERSION, SDK_MCP_VERSION, TOOL_NAMES } from "../src/index.js";
import { SERVER_INSTRUCTIONS } from "../src/instructions.js";
import { loadKnowledge } from "../src/knowledge/load.js";
import { TOOL_ANNOTATIONS } from "../src/server.js";
import { TOOLS } from "../src/tools/registry.js";
import { FIRST_PUBLISHED_MCP_VERSION } from "../src/knowledge/detect.js";
import { compareVersions } from "../src/knowledge/versions.js";
import { connectInMemory } from "./helpers.js";

const inventory = JSON.parse(readFileSync(new URL("../tool-inventory.json", import.meta.url), "utf8")) as Record<string, Array<{ name: string; access: string; example: string }>>;
const EXPECTED = ["plan_integration", "list_frameworks", "get_framework_guide", "get_project_structure", "review_integration", "search_sdk_docs", "read_sdk_doc", "get_adapter_contract"];

test("the registry holds exactly the eight tools, in order, and TOOL_NAMES is derived from it", () => {
  assert.deepEqual(TOOLS.map((t) => t.name), EXPECTED);
  assert.deepEqual([...TOOL_NAMES], EXPECTED);
  assert.ok(Object.isFrozen(TOOL_NAMES));
});

test("tool-inventory.json equals the registry: names in order, categories, examples, read-only", () => {
  const flat = Object.entries(inventory).flatMap(([category, tools]) => tools.map((t) => ({ category, ...t })));
  assert.deepEqual(flat.map((t) => t.name), TOOLS.map((t) => t.name));
  for (const [i, tool] of TOOLS.entries()) {
    const entry = flat[i]!;
    assert.equal(entry.category, tool.category, tool.name);
    assert.equal(entry.access, "read-only", tool.name);
    assert.equal(entry.example, tool.example, tool.name);
    assert.ok(!entry.example.includes(tool.name) && !entry.example.includes(tool.name.replace(/_/g, " ")), `${tool.name}: the example is customer language, not the tool's name`);
    assert.deepEqual(Object.keys(entry).sort(), ["access", "category", "example", "name"]);
  }
});

test("descriptions lead with customer language, stay under 600 characters (4 KiB in all) and name no other tool", () => {
  const total = TOOLS.reduce((sum, tool) => sum + Buffer.byteLength(tool.description), 0);
  assert.ok(total <= 4096, `${total} bytes of descriptions`);
  for (const tool of TOOLS) {
    assert.ok(tool.description.length <= 600, `${tool.name}: ${tool.description.length} characters`);
    assert.match(tool.description, /AirPrompter/, `${tool.name} names the product`);
    for (const other of TOOLS) if (other !== tool) assert.ok(!tool.description.includes(other.name), `${tool.name} names ${other.name}`);
  }
});

test("instructions stay under 3,500 characters, say plan_integration comes first, and route account and local work elsewhere", () => {
  assert.ok(SERVER_INSTRUCTIONS.length <= 3500, `${SERVER_INSTRUCTIONS.length}`);
  assert.match(SERVER_INSTRUCTIONS, /Start with plan_integration/);
  assert.match(SERVER_INSTRUCTIONS, /Not for: saving, finding, sharing or running prompts/);
  assert.match(SERVER_INSTRUCTIONS, /kept local/);
});

test("tools/list over MCP: the order, the four annotations, an input and an output schema on every tool", async () => {
  const { client, close } = await connectInMemory();
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name), EXPECTED);
    for (const tool of tools) {
      assert.deepEqual({ readOnlyHint: tool.annotations?.readOnlyHint, destructiveHint: tool.annotations?.destructiveHint, idempotentHint: tool.annotations?.idempotentHint, openWorldHint: tool.annotations?.openWorldHint }, TOOL_ANNOTATIONS, tool.name);
      assert.equal(tool.inputSchema.type, "object", tool.name);
      assert.equal(tool.outputSchema?.type, "object", tool.name);
      assert.ok((tool.outputSchema?.properties as Record<string, unknown> | undefined)?.sdkVersion, `${tool.name} states the SDK version`);
      assert.match(tool.name, /^[A-Za-z0-9_.-]{1,128}$/);
    }
    assert.equal(client.getServerCapabilities()?.tools?.listChanged, false, "the tool list is fixed for a version");
    const info = client.getServerVersion();
    assert.equal(info?.name, "airprompter-agent-sdk");
    assert.equal(info?.version, SDK_MCP_VERSION);
    assert.equal(client.getInstructions(), SERVER_INSTRUCTIONS);
  } finally {
    await close();
  }
});

/**
 * The golden snapshots a live check can compare a running server against, byte for byte. test/fixtures/README.md
 * states the normalisation, so another repository (prompt-haven's hosted live check) can reproduce it exactly.
 */
export function toolsListSnapshot(tools: ReadonlyArray<{ name: string; title?: string | undefined; description?: string | undefined; inputSchema: unknown; outputSchema?: unknown; annotations?: unknown }>): string {
  // The JSON Schema dialect is the MCP SDK's (2020-12 on the 2.x line), checked on its own: the tool layer is the rest.
  const strip = (schema: unknown) => {
    const { $schema, ...rest } = (schema ?? {}) as Record<string, unknown>;
    assert.equal($schema, "https://json-schema.org/draft/2020-12/schema");
    return rest;
  };
  const shape = tools.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: strip(t.inputSchema), outputSchema: strip(t.outputSchema), annotations: t.annotations }));
  return `${JSON.stringify(shape, null, 2)}\n`;
}

function golden(name: string, actual: string, what: string): void {
  const file = new URL(`./fixtures/${name}`, import.meta.url);
  // In CI a missing snapshot is a failure, never a fresh file: the check would otherwise pass against itself.
  const ci = process.env.CI === "1" || process.env.CI?.toLowerCase() === "true";
  assert.ok(existsSync(file) || !ci, `test/fixtures/${name} is missing: write it locally with UPDATE_SNAPSHOT=1 npm test and commit it`);
  if (process.env.UPDATE_SNAPSHOT === "1" || !existsSync(file)) {
    mkdirSync(new URL("./fixtures/", import.meta.url), { recursive: true });
    writeFileSync(file, actual);
  }
  assert.equal(actual, readFileSync(file, "utf8"), `${what} changed: review it, then UPDATE_SNAPSHOT=1 npm test`);
}

test("tools/list is the golden snapshot, byte for byte: names, titles, descriptions, JSON Schemas, annotations (UPDATE_SNAPSHOT=1 rewrites it)", async () => {
  const { client, close } = await connectInMemory();
  try {
    golden("tools-list.json", toolsListSnapshot((await client.listTools()).tools), "the tool layer");
  } finally {
    await close();
  }
});

test("the initialize instructions are the golden snapshot, byte for byte (UPDATE_SNAPSHOT=1 rewrites it)", async () => {
  const { client, close } = await connectInMemory();
  try {
    const instructions = client.getInstructions();
    assert.equal(instructions, SERVER_INSTRUCTIONS);
    golden("instructions.txt", `${instructions}\n`, "the server instructions");
  } finally {
    await close();
  }
});

test("versions: the package, its knowledge and the SDK are one lockstep version", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string; dependencies: Record<string, string> };
  const sdk = JSON.parse(readFileSync(new URL("../../sdk-typescript/packages/sdk/package.json", import.meta.url), "utf8")) as { version: string };
  assert.equal(SDK_MCP_VERSION, pkg.version);
  assert.equal(pkg.version, sdk.version, "mcp/ moves with the SDK's lockstep version");
  const knowledgeFor = (pkg as { airprompter?: { knowledgeFor?: string } }).airprompter?.knowledgeFor;
  assert.equal(KNOWLEDGE_SDK_VERSION, knowledgeFor, "the content is for the release named in airprompter.knowledgeFor");
  assert.ok((compareVersions(KNOWLEDGE_SDK_VERSION, sdk.version) ?? -1) >= 0, "never a release older than the packages here");
  assert.ok((compareVersions(FIRST_PUBLISHED_MCP_VERSION, KNOWLEDGE_SDK_VERSION) ?? 1) <= 0, "the first published server is at or before the content's release");
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ["@modelcontextprotocol/server", "zod"], "runtime dependencies are the MCP server SDK and zod only");
  assert.ok("zod" in pkg.dependencies);
  assert.equal((pkg as { mcpName?: string }).mcpName, "com.airprompter/agent-sdk", "the MCP Registry name");
  assert.ok((pkg as { files?: string[] }).files?.includes("npm-shrinkwrap.json"));
});

test("FRAMEWORK_IDS is every framework the guides cover, sorted, adapters and fallbacks", () => {
  const knowledge = loadKnowledge();
  assert.deepEqual([...FRAMEWORK_IDS], [...new Set(knowledge.guides.map((g) => g.framework))].sort());
  for (const id of ["langchain", "langgraph", "openai", "anthropic", "ai-sdk", "openai-agents", "mastra", "steps", "litellm", "pydantic-ai", "claude-agent-sdk", "crewai", "google-adk", "llamaindex", "microsoft-agent-framework"]) assert.ok(FRAMEWORK_IDS.includes(id), id);
});

const knowledge = loadKnowledge();

/**
 * The rebase onto the renumber (AIR-2694). That branch has no mcp/; in the rebase that brings it here, in the same
 * commit: (1) node sdk-typescript/scripts/version-lockstep.mjs --set 0.4.8 (mcp version, shrinkwrap, knowledgeFor);
 * (2) mcp/package.json airprompter.signatureChange and airprompter.renumberedFrom to 0.4.8; (3) node
 * scripts/build-knowledge.mjs, and commit mcp/src/generated/sdk-facts.json. What is left undone, for these facts.
 */
function rebaseProblems(f: typeof knowledge.facts, mcpVersion: string): string[] {
  if (f.rcLine.typescript.includes(f.sdkPackageVersion.typescript)) return []; // still on a candidate: not rebased yet
  const out: string[] = [];
  if (f.rcLine.typescript.includes(f.renumberedFrom.typescript)) out.push(`renumberedFrom is still a candidate (${f.renumberedFrom.typescript})`);
  if (f.rcLine.typescript.includes(f.signatureChange.typescript)) out.push(`signatureChange is still a candidate (${f.signatureChange.typescript})`);
  if (f.sdkVersion.typescript !== f.sdkPackageVersion.typescript) out.push(`knowledgeFor (${f.sdkVersion.typescript}) is not the packages' version (${f.sdkPackageVersion.typescript})`);
  if (mcpVersion !== f.sdkPackageVersion.typescript) out.push(`mcp/package.json (${mcpVersion}) is not the packages' version`);
  if (f.sdkPackageVersion.typescript === "0.4.8") {
    for (const [name, value] of [["knowledgeFor", f.sdkVersion.typescript], ["signatureChange", f.signatureChange.typescript], ["renumberedFrom", f.renumberedFrom.typescript]] as const) if (value !== "0.4.8") out.push(`${name} is ${value}, not 0.4.8`);
  }
  return out;
}

test("rebase onto the renumber (AIR-2694): once the SDK packages are on the new line, every version field moved with them", () => {
  assert.deepEqual(rebaseProblems(knowledge.facts, SDK_MCP_VERSION), [], "rebase checklist: version-lockstep --set 0.4.8; signatureChange and renumberedFrom to 0.4.8; node scripts/build-knowledge.mjs");
  // A rebase that stopped after the packages moved fails.
  const rc9 = { typescript: "1.0.0-rc.9", python: "1.0.0rc9" };
  const half = { ...knowledge.facts, sdkPackageVersion: { typescript: "0.4.8", python: "0.4.8" }, sdkVersion: rc9, signatureChange: rc9, renumberedFrom: rc9 };
  assert.deepEqual(rebaseProblems(half, "1.0.0-rc.8"), [
    `renumberedFrom is still a candidate (${half.renumberedFrom.typescript})`,
    `signatureChange is still a candidate (${half.signatureChange.typescript})`,
    `knowledgeFor (${half.sdkVersion.typescript}) is not the packages' version (0.4.8)`,
    `mcp/package.json (1.0.0-rc.8) is not the packages' version`,
    `knowledgeFor is ${half.sdkVersion.typescript}, not 0.4.8`,
    `signatureChange is ${half.signatureChange.typescript}, not 0.4.8`,
    `renumberedFrom is ${half.renumberedFrom.typescript}, not 0.4.8`,
  ]);
  const v = { typescript: "0.4.8", python: "0.4.8" };
  assert.deepEqual(rebaseProblems({ ...half, sdkVersion: v, signatureChange: v, renumberedFrom: v }, "0.4.8"), [], "a complete rebase passes");
});
