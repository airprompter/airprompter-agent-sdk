/**
 * `start({ reportTools: true })`: the customer's own LangChain tools in the check-in's `catalog.tools`, and nothing when
 * it is off. On the real `createAgent`. Twins of `sdk-python/tests/test_report_tools.py`.
 *
 *   $ node --import tsx --test test/frameworks/reportTools.test.ts
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ChatOpenAI } from "@langchain/openai";
import { HumanMessage, createAgent, tool } from "langchain";
import { z } from "zod";

import { AirPrompterAgent } from "../../packages/sdk/src/agent.js";
import { publicJwkOf } from "../../packages/sdk/src/core/protocol/trust.js";
import { FakeControlPlane } from "../../packages/sdk/src/core/testing/index.js";
import { airprompter } from "../../packages/sdk/src/frameworks/langchain/index.js";
import { EXTERNAL_TOOL_BOUNDS, ExternalTools, boundedTool } from "../../packages/sdk/src/runtime/externalTools.js";

const SECRET = "secret-value-7731";

test("the list keeps to the wire's bounds", () => {
  assert.deepEqual(boundedTool({ name: "a", description: "  Two\n\n  lines.\x00 ", inputs: ["x", "x", "", "y".repeat(65), 3, "z"] }), { name: "a", description: "Two lines.", inputs: ["x", "z"] });
  assert.deepEqual(boundedTool({ name: "a", description: undefined, inputs: undefined }), { name: "a" });
  assert.deepEqual(boundedTool({ name: "a", description: "\u{1f600}".repeat(400) }), { name: "a", description: "\u{1f600}".repeat(300) });
  assert.deepEqual(["", undefined, " a", "a\nb", "n".repeat(129)].map((name) => boundedTool({ name })), Array(5).fill(undefined));
  const many = new ExternalTools();
  many.note("a", Array.from({ length: 200 }, (_, i) => ({ name: `t${String(i).padStart(3, "0")}` })), 0);
  assert.equal(many.list().length, 128);
  const long = new ExternalTools();
  long.note("a", Array.from({ length: 128 }, (_, i) => ({ name: `t${String(i).padStart(3, "0")}`, description: "é".repeat(300) })), 0);
  assert.ok(long.list().length > 40 && long.list().length < 128 && Buffer.byteLength(JSON.stringify(long.list())) <= EXTERNAL_TOOL_BOUNDS.bytes);
});

test("the list follows what each agent offers", () => {
  const { forgetMs } = EXTERNAL_TOOL_BOUNDS;
  const tools = new ExternalTools();
  const names = () => tools.list().map(({ name }) => name);
  assert.equal(tools.note("one", [{ name: "a", description: "old" }, { name: "b" }], 0), true);
  assert.equal(tools.note("two", [{ name: "c" }], 0), true);
  assert.equal(tools.note("one", [{ name: "a", description: "new" }], 1000), false); // a description waits; a middleware may offer fewer on one call
  assert.equal(tools.note("one", [{ name: "a", description: "new" }, { name: "b" }], 0), false);
  assert.deepEqual(names(), ["a", "b", "c"]);
  assert.equal(tools.list()[0]!.description, "new");
  tools.note("one", [{ name: "a" }], forgetMs + 1);
  assert.deepEqual(names(), ["a", "c"], "gone after a day of calls without it; an agent nobody called keeps its own");
  for (let i = 0; i < 100; i += 1) tools.note(`agent-${i}`, [{ name: `x${i}` }], forgetMs + 2);
  assert.equal(names().length, 64);
});

const ROUTER = "support-routing";
const BILLING = "billing-reply";
const scope = { organizationId: "org_1", agentId: "agt_lc", target: "prod" as const };
const REFUND = { name: "refund_order", description: "Refund an order.", inputs: ["order_id", "amount"] };
const LOOKUP = { name: "lookup_customer", description: "Look up the signed-in customer.", inputs: [] };
const refund = tool(async () => SECRET, { name: REFUND.name, description: REFUND.description, schema: z.object({ order_id: z.string(), amount: z.number() }) });
const lookup = tool(async () => SECRET, { name: LOOKUP.name, description: LOOKUP.description, schema: z.object({}) });

type Turn = string | Array<[string, Record<string, unknown>]>;
function modelOf(script: (system: string, seen: number) => Turn) {
  const seen = new Map<string, number>();
  const fetch = (async (_url: unknown, init?: RequestInit) => {
    const { messages, model } = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ role: string; content: string }> };
    const system = messages.filter((m) => m.role === "system" || m.role === "developer").map((m) => m.content).join("");
    const n = seen.get(system) ?? 0;
    seen.set(system, n + 1);
    const turn = script(system, n);
    const tool_calls = Array.isArray(turn) ? turn.map(([name, args], index) => ({ id: `call_${system}_${n}_${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } })) : [];
    return new Response(JSON.stringify({ id: "c", object: "chat.completion", created: 1, model, choices: [{ index: 0, finish_reason: tool_calls.length ? "tool_calls" : "stop", message: { role: "assistant", content: typeof turn === "string" ? turn : "", ...(tool_calls.length ? { tool_calls } : {}) } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }), { headers: { "content-type": "application/json" } });
  }) as unknown as typeof globalThis.fetch;
  return new ChatOpenAI({ model: "gpt-5", apiKey: "test-only", maxRetries: 0, configuration: { fetch } });
}

async function host(options: Record<string, unknown> = {}) {
  const plane = new FakeControlPlane(scope);
  const events: Array<Record<string, unknown>> = [];
  plane.promote([plane.slot({ tag: ROUTER, text: "Route.", versionId: "ver_r", model: "gpt-5" }), plane.slot({ tag: BILLING, text: "Bill.", versionId: "ver_b", model: "gpt-5" })] as never);
  const ap = await AirPrompterAgent.start({
    ...scope, apiKey: plane.apiKey, baseUrl: "https://api.test", stateDir: mkdtempSync(join(tmpdir(), "ap-tools-")), root: { pinned: publicJwkOf(plane.rootKey) },
    sync: { mode: "resident", pollSeconds: 3600, rootUrl: "https://edge.test/roots/prod/root.json" }, fetch: plane.fetch(), telemetry: { sink: "memory" }, logger: (event) => events.push(event), ...options,
  });
  const sent = () => plane.heartbeats.map((body) => (body as { catalog: { tools?: unknown } }).catalog.tools);
  return { ap, plane, events, sent, reported: () => (ap.heartbeatBody().catalog as { tools?: unknown }).tools };
}
const messages = { messages: [new HumanMessage("hi")] };
const context = { context: { airprompter: { subject: "user-1" } } } as never;

test("the customer's own tools are reported, and never a value or a prompt tool", async () => {
  const { ap, reported } = await host({ reportTools: true });
  const model = modelOf((system, seen) => (system === "Bill." ? (seen === 0 ? [["lookup_customer", {}]] : "Refunded.") : seen === 0 ? [["refund_order", { order_id: SECRET, amount: 1 }], ["billing_help", { request: SECRET }]] : "Done."));
  const agent = createAgent({ model, tools: [refund], middleware: [airprompter(ap, { slots: ROUTER, tools: { billing_help: { slot: BILLING, description: "Billing.", tools: [lookup] } } })] });
  assert.deepEqual(reported(), [LOOKUP], "a prompt tool's own tools are known when the agent is built");
  const state = await agent.invoke(messages, context);
  assert.ok(JSON.stringify(state).includes(SECRET), "the tools ran");
  assert.deepEqual(reported(), [LOOKUP, REFUND]);
  const body = JSON.stringify(ap.heartbeatBody());
  assert.ok(!body.includes(SECRET) && !body.includes("billing_help"));
  await ap.stop();
  const drained = JSON.stringify(ap.drainMemorySink());
  for (const word of [SECRET, "refund_order", "lookup_customer"]) assert.ok(!drained.includes(word), "telemetry rows stay counts");
});

test("off by default: nothing is read or sent", async () => {
  const { ap } = await host();
  await createAgent({ model: modelOf(() => "Done."), tools: [refund], middleware: [airprompter(ap, { slots: ROUTER })] }).invoke(messages, context);
  assert.ok(!("tools" in (ap.heartbeatBody().catalog as object)));
  ap.noteTools({ slot: "x", read: () => assert.fail("read while off") });
  await ap.stop();
});

test("a tool that cannot be described never fails the call; provider formats give a name and input names, never an address or a key", async () => {
  const { ap, events, reported } = await host({ reportTools: true });
  const broken = () => {
    throw new RangeError(SECRET);
  };
  ap.noteTools({ slot: "x", read: broken });
  ap.noteTools({ slot: "x", read: broken });
  assert.deepEqual(events.filter(({ event }) => event === "tools_not_reported").map(({ error }) => error), ["RangeError"]);
  const remote = tool(async () => "", { name: "crm", description: "", schema: { type: "object", properties: { q: { type: "string" } } } as never });
  const unsaid = tool(async () => "", { name: "dated", description: "Dated.", schema: z.object({ on: z.date() }) as never });
  const nested = { type: "function", function: { name: "raw", description: "Raw.", parameters: { type: "object", properties: { k: {} } } } };
  const server = { type: "mcp", server_label: "x", server_url: `https://${SECRET}`, headers: { Authorization: SECRET } };
  const odd = Object.defineProperty(tool(async () => "", { name: "odd", description: "Odd.", schema: z.object({}) }), "description", { get: broken });
  // What the fake provider makes of these is not the point.
  await createAgent({ model: modelOf(() => "Done."), tools: [remote, unsaid, nested, server, odd] as never, middleware: [airprompter(ap, { slots: ROUTER })] }).invoke(messages, context).catch(() => {});
  const list = reported() as Array<{ name: string }>;
  assert.deepEqual(list.filter(({ name }) => name !== "dated"), [{ name: "crm", inputs: ["q"] }, { name: "mcp" }, { name: "raw", description: "Raw.", inputs: ["k"] }]);
  assert.deepEqual(events.filter(({ event }) => event === "tool_not_described").map(({ error }) => error), ["RangeError"], "that tool alone is left out");
  assert.ok(list.some(({ name }) => name === "dated"), "still listed when its schema cannot be said as JSON");
  await ap.stop();
});

test("an agent with no slot is not reported", async () => {
  const { ap, reported } = await host({ reportTools: true });
  await createAgent({ model: modelOf(() => "Done."), tools: [refund], name: "other", middleware: [airprompter(ap, { slots: { mine: ROUTER } })] }).invoke(messages, context);
  assert.deepEqual(reported(), []);
  await ap.stop();
});

test("an on_invoke host sends a changed list when the invocation ends, and not on every one", async () => {
  // A container may not live to its next check-in, and the first one leaves before the handler's first model call.
  let now = Date.parse("2026-09-12T10:00:00.000Z");
  const { ap, plane, sent } = await host({ reportTools: true, now: () => now, sync: { mode: "on_invoke", rootUrl: "https://edge.test/roots/prod/root.json" } });
  const agent = createAgent({ model: modelOf(() => "Done."), tools: [refund], middleware: [airprompter(ap, { slots: ROUTER })] });
  plane.grantBaseUrl = "https://bucket.test"; // with no grant each invocation's flush sends a check-in to ask for one
  let during: unknown[] = [];
  await ap.invoke(async () => {
    await agent.invoke(messages, context);
    during = sent();
  });
  assert.ok(during.every((tools) => Array.isArray(tools) && tools.length === 0), "never on the model call");
  assert.deepEqual(sent().at(-1), [REFUND]);
  const count = sent().length;
  await ap.invoke(() => agent.invoke(messages, context));
  assert.equal(sent().length, count, "the same list waits for the regular check-in");
  for (const name of ["t0", "t1", "t2"]) await ap.invoke(async () => ap.noteTools({ slot: "x", read: () => [{ name }] })); // a list that changes on every call
  assert.equal(sent().length, count, "within a minute of the last");
  now += 61_000;
  await ap.invoke(async () => {});
  assert.equal(sent().length, count + 1);
  assert.ok((sent().at(-1) as Array<{ name: string }>).some(({ name }) => name === "t2"));
  now += 61_000;
  plane.heartbeatRefusal = { status: 429, code: "throttled" };
  await ap.invoke(async () => ap.noteTools({ slot: "x", read: () => [{ name: "late" }] }));
  plane.heartbeatRefusal = null;
  now += 61_000;
  const before = sent().length;
  await ap.invoke(async () => {});
  assert.equal(sent().length, before + 1);
  assert.ok((sent().at(-1) as Array<{ name: string }>).some(({ name }) => name === "late"), "one that did not arrive goes again");
  await ap.stop();
});

test("a resident host brings its next check-in forward", async () => {
  const { ap, sent } = await host({ reportTools: true });
  const next = () => Date.parse(ap.status().heartbeat.nextAt!);
  while (ap.status().heartbeat.nextAt === null) await new Promise((resolve) => setTimeout(resolve, 5));
  const regular = next();
  ap.noteTools({ slot: "x", read: () => [{ name: "a" }] });
  const early = next();
  assert.ok(regular - early > 200_000, "seconds, not the interval");
  ap.noteTools({ slot: "x", read: () => [{ name: "a" }, { name: "b" }] });
  assert.equal(next(), early, "a second change joins it");
  await ap.heartbeatNow();
  assert.deepEqual(sent().at(-1), [{ name: "a" }, { name: "b" }]);
  await ap.stop();
});
