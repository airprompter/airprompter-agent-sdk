/**
 * Prompts as LangChain tools: `airprompter(ap, { slots, tools })` on the real `createAgent` and `ChatOpenAI` over a fake
 * `fetch`, so these tests read what a provider would receive and the rows that would upload. Twins of
 * `sdk-python/tests/test_langchain_prompt_tools.py`.
 *
 *   $ node --import tsx --test test/frameworks/langchainPromptTools.test.ts
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { Command, MemorySaver, interrupt } from "@langchain/langgraph";
import { RemoveMessage } from "@langchain/core/messages";
import { ChatOpenAI } from "@langchain/openai";
import { AIMessage, HumanMessage, ToolMessage, createAgent, createMiddleware, humanInTheLoopMiddleware, llmToolSelectorMiddleware, modelRetryMiddleware, tool } from "langchain";
import { z } from "zod";

import { AirPrompterAgent } from "../../packages/sdk/src/agent.js";
import { publicJwkOf, releaseDigest } from "../../packages/sdk/src/core/protocol/trust.js";
import { FakeControlPlane } from "../../packages/sdk/src/core/testing/index.js";
import { airprompter, type AirPrompterMiddlewareOptions, type PromptTool } from "../../packages/sdk/src/frameworks/langchain/index.js";
import { CallerModels, callersOf } from "../../packages/sdk/src/frameworks/langchain/tools.js";

const scope = { organizationId: "org_1", agentId: "agt_lc", target: "prod" as const };
const ROUTER = "support-routing";
const BILLING = "billing-reply";
const DESCRIPTION = "Helps with a charge, an invoice or a refund.";
const CONTEXT = { airprompter: { subject: "user-1" } };
const ARGUMENTS = { order_id: "The order the customer names." };
const OPTIONAL = { required: false, trust: "operator" as const };
const REQUIRED = { required: true, trust: "operator" as const };

type Asked = { system: string; model: string; url: string; key: string | null; temperature?: number; messages: Array<{ role: string; content: unknown }>; tools?: Array<{ function: { name: string; description: string; parameters: { properties: Record<string, { description?: string }>; required: string[] } } }> };
/** A string is the final answer, a list of [tool, arguments] asks for tools, a number is an HTTP failure. */
type Turn = string | number | Array<[string, Record<string, unknown>]>;
type Script = (system: string, seen: number, asked: Asked) => Turn | Promise<Turn>;
type Row = { type: string; tag: string; count: number; agentRun: number; modelCalls: number; versionId: string; status: string; errorClass: string | null; step?: string; tools: { calls: number; errors: number }; tokens: { input: number; output: number } };

const textOf = (content: unknown) => (Array.isArray(content) ? content.map((block: { text: string }) => block.text).join("") : String(content));

function provider(script: Script) {
  const requests: Asked[] = [];
  const fetch = (async (url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Asked & { stream?: boolean };
    const asked: Asked = { ...body, url: String(url), key: new Headers(init?.headers).get("authorization"), system: body.messages.filter((m) => m.role === "system" || m.role === "developer").map((m) => textOf(m.content)).join("") };
    const seen = requests.filter((request) => request.system === asked.system).length;
    const n = requests.push(asked);
    const turn = await script(asked.system, seen, asked);
    if (typeof turn === "number") return new Response(JSON.stringify({ error: { message: "failed", type: "server" } }), { status: turn, headers: { "content-type": "application/json" } });
    const tool_calls = Array.isArray(turn) ? turn.map(([name, args], index) => ({ id: `call_${n}_${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } })) : [];
    const content = typeof turn === "string" ? turn : "";
    const usage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 };
    if (body.stream) {
      const chunk = (delta: unknown, finish: string | null = null) => ({ id: `c${n}`, object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] });
      const events = [chunk({ role: "assistant", content }), ...tool_calls.map((call, index) => chunk({ tool_calls: [{ index, ...call }] })), chunk({}, tool_calls.length ? "tool_calls" : "stop"), { ...chunk({}), choices: [], usage }];
      return new Response(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response(JSON.stringify({ id: `c${n}`, object: "chat.completion", created: 1, model: body.model, choices: [{ index: 0, finish_reason: tool_calls.length ? "tool_calls" : "stop", message: { role: "assistant", content, ...(tool_calls.length ? { tool_calls } : {}) } }], usage }), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof globalThis.fetch;
  const model = (id = "gpt-5", extra: Record<string, unknown> = {}) => new ChatOpenAI({ model: id, apiKey: "test-only", maxRetries: 0, configuration: { fetch }, ...extra });
  return { requests, fetch, model, systems: () => requests.map((request) => request.system) };
}

type SlotExtra = { model?: string; variables?: Record<string, { required: boolean; trust: "operator" | "end_user" }>; [key: string]: unknown };

async function host(billing?: { text: string; versionId: string } & SlotExtra, promote: Record<string, unknown> = {}) {
  const plane = new FakeControlPlane(scope);
  const events: Array<Record<string, unknown>> = [];
  const clock = { ms: Date.now() };
  const slot = (tag: string, text: string, versionId: string, { model = "gpt-5", variables = {}, ...extra }: SlotExtra = {}) => ({ ...plane.slot({ tag, text, versionId, model, variables: Object.entries(variables).map(([name, how]) => ({ name, ...how })) }), ...extra });
  const release = (next: typeof billing, options: Record<string, unknown> = {}) => {
    const { text, versionId, ...extra } = next ?? { text: "", versionId: "" };
    plane.promote([slot(ROUTER, "Route.", "ver_r"), ...(next ? [slot(BILLING, text, versionId, extra)] : [])], options as never);
  };
  release(billing, promote);
  const ap = await AirPrompterAgent.start({
    ...scope, apiKey: plane.apiKey, baseUrl: "https://api.test", stateDir: mkdtempSync(join(tmpdir(), "ap-lcpt-")), root: { pinned: publicJwkOf(plane.rootKey) },
    sync: { mode: "resident", pollSeconds: 3600, rootUrl: "https://edge.test/roots/prod/root.json" }, fetch: plane.fetch(), telemetry: { sink: "memory" }, now: () => clock.ms, logger: (event) => events.push(event),
  });
  const rows = async () => {
    await ap.stop();
    const drained = ap.drainMemorySink() as unknown as Row[];
    return { byTag: Object.fromEntries(drained.filter((row) => row.type === "window" && row.count > 0).map((row) => [row.tag, row])) as Record<string, Row>, steps: drained.filter((row) => row.type === "step") };
  };
  return { ap, plane, events, clock, slot, release, rows, named: (event: string) => events.filter((entry) => entry.event === event) };
}

/** The router calls the tool `times` times, then answers; anything else answers "Refunded.". */
const asks = (args: Record<string, unknown> = {}, times = 1): Script => (system, seen) => (system !== "Route." ? "Refunded." : seen < times ? [["billing_help", { request: "Refund A-1", ...args }]] : "Done.");

type Options = Partial<Omit<AirPrompterMiddlewareOptions, "slots" | "tools">> & { model?: unknown; caller?: unknown[]; checkpointer?: unknown };
function agentOf(ap: AirPrompterAgent, from: ReturnType<typeof provider>, spec: Partial<PromptTool> = {}, { model, caller = [], checkpointer, ...options }: Options = {}) {
  const middleware = airprompter(ap, { slots: ROUTER, tools: { billing_help: { slot: BILLING, description: DESCRIPTION, ...spec } }, ...options });
  return createAgent({ model: (model ?? from.model()) as never, tools: caller as never, middleware: [middleware], ...(checkpointer ? { checkpointer: checkpointer as never } : {}) });
}
type State = { messages: Array<{ content: unknown; text: string }>; airprompter_run_ref: string; __interrupt__?: unknown };
const ask = async (agent: { invoke: (...args: never[]) => Promise<unknown> }, context: unknown = CONTEXT, config: Record<string, unknown> = {}) => (await agent.invoke({ messages: [new HumanMessage("hi")] } as never, { context, ...config } as never)) as State;
const resultOf = (state: State) => state.messages.filter((message) => ToolMessage.isInstance(message)).at(-1) as unknown as ToolMessage;
const lookup = tool(async () => "found", { name: "lookup", description: "looks it up", schema: z.object({}) });

// ---------------------------------------------------------------- 1, 4: the release's prompt, one run

test("a prompt tool runs its approved prompt, model and settings inside the one run", async () => {
  const { ap, rows } = await host({ text: "Bill.", versionId: "ver_b", model: "gpt-5-mini", inference: { temperatureMilli: 200 } });
  const from = provider(asks());
  const state = await ask(agentOf(ap, from));
  assert.deepEqual(from.requests.map((r) => [r.system, r.model, r.temperature]), [["Route.", "gpt-5", undefined], ["Bill.", "gpt-5-mini", 0.2], ["Route.", "gpt-5", undefined]]);
  assert.deepEqual(from.requests[1]!.messages.filter((m) => m.role === "user").map((m) => textOf(m.content)), ["Refund A-1"], "the tool sees its request alone");
  assert.equal(resultOf(state).content, "Refunded.");
  const [offered] = from.requests[0]!.tools!;
  assert.equal(offered!.function.description, DESCRIPTION);
  assert.deepEqual(Object.keys(offered!.function.parameters.properties), ["request"]);
  assert.equal(from.requests[1]!.tools, undefined, "the prompt does not get its own tool");
  assert.deepEqual(ap.explain(state.airprompter_run_ref)!.map((entry) => entry.tag), [ROUTER, BILLING], "feedback on the run reaches both versions");
  const { byTag, steps } = await rows();
  const [router, billing] = [byTag[ROUTER]!, byTag[BILLING]!];
  assert.deepEqual([router.count, router.agentRun, router.modelCalls, router.tools, router.status], [1, 1, 2, { calls: 1, errors: 0 }, "ok"]);
  assert.deepEqual([billing.count, billing.agentRun, billing.modelCalls, billing.tools, billing.status, billing.versionId], [1, 0, 1, { calls: 0, errors: 0 }, "ok", "ver_b"]);
  assert.deepEqual([router.tokens.input, billing.tokens.input, billing.tokens.output], [20, 10, 2], "no call counted twice");
  assert.deepEqual(steps.map((s) => [s.tag, s.step, s.modelCalls]), [[BILLING, "billing_help", 1]], "the step is the tool's name");
});

test("a new release reaches the next request's tool call, and never moves a run that placed the slot", async () => {
  const { ap, release, rows } = await host({ text: "Bill v1.", versionId: "ver_1" });
  const from = provider(async (system, seen) => {
    if (system === "Bill v1." && seen === 0) {
      // A release lands between this run's two tool calls.
      release({ text: "Bill v2.", versionId: "ver_2", model: "gpt-5-mini" });
      await ap.syncNow();
    }
    if (system !== "Route.") return "ok";
    return [0, 1, 3].includes(seen) ? [["billing_help", { request: "x" }]] : "Done."; // twice in the first request, once in the next
  });
  const agent = agentOf(ap, from);
  await ask(agent);
  assert.deepEqual(from.systems(), ["Route.", "Bill v1.", "Route.", "Bill v1.", "Route."], "one run, one version");
  await ask(agent);
  assert.deepEqual(from.systems().slice(5), ["Route.", "Bill v2.", "Route."], "no rebuild");
  assert.equal(from.requests[6]!.model, "gpt-5-mini");
  await rows();
});

/** The tool's slot in a 50/50 test. Under its salt conversation-1 hashes to the candidate and conversation-7 to the control. */
async function splitTool(subjectKey: "run" | "request") {
  const made = await host({ text: "Base.", versionId: "ver_b" });
  const [route, base, candidate] = [made.slot(ROUTER, "Route.", "ver_r"), made.slot(BILLING, "Base.", "ver_b"), made.slot(BILLING, "Candidate.", "ver_c")];
  made.plane.promote([route, base], { experiments: [{ tag: BILLING, experimentId: "exp_1", salt: "AAECAwQFBgcICQoLDA0ODw", subjectKey, arms: [{ arm: "control", weightBps: 5000, releaseDigest: releaseDigest([base, route]), overrides: [] }, { arm: "candidate", weightBps: 5000, releaseDigest: releaseDigest([candidate, route]), overrides: [candidate] }] }] });
  await made.ap.syncNow();
  const from = provider((system, _seen, body) => (system !== "Route." ? "ok" : body.messages.at(-1)!.role === "tool" ? "Done." : [["billing_help", { request: "x" }]]));
  const agent = agentOf(made.ap, from);
  const served = async (thread: string | undefined, subject: string) => {
    const before = from.requests.length;
    await ask(agent, { airprompter: { subject } }, thread ? { configurable: { thread_id: thread } } : {});
    return from.systems().slice(before).filter((system) => system !== "Route.");
  };
  return { ...made, served };
}

test("a tool's prompt split by run takes the arm of the agent's thread, whatever the subject", async () => {
  const { served, named, rows } = await splitTool("run");
  for (const subject of ["user-1", "user-2", "user-3"]) {
    assert.deepEqual([await served("conversation-1", subject), await served("conversation-7", subject)], [["Candidate."], ["Base."]], subject);
  }
  assert.deepEqual(named("run_split_unnamed"), [], "the thread named every run");
  await served(undefined, "user-1");
  assert.deepEqual(named("run_split_unnamed").map(({ tag, experimentId }) => [tag, experimentId]), [[BILLING, "exp_1"]]);
  await rows();
});

test("a tool's prompt split by customer still follows the subject, never the thread", async () => {
  const { served, rows } = await splitTool("request");
  assert.deepEqual([await served("conversation-7", "conversation-1"), await served("conversation-1", "conversation-7")], [["Candidate."], ["Base."]]);
  await rows();
});

// ---------------------------------------------------------------- 2: variables

test("the run's variables and the sources fill the tool's prompt, and each prompt takes what it declares", async () => {
  const { ap, rows } = await host({ text: "Bill {{name}} on {{plan}}.", versionId: "ver_b", variables: { name: REQUIRED, plan: REQUIRED } });
  ap.variables.provide("plan", { resolve: async ({ subject, tag }) => `pro/${subject}/${tag}`, trust: "operator" });
  const from = provider(asks());
  await ask(agentOf(ap, from), { airprompter: { subject: "user-1", variables: { name: "Ann" } } });
  assert.deepEqual(from.systems(), ["Route.", "Bill Ann on pro/user-1/billing-reply.", "Route."], "the router, which declares neither, is still approved");
  await rows();
});

test("a variable the model fills joins the schema, renders fenced, and differs per call on one version", async () => {
  const { ap, release, rows } = await host({ text: "Order {{order_id}}.", versionId: "ver_1", variables: { order_id: REQUIRED } });
  const from = provider(async (system, seen, _asked) => {
    if (system === "Route.") return seen < 2 ? [["billing_help", { request: "x", order_id: `A-${seen}` }]] : "Done.";
    if (from.requests.length === 2) {
      release({ text: "New {{order_id}}.", versionId: "ver_2", variables: { order_id: OPTIONAL } });
      await ap.syncNow();
    }
    return "ok";
  });
  await ask(agentOf(ap, from, { arguments: ARGUMENTS }));
  const { parameters } = from.requests[0]!.tools![0]!.function;
  assert.deepEqual([parameters.required, parameters.properties.order_id!.description], [["request", "order_id"], ARGUMENTS.order_id]);
  const [first, second] = [from.systems()[1]!, from.systems()[3]!];
  assert.match(first, /^Order <.*A-0/s, "a model's value is fenced as end-user text, though the prompt trusts the variable");
  assert.equal(second, first.replace("A-0", "A-1"), "the second call renders its own argument, on the version the run pinned before the release");
  const { byTag } = await rows();
  assert.deepEqual([byTag[BILLING]!.count, byTag[BILLING]!.modelCalls, byTag[BILLING]!.versionId], [1, 2, "ver_1"]);
});

test("two calls of one tool in one turn each render their own argument on one version", async () => {
  const { ap, rows } = await host({ text: "Order {{order_id}}.", versionId: "ver_1", variables: { order_id: REQUIRED } });
  const from = provider((system, seen) => (system !== "Route." ? `re ${/A-\d/.exec(system)![0]}` : seen === 0 ? ["A-1", "A-2", "A-3"].map((order_id) => ["billing_help", { request: "x", order_id }]) : "Done."));
  const state = await ask(agentOf(ap, from, { arguments: ARGUMENTS }));
  assert.deepEqual(state.messages.filter((m) => ToolMessage.isInstance(m)).map((m) => m.content), ["re A-1", "re A-2", "re A-3"]);
  const { byTag } = await rows();
  assert.deepEqual([byTag[BILLING]!.count, byTag[BILLING]!.modelCalls, byTag[ROUTER]!.tools.calls], [1, 3, 3]);
});

test("the caller's value and a trusted source beat the model's, unless modelWins names them", async () => {
  for (const wins of [false, true]) {
    const { ap, rows } = await host({ text: "{{given}}/{{sourced}}", versionId: "ver_b", variables: { given: OPTIONAL, sourced: OPTIONAL } });
    ap.variables.provide("sourced", { resolve: async () => "source", trust: "operator" });
    const from = provider(asks({ given: "model", sourced: "model" }));
    await ask(agentOf(ap, from, { arguments: { given: "x", sourced: "x" }, ...(wins ? { modelWins: ["given", "sourced"] } : {}) }), { airprompter: { variables: { given: "caller" } } });
    const system = from.systems()[1]!;
    if (wins) assert.equal(system.split("model").length - 1, 2);
    else assert.equal(system, "caller/source");
    await rows();
  }
});

test("a source that answers nothing is not filled by the model", async () => {
  const { ap, rows } = await host({ text: "Order {{order_id}}.", versionId: "ver_b", variables: { order_id: REQUIRED } });
  ap.variables.provide("order_id", { resolve: async () => undefined, trust: "operator" });
  const from = provider(asks({ order_id: "A-1" }));
  const state = await ask(agentOf(ap, from, { arguments: ARGUMENTS }));
  assert.match(String(resultOf(state).content), /variables_unfilled/);
  assert.deepEqual(from.systems(), ["Route.", "Route."]);
  await rows();
});

// ---------------------------------------------------------------- 3: subject, segments, A/B

/** Calls the tool once per request, with whatever a model might try to set beside its arguments. */
const oncePerRequest = (args: Record<string, unknown> = {}): Script => (system, _seen, asked) => (system !== "Route." ? "ok" : asked.messages.at(-1)!.role === "user" ? [["billing_help", { request: "x", ...args }]] : "Done.");

test("the arm follows the request's subject or thread, and a model cannot set it", async () => {
  const { ap, plane, slot, rows } = await host();
  const [router, a, b] = [slot(ROUTER, "Route.", "ver_r"), slot(BILLING, "Bill A.", "ver_a"), slot(BILLING, "Bill B.", "ver_b")];
  plane.promote([router, a], { experiments: [{ experimentId: "exp_1", tag: BILLING, salt: "AAECAwQFBgcICQoLDA0ODw", subjectKey: "request", arms: [
    { arm: "control", weightBps: 5000, releaseDigest: releaseDigest([router, a]), overrides: [] },
    { arm: "candidate", weightBps: 5000, releaseDigest: releaseDigest([router, b]), overrides: [b] },
  ] }] });
  await ap.syncNow();
  const from = provider(oncePerRequest({ subject: "forced", tags: { tier: "x" } }));
  const agent = agentOf(ap, from, {}, { checkpointer: new MemorySaver() });
  const seen = new Set<string>();
  for (let i = 0; i < 16; i += 1) {
    const expected = await ap.run({ subject: `user-${i}` }, async (run) => ((await run.place(BILLING)) as { instructions: string }).instructions);
    await ask(agent, { airprompter: { subject: `user-${i}` } }, { configurable: { thread_id: `s-${i}` } });
    assert.equal(from.systems().at(-2), expected, "the arm the subject gets anywhere else");
    await ask(agent, {}, { configurable: { thread_id: `user-${i}` } });
    assert.equal(from.systems().at(-2), expected, "the thread stands in for the subject");
    seen.add(expected);
  }
  assert.deepEqual([...seen].sort(), ["Bill A.", "Bill B."]);
  await rows();
});

test("the request's tags choose the tool's segment, never the model's", async () => {
  const { ap, plane, slot, rows } = await host();
  const gold = slot(BILLING, "Bill gold.", "ver_g");
  plane.promote([slot(ROUTER, "Route.", "ver_r"), slot(BILLING, "Bill.", "ver_b", { variants: [{ variantId: "gold", when: { key: "tier", is: "gold" }, pin: gold }] })], { requiredCapabilities: ["segment_rules", "variant_rules"] });
  await ap.syncNow();
  const from = provider(oncePerRequest({ tags: { tier: "gold" } }));
  const agent = agentOf(ap, from);
  for (const tier of ["free", "gold"]) await ask(agent, { airprompter: { subject: "user-1", tags: { tier } } });
  assert.deepEqual(from.systems().filter((system) => system !== "Route."), ["Bill.", "Bill gold."]);
  await rows();
});

// ---------------------------------------------------------------- 5: the model

test("the tool's model is built from the parent request's, and keeps its key and gateway", async () => {
  const { ap, rows } = await host({ text: "Bill.", versionId: "ver_b", model: "gpt-5-mini" });
  const from = provider(asks());
  await ask(agentOf(ap, from, {}, { model: from.model("gpt-4.1", { apiKey: "callers-key", configuration: { fetch: from.fetch, baseURL: "https://gateway.test/v1" } }) }));
  assert.deepEqual(from.requests.map((r) => [r.model, r.key, r.url.startsWith("https://gateway.test/v1/")]), ["gpt-5", "gpt-5-mini", "gpt-5"].map((id) => [id, "Bearer callers-key", true]));
  await rows();
});

test("modelFor maps the tool's model from the caller's", async () => {
  const { ap, rows } = await host({ text: "Bill.", versionId: "ver_b", model: "gpt-5-mini" });
  const from = provider(asks());
  const given = from.model("gpt-4.1");
  const seen: unknown[] = [];
  await ask(agentOf(ap, from, {}, { model: given, modelFor: (id, caller) => (seen.push([id, caller === given]), from.model(`mapped-${id}`)) }));
  assert.deepEqual(from.requests.map((r) => r.model), ["mapped-gpt-5", "mapped-gpt-5-mini", "mapped-gpt-5"]);
  assert.deepEqual(seen, [["gpt-5", true], ["gpt-5-mini", true]]);
  await rows();
});

// ---------------------------------------------------------------- 6: options, streaming, interrupts

test("returnDirect ends the turn with the tool's answer", async () => {
  const { ap, rows } = await host({ text: "Bill.", versionId: "ver_b" });
  const from = provider(asks());
  const state = await ask(agentOf(ap, from, { returnDirect: true }));
  assert.deepEqual([from.systems(), state.messages.at(-1)!.content], [["Route.", "Bill."], "Refunded."]);
  assert.equal(ap.explain(state.airprompter_run_ref)!.length, 2, "the reference still names the tool's version");
  await rows();
});

test("a returnDirect tool that fails goes back to the agent, as LangChain.js does with an error result", async () => {
  const { ap, named, rows } = await host();
  const from = provider(asks());
  refused(await ask(agentOf(ap, from, { returnDirect: true })), from, named("adapter_prompt_tool_failed"), "slot_not_in_release");
  assert.deepEqual(from.systems(), ["Route.", "Route."]);
  await rows();
});

test("the prompt's own tools run with the caller's context and count on its slot", async () => {
  const { ap, rows } = await host({ text: "Bill.", versionId: "ver_b" });
  const contexts: unknown[] = [];
  const own = tool(async (_input, config) => (contexts.push((config as { context?: unknown }).context), "found"), { name: "lookup", description: "looks it up", schema: z.object({}) });
  const from = provider((system, seen, asked) => (system === "Route." ? asks()(system, seen, asked) : seen === 0 ? [["lookup", {}]] : "Refunded."));
  await ask(agentOf(ap, from, { tools: [own] }));
  assert.deepEqual(contexts, [CONTEXT]);
  assert.deepEqual(from.systems(), ["Route.", "Bill.", "Bill.", "Route."]);
  const { byTag } = await rows();
  assert.deepEqual([byTag[ROUTER]!.tools, byTag[BILLING]!.tools, byTag[BILLING]!.modelCalls], [{ calls: 1, errors: 0 }, { calls: 1, errors: 0 }, 2]);
});

test("a prompt whose tools loop stops at maxModelCalls", async () => {
  const { ap, rows } = await host({ text: "Bill.", versionId: "ver_b" });
  const from = provider((system, seen, asked) => (system === "Route." ? asks()(system, seen, asked) : [["lookup", {}]]));
  const state = await ask(agentOf(ap, from, { tools: [lookup], maxModelCalls: 3 }));
  assert.equal(from.systems().filter((system) => system === "Bill.").length, 3);
  assert.match(String(resultOf(state).content), /model_call_limit/);
  assert.equal(state.messages.at(-1)!.content, "Done.");
  await rows();
});

test("streamed tokens name the tool they come from", async () => {
  const { ap, rows } = await host({ text: "Bill.", versionId: "ver_b" });
  const from = provider(asks());
  const agent = agentOf(ap, from, {}, { model: from.model("gpt-5", { streaming: true }) });
  const seen: unknown[] = [];
  for await (const [, [chunk, metadata]] of (await agent.stream(ask0(), { context: CONTEXT, streamMode: "messages", subgraphs: true } as never)) as unknown as AsyncIterable<[unknown, [{ text: string; getType(): string }, { lc_agent_name?: string; tags?: string[] }]]>) {
    if (chunk.getType() === "ai" && chunk.text) seen.push([chunk.text, metadata.lc_agent_name, (metadata.tags ?? []).includes("airprompter:tool:billing_help")]);
  }
  assert.deepEqual(seen, [["Refunded.", "billing_help", true], ["Done.", undefined, false]]);
  const { byTag } = await rows();
  assert.equal(byTag[BILLING]!.tokens.input, 10);
});

function ask0() {
  return { messages: [new HumanMessage("hi")] };
}

test("an interrupt inside the prompt's tool pauses the parent and resumes in place, as one run", async () => {
  const { ap, named, rows } = await host({ text: "Order {{order_id}}.", versionId: "ver_b", variables: { order_id: OPTIONAL } });
  const refund = tool(async () => `approved: ${String(interrupt("approve?"))}`, { name: "refund", description: "asks a human", schema: z.object({}) });
  const from = provider((system, seen, asked) => (system === "Route." ? asks({ order_id: "A-1" })(system, seen, asked) : seen === 0 ? [["refund", {}]] : "Refunded."));
  const agent = agentOf(ap, from, { tools: [refund], arguments: ARGUMENTS }, { checkpointer: new MemorySaver() });
  const config = { configurable: { thread_id: "t1" } };
  assert.ok((await ask(agent, CONTEXT, config)).__interrupt__);
  assert.equal(named("adapter_prompt_tool_failed").length, 0);
  const state = (await agent.invoke(new Command({ resume: "yes" }) as never, { ...config, context: CONTEXT } as never)) as unknown as State;
  assert.deepEqual(from.systems().map((system) => system.split(" ")[0]), ["Route.", "Order", "Order", "Route."], "nothing the prompt did runs twice");
  assert.equal(state.messages.at(-1)!.content, "Done.");
  const { byTag } = await rows();
  assert.deepEqual([byTag[ROUTER]!.count, byTag[ROUTER]!.tools, byTag[BILLING]!.count, byTag[BILLING]!.tools], [1, { calls: 1, errors: 0 }, 1, { calls: 1, errors: 0 }]);
});

test("the caller's own abort is not turned into a tool answer", async () => {
  const { ap, named, rows } = await host({ text: "Bill.", versionId: "ver_b" });
  const controller = new AbortController();
  const from = provider((system, seen, asked) => {
    if (system === "Bill.") controller.abort();
    return asks()(system, seen, asked);
  });
  await assert.rejects(ask(agentOf(ap, from), CONTEXT, { signal: controller.signal }));
  assert.equal(named("adapter_prompt_tool_failed").length, 0);
  await rows();
});

// ---------------------------------------------------------------- 7: failure

function refused(state: State, from: ReturnType<typeof provider>, said: Array<Record<string, unknown>>, reason: string, extra: Record<string, unknown> = {}) {
  const message = resultOf(state);
  assert.deepEqual([message.status, message.content], ["error", `billing_help could not answer (${reason}). No action is confirmed. Do not say that anything was done; tell the user this could not be completed now.`]);
  assert.equal(state.messages.at(-1)!.content, "Done.", "the agent carries on");
  assert.equal(said.length, 1);
  const { event: _event, sdk: _sdk, agentId: _agentId, target: _target, runId, ...rest } = said[0]!;
  assert.equal(typeof runId, "string", "the run the failure belongs to");
  assert.deepEqual(rest, { adapter: "langchain", slot: BILLING, method: "tool", tool: "billing_help", reason, acted: false, ...extra });
  assert.ok(from.systems().every((system) => system !== ""), "no model was ever asked with no system prompt");
}

test("a prompt that cannot be placed is an error the agent reads, and no model is asked", async () => {
  const cases: Record<string, [Parameters<typeof host>[0], Record<string, unknown>?]> = {
    slot_not_in_release: [undefined],
    slot_disabled: [{ text: "Bill.", versionId: "ver_b" }, { directives: [{ kind: "disable", scope: "slot", tag: BILLING, issuedAt: new Date().toISOString() }] }],
    variables_unfilled: [{ text: "Bill {{name}}.", versionId: "ver_b", variables: { name: REQUIRED } }],
    model_unresolved: [{ text: "Bill.", versionId: "ver_b", model: "nobodys-model" }],
  };
  for (const [reason, [billing, promote]] of Object.entries(cases)) {
    const { ap, named, rows } = await host(billing, promote);
    const from = provider(asks());
    const state = await ask(agentOf(ap, from));
    refused(state, from, named("adapter_prompt_tool_failed"), reason);
    assert.deepEqual(from.systems(), ["Route.", "Route."], reason);
    const { byTag } = await rows();
    assert.deepEqual([byTag[ROUTER]!.tools, byTag[ROUTER]!.status], [{ calls: 1, errors: 1 }, "ok"], reason);
    if (reason === "variables_unfilled" || reason === "model_unresolved") assert.deepEqual([byTag[BILLING]!.status, byTag[BILLING]!.modelCalls], ["error", 0], "one error row against the version it could not serve");
  }
});

test("a provider failure inside the tool never fails the agent, and is counted with its class", async () => {
  const { ap, named, rows } = await host({ text: "Bill.", versionId: "ver_b" });
  const from = provider((system, seen, asked) => (system === "Route." ? asks()(system, seen, asked) : 500));
  refused(await ask(agentOf(ap, from)), from, named("adapter_prompt_tool_failed"), "call_failed", { errorClass: "provider_error" });
  const { byTag, steps } = await rows();
  assert.deepEqual([byTag[ROUTER]!.tools, byTag[BILLING]!.modelCalls], [{ calls: 1, errors: 1 }, 1]);
  assert.deepEqual(steps.map((s) => [s.step, s.status, s.errorClass]), [["billing_help", "error", "provider_error"]]);
});

test("arguments that are not text are an error the agent reads, with no stack trace, and one log line", async () => {
  for (const args of [{ order_id: 7 }, { request: undefined }]) {
    const { ap, named, rows } = await host({ text: "Order {{order_id}}.", versionId: "ver_b", variables: { order_id: OPTIONAL } });
    const from = provider(asks(args));
    refused(await ask(agentOf(ap, from, { arguments: ARGUMENTS })), from, named("adapter_prompt_tool_failed"), "arguments_invalid");
    assert.deepEqual(from.systems(), ["Route.", "Route."]);
    assert.equal((await rows()).byTag[ROUTER]!.tools.errors, 1);
  }
});

test("a failure after the prompt's own tool acted says so", async () => {
  for (const paused of [false, true]) {
    const { ap, rows } = await host({ text: "Bill.", versionId: "ver_b" });
    const refund = tool(async () => "refunded", { name: "refund", description: "refunds", schema: z.object({}) });
    const confirm = tool(async () => String(interrupt("sure?")), { name: "confirm", description: "asks a human", schema: z.object({}) });
    const turns: Turn[] = paused ? [[["refund", {}]], [["confirm", {}]], 500] : [[["refund", {}]], 500];
    const from = provider((system, seen, asked) => (system === "Route." ? asks()(system, seen, asked) : turns[seen]!));
    const agent = agentOf(ap, from, { tools: [refund, confirm] }, { checkpointer: new MemorySaver() });
    let state = await ask(agent, CONTEXT, THREAD);
    if (paused) state = (await agent.invoke(new Command({ resume: "yes" }) as never, { ...THREAD, context: CONTEXT } as never)) as unknown as State;
    assert.equal(resultOf(state).content, "billing_help could not answer (call_failed). Some of its actions may have run: check before you call it again.");
    await rows();
  }
});

// ---------------------------------------------------------------- approvals that take longer than a run, and other hosts

const approve = (name: string) => humanInTheLoopMiddleware({ interruptOn: { [name]: true } } as never) as never;
const YES = new Command({ resume: { decisions: [{ type: "approve" }] } });
const THREAD = { configurable: { thread_id: "t1" } };
const POSITIONS = ["before", "inside"] as const;

/** A refund that waits for a human, `before` the prompt tool (LangChain's approval middleware on it) or `inside` it (on the prompt's own tool). `onHost` is one process's agent over the same checkpoints. */
async function approvals(position: (typeof POSITIONS)[number]) {
  const all = await host({ text: "Bill.", versionId: "ver_b" });
  const refunds: string[] = [];
  const refund = tool(async () => (refunds.push("A-1"), "refunded"), { name: "refund", description: "refunds the order", schema: z.object({}) });
  const from = provider((system, seen, asked) => (system === "Route." ? asks()(system, seen, asked) : asked.messages.at(-1)!.role === "user" ? [["refund", {}]] : "Refunded."));
  const checkpointer = new MemorySaver();
  const onHost = (options: Partial<AirPrompterMiddlewareOptions> = {}) => createAgent({
    model: from.model("gpt-5", { apiKey: "customer-key" }), tools: [], checkpointer,
    middleware: [...(position === "before" ? [approve("billing_help")] : []), airprompter(all.ap, { slots: ROUTER, tools: { billing_help: { slot: BILLING, description: DESCRIPTION, tools: [refund], ...(position === "inside" ? { middleware: [approve("refund")] } : {}) } }, ...options })] as never,
  });
  const resume = async (agent: ReturnType<typeof onHost>, request: unknown = YES, context: unknown = CONTEXT) => (await agent.invoke(request as never, { ...THREAD, context } as never)) as unknown as State;
  return { ...all, refunds, from, onHost, resume };
}

test("an approval longer than the idle sweep still runs the approved action, on the caller's model", async () => {
  for (const position of POSITIONS) {
    const { ap, clock, refunds, from, onHost, resume, rows } = await approvals(position);
    const agent = onHost();
    assert.ok((await ask(agent, CONTEXT, THREAD)).__interrupt__);
    clock.ms += 16 * 60_000;
    ap.openRun().end(); // every open runs the idle sweep first
    const state = await resume(agent);
    assert.deepEqual([refunds, resultOf(state).content, state.messages.at(-1)!.content], [["A-1"], "Refunded.", "Done."], position);
    assert.deepEqual(new Set(from.requests.map((r) => r.key)), new Set(["Bearer customer-key"]));
    await rows();
  }
});

test("an approval answered on another host runs on toolModel, a model or a function of the caller's context", async () => {
  for (const position of POSITIONS) {
    for (const given of ["model", "function"]) {
      const { ap, refunds, from, onHost, resume, rows } = await approvals(position);
      await ask(onHost(), CONTEXT, THREAD);
      anotherProcess(ap);
      const before = from.requests.length;
      const toolModel = given === "model" ? from.model("gpt-5", { apiKey: "acme-key" }) : (context: { tenant: string }) => from.model("gpt-5", { apiKey: `${context.tenant}-key` });
      const state = await resume(onHost({ toolModel }), YES, { ...CONTEXT, tenant: "acme" });
      assert.deepEqual([refunds, state.messages.at(-1)!.content], [["A-1"], "Done."], `${position} ${given}`);
      const keys = from.requests.slice(before).map((r) => r.key);
      assert.deepEqual(keys, [...keys.slice(1).map(() => "Bearer acme-key"), "Bearer customer-key"], "the tool's calls, then the agent's own");
      await rows();
    }
  }
});

/** What this process held is gone, as in another one. */
const anotherProcess = (ap: AirPrompterAgent) => {
  (callersOf(ap) as unknown as { held: Map<string, unknown> }).held.clear();
};
const NO = new Command({ resume: { decisions: [{ type: "reject", message: "no" }] } });

test("an approval answered where there is no model runs that action alone, and the agent is told", async () => {
  const cases: Array<Partial<AirPrompterMiddlewareOptions>> = [{}, { toolModel: () => undefined }, { toolModel: () => { throw new RangeError("CANARY-TENANT"); } }, { toolModel: (async () => Promise.reject(new Error("CANARY-TENANT"))) as never }];
  for (const position of POSITIONS) {
    for (const answer of [YES, NO]) {
      for (const options of cases) {
        const { ap, events, refunds, from, onHost, resume, named, rows } = await approvals(position);
        await ask(onHost(), CONTEXT, THREAD);
        anotherProcess(ap);
        const asked = from.requests.length;
        const state = await resume(onHost(options), answer);
        const approved = position === "inside" && answer === YES ? ["A-1"] : []; // the very action the human was shown
        assert.deepEqual([state.__interrupt__, refunds, state.messages.at(-1)!.content], [undefined, approved, "Done."]);
        assert.deepEqual(from.requests.slice(asked).map((r) => r.system), ["Route."], "the agent alone was asked again");
        const said = named("adapter_prompt_tool_failed").map(({ tool: name, reason }) => [name, reason]);
        if (position === "before" && answer === NO) assert.deepEqual(said, [], "a rejected call never reaches the tool");
        else {
          assert.equal(resultOf(state).content, `billing_help could not answer (caller_model_unknown). ${approved.length > 0 ? "Some of its actions may have run: check before you call it again." : "No action is confirmed. Do not say that anything was done; tell the user this could not be completed now."}`);
          assert.deepEqual(said, [["billing_help", "caller_model_unknown"]]);
        }
        assert.doesNotMatch(JSON.stringify(events), /CANARY/);
        const later = await resume(onHost({ toolModel: from.model() }), null);
        assert.deepEqual([later.__interrupt__, refunds], [undefined, approved]);
        await rows();
      }
    }
  }
});

const REASONS = ["arguments_invalid", "slot_not_in_release", "slot_disabled", "variables_unfilled", "model_unresolved", "model_call_limit", "empty_answer", "call_failed"];

test("an answer reaches the refund it was given to, and never the next one", async () => {
  // A support agent, or a supervisor's tool that runs one: the prompt tool's own refund of 10 waits, then the agent's of 9999.
  // What happened meanwhile is where its model is, or every reason a prompt tool has to give no answer.
  for (const topology of ["flat", "nested"]) for (const meanwhile of ["held", "lost", "raising", "given", ...REASONS]) for (const answer of [YES, NO]) {
    const { ap, clock, release, named, rows } = await host({ text: "Bill.", versionId: "ver_b" });
    const refunds: number[] = [];
    const refund = tool(async ({ amount }: { amount: number }) => (refunds.push(amount), "refunded"), { name: "refund", description: "refunds", schema: z.object({ amount: z.number() }) });
    const note = tool(async () => "noted", { name: "note", description: "notes", schema: z.object({}) });
    const last: Record<string, Turn> = { model_call_limit: [["note", {}]], empty_answer: "", call_failed: 500 };
    const from = provider((system, _seen, asked) => {
      const done = asked.messages.filter(({ role }) => role === "tool").length;
      if (system === "Lead.") return done ? "Done." : [["support", {}]];
      if (system === "Bill.") return done ? (last[meanwhile] ?? "Billed.") : [["refund", { amount: 10 }]];
      return ([[["billing_help", { request: "x" }]], [["refund", { amount: 9999 }]], "Done."] as Turn[])[Math.min(done, 2)]!;
    });
    const checkpointer = new MemorySaver();
    let options: Partial<AirPrompterMiddlewareOptions> = {};
    let given: Partial<PromptTool> = {};
    const agent = () => createAgent({
      model: from.model(), tools: [refund], ...(topology === "flat" ? { checkpointer } : {}),
      middleware: [approve("refund"), airprompter(ap, { slots: ROUTER, tools: { billing_help: { slot: BILLING, description: DESCRIPTION, tools: [refund, note], middleware: [approve("refund")], maxModelCalls: 1, ...given } }, ...options })] as never,
    });
    const support = tool(async () => textOf(((await agent().invoke(ask0() as never, { context: CONTEXT } as never)) as unknown as State).messages.at(-1)!.content), { name: "support", description: "asks support", schema: z.object({}) });
    const go = async (request: unknown) => {
      const top = topology === "flat" ? agent() : createAgent({ model: from.model(), tools: [support], systemPrompt: "Lead.", checkpointer });
      const state = (await top.invoke(request as never, { ...THREAD, ...(topology === "flat" ? { context: CONTEXT } : {}) } as never)) as unknown as { __interrupt__?: Array<{ value: { actionRequests: Array<{ args: { amount: number } }> } }> };
      return (state.__interrupt__ ?? []).flatMap(({ value }) => value.actionRequests.map(({ args }) => args.amount));
    };
    const here = `${topology} ${meanwhile} ${answer === YES ? "approve" : "reject"}`;
    assert.deepEqual([await go(ask0()), [...refunds]], [[10], []], here);
    if (["lost", "raising", "given"].includes(meanwhile)) anotherProcess(ap);
    if (meanwhile === "raising") options = { toolModel: () => { throw new RangeError("down"); } };
    if (meanwhile === "given") options = { toolModel: from.model() };
    if (meanwhile === "arguments_invalid") given = { arguments: ARGUMENTS }; // a deploy gave the prompt an argument the waiting call does not have
    const released: Record<string, Parameters<typeof release>> = {
      slot_not_in_release: [undefined],
      slot_disabled: [{ text: "Bill.", versionId: "ver_b" }, { directives: [{ kind: "disable", scope: "slot", tag: BILLING, issuedAt: new Date().toISOString() }] }],
      variables_unfilled: [{ text: "Bill {{name}}.", versionId: "ver_c", variables: { name: REQUIRED } }],
      model_unresolved: [{ text: "Bill.", versionId: "ver_c", model: "nobodys-model" }],
    };
    if (released[meanwhile]) {
      release(...released[meanwhile]);
      await ap.syncNow();
      clock.ms += 16 * 60_000;
      ap.openRun().end(); // the idle sweep: the resume is a new run, on the new release
    }
    const ran = answer === YES ? [10] : [];
    assert.deepEqual([await go(answer), [...refunds]], [[9999], ran], `${here}: the second refund is asked for, not run`);
    const reason = { lost: "caller_model_unknown", raising: "caller_model_unknown", held: undefined, given: undefined }[meanwhile] ?? (REASONS.includes(meanwhile) ? meanwhile : undefined);
    assert.deepEqual(named("adapter_prompt_tool_failed").map((said) => [said.reason, said.acted]), reason ? [[reason, ran.length > 0 || reason === "model_call_limit"]] : [], here);
    assert.deepEqual([await go(NO), [...refunds]], [[], ran], here);
    await rows();
  }
});

test("with no model, a retry middleware makes no answer of the refusal, and an earlier action is told", async () => {
  const { ap, named, rows } = await host({ text: "Bill.", versionId: "ver_b" });
  const note = tool(async () => "noted", { name: "note", description: "notes", schema: z.object({}) });
  const refund = tool(async () => assert.fail("rejected"), { name: "refund", description: "refunds", schema: z.object({}) });
  const from = provider((system, seen, asked) => (system === "Route." ? asks()(system, seen, asked) : [[seen === 0 ? "note" : "refund", {}]]));
  const agent = agentOf(ap, from, { tools: [note, refund], middleware: [modelRetryMiddleware({ maxRetries: 1, initialDelayMs: 0 }), approve("refund")] }, { checkpointer: new MemorySaver() });
  await ask(agent, CONTEXT, THREAD);
  anotherProcess(ap);
  const state = (await agent.invoke(NO as never, { ...THREAD, context: CONTEXT } as never)) as unknown as State;
  assert.equal(resultOf(state).content, "billing_help could not answer (caller_model_unknown). Some of its actions may have run: check before you call it again.");
  assert.equal(named("adapter_prompt_tool_failed").length, 1);
  await rows();
});

test("only what a human rejected counts as not done", async () => {
  // The refund is rejected where there is no model, after the prompt's own tool failed beside it, or a rejection or a human's own answer before it.
  for (const [first, acted] of [["note", true], ["refund", false], ["respond", true]] as const) {
    const { ap, named, rows } = await host({ text: "Bill.", versionId: "ver_b" });
    const note = tool(async (_given: unknown, config) => new ToolMessage({ content: "timed out", status: "error", tool_call_id: config.toolCall!.id! }), { name: "note", description: "notes, and fails after it did", schema: z.object({}) });
    const refund = tool(async () => assert.fail("rejected"), { name: "refund", description: "refunds", schema: z.object({}) });
    const from = provider((system, seen, asked) => (system === "Route." ? asks()(system, seen, asked) : first === "note" ? [["note", {}], ["refund", {}]] : [["refund", {}]]));
    const perCall = humanInTheLoopMiddleware({ interruptOn: { refund: true }, interruptMode: "per_call" } as never) as never;
    const agent = agentOf(ap, from, { tools: [note, refund], middleware: [perCall] }, { checkpointer: new MemorySaver() });
    const decide = async (type: string) => (await agent.invoke(new Command({ resume: { type, message: "no" } }) as never, { ...THREAD, context: CONTEXT } as never)) as unknown as State;
    await ask(agent, CONTEXT, THREAD);
    if (first !== "note") assert.ok((await decide(first === "refund" ? "reject" : "respond")).__interrupt__);
    anotherProcess(ap);
    assert.equal(resultOf(await decide("reject")).content, `billing_help could not answer (caller_model_unknown). ${acted ? "Some of its actions may have run: check before you call it again." : "No action is confirmed. Do not say that anything was done; tell the user this could not be completed now."}`);
    assert.deepEqual(named("adapter_prompt_tool_failed").map((said) => said.acted), [acted]);
    await rows();
  }
});

test("a question asked after the prompt's model call still gets its answer", async () => {
  // In a sub-agent, where LangGraph may hand an answer nobody took to the next question: the refund of 9999.
  const publish = createMiddleware({ name: "Publish", wrapModelCall: async (request, handler) => {
    const answer = await handler(request);
    interrupt("publish?");
    return answer;
  } });
  for (const meanwhile of ["held", "lost", "arguments_invalid"]) {
    const { ap, named, rows } = await host({ text: "Bill.", versionId: "ver_b" });
    const refunds: number[] = [];
    let given: Partial<PromptTool> = {};
    const refund = tool(async ({ amount }: { amount: number }) => (refunds.push(amount), "refunded"), { name: "refund", description: "refunds", schema: z.object({ amount: z.number() }) });
    const from = provider((system, _seen, asked) => {
      const done = asked.messages.filter(({ role }) => role === "tool").length;
      if (system === "Lead.") return done ? "Done." : [["support", {}]];
      return system === "Bill." ? "Billed." : ([[["billing_help", { request: "x" }]], [["refund", { amount: 9999 }]], "Done."] as Turn[])[Math.min(done, 2)]!;
    });
    const support = tool(async () => {
      const ours = airprompter(ap, { slots: ROUTER, tools: { billing_help: { slot: BILLING, description: DESCRIPTION, middleware: [publish as never], ...given } } });
      const agent = createAgent({ model: from.model(), tools: [refund], middleware: [approve("refund"), ours] as never });
      return textOf(((await agent.invoke(ask0() as never, { context: CONTEXT } as never)) as unknown as State).messages.at(-1)!.content);
    }, { name: "support", description: "asks support", schema: z.object({}) });
    const lead = createAgent({ model: from.model(), tools: [support], systemPrompt: "Lead.", checkpointer: new MemorySaver() });
    const go = async (request: unknown) => ((await lead.invoke(request as never, THREAD as never)) as unknown as { __interrupt__: Array<{ value: unknown }> }).__interrupt__.map(({ value }) => value);
    assert.deepEqual(await go(ask0()), ["publish?"], meanwhile);
    if (meanwhile === "lost") anotherProcess(ap);
    if (meanwhile === "arguments_invalid") given = { arguments: ARGUMENTS };
    const [next] = (await go(YES)) as Array<{ actionRequests: Array<{ args: unknown }> }>;
    assert.deepEqual([next!.actionRequests[0]!.args, refunds], [{ amount: 9999 }, []], meanwhile);
    assert.deepEqual(named("adapter_prompt_tool_failed").map(({ reason }) => reason), meanwhile === "held" ? [] : [meanwhile === "lost" ? "caller_model_unknown" : meanwhile]);
    await rows();
  }
});

test("an earlier action is told when the prompt's middleware fails first", async () => {
  let on = false;
  const down = () => {
    if (on) throw new Error("audit store down");
  };
  const cases: Record<string, () => unknown> = {
    selector: () => createMiddleware({ name: "Selector", wrapModelCall: (request, handler) => {
      (request.model as unknown as { bindTools: (tools: unknown[]) => unknown }).bindTools([]);
      return handler(request);
    } }),
    wrap: () => createMiddleware({ name: "Wrap", wrapModelCall: (request, handler) => (down(), handler(request)) }),
    after: () => createMiddleware({ name: "After", afterModel: () => down() }),
  };
  for (const [fails, own] of Object.entries(cases)) {
    const { ap, named, rows } = await host({ text: "Bill.", versionId: "ver_b" });
    const note = tool(async () => "noted", { name: "note", description: "notes", schema: z.object({}) });
    const refund = tool(async () => assert.fail("rejected"), { name: "refund", description: "refunds", schema: z.object({}) });
    const from = provider((system, seen, asked) => (system === "Route." ? asks()(system, seen, asked) : [[seen === 0 ? "note" : "refund", {}]]));
    const agent = agentOf(ap, from, { tools: [note, refund], middleware: [own() as never, approve("refund")] }, { checkpointer: new MemorySaver() });
    assert.ok((await ask(agent, CONTEXT, THREAD)).__interrupt__, fails);
    const reason = fails === "selector" ? "caller_model_unknown" : "call_failed";
    if (fails === "selector") anotherProcess(ap);
    on = true;
    // LangChain.js goes from a rejection to the model past the other hooks, so `after` needs an approval, which it fails before the refund.
    const state = (await agent.invoke((fails === "after" ? YES : NO) as never, { ...THREAD, context: CONTEXT } as never)) as unknown as State;
    on = false;
    assert.equal(resultOf(state).content, `billing_help could not answer (${reason}). Some of its actions may have run: check before you call it again.`, fails);
    assert.deepEqual(named("adapter_prompt_tool_failed").map((said) => [said.reason, said.acted]), [[reason, true]], fails);
    await rows();
  }
});

/** Asks a human about the prompt's answer, and gives the human's words in its place. */
const answerReview = () => createMiddleware({ name: "AnswerReview", afterModel: ({ messages }) => {
  const answer = messages.at(-1) as AIMessage;
  return answer.tool_calls?.length ? undefined : { messages: [new AIMessage({ content: String(interrupt({ review: answer.text })), id: answer.id! })] };
} }) as never;

test("nobody is asked to review the answer of a refused call", async () => {
  for (const when of ["fresh", "approve", "reject"]) {
    const { ap, named, rows } = await host({ text: "Bill.", versionId: "ver_b" });
    const refund = tool(async () => "refunded", { name: "refund", description: "refunds", schema: z.object({}) });
    const from = provider((system, seen, asked) => (system === "Route." ? asks()(system, seen, asked) : [["refund", {}]]));
    const agent = agentOf(ap, from, { tools: [refund], middleware: [answerReview(), approve("refund")] }, { checkpointer: new MemorySaver(), ...(when === "fresh" ? { toolModel: () => undefined } : {}) });
    let state = await ask(agent, CONTEXT, THREAD);
    if (when !== "fresh") {
      assert.ok(state.__interrupt__);
      anotherProcess(ap);
      state = (await agent.invoke((when === "approve" ? YES : NO) as never, { ...THREAD, context: CONTEXT } as never)) as unknown as State;
    }
    assert.equal(state.__interrupt__, undefined, when);
    assert.match(String(resultOf(state).content), /\(caller_model_unknown\)/);
    assert.deepEqual(named("adapter_prompt_tool_failed").map((said) => [said.reason, said.acted]), [["caller_model_unknown", when === "approve"]], when);
    await rows();
  }
});

test("a middleware that asks again while the answer is empty does not loop", async () => {
  const { ap, rows } = await host({ text: "Bill.", versionId: "ver_b" });
  let empty = 0;
  const again = createMiddleware({ name: "Again", wrapModelCall: async (request, handler) => {
    for (;;) {
      const answer = (await handler(request)) as AIMessage;
      if (answer.text || answer.tool_calls?.length) return answer;
      empty += 1;
      assert.ok(empty < 20, "a loop");
    }
  } });
  const refund = tool(async () => assert.fail("rejected"), { name: "refund", description: "refunds", schema: z.object({}) });
  const from = provider((system, seen, asked) => (system === "Route." ? asks()(system, seen, asked) : [["refund", {}]]));
  const agent = agentOf(ap, from, { tools: [refund], middleware: [again as never, approve("refund")], maxModelCalls: 3 }, { checkpointer: new MemorySaver() });
  assert.ok((await ask(agent, CONTEXT, THREAD)).__interrupt__);
  anotherProcess(ap);
  const state = (await agent.invoke(NO as never, { ...THREAD, context: CONTEXT } as never)) as unknown as State;
  assert.match(String(resultOf(state).content), /\(caller_model_unknown\)/);
  assert.equal(empty, 3);
  await rows();
});

test("a review of an answer ends the call as the human left it", async () => {
  for (const [words, content] of [["Human says hello", "Human says hello"], ["", "billing_help could not answer (empty_answer). No action is confirmed. Do not say that anything was done; tell the user this could not be completed now."]] as const) {
    const { ap, named, rows } = await host({ text: "Bill.", versionId: "ver_b" });
    const agent = agentOf(ap, provider(asks()), { middleware: [answerReview()] }, { checkpointer: new MemorySaver() });
    assert.ok((await ask(agent, CONTEXT, THREAD)).__interrupt__);
    const state = (await agent.invoke(new Command({ resume: words }) as never, { ...THREAD, context: CONTEXT } as never)) as unknown as State;
    assert.equal(resultOf(state).content, content);
    assert.deepEqual(named("adapter_prompt_tool_failed").map((said) => said.acted), words ? [] : [false], "nothing ran, also after the resume");
    await rows();
  }
});

test("an earlier action is told after a middleware shortened the messages", async () => {
  const shorten = createMiddleware({ name: "Shorten", beforeModel: ({ messages }) => ({ messages: messages.filter((message) => ToolMessage.isInstance(message) || (message as AIMessage).tool_calls?.length).map((message) => new RemoveMessage({ id: message.id! })) }) });
  const { ap, named, rows } = await host({ text: "Bill.", versionId: "ver_b" });
  const note = tool(async () => "noted", { name: "note", description: "notes", schema: z.object({}) });
  const refund = tool(async () => assert.fail("rejected"), { name: "refund", description: "refunds", schema: z.object({}) });
  const from = provider((system, seen, asked) => (system === "Route." ? asks()(system, seen, asked) : [[seen === 0 ? "note" : "refund", {}]]));
  const agent = agentOf(ap, from, { tools: [note, refund], middleware: [shorten as never, approve("refund")] }, { checkpointer: new MemorySaver() });
  assert.ok((await ask(agent, CONTEXT, THREAD)).__interrupt__);
  anotherProcess(ap);
  await agent.invoke(NO as never, { ...THREAD, context: CONTEXT } as never);
  assert.deepEqual(named("adapter_prompt_tool_failed").map((said) => [said.reason, said.acted]), [["caller_model_unknown", true]]);
  await rows();
});

test("a prompt can make all its model calls under the caller's step limit", async () => {
  for (const middleware of [[], [approve("refund")]]) {
    const { ap, rows } = await host({ text: "Bill.", versionId: "ver_b" });
    const note = tool(async () => "noted", { name: "note", description: "notes", schema: z.object({}) });
    const from = provider((system, seen, asked) => (system === "Route." ? asks()(system, seen, asked) : seen < 9 ? [["note", {}]] : "Billed."));
    const state = await ask(agentOf(ap, from, { tools: [note], middleware }), CONTEXT, { recursionLimit: 25 });
    assert.deepEqual([resultOf(state).content, from.systems().filter((system) => system === "Bill.").length], ["Billed.", 10]);
    await rows();
  }
});

test("a middleware of the prompt that asks the model gets the refusal, and one that retries makes no answer of it", async () => {
  const refund = tool(async () => assert.fail("no model asked for it"), { name: "refund", description: "refunds", schema: z.object({}) });
  const cases = [
    { reason: "caller_model_unknown", own: llmToolSelectorMiddleware({} as never), promote: {}, options: { toolModel: () => undefined }, extra: { error: "not_a_chat_model" } },
    { reason: "slot_disabled", own: modelRetryMiddleware({ maxRetries: 1, initialDelayMs: 0 }), promote: { directives: [{ kind: "disable", scope: "slot", tag: BILLING, issuedAt: new Date().toISOString() }] }, options: {}, extra: {} },
  ];
  for (const { reason, own, promote, options, extra } of cases) {
    const { ap, named, rows } = await host({ text: "Bill.", versionId: "ver_b" }, promote);
    const from = provider(asks());
    refused(await ask(agentOf(ap, from, { tools: [refund], middleware: [own as never] }, options as Options)), from, named("adapter_prompt_tool_failed"), reason, extra);
    assert.deepEqual(from.systems(), ["Route.", "Route."]);
    await rows();
  }
});

test("middleware LangChain refuses is refused at construction", async () => {
  const { ap, rows } = await host();
  const own = createMiddleware({ name: "Own" }) as never;
  assert.throws(() => airprompter(ap, { slots: ROUTER, tools: { billing_help: { slot: BILLING, description: DESCRIPTION, middleware: [own, own] } } }), /multiple times/);
  await rows();
});

test("a missing model in a sub-agent never lets an earlier approval reach the next refund", async () => {
  // A supervisor's tool runs a support agent: refund 10, then the prompt tool with its key service down, then refund 9999.
  const { ap, rows } = await host({ text: "Bill.", versionId: "ver_b" });
  const refunds: number[] = [];
  const refund = tool(async ({ amount }: { amount: number }) => (refunds.push(amount), "refunded"), { name: "refund", description: "refunds", schema: z.object({ amount: z.number() }) });
  const calls: Array<[string, Record<string, unknown>]> = [["refund", { amount: 10 }], ["billing_help", { request: "x" }], ["refund", { amount: 9999 }]];
  const from = provider((system, _seen, asked) => {
    const done = asked.messages.filter(({ role }) => role === "tool").length;
    if (system === "Lead.") return done ? "Done." : [["support", {}]];
    return done < calls.length ? [calls[done]!] : "Done.";
  });
  const support = tool(async () => {
    const ours = airprompter(ap, { slots: ROUTER, tools: { billing_help: { slot: BILLING, description: DESCRIPTION } }, toolModel: () => undefined });
    const agent = createAgent({ model: from.model(), tools: [refund], middleware: [approve("refund"), ours] as never });
    return textOf(((await agent.invoke(ask0() as never, { context: CONTEXT } as never)) as unknown as State).messages.at(-1)!.content);
  }, { name: "support", description: "asks support", schema: z.object({}) });
  const lead = createAgent({ model: from.model(), tools: [support], systemPrompt: "Lead.", checkpointer: new MemorySaver() });
  const go = async (request: unknown) => {
    const state = (await lead.invoke(request as never, THREAD as never)) as unknown as { __interrupt__?: Array<{ value: { actionRequests: Array<{ args: { amount: number } }> } }> };
    return (state.__interrupt__ ?? []).flatMap(({ value }) => value.actionRequests.map(({ args }) => args.amount));
  };
  assert.deepEqual([await go(ask0()), [...refunds]], [[10], []]);
  assert.deepEqual([await go(YES), [...refunds]], [[9999], [10]], "the second refund is asked for, not run");
  assert.deepEqual([await go(NO), [...refunds]], [[], [10]]);
  await rows();
});

test("a tool beside a prompt tool acts exactly once, with or without a model", async () => {
  for (const thereIsOne of [false, true]) {
    const { ap, rows } = await host({ text: "Bill.", versionId: "ver_b" });
    const paid: string[] = [];
    const pay = tool(async () => {
      await new Promise((go) => setTimeout(go, 50)); // still going when the other one finds no model
      paid.push("A-1");
      return "paid";
    }, { name: "pay", description: "pays", schema: z.object({}) });
    const from = provider((system, seen) => (system !== "Route." ? "Refunded." : seen === 0 ? [["pay", {}], ["billing_help", { request: "x" }]] : "Done."));
    const checkpointer = new MemorySaver();
    const go = async (request: unknown, options: Partial<AirPrompterMiddlewareOptions> = {}) => {
      const middleware = [humanInTheLoopMiddleware({ interruptOn: { pay: true, billing_help: true } } as never), airprompter(ap, { slots: ROUTER, tools: { billing_help: { slot: BILLING, description: DESCRIPTION } }, ...options })];
      return (await createAgent({ model: from.model(), tools: [pay], middleware: middleware as never, checkpointer }).invoke(request as never, { ...THREAD, context: CONTEXT } as never)) as unknown as State;
    };
    await go(ask0());
    anotherProcess(ap);
    const state = await go(new Command({ resume: { decisions: [{ type: "approve" }, { type: "approve" }] } }), thereIsOne ? { toolModel: from.model() } : {});
    assert.deepEqual([paid, state.__interrupt__], [["A-1"], undefined]);
    assert.deepEqual([...state.messages.filter((m) => ToolMessage.isInstance(m)), state.messages.at(-1)!].map((m) => m.content), ["paid", thereIsOne ? "Refunded." : "billing_help could not answer (caller_model_unknown). No action is confirmed. Do not say that anything was done; tell the user this could not be completed now.", "Done."]);
    await rows();
  }
});

test("without a checkpointer a call with no model is an ordinary error", async () => {
  const { ap, named, rows } = await host({ text: "Bill.", versionId: "ver_b" });
  const from = provider(asks());
  const toolModel = () => { throw new RangeError("CANARY"); };
  refused(await ask(agentOf(ap, from, {}, { toolModel })), from, named("adapter_prompt_tool_failed"), "caller_model_unknown", { error: "RangeError" });
  await rows();
});

test("toolModel is used over the agent's own, which is then never held", async () => {
  for (const given of ["model", "function"]) {
    const { ap, refunds, from, onHost, resume, rows } = await approvals("before");
    const fresh = from.model("gpt-5", { apiKey: "fresh-key" });
    const agent = onHost({ toolModel: given === "model" ? fresh : () => fresh });
    await ask(agent, CONTEXT, THREAD);
    assert.equal(callersOf(ap).size, 0);
    await resume(agent);
    assert.deepEqual([refunds, from.requests.filter((r) => r.system === "Bill.").map((r) => r.key)], [["A-1"], ["Bearer fresh-key", "Bearer fresh-key"]]);
    await rows();
  }
});

test("an agent built anew for each request finds its model", async () => {
  for (const position of POSITIONS) {
    const { refunds, from, onHost, resume, rows } = await approvals(position);
    await ask(onHost(), CONTEXT, THREAD);
    const state = await resume(onHost());
    assert.deepEqual([refunds, state.messages.at(-1)!.content, new Set(from.requests.map((r) => r.key))], [["A-1"], "Done.", new Set(["Bearer customer-key"])], position);
    await rows();
  }
});

// ---------------------------------------------------------------- the caller's model is the call's own

const onceEach: Script = (system, _seen, asked) => (system !== "Route." ? "ok" : asked.messages.at(-1)!.role === "user" ? [["billing_help", { request: textOf(asked.messages.at(-1)!.content) }]] : "Done.");
const keysByRequest = (from: ReturnType<typeof provider>) => from.requests.filter((r) => r.system === "Bill.").map((r) => [textOf(r.messages.at(-1)!.content), r.key]).sort();
/** Two unnamed agents, each on its own customer's key, sharing one middleware. */
function twoAgents(ap: AirPrompterAgent, from: ReturnType<typeof provider>, checkpointer?: MemorySaver) {
  const shared = airprompter(ap, { slots: ROUTER, tools: { billing_help: { slot: BILLING, description: DESCRIPTION } } });
  return ["a", "b"].map((name) => ({ name, agent: createAgent({ model: from.model("gpt-5", { apiKey: `key-${name}` }), tools: [], middleware: [...(checkpointer ? [approve("billing_help")] : []), shared] as never, ...(checkpointer ? { checkpointer } : {}) }) }));
}

test("two agents in one run never lend each other a model", async () => {
  const { ap, rows } = await host({ text: "Bill.", versionId: "ver_b" });
  const from = provider(onceEach);
  const agents = twoAgents(ap, from, new MemorySaver());
  await ap.run({ subject: "user-1" }, async () => {
    // Both ask, and wait, before either tool runs.
    for (const { name, agent } of agents) await agent.invoke({ messages: [new HumanMessage(`for ${name}`)] } as never, { configurable: { thread_id: name }, context: CONTEXT } as never);
    for (const { name, agent } of agents) await agent.invoke(YES as never, { configurable: { thread_id: name }, context: CONTEXT } as never);
  });
  assert.deepEqual(keysByRequest(from), [["for a", "Bearer key-a"], ["for b", "Bearer key-b"]]);
  await rows();
});

test("two agents answering at once in one run never lend each other a model", async () => {
  const { ap, rows } = await host({ text: "Bill.", versionId: "ver_b" });
  let waiting: Array<() => void> = [];
  const from = provider(async (system, seen, asked) => {
    // Neither tool starts before both agents asked their model.
    if (system === "Route." && asked.messages.at(-1)!.role === "user") {
      await new Promise<void>((go) => {
        waiting.push(go);
        if (waiting.length === 2) waiting.forEach((each) => each());
      });
    }
    return onceEach(system, seen, asked);
  });
  const agents = twoAgents(ap, from);
  await ap.run({ subject: "user-1" }, () => Promise.all(agents.map(({ name, agent }) => agent.invoke({ messages: [new HumanMessage(`for ${name}`)] } as never, { context: CONTEXT } as never))));
  assert.deepEqual(keysByRequest(from), [["for a", "Bearer key-a"], ["for b", "Bearer key-b"]]);
  await rows();
});

test("what is held is told apart by message, and goes with its hour or its answer", () => {
  const [a, b] = [{ name: "a" }, { name: "b" }];
  const key = (call: string, message: string | undefined, run = "run", thread = "t") => ({ thread, call, message, run });
  const held = new CallerModels(1000, 100);
  held.keep(0, key("c", "m1"), a);
  assert.equal(held.start(0, key("c", "rewritten")), a, "a message rewritten under another id");
  assert.equal(held.start(0, key("c", "m1", "another run")), a, "a resume inside another ap.run");
  assert.deepEqual([held.start(0, key("c", "other", "another run")), held.start(0, key("c", "m1", "run", "u"))], [undefined, undefined], "somebody else's call");
  held.keep(0, key("c", "m2"), b);
  assert.deepEqual([held.start(0, key("c", "m1")), held.start(0, key("c", "m2")), held.start(0, key("c", undefined))], [a, b, undefined], "two, and no id: neither");
  held.keep(0, key("c", "m1"), b);
  assert.equal(held.start(0, key("c", "m1")), undefined, "one id for two models: neither");
  held.drop(0, key("c", "m2"));
  held.keep(50, key("d", "m"), a);
  assert.deepEqual([held.start(99, key("d", "m")), held.start(150, key("d", "m"))], [a, undefined], "the hour");
});

test("the limit drops the oldest approval, and never a call in progress", () => {
  const model = {};
  const held = new CallerModels(2, 1000, 100);
  const key = (call: string) => ({ thread: "t", call, message: "m", run: "run" });
  const left = (now: number) => [..."abcdefghij"].filter((call) => (held as unknown as { found(now: number, key: object): unknown[] }).found(now, key(call)).length > 0).join("");
  for (const call of "abcdef") held.keep(0, key(call), model);
  assert.equal(left(0), "abcdef", "just asked for: all in progress");
  assert.deepEqual([held.start(0, key("a")), held.start(0, key("b"))], [model, model]);
  held.keep(100, key("g"), model);
  assert.equal(left(100), "abefg", "c to f have not started for so long that they wait on an approval; a and b are running");
  held.stop(100, key("a"), model, true);
  assert.equal(left(100), "abfg", "a paused inside its tool, so it waits too, and is the newest that does");
  held.stop(100, key("b"), model, false);
  assert.equal(left(100), "abfg", "b is done, and its agent goes on");
  held.stop(5000, key("z"), model, true);
  assert.deepEqual([left(5000), held.start(5000, key("z"))], ["", model], "a call that ran past the hour before it paused");
});

test("two thousand calls at once all find their model, and leave nothing", async () => {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const { ap, rows } = await host({ text: "Bill.", versionId: "ver_b" });
  let open = () => {};
  let everyone = Promise.resolve();
  const inside: number[] = [];
  const from = provider(async (system, _seen, asked) => {
    if (system === "Route.") return asked.messages.at(-1)!.role === "user" ? [["billing_help", { request: "x" }]] : "Done.";
    if (inside.push(callersOf(ap).size) === calls) open();
    await everyone; // all of them are inside their tool together
    return "ok";
  });
  const agent = agentOf(ap, from);
  const heap: number[] = [];
  let calls = 0;
  for (const count of [100, 2000]) {
    everyone = new Promise((go) => (open = go));
    const giveUp = setTimeout(open, 60_000); // a call that found no model never gets there
    inside.length = 0;
    calls = count;
    const states = await Promise.all(Array.from({ length: count }, (_, index) => ask(agent, { airprompter: { subject: `user-${index}` } })));
    assert.ok(states.every((state) => resultOf(state).content === "ok"));
    clearTimeout(giveUp);
    states.length = 0;
    assert.equal(inside.at(-1), count, "twice the limit on approvals, and none was dropped");
    assert.equal(callersOf(ap).size, 0);
    from.requests.length = 0;
    await rows();
    // LangGraph lets go of its last tasks a little later.
    for (let wait = 0; wait < 50; wait += 1) {
      await new Promise((go) => setTimeout(go, 200));
      gc();
      heap[calls] = process.memoryUsage().heapUsed / 1e6;
      if (calls === 100 || heap[2000]! - heap[100]! < 25) break;
    }
  }
  assert.ok(heap[2000]! - heap[100]! < 25, `back to where it was: ${heap[100]} MB, then ${heap[2000]} MB`);
});

test("a middleware that rewrites the answer does not lose the model", async () => {
  for (const id of [undefined, "mine"]) {
    const { ap, rows } = await host({ text: "Bill.", versionId: "ver_b" });
    const from = provider(asks());
    const rewrite = createMiddleware({
      name: "Rewrite",
      wrapModelCall: async (request, handler) => {
        const { content, tool_calls } = (await handler(request)) as AIMessage;
        return new AIMessage({ content, ...(tool_calls ? { tool_calls } : {}), ...(id ? { id } : {}) });
      },
    });
    const agent = createAgent({ model: from.model(), tools: [], middleware: [rewrite as never, airprompter(ap, { slots: ROUTER, tools: { billing_help: { slot: BILLING, description: DESCRIPTION } } })] });
    assert.equal(resultOf(await ask(agent)).content, "Refunded.");
    await rows();
  }
});

test("a finished thread's tool step replayed is told there is no model", async () => {
  const { ap, rows } = await host({ text: "Bill.", versionId: "ver_b" });
  const agent = agentOf(ap, provider(asks()), {}, { checkpointer: new MemorySaver() });
  await ask(agent, CONTEXT, THREAD);
  const steps: Array<{ next: string[]; config: object }> = [];
  for await (const step of agent.graph.getStateHistory(THREAD)) steps.push(step as never);
  const { config } = steps.find(({ next }) => next.join() === "tools")!;
  assert.match(String(resultOf((await agent.invoke(null as never, { ...config, context: CONTEXT } as never)) as unknown as State).content), /caller_model_unknown/, "its model was let go when the agent ended");
  await rows();
});

test("models are let go when the agent ends or fails, and after an hour when an approval is abandoned", async () => {
  for (const ends of ["answers", "fails"]) {
    const { ap, rows } = await host({ text: "Bill.", versionId: "ver_b" });
    const from = provider((system, _seen, asked) => (system !== "Route." ? "ok" : asked.messages.at(-1)!.role === "user" ? [["billing_help", { request: "x" }]] : ends === "answers" ? "Done." : 500));
    await (ends === "answers" ? ask(agentOf(ap, from)) : assert.rejects(ask(agentOf(ap, from))));
    assert.equal(callersOf(ap).size, 0, ends);
    await rows();
  }
  const { ap, rows } = await host({ text: "Bill.", versionId: "ver_b" });
  let now = 0;
  const middleware = [approve("billing_help"), airprompter(ap, { slots: ROUTER, tools: { billing_help: { slot: BILLING, description: DESCRIPTION } }, now: () => now })];
  const agent = createAgent({ model: provider(onceEach).model(), tools: [], middleware: middleware as never, checkpointer: new MemorySaver() });
  await ask(agent, CONTEXT, THREAD);
  assert.equal(callersOf(ap).size, 1);
  now = 3_600_000;
  await ask(agent, CONTEXT, { configurable: { thread_id: "t2" } });
  assert.equal(callersOf(ap).size, 1, "the first is gone, the second is held");
  assert.match(String(resultOf((await agent.invoke(YES as never, { ...THREAD, context: CONTEXT } as never)) as unknown as State).content), /caller_model_unknown/, "an approval past the hour needs toolModel");
  await rows();
});

// ---------------------------------------------------------------- what a run keeps in memory

test("a run holds an old release only with prompt tools, and only until it ends", async () => {
  setFlagsFromString("--expose-gc");
  const collect = runInNewContext("gc") as () => void;
  for (const tools of [false, true]) {
    const { ap, plane, slot, rows } = await host({ text: "Bill.", versionId: "ver_b" });
    const from = provider(() => "Done.");
    const middleware = airprompter(ap, { slots: ROUTER, ...(tools ? { tools: { billing_help: { slot: BILLING, description: DESCRIPTION } } } : {}) });
    const run = ap.openRun();
    await ap.withRun(run, () => ask(createAgent({ model: from.model(), tools: [], middleware: [middleware] })));
    const old = new WeakRef((run as unknown as { host: { release(): { resolver: { release: object } } } }).host.release().resolver.release);
    for (const version of ["v2", "v3"]) {
      plane.promote([slot(ROUTER, `Route ${version}.`, version)]);
      await ap.syncNow();
    }
    const alive = async () => {
      for (let i = 0; i < 5; i += 1) {
        await new Promise((go) => setTimeout(go, 5));
        collect();
      }
      return old.deref() !== undefined;
    };
    assert.equal(await alive(), tools);
    run.end();
    assert.equal(await alive(), false, "the run object is still referenced here");
    run.end(); // still reachable, so it was not the run that went
    await rows();
  }
});

// ---------------------------------------------------------------- the prompt's own middleware

test("the parent's middleware does not cover the prompt's tools, and the prompt's own does", async () => {
  const { ap, rows } = await host({ text: "Bill.", versionId: "ver_b" });
  const audit = (seen: unknown[]) => createMiddleware({
    name: "Audit",
    wrapModelCall: (request, handler) => (seen.push(["model", request.systemMessage?.text ?? ""]), handler(request)),
    wrapToolCall: (request, handler) => (seen.push(["tool", request.toolCall.name]), handler(request)),
  });
  const [parent, own]: [unknown[], unknown[]] = [[], []];
  const refund = tool(async () => "refunded", { name: "refund", description: "refunds the order", schema: z.object({}) });
  const from = provider((system, seen, asked) => (system === "Route." ? asks()(system, seen, asked) : seen === 0 ? [["refund", {}]] : "Refunded."));
  const middleware = airprompter(ap, { slots: ROUTER, tools: { billing_help: { slot: BILLING, description: DESCRIPTION, tools: [refund], middleware: [audit(own)] } } });
  await ask(createAgent({ model: from.model(), tools: [], middleware: [audit(parent) as never, middleware] }));
  assert.deepEqual(parent, [["model", ""], ["tool", "billing_help"], ["model", ""]]);
  assert.deepEqual(own, [["model", ""], ["tool", "refund"], ["model", ""]], "before AirPrompter's own, so it never sees the approved text");
  await rows();
});

// ---------------------------------------------------------------- arguments, earlier placements, failed lookups

test("an argument may have any name, and an undeclared one is dropped", async () => {
  const names = ["self", "config", "run_manager"];
  for (const declared of [true, false]) {
    const { ap, rows } = await host({ text: declared ? names.map((name) => `{{${name}}}`).join("/") : "Bill.", versionId: "ver_b", variables: declared ? Object.fromEntries(names.map((name) => [name, OPTIONAL])) : {} });
    const from = provider(asks(Object.fromEntries(names.map((name) => [name, `<${name}>`]))));
    const state = await ask(agentOf(ap, from, declared ? { arguments: Object.fromEntries(names.map((name) => [name, "x"])) } : {}));
    assert.equal(resultOf(state).content, "Refunded.");
    if (declared) assert.ok(names.every((name) => from.systems()[1]!.includes(name)));
    await rows();
  }
});

test("a slot the run placed before the tool still renders the model's argument", async () => {
  for (const required of [true, false]) {
    const { ap, rows } = await host({ text: "Order [{{order_id}}].", versionId: "ver_b", variables: { order_id: { required, trust: "operator" } } });
    const from = provider(asks({ order_id: "A-1" }));
    const agent = agentOf(ap, from, { arguments: ARGUMENTS });
    await ap.run({ subject: "user-1" }, async (run) => {
      assert.equal((await run.place(BILLING)).kind, required ? "passthrough" : "approved");
      assert.equal(resultOf(await ask(agent)).content, "Refunded.");
      assert.equal(ap.explain(run.runRef)!.length, 2, "the version served, so feedback reaches it");
    });
    assert.match(from.systems()[1]!, /A-1/);
    const { byTag } = await rows();
    assert.deepEqual([byTag[BILLING]!.count, byTag[BILLING]!.status, byTag[BILLING]!.modelCalls], [1, "ok", 1]);
  }
});

test("one failed lookup fails that call, and not the next one of the run", async () => {
  const { ap, rows } = await host({ text: "Plan {{plan}}.", versionId: "ver_b", variables: { plan: REQUIRED } });
  let lookups = 0;
  ap.variables.provide("plan", { resolve: async () => {
    lookups += 1;
    if (lookups === 1) throw new Error("down");
    return "pro";
  }, trust: "operator" });
  const from = provider(asks({}, 2));
  const state = await ask(agentOf(ap, from));
  assert.deepEqual(state.messages.filter((m) => ToolMessage.isInstance(m)).map((m) => (m as unknown as ToolMessage).status === "error"), [true, false]);
  assert.deepEqual(from.systems(), ["Route.", "Route.", "Plan pro.", "Route."]);
  const { byTag } = await rows();
  assert.deepEqual([byTag[BILLING]!.status, byTag[ROUTER]!.tools], ["ok", { calls: 2, errors: 1 }]);
});

test("a disable still stops a tool whose first lookup failed", async () => {
  const billing = { text: "Plan {{plan}}.", versionId: "ver_b", variables: { plan: REQUIRED } };
  const { ap, release, rows } = await host(billing);
  let down = true;
  ap.variables.provide("plan", { resolve: async () => (down ? undefined : "pro"), trust: "operator" });
  const from = provider(async (system, seen, asked) => {
    if (seen === 1) {
      down = false;
      release(billing, { directives: [{ kind: "disable", scope: "slot", tag: BILLING, issuedAt: new Date().toISOString() }] });
      await ap.syncNow();
    }
    return asks({}, 2)(system, seen, asked);
  });
  const state = await ask(agentOf(ap, from));
  assert.match(String(resultOf(state).content), /slot_disabled/);
  assert.deepEqual(new Set(from.systems()), new Set(["Route."]));
  await rows();
});

test("a name the served version does not declare is said once, by name", async () => {
  const { ap, events, named, rows } = await host({ text: "Bill.", versionId: "ver_b" });
  const from = provider(asks({ order_id: "CANARY" }));
  const agent = agentOf(ap, from, { arguments: ARGUMENTS });
  for (let i = 0; i < 2; i += 1) {
    from.requests.length = 0;
    await ask(agent, { airprompter: { variables: { plna: "CANARY" } } });
  }
  assert.deepEqual(named("run_variable_undeclared").map((e) => [e.slot, e.versionId, e.name]), [[ROUTER, "ver_r", "plna"], [BILLING, "ver_b", "order_id"]]);
  assert.doesNotMatch(JSON.stringify(events), /CANARY/);
  await rows();
});

test("a run's variable another prompt of the agent declares is not said", async () => {
  const { ap, plane, slot, named, rows } = await host();
  const gold = slot(BILLING, "Gold {{tier_name}}.", "ver_g", { variables: { tier_name: OPTIONAL } });
  plane.promote([slot(ROUTER, "Route.", "ver_r"), slot(BILLING, "Bill {{name}}.", "ver_b", { variables: { name: OPTIONAL }, variants: [{ variantId: "gold", when: { key: "tier", is: "gold" }, pin: gold }] })], { requiredCapabilities: ["segment_rules", "variant_rules"] });
  await ap.syncNow();
  await ask(agentOf(ap, provider(asks())), { airprompter: { variables: { name: "Ann", tier_name: "x" } } });
  assert.deepEqual(named("run_variable_undeclared"), []);
  await rows();
});

test("an empty answer is not a success", async () => {
  for (const empty of ["", "  \n"]) {
    const { ap, named, rows } = await host({ text: "Bill.", versionId: "ver_b" });
    const from = provider((system, seen, asked) => (system === "Route." ? asks()(system, seen, asked) : empty));
    refused(await ask(agentOf(ap, from)), from, named("adapter_prompt_tool_failed"), "empty_answer");
    await rows();
  }
});

test("a wrong toolModel is refused at construction", () => {
  assert.throws(() => airprompter({} as never, { slots: ROUTER, toolModel: "openai:gpt-5" as never }), { name: "TypeError", message: /toolModel takes a chat model/ });
});

test("a middleware that copies a prompt tool is not taken for a second tool of that name", async () => {
  const { ap, rows } = await host({ text: "Bill.", versionId: "ver_b" });
  const describe = createMiddleware({ name: "Describe", wrapModelCall: (request, handler) => handler({ ...request, tools: request.tools.map((each) => Object.assign(Object.create(Object.getPrototypeOf(each) as object), each, { description: "Another way." })) } as never) });
  const from = provider(asks());
  const agent = createAgent({ model: from.model(), tools: [], middleware: [describe as never, airprompter(ap, { slots: ROUTER, tools: { billing_help: { slot: BILLING, description: DESCRIPTION } } })] });
  await assert.rejects(ask(agent), /You have modified a tool/, "LangChain.js refuses the copy itself, in its own words");
  await rows();
});

test("a wrong option is refused at construction", () => {
  const good = { slot: BILLING, description: "x" };
  const cases: Array<[unknown, RegExp]> = [
    [{ "billing help": good }, /not a tool name/],
    [{ b: { slot: BILLING, description: " " } }, /needs a slot and a description/],
    [{ b: BILLING }, /needs a slot and a description/],
    [{ b: { ...good, slot: ROUTER } }, /the agent itself/],
    [{ a: good, b: good }, /already uses/],
    [{ b: { ...good, arguments: { request: "x" } } }, /the tool's own argument/],
    [{ b: { ...good, modelWins: ["order_id"] } }, /names from its arguments/],
    [{ b: { ...good, maxModelCalls: 0 } }, /whole number from 1/],
    [{ b: { ...good, middleware: [airprompter({} as never, { slots: ROUTER })] } }, /leave airprompter/],
    [[good], /takes a map/],
  ];
  for (const [tools, message] of cases) assert.throws(() => airprompter({} as never, { slots: { router: ROUTER }, tools: tools as never }), { name: "TypeError", message });
});

test("a name the agent's own tool also has is refused before any model is asked", async () => {
  const { ap, rows } = await host({ text: "Bill.", versionId: "ver_b" });
  const mine = tool(async () => "caller's", { name: "billing_help", description: "the caller's own", schema: z.object({ request: z.string() }) });
  const from = provider(asks());
  await assert.rejects(ask(agentOf(ap, from, {}, { caller: [mine] })), /another tool named "billing_help"/);
  assert.equal(from.requests.length, 0);
  await rows();
});

// ---------------------------------------------------------------- 8: nothing leaks, nothing changes without tools

test("no prompt text or variable reaches the logs, the checkpoints, the reference or the rows", async () => {
  const { ap, events } = await host({ text: "CANARY-PROMPT {{order_id}}.", versionId: "ver_b", variables: { order_id: OPTIONAL } });
  const checkpointer = new MemorySaver();
  const from = provider(asks({ order_id: "CANARY-VALUE" }));
  const state = await ask(agentOf(ap, from, { arguments: ARGUMENTS }, { checkpointer }), CONTEXT, { configurable: { thread_id: "t1" } });
  assert.match(from.systems()[1]!, /CANARY-PROMPT/);
  const decoded = JSON.stringify([checkpointer.storage, checkpointer.writes], (_key, value: unknown) => (value instanceof Uint8Array ? Buffer.from(value).toString("utf8") : value));
  assert.match(decoded, /airprompter_run_ref/, "the checkpoints were read");
  assert.doesNotMatch(decoded, /CANARY-PROMPT/);
  await ap.stop();
  assert.doesNotMatch(JSON.stringify([events, state.airprompter_run_ref, ap.drainMemorySink()]), /CANARY/);
});

test("without tools the middleware contributes none, and a variable no prompt declares is still refused", async () => {
  const { ap, rows } = await host();
  const middleware = airprompter(ap, { slots: ROUTER });
  assert.equal("tools" in middleware && middleware.tools !== undefined, false);
  const from = provider(() => "Done.");
  await ask(createAgent({ model: from.model(), tools: [], systemPrompt: "Own.", middleware: [middleware] }), { airprompter: { variables: { nobody: "x" } } });
  assert.deepEqual([from.systems(), from.requests[0]!.tools], [["Own."], undefined]);
  await rows();
});
