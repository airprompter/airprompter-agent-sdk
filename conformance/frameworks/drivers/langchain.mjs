// The LangChain driver (TypeScript): `createAgent` with
// `airprompter(ap, { slots, input, stateSchema, modelFor, now })` last in its
// middleware, over the real `ChatOpenAI` and a recorded fetch, as a developer
// would write it. The run input rides on the invocation's context. The Python
// twin is examples/conformance-adapter/python/drivers/langchain.py, with the
// same `fixture.agent` vocabulary:
//
//   slots (a slot, or agent name → slot), name, model and modelParams (the
//   caller's model and its constructor options), systemPrompt, tools, agents
//   (nested agents by key, { name, systemPrompt?, tools? }, sharing the one
//   middleware), promptTools (the `tools` option as given: name → { slot,
//   description, … }), modelFor, tagsFrom (state keys a custom `input` reads as
//   tags), stream, checkpointer with resume ({ value, advanceMs? }: resumed on
//   its thread after the clock moves), runs (one invocation per entry, each
//   overriding the agent's fields), baseline (the same program with no
//   middleware, judged byte for byte), feedback.
//
// A tool: a name (answers "found it"), or { name, sets } (writes state keys),
// { name, agent } (invokes a nested agent), { name, interrupt: true } (asks a
// human), { name, raises: true }.
//
//   const { calls, runRefs, state } = await driveRun({ ap, fixture, clock, load });
//
// Imports only what a developer's code imports, through `load`: the SDK's
// framework subpath and the framework's own packages.

import { openAIChat } from "./recorded.mjs";
import { seenWithBaseline } from "./program.mjs";

export async function driveRun({ ap, fixture, clock, load }) {
  const { createAgent, HumanMessage, ToolMessage, tool } = await load("langchain");
  const { ChatOpenAI } = await load("@langchain/openai");
  const { Command, MemorySaver, interrupt } = await load("@langchain/langgraph");
  const { z } = await load("zod");
  const { airprompter } = await load("@airprompter/agent-sdk/frameworks/langchain");
  const spec = fixture.agent;
  const provider = openAIChat(fixture.recorded.turns, { clock });

  const chat = (agent, recorder) => new ChatOpenAI({ model: agent.model ?? "gpt-5", apiKey: "test-only", maxRetries: 0, ...(agent.stream ? { streamUsage: true } : {}), configuration: { fetch: recorder.fetch }, ...(agent.modelParams ?? {}) });

  const toolOf = (entry, buildAgent) => {
    const t = typeof entry === "string" ? { name: entry } : entry;
    return tool(async (_input, config) => {
      if (t.raises) throw new Error("the tool failed");
      if (t.interrupt) return `approved: ${interrupt("approve?")}`;
      // A nested agent, invoked in the tool as a developer would: the caller's context passes on.
      if (t.agent) return (await buildAgent(t.agent).invoke({ messages: [new HumanMessage("hi")] }, { context: config?.context })).messages.at(-1).text;
      if (t.sets) return new Command({ update: { ...t.sets, messages: [new ToolMessage({ content: "done", tool_call_id: config.toolCall.id })] } });
      return "found it";
    }, { name: t.name, description: `the ${t.name} tool`, schema: z.object({}) });
  };

  const program = async (recorder, withAirPrompter) => {
    const refs = [];
    const states = [];
    for (const override of spec.runs ?? [{}]) {
      const agent = { ...spec, ...override };
      const tagsFrom = agent.tagsFrom;
      // A custom input that reads graph state: tags a classifier tool wrote reach a later slot (late-tag).
      const options = {
        slots: agent.slots,
        ...(agent.promptTools ? { tools: agent.promptTools } : {}),
        now: () => clock.ms,
        ...(tagsFrom ? { input: (context, state) => ({ subject: context?.airprompter?.subject, tags: Object.fromEntries(tagsFrom.filter((k) => typeof state[k] === "string").map((k) => [k, state[k]])) }), stateSchema: z.object(Object.fromEntries(tagsFrom.map((k) => [k, z.string().optional()]))) } : {}),
        ...(agent.modelFor ? { modelFor: (releaseId) => (agent.modelFor[releaseId] == null ? undefined : chat({ ...agent, model: agent.modelFor[releaseId] }, recorder)) } : {}),
      };
      const middleware = withAirPrompter ? airprompter(ap, options) : null;
      const stateSchema = tagsFrom ? z.object(Object.fromEntries(tagsFrom.map((k) => [k, z.string().optional()]))) : undefined;
      const built = new Map();
      const build = (key, top = false) => {
        if (!built.has(key)) {
          const nested = top ? agent : agent.agents[key];
          built.set(key, createAgent({
            model: chat(agent, recorder), tools: (nested.tools ?? []).map((t) => toolOf(t, build)), ...(nested.systemPrompt ? { systemPrompt: nested.systemPrompt } : {}), ...(nested.name ? { name: nested.name } : {}),
            middleware: middleware ? [middleware] : [], ...(stateSchema ? { stateSchema } : {}), ...(top && agent.checkpointer ? { checkpointer: new MemorySaver() } : {}),
          }));
        }
        return built.get(key);
      };
      const graph = build("__top__", true);
      const config = { context: { airprompter: fixture.input ?? {} }, ...(agent.checkpointer ? { configurable: { thread_id: agent.thread ?? "thread-1" } } : {}) };
      let request = { messages: [new HumanMessage("hi")] };
      for (const turn of [null, ...(agent.resume ? [agent.resume] : [])]) {
        if (turn) {
          clock.ms += turn.advanceMs ?? 0;
          request = new Command({ resume: turn.value ?? "yes" });
        }
        let result;
        if (agent.stream) {
          for await (const [mode, chunk] of await graph.stream(request, { ...config, streamMode: ["messages", "values"] })) if (mode === "values") result = chunk;
        } else result = await graph.invoke(request, config);
        if (typeof result?.airprompter_run_ref === "string") refs.push(result.airprompter_run_ref);
      }
      if (agent.checkpointer) states.push(JSON.parse(JSON.stringify((await graph.getState(config)).values)));
    }
    return { refs, states };
  };

  const { refs, states } = await program(provider, true);
  const results = spec.feedback && refs.length ? { feedback: ap.feedback(refs[refs.length - 1], spec.feedback) } : undefined;
  let baseline;
  if (spec.baseline) {
    baseline = openAIChat(fixture.recorded.turns);
    await program(baseline, false);
  }
  return { calls: seenWithBaseline(provider, baseline), runRefs: refs, ...(states.length ? { state: states } : {}), ...(results ? { results } : {}) };
}
