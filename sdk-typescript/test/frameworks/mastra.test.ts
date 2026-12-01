/**
 * `frameworks/mastra` on the real `@mastra/core` `Agent`, over a scripted `LanguageModelV2` (`doGenerate`, `doStream`),
 * so these tests read what the model received and the rows that would upload. Each case is a behaviour AIR-2237
 * proved against Mastra itself; the ones a mutation must break say which.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { APICallError } from "@ai-sdk/provider-v5";
import { Mastra } from "@mastra/core";
import { Agent } from "@mastra/core/agent";
import type { Processor } from "@mastra/core/processors";
import { MASTRA_THREAD_ID_KEY, RequestContext } from "@mastra/core/request-context";
import { InMemoryStore } from "@mastra/core/storage";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";

import { AirPrompterAgent } from "../../packages/sdk/src/agent.js";
import { publicJwkOf } from "../../packages/sdk/src/core/protocol/trust.js";
import { FakeControlPlane } from "../../packages/sdk/src/core/testing/index.js";
import type { ManifestSlot } from "../../packages/sdk/src/core/protocol/types.js";
import { REQUEST_CONTEXT_KEYS, airprompterProcessor, type MastraProcessor } from "../../packages/sdk/src/frameworks/mastra.js";

// The processor is a Mastra `Processor` (no `@mastra/core` import in the adapter, so the type is held here).
const _assignable = (p: MastraProcessor): Processor => p;
void _assignable;

const scope = { organizationId: "org_1", agentId: "agt_mastra", target: "prod" as const };
type Row = { tag: string; versionId: string; model: string; arm: string; count: number; agentRun: number; modelCalls: number; status: string; errorClass: string | null; usageSource: string; toolsReported?: boolean; tools?: { calls: number; errors: number }; tokens: { input: number; cachedInput?: number; output: number }; settingsLeftOffRuns?: number };
type Turn = { text?: string; tools?: string[]; args?: Record<string, unknown>; finish?: string; fail?: number; input?: number; output?: number; cached?: number };
type Seen = { model: string; system: unknown[]; temperature?: number; topP?: number; maxOutputTokens?: number; stopSequences?: string[]; providerOptions?: Record<string, unknown> };

async function startAgent(slots: (plane: FakeControlPlane) => ManifestSlot[], extra: Record<string, unknown> = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), "ap-mastra-"));
  const plane = new FakeControlPlane(scope);
  plane.promote(slots(plane));
  const events: Record<string, unknown>[] = [];
  const ap = await AirPrompterAgent.start({
    ...scope, apiKey: plane.apiKey, baseUrl: "https://api.test", stateDir, root: { pinned: publicJwkOf(plane.rootKey) },
    sync: { mode: "resident", pollSeconds: 3600, rootUrl: "https://edge.test/roots/prod/root.json" }, fetch: plane.fetch(), telemetry: { sink: "memory" },
    logger: (event) => void events.push(event), ...extra,
  });
  const drain = async () => {
    await ap.stop();
    rmSync(stateDir, { recursive: true, force: true });
    const all = ap.drainMemorySink() as Array<Row & { type: string; step?: string }>;
    return { rows: all.filter((r) => r.type === "window"), steps: all.filter((r) => r.type === "step") };
  };
  return { ap, events, rows: async () => (await drain()).rows, drain };
}

const reply = (plane: FakeControlPlane, extra: Partial<Parameters<FakeControlPlane["slot"]>[0]> = {}) => plane.slot({ tag: "support.reply", text: "APPROVED", model: "gpt-5", ...extra });

/** A `LanguageModelV2` answering `turns` in order; `seen` is what each call received. */
function scripted(turns: Turn[], modelId = "gpt-5", provider = "openai.chat") {
  const seen: Seen[] = [];
  let next = 0;
  const take = (options: Record<string, unknown>) => {
    const prompt = options.prompt as Array<{ role: string; content: unknown }>;
    // Mastra joins several system messages into one, with a blank line between.
    seen.push({ model: modelId, system: prompt.filter((m) => m.role === "system").flatMap((m) => String(m.content).split("\n\n")), temperature: options.temperature as number, topP: options.topP as number, maxOutputTokens: options.maxOutputTokens as number, stopSequences: options.stopSequences as string[], providerOptions: options.providerOptions as Record<string, unknown> });
    const turn = turns[Math.min(next, turns.length - 1)]!;
    const n = next++;
    if (turn.fail) throw new APICallError({ message: "failed", url: "https://provider.test", requestBodyValues: {}, statusCode: turn.fail, isRetryable: turn.fail === 429 });
    const calls = (turn.tools ?? []).map((name, i) => ({ type: "tool-call" as const, toolCallId: `c${n}_${i}`, toolName: name, input: JSON.stringify(turn.args ?? {}) }));
    const usage = { inputTokens: turn.input ?? 10, outputTokens: turn.output ?? 5, totalTokens: (turn.input ?? 10) + (turn.output ?? 5), cachedInputTokens: turn.cached ?? 0 };
    return { turn, calls, usage, finishReason: turn.finish ?? (calls.length ? "tool-calls" : "stop") };
  };
  const model = {
    specificationVersion: "v2" as const, provider, modelId, supportedUrls: {},
    async doGenerate(options: Record<string, unknown>) {
      const { turn, calls, usage, finishReason } = take(options);
      return { content: [...(turn.text ? [{ type: "text" as const, text: turn.text }] : []), ...calls], finishReason, usage, warnings: [] };
    },
    async doStream(options: Record<string, unknown>) {
      const { turn, calls, usage, finishReason } = take(options);
      const parts: unknown[] = [{ type: "stream-start", warnings: [] }];
      if (turn.text) parts.push({ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: turn.text }, { type: "text-end", id: "t" });
      parts.push(...calls, { type: "finish", finishReason, usage });
      return { stream: new ReadableStream({ start: (c) => (parts.forEach((p) => c.enqueue(p)), c.close()) }) };
    },
  };
  return { model: model as never, seen };
}

const lookupTool = (failOn?: number) => {
  let n = 0;
  return createTool({ id: "lookup", description: "look it up", inputSchema: z.object({}), execute: async () => { n += 1; if (n === failOn) throw new Error("lookup failed"); return "found"; } });
};
const FIVE: Turn[] = [{ tools: ["lookup"] }, { tools: ["lookup"] }, { tools: ["lookup"] }, { tools: ["lookup"] }, { text: "done" }];

async function ask(agent: Agent, mode: "generate" | "stream", input: string, options: Record<string, unknown> = {}) {
  if (mode === "generate") return (await agent.generate(input, options as never)) as unknown as { text: string; finishReason: string; runId: string };
  const out = await agent.stream(input, options as never);
  for await (const part of out.fullStream) void part;
  return { text: await out.text, finishReason: await out.finishReason, runId: out.runId } as { text: string; finishReason: string; runId: string };
}

for (const mode of ["generate", "stream"] as const) {
  test(`${mode}: a five-call tool loop is one run, one reference, 15 tokens a step and 75 in all, never double counted`, async () => {
    const { ap, rows } = await startAgent((plane) => [reply(plane)]);
    const { model, seen } = scripted(FIVE);
    const p = airprompterProcessor(ap, { slots: "support.reply" });
    const agent = new Agent({ id: "support", name: "support", instructions: "OWN", model, tools: { lookup: lookupTool(2) }, inputProcessors: [p], outputProcessors: [p] });
    const requestContext = new RequestContext();
    const out = await ask(agent, mode, "hi", { requestContext, maxSteps: 10 });
    assert.equal(out.text, "done", "the thrown tool did not end the run: Mastra fed it to the model, which recovered");
    assert.equal(seen.length, 5, "no second model call");
    assert.ok(seen.every((s) => s.model === "gpt-5" && JSON.stringify(s.system) === '["APPROVED"]'));
    assert.equal(typeof requestContext.get(REQUEST_CONTEXT_KEYS.runRef), "string");
    assert.equal(requestContext.get(REQUEST_CONTEXT_KEYS.active), undefined, "the end cleared the active run");
    const [row, ...more] = await rows();
    assert.equal(more.length, 0);
    // Mutation: adding `result.usage` to the run total makes this 100 / 50.
    assert.deepEqual([row!.count, row!.agentRun, row!.modelCalls, row!.status, row!.usageSource, row!.tokens], [1, 1, 5, "ok", "reported", { input: 50, output: 25 }]);
    assert.deepEqual([row!.toolsReported, row!.tools], [true, { calls: 4, errors: 1 }], "four tools, the thrown one failed");
  });

  test(`${mode}: a failed model call ends the run with its class, with no extra list; a 429 Mastra retries counts once`, async () => {
    for (const [fail, errorClass] of [[400, "provider_error"], [429, "provider_rate_limited"]] as const) {
      const { ap, rows } = await startAgent((plane) => [reply(plane)]);
      const { model, seen } = scripted([{ fail }]);
      const p = airprompterProcessor(ap, { slots: "support.reply" });
      const agent = new Agent({ id: "support", name: "support", instructions: "OWN", model, inputProcessors: [p], outputProcessors: [p] });
      await ask(agent, mode, "hi").catch(() => undefined);
      assert.equal(seen.length, fail === 429 ? 3 : 1);
      const out = await rows();
      assert.deepEqual(out.map((r) => [r.count, r.modelCalls, r.status, r.errorClass]), [[1, 1, "error", errorClass]]);
    }
  });
}

test("errorProcessors: [p] gives the same class; the hook never asks for a retry", async () => {
  const { ap, rows } = await startAgent((plane) => [reply(plane)]);
  const { model, seen } = scripted([{ fail: 400 }]);
  const p = airprompterProcessor(ap, { slots: "support.reply" });
  const agent = new Agent({ id: "support", name: "support", instructions: "OWN", model, inputProcessors: [p], outputProcessors: [p], errorProcessors: [p] });
  await ask(agent, "generate", "hi").catch(() => undefined);
  assert.equal(seen.length, 1);
  assert.deepEqual((await rows()).map((r) => [r.status, r.errorClass]), [["error", "provider_error"]]);
});

test("the model sees only the approved text in place of instructions and call-site system; tagged messages and later processors' stay", async () => {
  const { ap, rows } = await startAgent((plane) => [reply(plane)]);
  const { model, seen } = scripted([{ text: "ok" }]);
  const p = airprompterProcessor(ap, { slots: "support.reply" });
  const memoryLike = { id: "memory-like", processInputStep: (args: { messageList: { addSystem(m: string, tag: string): unknown } }) => void args.messageList.addSystem("TAGGED", "memory") };
  const skills = { id: "skills", processInputStep: (args: { systemMessages: unknown[] }) => ({ systemMessages: [...args.systemMessages, { role: "system", content: "LATER UNTAGGED" }] }) };
  const agent = new Agent({ id: "support", name: "support", instructions: "OWN", model, inputProcessors: [memoryLike as never, p, skills as never], outputProcessors: [p] });
  await agent.generate("hi", { system: "CALL SITE SYSTEM", instructions: "CALL SITE INSTRUCTIONS" } as never);
  // Mutation: without `clearSystemMessages("user-provided")` the call site's system survives here.
  assert.deepEqual(seen[0]!.system.sort(), ["APPROVED", "LATER UNTAGGED", "TAGGED"]);
  await rows();
});

test("listed last, the processor removes an earlier processor's untagged system message (why the README says list it first)", async () => {
  const { ap, rows } = await startAgent((plane) => [reply(plane)]);
  const { model, seen } = scripted([{ text: "ok" }]);
  const p = airprompterProcessor(ap, { slots: "support.reply" });
  const skills = { id: "skills", processInputStep: (args: { systemMessages: unknown[] }) => ({ systemMessages: [...args.systemMessages, { role: "system", content: "EARLIER UNTAGGED" }] }) };
  const agent = new Agent({ id: "support", name: "support", instructions: "OWN", model, inputProcessors: [skills as never, p], outputProcessors: [p] });
  await agent.generate("hi");
  assert.deepEqual(seen[0]!.system, ["APPROVED"]);
  await rows();
});

test("the release's settings reach the model over the caller's", async () => {
  // Not gpt-5: Mastra itself drops temperature and topP for OpenAI's reasoning models.
  const { ap, rows, events } = await startAgent((plane) => [{ ...reply(plane, { model: "gpt-4.1" }), inference: { temperatureMilli: 200, topPBps: 9000, maxOutputTokens: 800, stopSequences: ["END"] } }]);
  const { model, seen } = scripted([{ text: "ok" }], "gpt-4.1");
  const p = airprompterProcessor(ap, { slots: "support.reply" });
  const agent = new Agent({ id: "support", name: "support", instructions: "OWN", model, inputProcessors: [p], outputProcessors: [p] });
  await agent.generate("hi", { modelSettings: { temperature: 1 } });
  assert.deepEqual([seen[0]!.temperature, seen[0]!.topP, seen[0]!.maxOutputTokens, seen[0]!.stopSequences], [0.2, 0.9, 800, ["END"]]);
  assert.deepEqual(events.find((e) => e.event === "adapter_inference_overridden")?.parameters, ["temperature"]);
  assert.deepEqual((await rows()).map((r) => r.settingsLeftOffRuns), [undefined], "every sealed setting went on: no settingsLeftOffRuns (AIR-2576)");
});

test("a reasoning effort goes to OpenAI's provider options", async () => {
  const { ap, rows, events } = await startAgent((plane) => [{ ...reply(plane), inference: { reasoningEffort: "low" } }]);
  const { model, seen } = scripted([{ text: "ok" }]);
  const p = airprompterProcessor(ap, { slots: "support.reply" });
  await new Agent({ id: "support", name: "support", instructions: "OWN", model, inputProcessors: [p], outputProcessors: [p] }).generate("hi");
  assert.equal((seen[0]!.providerOptions?.openai as { reasoningEffort?: string } | undefined)?.reasoningEffort, "low");
  assert.equal(events.filter((e) => e.event === "adapter_inference_unsupported").length, 0);
  await rows();
});

test("a reasoning effort for another provider is not sent, and is said once", async () => {
  const { ap, rows, events } = await startAgent((plane) => [{ ...reply(plane, { model: "claude-haiku-4-5" }), inference: { reasoningEffort: "low" } }]);
  const { model, seen } = scripted([{ tools: ["lookup"] }, { text: "ok" }], "claude-haiku-4-5", "anthropic.messages");
  const p = airprompterProcessor(ap, { slots: "support.reply" });
  const agent = new Agent({ id: "support", name: "support", instructions: "OWN", model, tools: { lookup: lookupTool() }, inputProcessors: [p], outputProcessors: [p] });
  await agent.generate("hi");
  assert.equal(seen[0]!.providerOptions?.openai, undefined);
  assert.equal(events.filter((e) => e.event === "adapter_inference_unsupported").length, 1);
  // AIR-2576 (proposed 4.6.0): logged once, but the run that went out without it is marked on its row.
  assert.deepEqual((await rows()).map((r) => [r.count, r.settingsLeftOffRuns]), [[1, 1]]);
});

test("model: the caller's other model with no modelFor declines, untouched; modelFor swaps it; a router id is handed to Mastra", async () => {
  const { ap, rows } = await startAgent((plane) => [reply(plane)]);
  const own = scripted([{ text: "ok" }], "gpt-4.1");
  const p = airprompterProcessor(ap, { slots: "support.reply" });
  await new Agent({ id: "support", name: "support", instructions: "OWN", model: own.model, inputProcessors: [p], outputProcessors: [p] }).generate("hi");
  assert.deepEqual([own.seen[0]!.model, own.seen[0]!.system], ["gpt-4.1", ["OWN"]], "declined: the caller's own prompt and model");
  const released = scripted([{ text: "ok" }], "gpt-5");
  const mapped = airprompterProcessor(ap, { slots: "support.reply", modelFor: (id) => (id === "gpt-5" ? (released.model as never) : undefined) });
  const caller = scripted([{ text: "ok" }], "gpt-4.1");
  await new Agent({ id: "support", name: "support", instructions: "OWN", model: caller.model, inputProcessors: [mapped], outputProcessors: [mapped] }).generate("hi");
  assert.deepEqual([caller.seen.length, released.seen[0]!.system], [0, ["APPROVED"]]);
  const out = await rows();
  assert.deepEqual(out.map((r) => [r.status, r.errorClass]).sort(), [["error", "model_unresolved"], ["ok", null]]);
  // A router id: Mastra resolves it at call time, so the hook's answer is the id.
  const { ap: ap2, rows: rows2 } = await startAgent((plane) => [reply(plane, { model: "openai/gpt-5.1" })]);
  const routed = airprompterProcessor(ap2, { slots: "support.reply" });
  const state = {};
  await routed.processInput({ state, messageList: {} });
  const answer = await routed.processInputStep({ state, stepNumber: 0, model: { modelId: "gpt-4.1", provider: "openai.chat" } });
  assert.equal(answer?.model, "openai/gpt-5.1");
  await rows2();
});

test("passthrough: with no slot for the agent, or nothing released, the request runs untouched and unmeasured", async () => {
  const { ap, rows } = await startAgent((plane) => [reply(plane)]);
  const { model, seen } = scripted([{ text: "ok" }, { text: "ok" }]);
  const p = airprompterProcessor(ap, { slots: { other: "support.reply" } });
  await new Agent({ id: "support", name: "support", instructions: "OWN", model, inputProcessors: [p], outputProcessors: [p] }).generate("hi", { system: "MINE" });
  const q = airprompterProcessor(ap, { slots: "absent.slot" });
  await new Agent({ id: "support", name: "support", instructions: "OWN", model, inputProcessors: [q], outputProcessors: [q] }).generate("hi");
  assert.deepEqual(seen.map((s) => s.system), [["OWN", "MINE"], ["OWN"]]);
  assert.deepEqual(await rows(), []);
});

test("a delegated sub-agent adds to the parent's run: one run, one reference with two entries", async () => {
  const { ap, rows } = await startAgent((plane) => [plane.slot({ tag: "support.triage", text: "TRIAGE", model: "gpt-5" }), reply(plane)]);
  const p = airprompterProcessor(ap, { slots: { top: "support.triage", sub: "support.reply" } });
  const subModel = scripted([{ text: "sub answer" }]);
  const sub = new Agent({ id: "sub", name: "sub", description: "answers", instructions: "SUB OWN", model: subModel.model, inputProcessors: [p], outputProcessors: [p] });
  const topModel = scripted([{ tools: ["agent-sub"], args: { prompt: "answer it" } }, { text: "done" }]);
  const top = new Agent({ id: "top", name: "top", instructions: "TOP OWN", model: topModel.model, agents: { sub }, inputProcessors: [p], outputProcessors: [p] });
  const requestContext = new RequestContext();
  await top.generate("hi", { requestContext });
  assert.deepEqual([topModel.seen[0]!.system, subModel.seen[0]!.system], [["TRIAGE"], ["APPROVED"]]);
  const out = await rows();
  assert.deepEqual(out.map((r) => [r.tag, r.count, r.agentRun, r.modelCalls]).sort(), [["support.reply", 1, 0, 1], ["support.triage", 1, 1, 2]]);
  assert.deepEqual(out.find((r) => r.tag === "support.triage")!.tools, { calls: 1, errors: 0 }, "the delegation is the parent's tool call");
});

test("a sub-agent the map does not name runs as it would without AirPrompter: the parent's own prompt, never the approved text", async () => {
  const { ap, rows } = await startAgent((plane) => [plane.slot({ tag: "support.triage", text: "TRIAGE", model: "gpt-5" })]);
  const p = airprompterProcessor(ap, { slots: { top: "support.triage" } });
  const helperModel = scripted([{ text: "helped" }], "gpt-4.1");
  const helper = new Agent({ id: "helper", name: "helper", description: "helps", instructions: "HELPER OWN", model: helperModel.model, inputProcessors: [p], outputProcessors: [p] });
  const topModel = scripted([{ tools: ["agent-helper"], args: { prompt: "help" } }, { text: "done" }]);
  await new Agent({ id: "top", name: "top", instructions: "TOP OWN", model: topModel.model, agents: { helper }, inputProcessors: [p], outputProcessors: [p] }).generate("hi");
  // Mastra hands a sub-agent the parent's system messages; without the swap back, "TRIAGE" would run on gpt-4.1 here.
  assert.deepEqual(helperModel.seen[0]!.system, ["HELPER OWN", "TOP OWN"]);
  assert.deepEqual((await rows()).map((r) => [r.tag, r.modelCalls]), [["support.triage", 2]]);
});

test("an agent a tool calls with the tool's own requestContext joins the run, and the parent's later sub-agent still does", async () => {
  const { ap, rows } = await startAgent((plane) => [plane.slot({ tag: "support.triage", text: "TRIAGE", model: "gpt-5" }), reply(plane)]);
  const p = airprompterProcessor(ap, { slots: { top: "support.triage", inner: "support.reply", sub: "support.reply" } });
  const inner = new Agent({ id: "inner", name: "inner", instructions: "INNER OWN", model: scripted([{ text: "inner answer" }]).model, inputProcessors: [p], outputProcessors: [p] });
  const sub = new Agent({ id: "sub", name: "sub", description: "answers", instructions: "SUB OWN", model: scripted([{ text: "sub answer" }]).model, inputProcessors: [p], outputProcessors: [p] });
  // Mastra hands a tool the request's own RequestContext object, not a copy.
  const ask = createTool({ id: "ask", description: "asks inner", inputSchema: z.object({}), execute: async (_input, context) => (await inner.generate("q", { requestContext: context?.requestContext as never })).text });
  const topModel = scripted([{ tools: ["ask"] }, { tools: ["agent-sub"], args: { prompt: "answer it" } }, { text: "done" }]);
  await new Agent({ id: "top", name: "top", instructions: "TOP OWN", model: topModel.model, tools: { ask }, agents: { sub }, inputProcessors: [p], outputProcessors: [p] }).generate("hi");
  const out = await rows();
  assert.equal(out.reduce((sum, r) => sum + r.agentRun, 0), 1, "one user request, one run");
  assert.deepEqual(out.map((r) => [r.tag, r.modelCalls]).sort(), [["support.reply", 2], ["support.triage", 3]]);
});

test("inside ap.run the processor joins the run, and the facade ends it", async () => {
  const { ap, rows } = await startAgent((plane) => [reply(plane)]);
  const p = airprompterProcessor(ap, { slots: "support.reply" });
  const { model } = scripted([{ text: "one" }, { text: "two" }]);
  const agent = new Agent({ id: "support", name: "support", instructions: "OWN", model, inputProcessors: [p], outputProcessors: [p] });
  await ap.run({ subject: "user-1" }, async () => {
    await agent.generate("first");
    await ask(agent, "stream", "second");
  });
  assert.deepEqual((await rows()).map((r) => [r.count, r.modelCalls]), [[1, 2]]);
});

test("a requestContext reused for a second request opens a new run; two concurrent requests are two runs", async () => {
  const { ap, rows } = await startAgent((plane) => [reply(plane)]);
  const p = airprompterProcessor(ap, { slots: "support.reply" });
  const { model } = scripted([{ text: "ok" }]);
  const agent = new Agent({ id: "support", name: "support", instructions: "OWN", model, inputProcessors: [p], outputProcessors: [p] });
  const requestContext = new RequestContext<Record<string, unknown>>([[REQUEST_CONTEXT_KEYS.subject, "user-1"]]);
  await agent.generate("a", { requestContext });
  const first = requestContext.get(REQUEST_CONTEXT_KEYS.runRef);
  await agent.generate("b", { requestContext });
  assert.notEqual(requestContext.get(REQUEST_CONTEXT_KEYS.runRef), first);
  await Promise.all([agent.generate("c"), ask(agent, "stream", "d")]);
  assert.deepEqual((await rows()).map((r) => [r.count, r.agentRun, r.modelCalls]), [[4, 4, 4]]);
});

test("a requestContext reused after a stream nobody read opens its own run, not the abandoned one's", async () => {
  const { ap, rows } = await startAgent((plane) => [reply(plane)]);
  const p = airprompterProcessor(ap, { slots: "support.reply" });
  const { model } = scripted([{ text: "ok" }]);
  const agent = new Agent({ id: "support", name: "support", instructions: "OWN", model, inputProcessors: [p], outputProcessors: [p] });
  const requestContext = new RequestContext();
  await agent.stream("never read", { requestContext });
  const abandoned = requestContext.get(REQUEST_CONTEXT_KEYS.active);
  await agent.generate("next", { requestContext });
  assert.notEqual(requestContext.get(REQUEST_CONTEXT_KEYS.runRef), abandoned);
  const out = await rows();
  assert.ok(out.some((r) => r.status === "ok" && r.agentRun === 1 && r.modelCalls === 1), "the second request is a run of its own, ended by its own result hook");
});

test("a callable variable source fills the approved text", async () => {
  const { ap, rows } = await startAgent((plane) => [reply(plane, { text: "Hello {{name}}", variables: [{ name: "name", required: true, trust: "operator" }] })], { variables: { name: { trust: "operator", resolve: async () => "Ann" } } });
  const p = airprompterProcessor(ap, { slots: "support.reply" });
  const { model, seen } = scripted([{ text: "ok" }]);
  await new Agent({ id: "support", name: "support", instructions: "OWN", model, inputProcessors: [p], outputProcessors: [p] }).generate("hi");
  assert.deepEqual(seen[0]!.system, ["Hello Ann"]);
  await rows();
});

test("a stream broken off early still finishes the run", async () => {
  const { ap, rows } = await startAgent((plane) => [reply(plane)]);
  const p = airprompterProcessor(ap, { slots: "support.reply" });
  const { model } = scripted(FIVE);
  const agent = new Agent({ id: "support", name: "support", instructions: "OWN", model, tools: { lookup: lookupTool() }, inputProcessors: [p], outputProcessors: [p] });
  const out = await agent.stream("hi", { maxSteps: 10 });
  for await (const part of out.fullStream) if ((part as { type: string }).type === "tool-call") break;
  await out.finishReason.catch(() => undefined);
  assert.deepEqual((await rows()).map((r) => [r.count, r.modelCalls, r.status]), [[1, 5, "ok"]]);
});

test("a tool waiting for approval parks the run: left alone it ends interrupted; approved, the resume continues it as one run", async () => {
  for (const resume of [false, true]) {
    const { ap, drain } = await startAgent((plane) => [reply(plane)]);
    const p = airprompterProcessor(ap, { slots: "support.reply" });
    const approve = createTool({ id: "approve", description: "needs a yes", inputSchema: z.object({}), requireApproval: true, execute: async () => "ok" });
    const { model } = scripted([{ tools: ["lookup"] }, { tools: ["approve"] }, { text: "refunded" }]);
    const mastra = new Mastra({ agents: { support: new Agent({ id: "support", name: "support", instructions: "OWN", model, tools: { approve, lookup: lookupTool() }, inputProcessors: [p], outputProcessors: [p] }) }, storage: new InMemoryStore(), logger: false });
    const agent = mastra.getAgent("support");
    const requestContext = new RequestContext();
    const first = await agent.generate("refund me", { requestContext });
    assert.equal(first.finishReason, "suspended");
    assert.equal(typeof requestContext.get(REQUEST_CONTEXT_KEYS.resume), "string", "the reference moved to airprompter.resume");
    assert.equal(requestContext.get(REQUEST_CONTEXT_KEYS.active), undefined);
    // No requestContext on the resume: Mastra restores the request's own from its snapshot, airprompter.resume included.
    if (resume) assert.equal((await agent.approveToolCallGenerate({ runId: first.runId! })).finishReason, "stop");
    const { rows } = await drain();
    // The tool that ran before the pause counts even when no result hook ever comes.
    assert.deepEqual(rows.map((r) => [r.count, r.modelCalls, r.status, r.errorClass, r.tools]), [resume ? [1, 3, "ok", null, { calls: 2, errors: 0 }] : [1, 2, "interrupted", null, { calls: 1, errors: 0 }]]);
  }
});

test("the processor exposes no shadow option", () => {
  const keys = Object.keys(airprompterProcessor({ openRun() {}, currentRun() {}, withRun() {}, log() {} } as never, { slots: "s" }));
  assert.ok(!keys.some((key) => /shadow/i.test(key)));
});

test("the Mastra names the adapter reads by value are still Mastra's", () => {
  // `inputOf` reads the thread id under this key as the run's conversation id; a renamed key would silently drop it.
  assert.equal(MASTRA_THREAD_ID_KEY, "mastra__threadId");
});
