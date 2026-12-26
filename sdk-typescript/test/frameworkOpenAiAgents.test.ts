/**
 * `frameworks/openai-agents` on the real `@openai/agents` Runner with a scripted `Model` behind a `ModelProvider`, so
 * these tests read what each model call received and the rows that would upload. The handoff, approval and stream
 * paths are the Runner's own.
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { Agent, RunState, Runner, Usage, handoff, tool, type MCPServer, type Model, type ModelProvider, type ModelRequest, type ModelResponse, type StreamEvent } from "@openai/agents";
import { z } from "zod";

import { AirPrompterAgent, type StartOptions } from "../packages/sdk/src/agent.js";
import { publicJwkOf } from "../packages/sdk/src/core/protocol/trust.js";
import { FakeControlPlane } from "../packages/sdk/src/core/testing/index.js";
import type { ManifestSlot } from "../packages/sdk/src/core/protocol/types.js";
import { governAgent, heldStream } from "../packages/sdk/src/frameworks/openai-agents.js";

const scope = { organizationId: "org_1", agentId: "agt_oa", target: "prod" as const };
const T0 = 1_789_300_800_000;
type Row = { type: string; tag: string; count: number; modelCalls: number; agentRun: number; status: string; errorClass: string | null; step?: string; tools: { calls: number; errors: number }; toolsReported: boolean; tokens: { input: number; output: number; cachedInput?: number } };

/** A turn: tool calls by name (a `transfer_to_<agent>` name is a handoff), else text. */
type Turn = { tools?: string[]; text?: string; fail?: boolean; usage?: { input: number; output: number; cached?: number } };

/** One scripted model shared by every agent and model id; it keeps each request it was handed and which id served it. */
function scripted(turns: Turn[]) {
  const seen: Array<{ id: string; request: ModelRequest }> = [];
  let next = 0;
  const respond = (id: string, request: ModelRequest): ModelResponse => {
    seen.push({ id, request });
    const turn = turns[Math.min(next, turns.length - 1)]!;
    next += 1;
    if (turn.fail) throw Object.assign(new Error("rate limited"), { status: 429 });
    const usage = new Usage({ requests: 1, inputTokens: turn.usage?.input ?? 10, outputTokens: turn.usage?.output ?? 2, totalTokens: 0, inputTokensDetails: [{ cached_tokens: turn.usage?.cached ?? 0 }] });
    const output = turn.tools?.length
      ? turn.tools.map((name, i) => ({ type: "function_call" as const, callId: `call_${next}_${i}`, name, arguments: name.endsWith("_sub") ? '{"input":"go"}' : "{}", status: "completed" as const }))
      : [{ type: "message" as const, role: "assistant" as const, status: "completed" as const, content: [{ type: "output_text" as const, text: turn.text ?? "done" }] }];
    // The OpenAI model hands back the whole response as provider data, instructions included.
    return { usage, output, responseId: `resp_${next}`, providerData: { id: `resp_${next}`, instructions: request.systemInstructions, model: id } };
  };
  const model = (id: string): Model => ({
    async getResponse(request) {
      return respond(id, request);
    },
    async *getStreamedResponse(request): AsyncIterable<StreamEvent> {
      const response = respond(id, request);
      yield { type: "response_started", providerData: { response: { instructions: request.systemInstructions } } };
      yield { type: "model", event: { type: "response.created", response: { instructions: request.systemInstructions } } };
      yield { type: "response_done", response: { id: response.responseId!, usage: { inputTokens: response.usage.inputTokens, outputTokens: response.usage.outputTokens, totalTokens: 0, inputTokensDetails: response.usage.inputTokensDetails }, output: response.output, providerData: response.providerData } } as StreamEvent;
    },
  });
  const provider: ModelProvider = { getModel: (id) => model(id ?? "default-model") };
  return { seen, provider, model };
}

async function fixture(slots: (plane: FakeControlPlane) => ManifestSlot[] | null, extra: Partial<StartOptions> = {}) {
  const plane = new FakeControlPlane(scope);
  const clock = { ms: T0 };
  plane.now = () => clock.ms;
  const promoted = slots(plane);
  if (promoted) plane.promote(promoted);
  const events: Array<Record<string, unknown>> = [];
  const ap = await AirPrompterAgent.start({
    ...scope, apiKey: plane.apiKey, baseUrl: "https://api.test", stateDir: mkdtempSync(join(tmpdir(), "ap-oa-")),
    root: { pinned: publicJwkOf(plane.rootKey) }, sync: { mode: "resident", pollSeconds: 3600, rootUrl: "https://edge.test/roots/prod/root.json" },
    fetch: plane.fetch(), telemetry: { sink: "memory" }, now: () => clock.ms, logger: (event) => void events.push(event), ...extra,
  });
  const all = async () => {
    (ap as unknown as { spool: { closeWindows(nowMs: number): void } }).spool.closeWindows(clock.ms + 120_000);
    return ap.drainMemorySink() as Row[];
  };
  const rows = async () => (await all()).filter((row) => row.type === "window");
  const steps = async () => (await all()).filter((row) => row.type === "step");
  return { plane, clock, events, ap, rows, steps, all };
}

const three = (plane: FakeControlPlane) => [
  plane.slot({ tag: "slot-a", text: "Approved A.", model: "gpt-a", variables: [] }),
  plane.slot({ tag: "slot-b", text: "Approved B.", model: "gpt-b", variables: [] }),
  plane.slot({ tag: "slot-c", text: "Approved C.", model: "gpt-c", variables: [] }),
];

/** `a` hands off to `b` as a plain agent, `b` to `c` through a handoff object, `c` back to `a`; `a` has one tool. */
function cycle() {
  const lookup = tool({ name: "lookup", description: "look it up", parameters: z.object({}), execute: async () => "found it" });
  const a = new Agent({ name: "a", instructions: "ORIG a", model: "gpt-a", tools: [lookup] });
  const b = new Agent({ name: "b", instructions: "ORIG b", model: "gpt-b" });
  const c = new Agent({ name: "c", instructions: "ORIG c", model: "gpt-c" });
  a.handoffs = [b];
  b.handoffs = [handoff(c)];
  c.handoffs = [a];
  return { a, b, c, lookup };
}
const WALK: Turn[] = [{ tools: ["lookup"] }, { tools: ["transfer_to_b"] }, { tools: ["transfer_to_c"] }, { tools: ["transfer_to_a"] }, { text: "All done." }];
const runIdOf = (runRef: string): string => (JSON.parse(Buffer.from(runRef.slice(0, runRef.lastIndexOf(".")), "base64url").toString("utf8")) as unknown[])[2] as string;

test("the three-agent handoff with a cycle: approved text on every call, only clones run, one run, originals unchanged", { timeout: 10_000 }, async () => {
  const { ap, rows, events } = await fixture(three);
  const { a, b, c } = cycle();
  const before = { a: [a.model, [...a.handoffs]], b: [b.model, [...b.handoffs]], c: [c.model, [...c.handoffs]] };
  const { seen, provider } = scripted(WALK);
  const governed = governAgent(ap, a, { slots: { a: "slot-a", b: "slot-b", c: "slot-c" }, modelProvider: provider });
  const started: Agent<any, any>[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
  const runner = new Runner({ modelProvider: provider });
  runner.on("agent_start", (_context, agent) => void started.push(agent));
  const refs: string[] = [];
  const result = await ap.run({ subject: "user-1" }, async (run) => {
    const out = await runner.run(governed, "hi");
    refs.push(run.runRef);
    return out;
  });
  assert.equal(seen.length, 5, "five model calls");
  assert.deepEqual(seen.map((call) => call.request.systemInstructions), ["Approved A.", "Approved A.", "Approved B.", "Approved C.", "Approved A."]);
  assert.deepEqual(seen.map((call) => call.id), ["gpt-a", "gpt-a", "gpt-b", "gpt-c", "gpt-a"], "the release's model, built by the provider");
  for (const agent of started) assert.ok(![a, b, c].includes(agent), `an original agent ran: ${agent.name}`);
  assert.deepEqual(started.map((agent) => agent.name), ["a", "b", "c", "a"]);
  assert.ok(![a, b, c].includes(result.lastAgent as never) && result.lastAgent?.name === "a", "the last agent is a clone");
  assert.deepEqual({ a: [a.model, a.handoffs], b: [b.model, b.handoffs], c: [c.model, c.handoffs] }, before, "the originals are unchanged");
  const out = await rows();
  assert.deepEqual(out.map((row) => [row.tag, row.count, row.agentRun, row.modelCalls, row.tools.calls]).sort(), [["slot-a", 1, 1, 3, 1], ["slot-b", 1, 0, 1, 0], ["slot-c", 1, 0, 1, 0]].sort());
  assert.equal(new Set(refs.map(runIdOf)).size, 1);
  assert.equal(events.filter((event) => event.event === "slot_unreached").length, 0);
});

test("one slot for every agent: one run row, five model calls, steps a, b, c; the same with tracing off and streaming", { timeout: 10_000 }, async () => {
  for (const mode of ["run", "tracing-off", "stream"] as const) {
    const { ap, all } = await fixture((plane) => [plane.slot({ tag: "support", text: "Approved.", model: "gpt-a", variables: [] })]);
    const { a } = cycle();
    const { seen, provider } = scripted(WALK);
    const governed = governAgent(ap, a, { slots: "support", modelProvider: provider });
    const runner = new Runner({ modelProvider: provider, tracingDisabled: mode === "tracing-off" });
    const refs = await ap.run({ subject: "user-1" }, async (run) => {
      if (mode === "stream") {
        const stream = await runner.run(governed, "hi", { stream: true });
        for await (const event of stream) void event;
        await stream.completed;
      } else await runner.run(governed, "hi");
      return run.runRef;
    });
    assert.equal(seen.length, 5, mode);
    assert.ok(seen.every((call) => call.request.systemInstructions === "Approved." && call.id === "gpt-a"), mode);
    const everything = await all();
    void refs;
    assert.deepEqual(everything.filter((row) => row.type === "step").map((row) => row.step).sort(), ["a", "b", "c"], mode);
    assert.deepEqual(everything.filter((row) => row.type === "window").map((row) => [row.count, row.modelCalls, row.tools.calls, row.toolsReported, row.tokens.input]), [[1, 5, 1, true, 50]], mode);
  }
});

test("passthrough: no release, the request each model gets is the same as without AirPrompter, field for field", { timeout: 10_000 }, async () => {
  const { ap, rows } = await fixture(() => null);
  const make = () => {
    const a = new Agent({ name: "a", instructions: "ORIG a", model: "gpt-5", tools: [tool({ name: "lookup", description: "d", parameters: z.object({}), execute: async () => "x" })] });
    return a;
  };
  const bare = scripted([{ tools: ["lookup"] }, { text: "ok" }]);
  await new Runner({ modelProvider: bare.provider }).run(make(), "hi", { previousResponseId: "resp_0" });
  const wrapped = scripted([{ tools: ["lookup"] }, { text: "ok" }]);
  await ap.run({}, () => new Runner({ modelProvider: wrapped.provider }).run(governAgent(ap, make(), { slots: "support", modelProvider: wrapped.provider }), "hi", { previousResponseId: "resp_0" }));
  const strip = ({ request }: { request: ModelRequest }) => JSON.parse(JSON.stringify({ ...request, signal: undefined, _internal: { ...(request as { _internal?: Record<string, unknown> })._internal, tracingParent: undefined } }));
  assert.deepEqual(wrapped.seen.map(strip), bare.seen.map(strip));
  assert.equal(wrapped.seen[0]!.request.modelSettings.reasoning?.effort, "low", "the implicit gpt-5 settings survive the Model object");
  assert.deepEqual(wrapped.seen.map((call) => call.id), ["gpt-5", "gpt-5"]);
  assert.deepEqual(await rows(), []);
});

test("hosted tools, previous_response_id and conversation_id reach the model through the wrapper; sealed settings land", async () => {
  const { ap, events } = await fixture((plane) => [{ ...plane.slot({ tag: "support", text: "Approved.", model: "gpt-5", variables: [] }), inference: { temperatureMilli: 300, topPBps: 9000, maxOutputTokens: 500, reasoningEffort: "high", stopSequences: ["END"] } }]);
  const { seen, provider } = scripted([{ text: "ok" }]);
  const hosted = { type: "hosted_tool" as const, name: "web_search", providerData: { type: "web_search" } };
  const agent = new Agent({ name: "a", instructions: "ORIG", model: "gpt-5", tools: [hosted], modelSettings: { temperature: 1 } });
  await ap.run({}, () => new Runner({ modelProvider: provider }).run(governAgent(ap, agent, { slots: "support", modelProvider: provider }), "hi", { conversationId: "conv_1" }));
  const request = seen[0]!.request;
  assert.equal(request.conversationId, "conv_1");
  assert.deepEqual(request.tools.map((t) => t.type), ["hosted_tool"]);
  assert.deepEqual([request.modelSettings.temperature, request.modelSettings.topP, request.modelSettings.maxTokens, request.modelSettings.reasoning?.effort], [0.3, 0.9, 500, "high"]);
  assert.equal(request.prompt, undefined);
  assert.equal(events.filter((e) => e.event === "adapter_inference_unsupported").length, 1, "stopSequences has no Responses parameter: said once");
  assert.deepEqual(events.find((e) => e.event === "adapter_inference_overridden")?.parameters, ["temperature"]);
  const { seen: seen2, provider: provider2 } = scripted([{ text: "ok" }]);
  await ap.run({}, () => new Runner({ modelProvider: provider2 }).run(governAgent(ap, agent, { slots: "support", modelProvider: provider2 }), "hi", { previousResponseId: "resp_9" }));
  assert.equal(seen2[0]!.request.previousResponseId, "resp_9");
});

test("canary: a serialized RunState and the streamed events hold no approved text", async () => {
  const { ap } = await fixture((plane) => [plane.slot({ tag: "support", text: "SECRET-APPROVED-CANARY", model: "gpt-a", variables: [] })]);
  const { provider } = scripted([{ tools: ["lookup"] }, { text: "ok" }]);
  const a = new Agent({ name: "a", instructions: "ORIG", model: "gpt-a", tools: [tool({ name: "lookup", description: "d", parameters: z.object({}), execute: async () => "x" })] });
  const governed = governAgent(ap, a, { slots: "support", modelProvider: provider });
  const result = await ap.run({}, () => new Runner({ modelProvider: provider }).run(governed, "hi"));
  assert.ok(!JSON.stringify(result.state.toJSON()).includes("SECRET-APPROVED-CANARY"));
  assert.ok(!result.state.toString().includes("SECRET-APPROVED-CANARY"));
  const streamed = scripted([{ text: "ok" }]);
  const events: unknown[] = [];
  await ap.run({}, async () => {
    const stream = await new Runner({ modelProvider: streamed.provider }).run(governAgent(ap, a, { slots: "support", modelProvider: streamed.provider }), "hi", { stream: true });
    for await (const event of stream) events.push(event);
    assert.ok(!stream.state.toString().includes("SECRET-APPROVED-CANARY"));
  });
  assert.ok(events.length > 0 && !JSON.stringify(events).includes("SECRET-APPROVED-CANARY"));
});

test("a stream returned out of ap.run through heldStream is one run; without it the run ends early", async () => {
  const { ap, rows } = await fixture((plane) => [plane.slot({ tag: "support", text: "Approved.", model: "gpt-a", variables: [] })]);
  const { a } = cycle();
  const { seen, provider } = scripted(WALK);
  const runner = new Runner({ modelProvider: provider });
  const governed = governAgent(ap, a, { slots: "support", modelProvider: provider });
  const stream = await ap.run({ subject: "u" }, (session) => heldStream(session, runner.run(governed, "hi", { stream: true })));
  for await (const event of stream) void event;
  await stream.completed;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(seen.length, 5);
  assert.deepEqual((await rows()).map((row) => [row.count, row.modelCalls]), [[1, 5]], "one run with every call");
  // The same stream returned without heldStream: ap.run ends the run before the first call, and each call is its own.
  const bare = scripted(WALK);
  const escaped = await ap.run({ subject: "u" }, () => new Runner({ modelProvider: bare.provider }).run(governAgent(ap, a, { slots: "support", modelProvider: bare.provider }), "hi", { stream: true }));
  for await (const event of escaped) void event;
  await escaped.completed;
  assert.ok((await rows()).reduce((sum, row) => sum + row.count, 0) > 1, "without heldStream the stream broke into several runs");
});

test("a held stream nobody reads ends at the sweep, and a later release does nothing", async () => {
  const { ap, rows, clock } = await fixture((plane) => [plane.slot({ tag: "support", text: "Approved.", model: "gpt-a", variables: [] })]);
  const { provider } = scripted([{ text: "ok" }]);
  const governed = governAgent(ap, new Agent({ name: "a", instructions: "x", model: "gpt-a" }), { slots: "support", modelProvider: provider });
  let release: ((result?: { errorClass?: "provider_error" }) => void) | undefined;
  await ap.run({}, async (session) => {
    await session.place("support");
    release = session.hold();
    return governed;
  });
  assert.deepEqual(await rows(), [], "held: no row yet");
  clock.ms += 15 * 60_000;
  ap.openRun().end(); // every openRun sweeps first
  assert.deepEqual((await rows()).map((row) => [row.count, row.status]), [[1, "interrupted"]], "the sweep ended it");
  release!({ errorClass: "provider_error" });
  assert.deepEqual(await rows(), [], "a release after the sweep writes nothing");
});

test("tools: the default failure text is an error, a custom error function a call; an ungoverned agent-as-tool is not counted, a governed one is", async () => {
  const { ap, all } = await fixture((plane) => [plane.slot({ tag: "support", text: "Approved.", model: "gpt-a", variables: [] }), plane.slot({ tag: "sub", text: "Approved sub.", model: "gpt-s", variables: [] })]);
  const broken = tool({ name: "broken", description: "d", parameters: z.object({}), execute: async () => { throw new Error("boom"); } });
  const custom = tool({ name: "custom", description: "d", parameters: z.object({}), execute: async () => { throw new Error("boom"); }, errorFunction: () => "sorry" });
  const { seen, provider } = scripted([{ tools: ["broken", "custom"] }, { tools: ["governed_sub"] }, { text: "sub says hi" }, { tools: ["plain_sub"] }, { text: "plain" }, { text: "done" }]);
  const sub = new Agent({ name: "sub", instructions: "ORIG sub", model: "gpt-s" });
  const opts = { slots: { a: "support", sub: "sub" }, modelProvider: provider };
  const top = new Agent({ name: "a", instructions: "ORIG a", model: "gpt-a", tools: [broken, custom, governAgent(ap, sub, opts).asTool({ toolName: "governed_sub", toolDescription: "d" }), sub.asTool({ toolName: "plain_sub", toolDescription: "d" })] });
  const listened: string[] = [];
  top.on("agent_tool_end", (_c, t) => void listened.push(t.name));
  const result = await ap.run({ subject: "u" }, () => new Runner({ modelProvider: provider }).run(governAgent(ap, top, opts), "hi"));
  assert.equal(result.finalOutput, "done");
  assert.deepEqual(seen.map((call) => call.request.systemInstructions), ["Approved.", "Approved.", "Approved sub.", "Approved.", "ORIG sub", "Approved."], "the plain sub-agent ran its own text");
  assert.deepEqual(listened.sort(), ["broken", "custom", "governed_sub", "plain_sub"].sort(), "the developer's listener still fires on the clone's events");
  const everything = await all();
  assert.deepEqual(everything.filter((row) => row.type === "window").map((row) => [row.tag, row.count, row.agentRun, row.modelCalls, row.tools.calls, row.tools.errors]).sort(), [["sub", 1, 0, 1, 0, 0], ["support", 1, 1, 4, 4, 1]].sort(), "one run; the governed sub-agent is in it, the plain one is not");
  assert.ok(everything.some((row) => row.type === "step" && row.step === "sub"));
});

test("a thrown model error is recorded with its class and rethrown; ap.run's row carries it", async () => {
  const { ap, rows } = await fixture((plane) => [plane.slot({ tag: "support", text: "Approved.", model: "gpt-a", variables: [] })]);
  const { provider } = scripted([{ fail: true }]);
  const governed = governAgent(ap, new Agent({ name: "a", instructions: "x", model: "gpt-a" }), { slots: "support", modelProvider: provider });
  await assert.rejects(ap.run({}, () => new Runner({ modelProvider: provider }).run(governed, "hi")), /rate limited/);
  assert.deepEqual((await rows()).map((row) => [row.count, row.modelCalls, row.status, row.errorClass]), [[1, 1, "error", "provider_rate_limited"]]);
});

test("a string model resolves through a custom provider; modelFor maps the release's id; an unbuildable model declines", async () => {
  const { ap, rows, events } = await fixture((plane) => [plane.slot({ tag: "support", text: "Approved.", model: "release-model", variables: [] })]);
  const { seen, provider, model } = scripted([{ text: "ok" }]);
  const agent = new Agent({ name: "a", instructions: "ORIG", model: "caller-model" });
  await ap.run({}, () => new Runner({ modelProvider: provider }).run(governAgent(ap, agent, { slots: "support", modelProvider: provider }), "hi"));
  await ap.run({}, () => new Runner({ modelProvider: provider }).run(governAgent(ap, agent, { slots: "support", modelProvider: provider, modelFor: () => model("mapped") }), "hi"));
  const failing: ModelProvider = { getModel: (id) => { if (id === "release-model") throw new Error("unknown model"); return provider.getModel(id); } };
  await ap.run({}, () => new Runner({ modelProvider: failing }).run(governAgent(ap, agent, { slots: "support", modelProvider: failing }), "hi"));
  assert.deepEqual(seen.map((call) => [call.id, call.request.systemInstructions]), [["release-model", "Approved."], ["mapped", "Approved."], ["caller-model", "ORIG"]]);
  assert.equal(events.filter((e) => e.event === "model_unresolved").length, 1);
  assert.deepEqual((await rows()).map((row) => [row.status, row.errorClass, row.modelCalls]).sort(), [["error", "model_unresolved", 0], ["ok", null, 2]].sort(), "two approved runs share a window row");
});

test("a callable variable source fills the approved text; a slot nobody reaches is said once", async () => {
  const { ap, events } = await fixture((plane) => [plane.slot({ tag: "support", text: "Help {{tier}} customers.", model: "gpt-a", variables: [{ name: "tier", required: true, trust: "operator" }] })], { variables: { tier: { resolve: async () => "gold", trust: "operator" } } });
  const { seen, provider } = scripted([{ text: "ok" }]);
  const governed = governAgent(ap, new Agent({ name: "a", instructions: "ORIG", model: "gpt-a" }), { slots: { a: "support", billing: "billing" }, modelProvider: provider });
  await ap.run({}, () => new Runner({ modelProvider: provider }).run(governed, "hi"));
  assert.equal(seen[0]!.request.systemInstructions, "Help gold customers.");
  assert.deepEqual(events.filter((e) => e.event === "slot_unreached").map((e) => e.name), ["billing"]);
});

test("no ap.run: each call is a one-call run, said once", async () => {
  const { ap, rows, events } = await fixture((plane) => [plane.slot({ tag: "support", text: "Approved.", model: "gpt-a", variables: [] })]);
  const { provider } = scripted([{ tools: ["lookup"] }, { text: "ok" }]);
  const agent = new Agent({ name: "a", instructions: "x", model: "gpt-a", tools: [tool({ name: "lookup", description: "d", parameters: z.object({}), execute: async () => "x" })] });
  await new Runner({ modelProvider: provider }).run(governAgent(ap, agent, { slots: "support", modelProvider: provider }), "hi");
  assert.deepEqual((await rows()).map((row) => [row.count, row.modelCalls]), [[2, 2]]);
  assert.equal(events.filter((e) => e.event === "run_scope_missing").length, 1);
});

test("a run opened here takes the Runner's conversationId as its run-split id only (the subject stays the run id, so a request test splits per run as before); a run the caller opened is joined as it is", async () => {
  const { ap, events, all } = await fixture((plane) => [plane.slot({ tag: "support", text: "Approved.", model: "gpt-a", variables: [] })]);
  const opened: Array<{ conversationId?: string; runSplitId?: string }> = [];
  const subjects: Array<[string, string]> = [];
  const openRun = ap.openRun.bind(ap);
  ap.openRun = ((input = {}) => {
    opened.push(input);
    const run = openRun(input) as ReturnType<typeof openRun> & { subject: string; runId: string };
    subjects.push([run.subject, run.runId]);
    return run;
  }) as typeof ap.openRun;
  const { provider } = scripted([{ text: "ok" }]);
  const governed = governAgent(ap, new Agent({ name: "a", instructions: "x", model: "gpt-a" }), { slots: "support", modelProvider: provider });
  const runner = new Runner({ modelProvider: provider });
  await runner.run(governed, "hi", { conversationId: "conv_7" });
  const stream = await runner.run(governed, "hi", { conversationId: "conv_7", stream: true });
  await stream.completed;
  await runner.run(governed, "hi"); // no stored conversation: the run opens unnamed
  assert.deepEqual(opened, [{ runSplitId: "conv_7" }, { runSplitId: "conv_7" }, {}]);
  // A request test with no subject: two runs of one conversation are two subjects, each its own run id, never the conversation.
  assert.equal(subjects.every(([subject, runId]) => subject === runId), true);
  assert.notEqual(subjects[0]![0], subjects[1]![0]);
  // The caller's own run, with the conversation it named, is joined: the Runner's id names nothing.
  await ap.run({ conversationId: "mine" }, () => runner.run(governed, "hi", { conversationId: "conv_7" }));
  assert.equal(opened.filter((input) => input.runSplitId === "conv_7").length, 2);
  assert.equal(JSON.stringify([events, await all()]).includes("conv_7"), false, "the id is never logged or written to a row");
});

test("approvals: an interrupted run stays open, and the resume from a saved RunState is the same run", async () => {
  const { ap, rows } = await fixture((plane) => [plane.slot({ tag: "support", text: "Approved.", model: "gpt-a", variables: [] })]);
  const { seen, provider } = scripted([{ tools: ["refund"] }, { text: "refunded" }]);
  const refund = tool({ name: "refund", description: "d", parameters: z.object({}), needsApproval: true, execute: async () => "ok" });
  const governed = governAgent(ap, new Agent({ name: "a", instructions: "ORIG", model: "gpt-a", tools: [refund] }), { slots: "support", modelProvider: provider });
  const runner = new Runner({ modelProvider: provider });
  const session = ap.openRun({ subject: "u" });
  const first = await ap.withRun(session, () => runner.run(governed, "refund me"));
  assert.equal(first.interruptions.length, 1);
  const saved = first.state.toString();
  const ref = session.runRef;
  assert.deepEqual(await rows(), [], "still open");
  const state = await RunState.fromString(governed, saved);
  state.approve(state.getInterruptions()[0]!);
  const same = ap.openRun({ subject: "u", resume: ref });
  assert.equal(same, session);
  await ap.withRun(same, () => runner.run(governed, state));
  same.end();
  assert.equal(seen.length, 2);
  assert.ok(seen.every((call) => call.request.systemInstructions === "Approved."));
  assert.deepEqual((await rows()).map((row) => [row.count, row.modelCalls, row.tools.calls]), [[1, 2, 1]]);
});

test("a local MCP tool is a function tool at run time: its call is counted", async () => {
  const { ap, rows } = await fixture((plane) => [plane.slot({ tag: "support", text: "Approved.", model: "gpt-a", variables: [] })]);
  const { seen, provider } = scripted([{ tools: ["mcp_lookup"] }, { text: "ok" }]);
  const server: MCPServer = {
    name: "fake", cacheToolsList: false,
    connect: async () => {}, close: async () => {}, invalidateToolsCache: async () => {},
    listTools: async () => [{ name: "mcp_lookup", description: "d", inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false } }],
    callTool: async () => [{ type: "text", text: "from mcp" }],
  };
  const agent = new Agent({ name: "a", instructions: "ORIG", model: "gpt-a", mcpServers: [server] });
  await ap.run({}, () => new Runner({ modelProvider: provider }).run(governAgent(ap, agent, { slots: "support", modelProvider: provider }), "hi"));
  assert.equal(seen.length, 2);
  assert.deepEqual((await rows()).map((row) => [row.count, row.modelCalls, row.tools.calls, row.tools.errors]), [[1, 2, 1, 0]]);
});

test("governAgent ends on a cycle by construction, and every reachable agent is cloned, mapped or not", { timeout: 5_000 }, async () => {
  const { ap } = await fixture(() => null);
  const { a, b, c } = cycle();
  const governed = governAgent(ap, a, { slots: { a: "slot-a" } });
  const b2 = governed.handoffs[0] as Agent<any, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const c2 = (b2.handoffs[0] as { agent: Agent<any, any> }).agent; // eslint-disable-line @typescript-eslint/no-explicit-any
  assert.ok(b2 !== b && c2 !== c && b2.name === "b" && c2.name === "c", "unmapped agents are clones too");
  assert.equal(c2.handoffs[0], governed, "the cycle closes on the clone, not the original");
});

test("passthrough keeps the agent's own settings without the implicit defaults, raises the provider's own error and ends its owned run; retry advice reaches the model", async () => {
  const { ap, rows } = await fixture(() => null);
  const explicit = () => new Agent({ name: "a", instructions: "ORIG", model: "gpt-5", modelSettings: { maxTokens: 50 } });
  const bare = scripted([{ text: "ok" }]);
  await new Runner({ modelProvider: bare.provider }).run(explicit(), "hi");
  const wrapped = scripted([{ text: "ok" }]);
  await ap.run({}, () => new Runner({ modelProvider: wrapped.provider }).run(governAgent(ap, explicit(), { slots: "support", modelProvider: wrapped.provider }), "hi"));
  assert.deepEqual(wrapped.seen[0]!.request.modelSettings, bare.seen[0]!.request.modelSettings, "an agent's own settings get no implicit defaults, as the Runner does");
  assert.equal(wrapped.seen[0]!.request.modelSettings.reasoning, undefined);
  const broken: ModelProvider = { getModel: () => { throw Object.assign(new Error("missing API key"), { status: 401 }); } };
  await assert.rejects(new Runner({ modelProvider: broken }).run(governAgent(ap, new Agent({ name: "a", instructions: "x", model: "gpt-5" }), { slots: "support", modelProvider: broken }), "hi"), /missing API key/, "the provider's own error, not the adapter's");
  assert.equal((ap as unknown as { runs: { openRuns: number } }).runs.openRuns, 0, "the run the call opened ended");
  let advised = 0;
  const { model } = scripted([{ fail: true }, { text: "ok" }]);
  const advising: ModelProvider = { getModel: (id) => ({ ...model(id ?? "m"), getRetryAdvice: () => ((advised += 1), { suggested: true, replaySafety: "safe" as const }) }) };
  const retrying = new Agent({ name: "a", instructions: "x", model: "gpt-5", modelSettings: { retry: { maxRetries: 1, policy: () => true, backoff: { initialDelayMs: 1, maxDelayMs: 1 } } } });
  await ap.run({}, () => new Runner({ modelProvider: advising }).run(governAgent(ap, retrying, { slots: "support", modelProvider: advising }), "hi"));
  assert.equal(advised, 1, "the Runner asked the model that served the call");
  assert.deepEqual(await rows(), []);
});
