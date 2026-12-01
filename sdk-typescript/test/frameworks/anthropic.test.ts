/**
 * `frameworks/anthropic`: the direct-client table over a client shaped like the real `@anthropic-ai/sdk` one.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { applyPlacement, instrument } from "../../packages/sdk/src/frameworks/anthropic.js";
import { FakeAnthropic, anthropicMessage, byKey, startAgent } from "./clients.js";

type Params = Record<string, unknown>;
const settings = { temperatureMilli: 200, topPBps: 9000, maxOutputTokens: 800, stopSequences: ["\n\nHuman:"], reasoningEffort: "low" as const };
const slots = (plane: Parameters<Parameters<typeof startAgent>[0]>[0]) => [{ ...plane.slot({ tag: "support.reply", text: "Reply politely.", model: "claude-haiku-4-5", variables: [] }), inference: settings }];

test("a slot: `system` is the approved text, the sealed settings go on (one sampling parameter, none beside thinking), one run row", async () => {
  const events: Record<string, unknown>[] = [];
  const { ap, rows } = await startAgent(slots, events);
  const client = new FakeAnthropic();
  const anthropic = instrument(client, ap, { slot: "support.reply" });
  const params = { model: "claude-haiku-4-5", max_tokens: 100, temperature: 1, system: "mine", messages: [{ role: "user", content: "hi" }] };
  const reply = (await ap.run({}, () => anthropic.messages.create(params))) as ReturnType<typeof anthropicMessage>;
  assert.equal(reply.content[0]!.text, "plain reply");
  assert.equal(params.system, "mine", "the input is never mutated");
  const sent = client.calls[0] as Params;
  assert.deepEqual([sent.system, sent.model, sent.temperature, "top_p" in sent, sent.max_tokens, sent.stop_sequences, "reasoning_effort" in sent], ["Reply politely.", "claude-haiku-4-5", 0.2, false, 800, ["\n\nHuman:"], false]);
  await ap.run({}, () => anthropic.messages.create({ max_tokens: 100, thinking: { type: "enabled", budget_tokens: 1024 }, messages: [] }));
  const thought = client.calls[1] as Params;
  assert.deepEqual(["temperature" in thought, "top_p" in thought, thought.model], [false, false, "claude-haiku-4-5"]);
  const out = await rows();
  assert.deepEqual(out.map((r) => [r.tag, r.count, r.agentRun, r.tokens]), [["support.reply", 2, 2, { input: 80, cachedInput: 16, output: 24 }]]);
});

test("a stream from create({ stream: true }) is measured from message_start and message_delta; messages.stream() passes through with one log", async () => {
  const events: Record<string, unknown>[] = [];
  const { ap, rows } = await startAgent(slots, events);
  const client = new FakeAnthropic();
  const anthropic = instrument(client, ap, { slot: "support.reply" });
  await ap.run({}, async () => {
    const s = (await anthropic.messages.create({ model: "claude-haiku-4-5", max_tokens: 100, stream: true, messages: [] })) as AsyncIterable<{ type: string }>;
    const types: string[] = [];
    for await (const event of s) types.push(event.type);
    assert.deepEqual([types[0], types.at(-1)], ["message_start", "message_stop"]);
  });
  const helper = { model: "claude-haiku-4-5", max_tokens: 100, messages: [] };
  assert.equal((await anthropic.messages.stream(helper).finalMessage()).content[0]!.text, "helper reply");
  assert.equal(client.calls[1], helper);
  assert.equal(events.filter((e) => e.event === "adapter_stream_helper_unmeasured").length, 1);
  const out = byKey(await rows());
  assert.deepEqual(out.map((r) => [r.status, r.errorClass, r.count, r.tokens]), [["error", "truncated", 1, { input: 40, cachedInput: 8, output: 12 }]]);
});

test("a different model with no modelFor declines and sends the caller's request; modelFor maps a Bedrock id", async () => {
  const { ap, rows } = await startAgent(slots);
  const client = new FakeAnthropic();
  const params = { model: "claude-opus-4-5", max_tokens: 100, messages: [] };
  await ap.run({}, () => instrument(client, ap, { slot: "support.reply" }).messages.create(params));
  assert.equal(client.calls[0], params);
  await ap.run({}, () => instrument(client, ap, { slot: "support.reply", modelFor: (id) => `anthropic.${id}-v1:0` }).messages.create(params));
  assert.equal((client.calls[1] as Params).model, "anthropic.claude-haiku-4-5-v1:0");
  const out = byKey(await rows());
  assert.deepEqual(out.map((r) => [r.status, r.errorClass]), [["error", "model_unresolved"], ["ok", null]]);
});

test("applyPlacement replaces `system` and keeps the rest, on a copy", () => {
  const params = { model: "x", system: [{ type: "text", text: "old" }], messages: [] };
  assert.deepEqual(applyPlacement(params, { kind: "approved", slot: "s", instructions: "new", model: "claude-haiku-4-5", settings: {} }), { model: "claude-haiku-4-5", system: "new", messages: [] });
  assert.deepEqual(params.system, [{ type: "text", text: "old" }]);
});

const unsupported = (events: Record<string, unknown>[]) => events.filter((e) => e.event === "adapter_inference_unsupported").map((e) => [e.slot, e.method, e.settings, e.clientVersion]);

test("a slot: every sealed setting left off is logged once per slot, method, model and settings (AIR-2567)", async () => {
  const events: Record<string, unknown>[] = [];
  const { ap } = await startAgent(slots, events);
  const anthropic = instrument(new FakeAnthropic(), ap, { slot: "support.reply" });
  await ap.run({}, async () => {
    for (let i = 0; i < 2; i += 1) await anthropic.messages.create({ model: "claude-haiku-4-5", max_tokens: 100, messages: [] });
    await anthropic.messages.create({ model: "claude-haiku-4-5", max_tokens: 100, thinking: { type: "enabled", budget_tokens: 1024 }, messages: [] });
  });
  assert.deepEqual(unsupported(events), [
    ["support.reply", "messages.create", [{ setting: "topPBps", reason: "one_sampling_parameter" }, { setting: "reasoningEffort", reason: "shape" }], undefined],
    ["support.reply", "messages.create", [{ setting: "temperatureMilli", reason: "thinking" }, { setting: "topPBps", reason: "thinking" }, { setting: "reasoningEffort", reason: "shape" }], undefined],
  ]);
});

/** A client sending the `anthropic-version` its options name, with a user agent, as `@anthropic-ai/sdk` keeps them. */
/** `messages.create(body, options)`, as the real client takes request options second. */
const withOptions = (client: FakeAnthropic) => client.messages.create as unknown as (body: Params, options: Params) => Promise<unknown>;

class VersionedAnthropic extends FakeAnthropic {
  readonly _options: Record<string, unknown>;
  constructor(defaultHeaders?: unknown) {
    super();
    this._options = defaultHeaders === undefined ? {} : { defaultHeaders };
  }
  getUserAgent() {
    return "Anthropic/JS 0.200.1";
  }
  async buildHeaders() {
    return { "anthropic-version": "2023-06-01" };
  }
}

test("API version 2026-10-21 or later (a call's headers, defaultHeaders, else the installed default): no sampling setting, logged once with reason client (AIR-2567)", async () => {
  const events: Record<string, unknown>[] = [];
  const { ap } = await startAgent(slots, events);
  const fresh = new VersionedAnthropic({ "anthropic-version": "2026-10-21" });
  const asHeaders = new VersionedAnthropic(new Headers({ "Anthropic-Version": "2026-12-01" }));
  const old = new VersionedAnthropic();
  const clients = [fresh, asHeaders, old].map((client) => instrument(client, ap, { slot: "support.reply" }));
  await ap.run({}, async () => {
    for (let i = 0; i < 2; i += 1) await clients[0]!.messages.create({ model: "claude-haiku-4-5", max_tokens: 100, temperature: 1, messages: [] });
    await clients[1]!.messages.create({ model: "claude-haiku-4-5", max_tokens: 100, messages: [] });
    await clients[2]!.messages.create({ model: "claude-haiku-4-5", max_tokens: 100, messages: [] });
    await withOptions(clients[2]!)({ model: "claude-haiku-4-5", max_tokens: 100, messages: [] }, { headers: [["anthropic-version", "2027-01-05"]] });
    await withOptions(clients[0]!)({ model: "claude-haiku-4-5", max_tokens: 100, messages: [] }, { headers: { "anthropic-version": "2023-06-01" } });
  });
  const sampling = (client: FakeAnthropic) => client.calls.map((c) => [(c as Params).temperature ?? null, "top_p" in (c as Params), (c as Params).max_tokens]);
  assert.deepEqual(sampling(fresh), [[null, false, 800], [null, false, 800], [0.2, false, 800]], "the caller's own temperature goes too: the version refuses it");
  assert.deepEqual(sampling(asHeaders), [[null, false, 800]]);
  assert.deepEqual(sampling(old), [[0.2, false, 800], [null, false, 800]]);
  const refused = [{ setting: "temperatureMilli", reason: "client" }, { setting: "topPBps", reason: "one_sampling_parameter" }, { setting: "reasoningEffort", reason: "shape" }];
  const beside = [{ setting: "topPBps", reason: "one_sampling_parameter" }, { setting: "reasoningEffort", reason: "shape" }];
  assert.deepEqual(unsupported(events).map((e) => [e[2], e[3]]), [[refused, "0.200.1"], [refused, "0.200.1"], [beside, "0.200.1"], [refused, "0.200.1"], [beside, "0.200.1"]], "once per client, slot, method, model and settings");
});

test("the installed default is read from buildHeaders' source; a source with no version, none at all, a native method or a throwing getter is an unknown version: nothing refused, no client log, no crash", async () => {
  const events: Record<string, unknown>[] = [];
  const { ap } = await startAgent(slots, events);
  const withBuilder = (build: PropertyDescriptor) => Object.defineProperty(new FakeAnthropic(), "buildHeaders", { configurable: true, ...build });
  const newDefault = withBuilder({ value: async function buildHeaders() { return { Accept: "application/json", "anthropic-version": "2026-10-21" }; } });
  const unknown = [
    withBuilder({ value: async function buildHeaders() { return { Accept: "application/json", version: "anthropic-2026-10-21" }; } }),
    new FakeAnthropic(),
    withBuilder({ value: Math.max.bind(null) }),
    withBuilder({ get() { throw new Error("no source for you"); } }),
  ];
  await ap.run({}, async () => {
    for (const client of [newDefault, ...unknown]) await instrument(client, ap, { slot: "support.reply" }).messages.create({ model: "claude-haiku-4-5", max_tokens: 100, messages: [] });
  });
  assert.deepEqual(newDefault.calls.map((c) => "temperature" in (c as Params)), [false], "a default of 2026-10-21 in the source refuses sampling");
  assert.deepEqual(unknown.map((client) => (client.calls[0] as Params).temperature), [0.2, 0.2, 0.2, 0.2], "an unknown version sends the sealed temperature");
  const clientDrops = events.filter((e) => e.event === "adapter_inference_unsupported" && (e.settings as { reason: string }[]).some((s) => s.reason === "client"));
  assert.equal(clientDrops.length, 1, "only the client whose default refuses it says client");
  assert.deepEqual(events.filter((e) => e.event === "adapter_placement_failed"), [], "nothing failed placing");
});

test("in ap.attribute, an API version that refuses sampling: left off, the client drop logged once per slot", async () => {
  const events: Record<string, unknown>[] = [];
  const { ap, rows } = await startAgent(slots, events);
  const client = new VersionedAnthropic({ "anthropic-version": "2026-10-21" });
  const anthropic = instrument(client, ap);
  for (let i = 0; i < 2; i += 1) {
    const rendered = ap.prompt("support.reply").render({});
    await ap.attribute(rendered, () => anthropic.messages.create({ model: "claude-haiku-4-5", max_tokens: 100, system: rendered.text, messages: [] }));
  }
  assert.deepEqual(client.calls.map((c) => ["temperature" in (c as Params), "top_p" in (c as Params)]), [[false, false], [false, false]]);
  assert.deepEqual(unsupported(events).filter((e) => (e[2] as { reason: string }[])[0]!.reason === "client").map((e) => e[2]), [[{ setting: "temperatureMilli", reason: "client" }]]);
  // AIR-2576 (proposed 4.6.0): logged once, yet every one-call run that went out without it is counted on its row.
  assert.deepEqual((await rows()).map((r) => [r.count, r.settingsLeftOffRuns]), [[2, 2]]);
});
