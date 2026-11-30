// The OpenAI Agents SDK driver (TypeScript): agents built from the fixture,
// governed with `governAgent(ap, entry, { slots, modelFor, modelProvider, now })`
// and run by the real `Runner` over the real `OpenAIProvider` (Responses API)
// and a recorded fetch, as a developer would. The Runner runs the tool loop
// and every handoff itself. A fixture with `baseline` runs the same agents with
// no AirPrompter on a second transport, so a passthrough proves its requests
// left byte for byte as the SDK alone sends them.
//
//   const { calls, runRefs, state } = await driveRun({ ap, fixture, clock, load });
//
// fixture.agent: { agents: [{ name, instructions?, model?, tools?: [name], failing?: [name], approve?: [name],
//                             handoffs?: [name | { agent: name }] }],   // a name is a plain agent, { agent } a handoff()
//                  entry?, slots, modelFor?: { releaseId: callerId | null }, baseline?, tracing?,
//                  mode?: "run" | "stream" | "held" | "no-scope" | "approval",
//                  setTags?: { toolName: tags } }                         // a tool that sets late tags on the run

import { feedbackOf, seenWithBaseline } from "./program.mjs";
import { openAIResponses } from "./recorded.mjs";

/** The fixture's agents as a developer writes them; the entry agent is returned. */
function build(sdk, z, spec, run) {
  const byName = new Map();
  for (const a of spec.agents) {
    const tools = (a.tools ?? []).map((name) => sdk.tool({
      name,
      description: `the ${name} tool`,
      parameters: z.object({}),
      needsApproval: (a.approve ?? []).includes(name),
      execute: async () => {
        if ((a.failing ?? []).includes(name)) throw new Error("the tool failed");
        if (spec.setTags?.[name]) run()?.setTags(spec.setTags[name]);
        return "found it";
      },
    }));
    byName.set(a.name, new sdk.Agent({ name: a.name, instructions: a.instructions ?? `The caller's own ${a.name} prompt.`, ...(a.model !== undefined ? { model: a.model } : {}), tools }));
  }
  for (const a of spec.agents) byName.get(a.name).handoffs = (a.handoffs ?? []).map((h) => (typeof h === "string" ? byName.get(h) : sdk.handoff(byName.get(h.agent))));
  return byName.get(spec.entry ?? spec.agents[0].name);
}

export async function driveRun({ ap, fixture, clock, load }) {
  const sdk = await load("@openai/agents");
  const { default: OpenAI } = await load("openai");
  const { z } = await load("zod");
  const { governAgent, heldStream } = await load("@airprompter/agent-sdk/frameworks/openai-agents");
  const spec = fixture.agent;
  const providerOver = (transport) => new sdk.OpenAIProvider({ openAIClient: new OpenAI({ apiKey: "test-only", fetch: transport.fetch, maxRetries: 0 }) });
  const input = fixture.input ?? {};
  const refs = [];
  let state;

  const provider = openAIResponses(fixture.recorded.turns, { clock });
  const modelProvider = providerOver(provider);
  const runner = new sdk.Runner({ modelProvider, tracingDisabled: !spec.tracing });
  const modelFor = spec.modelFor ? (id) => (spec.modelFor[id] === null ? undefined : spec.modelFor[id]) : undefined;
  const governed = governAgent(ap, build(sdk, z, spec, () => ap.currentRun()), { slots: spec.slots, modelProvider, now: () => clock.ms, ...(modelFor ? { modelFor } : {}) });
  const drain = async (stream) => {
    for await (const event of stream) void event;
    await stream.completed;
    return stream;
  };
  const mode = spec.mode ?? "run";
  if (mode === "run" || mode === "stream") {
    await ap.run(input, async (session) => {
      const result = mode === "stream" ? await drain(await runner.run(governed, "hi", { stream: true })) : await runner.run(governed, "hi");
      refs.push(session.runRef);
      state = JSON.parse(result.state.toString());
    });
  } else if (mode === "held") {
    let session;
    const stream = await ap.run(input, (opened) => ((session = opened), heldStream(opened, runner.run(governed, "hi", { stream: true }))));
    await drain(stream);
    refs.push(session.runRef);
    state = JSON.parse(stream.state.toString());
  } else if (mode === "no-scope") {
    state = JSON.parse((await runner.run(governed, "hi")).state.toString());
  } else if (mode === "approval") {
    // The run stays open across the approval: opened here, ended once the resumed run finishes.
    const session = ap.openRun(input);
    const first = await ap.withRun(session, () => runner.run(governed, "hi"));
    const saved = first.state.toString();
    const ref = session.runRef;
    refs.push(ref);
    const resumed = await sdk.RunState.fromString(governed, saved);
    for (const interruption of resumed.getInterruptions()) resumed.approve(interruption);
    const same = ap.openRun({ ...input, resume: ref });
    const result = await ap.withRun(same, () => runner.run(governed, resumed));
    refs.push(same.runRef);
    same.end();
    state = JSON.parse(result.state.toString());
  } else throw new Error(`openai-agents driver: no mode ${mode}`);
  const results = feedbackOf(ap, fixture, refs);

  let baseline;
  if (spec.baseline) {
    baseline = openAIResponses(fixture.recorded.turns);
    await new sdk.Runner({ modelProvider: providerOver(baseline), tracingDisabled: !spec.tracing }).run(build(sdk, z, { ...spec, setTags: undefined }, () => undefined), "hi");
  }
  return { calls: seenWithBaseline(provider, baseline), runRefs: refs, state, ...(results ? { results } : {}) };
}
