/**
 * LangGraph as a chat model, through a real hand-built `StateGraph` with `ToolNode`, the real `ChatOpenAI` and a fake
 * `fetch` (plain JSON or server-sent events), so these tests read what a provider would receive and the rows that
 * would upload.
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { END, MessagesAnnotation, START, StateGraph } from "@langchain/langgraph";
import { ToolNode } from "@langchain/langgraph/prebuilt";
import { ChatOpenAI } from "@langchain/openai";
import { z } from "zod";

import { AirPrompterAgent } from "../packages/sdk/src/agent.js";
import { publicJwkOf } from "../packages/sdk/src/core/protocol/trust.js";
import { FakeControlPlane } from "../packages/sdk/src/core/testing/index.js";
import { airprompterChatModel } from "../packages/sdk/src/frameworks/langgraph.js";

const scope = { organizationId: "org_1", agentId: "agt_lg", target: "prod" as const };
const TAG = "support.reply";
const APPROVED = "Approved text.";

type Turn = { content?: string; toolCalls?: string[]; usage?: { input: number; output: number }; fail?: number };
type Seen = { model: string; system: string[]; stream: boolean; temperature?: number; top_p?: number; max_tokens?: number; max_completion_tokens?: number; stop?: unknown; tools?: unknown[]; response_format?: unknown };
type Row = { type?: string; tag: string; step?: string; versionId: string; count: number; agentRun: number; modelCalls: number; status: string; errorClass: string | null; toolsReported: boolean; tools: { calls: number; errors: number }; tokens: { input: number; output: number }; settingsLeftOffRuns?: number };

const textOf = (content: unknown) => (Array.isArray(content) ? content.map((block: { text?: string }) => block.text ?? "").join("") : String(content ?? ""));

function provider(turns: Turn[]) {
  const seen: Seen[] = [];
  let next = 0;
  const fetch = async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Omit<Seen, "system"> & { messages: Array<{ role: string; content: unknown }>; stream_options?: { include_usage?: boolean } };
    seen.push({ ...body, system: body.messages.filter((m) => m.role === "system" || m.role === "developer").map((m) => textOf(m.content)), stream: body.stream === true });
    const turn = turns[Math.min(next, turns.length - 1)]!;
    next += 1;
    if (turn.fail) return new Response(JSON.stringify({ error: { message: "failed", type: "server_error" } }), { status: turn.fail, headers: { "content-type": "application/json" } });
    const toolCalls = (turn.toolCalls ?? []).map((name, index) => ({ id: `call_${next}_${index}`, type: "function", function: { name, arguments: "{}" } }));
    const usage = { prompt_tokens: turn.usage?.input ?? 10, completion_tokens: turn.usage?.output ?? 2, total_tokens: 12 };
    const finish = toolCalls.length ? "tool_calls" : "stop";
    if (body.stream) {
      const chunk = (delta: Record<string, unknown>, finish_reason: string | null = null) => ({ id: `c${next}`, object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason }] });
      const events = [chunk({ role: "assistant", content: "" }), ...(turn.content?.match(/.{1,4}/gs) ?? []).map((piece) => chunk({ content: piece })), ...toolCalls.map((call, index) => chunk({ tool_calls: [{ index, ...call }] })), chunk({}, finish)];
      if (body.stream_options?.include_usage) events.push({ id: `c${next}`, object: "chat.completion.chunk", created: 1, model: body.model, choices: [], usage } as never);
      return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response(JSON.stringify({ id: `c${next}`, object: "chat.completion", created: 1, model: body.model, choices: [{ index: 0, finish_reason: finish, message: { role: "assistant", content: turn.content ?? "", ...(toolCalls.length ? { tool_calls: toolCalls } : {}) } }], usage }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { seen, fetch: fetch as unknown as typeof globalThis.fetch };
}

const chat = (fetch: typeof globalThis.fetch, id = "gpt-5", extra: Record<string, unknown> = {}) => new ChatOpenAI({ model: id, apiKey: "test-only", maxRetries: 0, streamUsage: true, configuration: { fetch }, ...extra });

async function host(slot: { model?: string; inference?: Record<string, unknown>; variables?: Array<Record<string, unknown>>; text?: string; sources?: Record<string, unknown> } = {}) {
  const plane = new FakeControlPlane(scope);
  const events: Array<Record<string, unknown>> = [];
  const clock = { ms: 1_789_300_800_000 };
  plane.promote([plane.slot({ tag: TAG, text: slot.text ?? APPROVED, versionId: "ver_a", model: slot.model ?? "gpt-5", variables: (slot.variables ?? []) as never, ...(slot.inference ? { inference: slot.inference } : {}) })]);
  const ap = await AirPrompterAgent.start({
    ...scope, apiKey: plane.apiKey, baseUrl: "https://api.test", stateDir: mkdtempSync(join(tmpdir(), "ap-lg-")), root: { pinned: publicJwkOf(plane.rootKey) },
    sync: { mode: "resident", pollSeconds: 3600, rootUrl: "https://edge.test/roots/prod/root.json" }, fetch: plane.fetch(), telemetry: { sink: "memory" }, now: () => clock.ms, logger: (event) => events.push(event), ...(slot.sources ? { variables: slot.sources as never } : {}),
  });
  const rows = async () => {
    await ap.stop();
    return ap.drainMemorySink() as Row[];
  };
  return { ap, events, clock, rows };
}

const lookup = tool(async () => "found it", { name: "lookup", description: "look it up", schema: z.object({}) });
const failing = tool(async () => {
  throw new Error("down");
}, { name: "lookup", description: "look it up", schema: z.object({}) });

/** research (with tools, in a loop) then draft: the shape of a hand-built agent. */
function twoNodeGraph(model: { bindTools(tools: unknown[]): { invoke(messages: BaseMessage[]): Promise<BaseMessage> }; invoke(messages: BaseMessage[]): Promise<BaseMessage> }, tools = [lookup]) {
  const researcher = model.bindTools(tools);
  return new StateGraph(MessagesAnnotation)
    .addNode("research", async (state) => ({ messages: [await researcher.invoke(state.messages)] }))
    .addNode("tools", new ToolNode(tools))
    .addNode("draft", async (state) => ({ messages: [await model.invoke(state.messages)] }))
    .addEdge(START, "research")
    .addConditionalEdges("research", (state) => ((state.messages.at(-1) as AIMessage).tool_calls?.length ? "tools" : "draft"))
    .addEdge("tools", "research")
    .addEdge("draft", END)
    .compile();
}

const FIVE: Turn[] = [{ toolCalls: ["lookup"] }, { toolCalls: ["lookup"] }, { toolCalls: ["lookup"] }, { content: "Research done." }, { content: "Here is the draft reply." }];
const windows = (rows: Row[]) => rows.filter((row) => row.type !== "step" && row.count > 0);
const steps = (rows: Row[]) => rows.filter((row) => row.type === "step");

for (const mode of ["invoke", "messages stream"] as const) {
  test(`a two-node graph inside ap.run, five model calls: one run, both steps, approved text on all five (${mode})`, async () => {
    const { ap, rows } = await host();
    const wire = provider(FIVE);
    const graph = twoNodeGraph(airprompterChatModel(ap, chat(wire.fetch), { slots: TAG }) as never);
    const input = { messages: [new HumanMessage("hi")] };
    await ap.run({ subject: "user-1" }, async () => {
      if (mode === "invoke") return graph.invoke(input);
      for await (const _ of await graph.stream(input, { streamMode: "messages" })) void _;
    });
    assert.equal(wire.seen.length, 5);
    for (const call of wire.seen) assert.deepEqual(call.system, [APPROVED]);
    assert.equal(wire.seen.every((call) => call.stream === (mode !== "invoke")), true);
    const written = await rows();
    const [row, ...rest] = windows(written);
    assert.equal(rest.length, 0);
    assert.equal(row!.count, 1);
    assert.equal(row!.agentRun, 1);
    assert.equal(row!.modelCalls, 5);
    assert.deepEqual(row!.tools, { calls: 3, errors: 0 });
    assert.equal(row!.toolsReported, true);
    assert.deepEqual(steps(written).map((step) => [step.step, step.modelCalls]).sort(), [["draft", 1], ["research", 4]]);
  });
}

test("streaming yields the same tokens as the bare model", async () => {
  const { ap } = await host({ text: APPROVED });
  const turns: Turn[] = [{ content: "Seven tokens of reply text here!" }];
  const tokens = async (model: unknown) => {
    const graph = new StateGraph(MessagesAnnotation).addNode("draft", async (state) => ({ messages: [await (model as ChatOpenAI).invoke(state.messages)] })).addEdge(START, "draft").addEdge("draft", END).compile();
    const out: string[] = [];
    await ap.run({ subject: "user-1" }, async () => {
      for await (const [chunk] of await graph.stream({ messages: [new HumanMessage("hi")] }, { streamMode: "messages" })) if (textOf(chunk.content)) out.push(textOf(chunk.content));
    });
    return out;
  };
  const bare = await tokens(chat(provider(turns).fetch));
  const wrapped = await tokens(airprompterChatModel(ap, chat(provider(turns).fetch), { slots: TAG }));
  assert.ok(bare.length >= 7);
  assert.deepEqual(wrapped, bare);
  await ap.stop();
});

test("no ap.run: each model call is a one-call run, logged once", async () => {
  const { ap, events, rows } = await host();
  const graph = twoNodeGraph(airprompterChatModel(ap, chat(provider([{ content: "a" }, { content: "b" }]).fetch), { slots: { research: TAG, draft: TAG } }) as never);
  await graph.invoke({ messages: [new HumanMessage("hi")] });
  const [row] = windows(await rows());
  assert.equal(row!.count, 2);
  assert.equal(row!.modelCalls, 2);
  assert.equal(events.filter((event) => event.event === "run_scope_missing").length, 1);
});

test("a run the model opens takes the graph's thread_id as its run-split id only (the subject stays the run id, so a request test splits per run as before); a run the caller opened is joined as it is", async () => {
  const { ap, events, rows } = await host();
  const opened: Array<{ conversationId?: string; runSplitId?: string }> = [];
  const subjects: Array<[string, string]> = [];
  const openRun = ap.openRun.bind(ap);
  ap.openRun = ((input = {}) => {
    opened.push(input);
    const run = openRun(input) as ReturnType<typeof openRun> & { subject: string; runId: string };
    subjects.push([run.subject, run.runId]);
    return run;
  }) as typeof ap.openRun;
  const model = airprompterChatModel(ap, chat(provider([{ content: '{"answer":"a"}' }]).fetch), { slots: TAG });
  const graph = twoNodeGraph(model as never);
  const ask = { messages: [new HumanMessage("hi")] };
  const thread = { configurable: { thread_id: "thread-7" } };
  await graph.invoke(ask, thread);
  for await (const _ of await graph.stream(ask, { ...thread, streamMode: "messages" })) void _;
  await model.withStructuredOutput(z.object({ answer: z.string() }), { method: "jsonSchema" }).invoke([new HumanMessage("hi")], thread);
  assert.deepEqual(opened, Array.from({ length: 5 }, () => ({ runSplitId: "thread-7" })));
  // A request test with no subject: five runs of one thread are five subjects, each its own run id, never the thread.
  assert.equal(subjects.every(([subject, runId]) => subject === runId), true);
  assert.equal(new Set(subjects.map(([subject]) => subject)).size, 5);
  // No thread, an empty one, or one that is no id: the run opens unnamed.
  await graph.invoke(ask);
  for (const thread_id of ["", true, 1.5, {}]) await graph.invoke(ask, { configurable: { thread_id } });
  assert.deepEqual(opened.slice(5), Array.from({ length: 10 }, () => ({})));
  // An integer thread id is its text, 0 included.
  for (const [thread_id, runSplitId] of [[7, "7"], [0, "0"], [7n, "7"]] as const) {
    await graph.invoke(ask, { configurable: { thread_id } });
    assert.deepEqual(opened.slice(-2), [{ runSplitId }, { runSplitId }]);
  }
  // The caller's own run, with the conversation it named, is joined: the thread id names nothing.
  await ap.run({ conversationId: "mine" }, () => graph.invoke(ask, thread));
  assert.equal(opened.filter((input) => input.runSplitId === "thread-7").length, 5);
  assert.equal(JSON.stringify([events, await rows()]).includes("thread-7"), false, "the id is never logged or written to a row");
});

test("tools: a failed tool counts as an error, and a retried call does not count the same tool twice", async () => {
  const { ap, rows } = await host();
  const model = airprompterChatModel(ap, chat(provider([{ content: "one" }, { content: "two" }]).fetch), { slots: TAG });
  const messages = [new HumanMessage("hi"), new AIMessage({ content: "", tool_calls: [{ id: "t1", name: "lookup", args: {} }, { id: "t2", name: "lookup", args: {} }] }), new ToolMessage({ content: "ok", tool_call_id: "t1" }), new ToolMessage({ content: "down", tool_call_id: "t2", status: "error" })];
  await ap.run({ subject: "user-1" }, async () => {
    await model.invoke(messages);
    await model.invoke(messages); // a retry sees the same tool results
  });
  const [row] = windows(await rows());
  assert.deepEqual(row!.tools, { calls: 2, errors: 1 });
  assert.equal(row!.modelCalls, 2);
});

test("a ToolNode error reaches the count through the graph", async () => {
  const { ap, rows } = await host();
  const graph = twoNodeGraph(airprompterChatModel(ap, chat(provider([{ toolCalls: ["lookup"] }, { content: "ok" }, { content: "draft" }]).fetch), { slots: TAG }) as never, [failing]);
  await ap.run({ subject: "user-1" }, () => graph.invoke({ messages: [new HumanMessage("hi")] }));
  const [row] = windows(await rows());
  assert.deepEqual(row!.tools, { calls: 1, errors: 1 });
});

test("a thrown model error is recorded and rethrown", async () => {
  const { ap, rows } = await host();
  const model = airprompterChatModel(ap, chat(provider([{ fail: 500 }]).fetch), { slots: TAG });
  await assert.rejects(ap.run({ subject: "user-1" }, () => model.invoke([new HumanMessage("hi")])));
  const [row] = windows(await rows());
  assert.equal(row!.modelCalls, 1);
  assert.equal(row!.errorClass, "provider_error");
});

test("sealed settings reach the wire on ChatOpenAI, over the caller's constructor values", async () => {
  const { ap } = await host({ inference: { temperatureMilli: 200, topPBps: 9000, maxOutputTokens: 300, stopSequences: ["END"] } });
  const wire = provider([{ content: "ok" }]);
  await ap.run({ subject: "user-1" }, () => airprompterChatModel(ap, chat(wire.fetch, "gpt-5", { temperature: 0.9 }), { slots: TAG }).invoke([new HumanMessage("hi")]));
  const [call] = wire.seen;
  assert.equal(call!.temperature, 0.2);
  assert.equal(call!.top_p, 0.9);
  assert.equal(call!.max_tokens ?? call!.max_completion_tokens, 300);
  assert.deepEqual(call!.stop, ["END"]);
  await ap.stop();
});

test("bindTools and withStructuredOutput run on the release's model when it differs from the caller's", async () => {
  const { ap, rows } = await host({ model: "gpt-5-mini" });
  const wire = provider([{ toolCalls: ["lookup"] }, { content: JSON.stringify({ answer: "yes" }) }]);
  const model = airprompterChatModel(ap, chat(wire.fetch, "gpt-5"), { slots: TAG });
  const structured = model.withStructuredOutput(z.object({ answer: z.string() }), { method: "jsonSchema" });
  const parsed = await ap.run({ subject: "user-1" }, async () => {
    await model.bindTools([lookup]).invoke([new HumanMessage("hi")]);
    return structured.invoke([new HumanMessage("hi")]);
  });
  assert.deepEqual(parsed, { answer: "yes" });
  assert.deepEqual(wire.seen.map((call) => call.model), ["gpt-5-mini", "gpt-5-mini"]);
  assert.equal((wire.seen[0]!.tools ?? []).length, 1);
  assert.ok(wire.seen[1]!.response_format, "the provider's own JSON schema mode");
  for (const call of wire.seen) assert.deepEqual(call.system, [APPROVED]);
  const [row] = windows(await rows());
  assert.equal(row!.modelCalls, 2);
  assert.equal(row!.tokens.input, 20);
});

test("AIR-2576: a run whose structured-output call left a stop sequence off counts in settingsLeftOffRuns; a plain call's run does not", async () => {
  const { ap, rows, events } = await host({ inference: { temperatureMilli: 200, stopSequences: ["END"] } });
  const wire = provider([{ content: "plain" }, { content: JSON.stringify({ answer: "yes" }) }]);
  const model = airprompterChatModel(ap, chat(wire.fetch, "gpt-5"), { slots: TAG });
  await ap.run({ subject: "user-1" }, () => model.invoke([new HumanMessage("hi")]));
  await ap.run({ subject: "user-2" }, () => model.withStructuredOutput(z.object({ answer: z.string() }), { method: "jsonSchema" }).invoke([new HumanMessage("hi")]));
  assert.deepEqual(wire.seen.map((call) => call.stop), [["END"], undefined], "the structured call went out without it");
  assert.equal(events.filter((e) => e.event === "adapter_inference_unsupported").length, 1);
  assert.deepEqual(windows(await rows()).map((row) => [row.count, row.settingsLeftOffRuns]), [[2, 1]]);
});

test("includeRaw is honoured, and the system text replaces the caller's own system message", async () => {
  const { ap } = await host();
  const wire = provider([{ content: JSON.stringify({ answer: "yes" }) }]);
  const model = airprompterChatModel(ap, chat(wire.fetch), { slots: TAG });
  const out = (await ap.run({ subject: "user-1" }, () => model.withStructuredOutput(z.object({ answer: z.string() }), { method: "jsonSchema", includeRaw: true }).invoke([new SystemMessage("The caller's own prompt."), new HumanMessage("hi")]))) as { raw: unknown; parsed: unknown };
  assert.deepEqual(out.parsed, { answer: "yes" });
  assert.ok(out.raw);
  assert.deepEqual(wire.seen[0]!.system, [APPROVED]);
  await ap.stop();
});

test("a release on another provider with no modelFor declines once and the caller's request goes out unchanged", async () => {
  const { ap, events, rows } = await host({ model: "claude-sonnet-4-5" });
  const wire = provider([{ content: "a" }, { content: "b" }]);
  const model = airprompterChatModel(ap, chat(wire.fetch, "gpt-5", { baseURL: undefined }), { slots: TAG });
  await ap.run({ subject: "user-1" }, async () => {
    await model.invoke([new HumanMessage("hi")]);
    await model.invoke([new HumanMessage("hi")]);
  }).catch(() => undefined);
  // No ANTHROPIC_API_KEY: the build fails, the slot declines, and the caller's own model and prompt run.
  assert.ok(wire.seen.length >= 1);
  for (const call of wire.seen) assert.deepEqual(call.system, []);
  assert.equal(events.filter((event) => event.event === "model_unresolved").length, 1);
  await rows();
});

test("modelFor maps the release's id onto the developer's own model", async () => {
  const { ap } = await host({ model: "gpt-5-mini" });
  const wire = provider([{ content: "ok" }]);
  const model = airprompterChatModel(ap, chat(provider([]).fetch), { slots: TAG, modelFor: (id) => chat(wire.fetch, `${id}-routed`) });
  await ap.run({ subject: "user-1" }, () => model.invoke([new HumanMessage("hi")]));
  assert.deepEqual(wire.seen.map((call) => call.model), ["gpt-5-mini-routed"]);
  await ap.stop();
});

test("a modelFor that answers nothing declines: the caller's own request goes out", async () => {
  const { ap, events, rows } = await host({ model: "gpt-5-mini" });
  const wire = provider([{ content: "ok" }]);
  const model = airprompterChatModel(ap, chat(wire.fetch), { slots: TAG, modelFor: () => undefined as never });
  await ap.run({ subject: "user-1" }, () => model.invoke([new HumanMessage("hi")]));
  assert.deepEqual(wire.seen.map((call) => [call.model, call.system]), [["gpt-5", []]]);
  assert.equal(events.filter((event) => event.event === "model_unresolved").length, 1);
  const [row] = windows(await rows());
  assert.equal(row!.errorClass, "model_unresolved");
});

test("an unmapped node passes through unmeasured, with the caller's prompt", async () => {
  const { ap, rows } = await host();
  const wire = provider([{ content: "a" }, { content: "b" }]);
  const graph = twoNodeGraph(airprompterChatModel(ap, chat(wire.fetch), { slots: { draft: TAG } }) as never);
  await ap.run({ subject: "user-1" }, () => graph.invoke({ messages: [new HumanMessage("hi")] }));
  assert.deepEqual(wire.seen.map((call) => call.system), [[], [APPROVED]]);
  const [row] = windows(await rows());
  assert.equal(row!.modelCalls, 1);
});

test("a callable variable source fills the approved text", async () => {
  const sources = { name: { trust: "operator", resolve: async ({ subject }: { subject?: string }) => (subject === "user-1" ? "Ada" : undefined) } };
  const { ap } = await host({ text: "Hello {{name}}.", variables: [{ name: "name", required: true, trust: "operator" }], sources });
  const wire = provider([{ content: "ok" }]);
  const model = airprompterChatModel(ap, chat(wire.fetch), { slots: TAG });
  await ap.run({ subject: "user-1" }, () => model.invoke([new HumanMessage("hi")]));
  assert.deepEqual(wire.seen[0]!.system, ["Hello Ada."]);
  await ap.stop();
});

test("AirPrompter writes no prompt text into graph state", async () => {
  const { ap } = await host({ text: "CANARY-approved-text" });
  const graph = twoNodeGraph(airprompterChatModel(ap, chat(provider([{ toolCalls: ["lookup"] }, { content: "a" }, { content: "b" }]).fetch), { slots: TAG }) as never);
  const out = await ap.run({ subject: "user-1" }, () => graph.invoke({ messages: [new HumanMessage("hi")] }));
  assert.equal(JSON.stringify(out).includes("CANARY"), false);
  await ap.stop();
});
