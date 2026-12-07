/**
 * The registry, the inventory and the server agree: the same tools in the same order, every one read-only with the
 * same four annotations, descriptions and instructions inside their caps, and the root exports derived from them.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { FRAMEWORK_IDS, KNOWLEDGE_SDK_VERSION, SDK_MCP_VERSION, TOOL_NAMES } from "../src/index.js";
import { SERVER_INSTRUCTIONS } from "../src/instructions.js";
import { loadKnowledge } from "../src/knowledge/load.js";
import { TOOL_ANNOTATIONS } from "../src/server.js";
import { TOOLS } from "../src/tools/registry.js";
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

test("descriptions lead with customer language, stay under 600 characters and name no other tool", () => {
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
      assert.ok(tool.outputSchema?.properties?.sdkVersion, `${tool.name} states the SDK version`);
      assert.match(tool.name, /^[A-Za-z0-9_.-]{1,128}$/);
    }
    const info = client.getServerVersion();
    assert.equal(info?.name, "airprompter-agent-sdk");
    assert.equal(info?.version, SDK_MCP_VERSION);
    assert.equal(client.getInstructions(), SERVER_INSTRUCTIONS);
  } finally {
    await close();
  }
});

test("versions: the package, its knowledge and the SDK are one lockstep version", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string; dependencies: Record<string, string> };
  const sdk = JSON.parse(readFileSync(new URL("../../sdk-typescript/packages/sdk/package.json", import.meta.url), "utf8")) as { version: string };
  assert.equal(SDK_MCP_VERSION, pkg.version);
  assert.equal(KNOWLEDGE_SDK_VERSION, sdk.version);
  assert.equal(pkg.version, sdk.version);
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ["@modelcontextprotocol/sdk", "zod"], "runtime dependencies are the MCP SDK and zod only");
});

test("FRAMEWORK_IDS is every framework the guides cover, sorted, adapters and fallbacks", () => {
  const knowledge = loadKnowledge();
  assert.deepEqual([...FRAMEWORK_IDS], [...new Set(knowledge.guides.map((g) => g.framework))].sort());
  for (const id of ["langchain", "langgraph", "openai", "anthropic", "ai-sdk", "openai-agents", "mastra", "steps", "litellm", "pydantic-ai", "claude-agent-sdk", "crewai", "google-adk", "llamaindex", "microsoft-agent-framework"]) assert.ok(FRAMEWORK_IDS.includes(id), id);
});
