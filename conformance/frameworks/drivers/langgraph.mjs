// The LangGraph driver (TypeScript): a hand-built `StateGraph` over
// `MessagesAnnotation`, each node calling `airprompterChatModel(ap,
// new ChatOpenAI(...), { slots, modelFor, now })`, with a `ToolNode` loop per node that
// has tools, over the real `ChatOpenAI` and a recorded fetch, as a developer
// would wire it. `ap.run` around `graph.invoke` is the run; a graph that
// interrupts opens its run with `ap.openRun` and parks it, as the adapter's
// header says.
//
//   const { calls, runRefs, state } = await driveRun({ ap, fixture, clock, load });
//
// `fixture.agent`: `slots` (a slot, or a map from node name to slot); `nodes`
// (in order, each `{ name, systemPrompt?, tools? }`; default one node `agent`
// with the agent's own `systemPrompt` and `tools`); `model` (the caller's id)
// and `modelParams`; `modelFor` (release id to the id sent, `null` declines);
// `stream` (`graph.stream` in `messages` mode); `scope: "none"` (no `ap.run`);
// `checkpointer` with `resume` (`{ value, advanceMs? }`); `runs` (one
// invocation per entry, each overriding the agent's fields); `baseline` (the
// same program on the bare model, so a passthrough is judged byte for byte);
// `feedback`. A tool: a name (answers "found it"), `{ name, interrupt: true }`
// (asks a human), `{ name, tags }` (the developer's `ap.currentRun().setTags`).
//
// Imports only what a developer's code imports, through `load`.

import { feedbackOf, seenWithBaseline } from "./program.mjs";
import { openAIChat } from "./recorded.mjs";

export async function driveRun({ ap, fixture, clock, load }) {
  const { HumanMessage, SystemMessage } = await load("@langchain/core/messages");
  const { tool } = await load("@langchain/core/tools");
  const { Command, END, MemorySaver, MessagesAnnotation, START, StateGraph, interrupt } = await load("@langchain/langgraph");
  const { ToolNode } = await load("@langchain/langgraph/prebuilt");
  const { ChatOpenAI } = await load("@langchain/openai");
  const { z } = await load("zod");
  const { airprompterChatModel } = await load("@airprompter/agent-sdk/frameworks/langgraph");

  const toolOf = (spec) => {
    const { name, ...does } = typeof spec === "string" ? { name: spec } : spec;
    return tool(async () => {
      if (does.interrupt) return `approved: ${interrupt("approve?")}`;
      if (does.tags) ap.currentRun()?.setTags(does.tags);
      return "found it";
    }, { name, description: `the ${name} tool`, schema: z.object({}) });
  };

  const program = async (recorder, withAirprompter) => {
    const refs = [];
    const states = [];
    for (const override of fixture.agent.runs ?? [{}]) {
      const agent = { ...fixture.agent, ...override };
      const chat = (id) => new ChatOpenAI({ model: id, apiKey: "test-only", maxRetries: 0, streamUsage: agent.stream ? true : undefined, configuration: { fetch: recorder.fetch }, ...(agent.modelParams ?? {}) });
      const caller = chat(agent.model ?? "gpt-5");
      const modelFor = agent.modelFor ? (id) => (agent.modelFor[id] == null ? undefined : chat(agent.modelFor[id])) : undefined;
      const model = withAirprompter ? airprompterChatModel(ap, caller, { slots: agent.slots, now: () => clock.ms, ...(modelFor ? { modelFor } : {}) }) : caller;
      const nodes = agent.nodes ?? [{ name: "agent", systemPrompt: agent.systemPrompt, tools: agent.tools }];
      let graph = new StateGraph(MessagesAnnotation);
      nodes.forEach((node, index) => {
        const tools = (node.tools ?? []).map(toolOf);
        const bound = tools.length ? model.bindTools(tools) : model;
        const prompt = node.systemPrompt ? [new SystemMessage(node.systemPrompt)] : [];
        const after = nodes[index + 1]?.name ?? END;
        graph = graph.addNode(node.name, async (state) => ({ messages: [await bound.invoke([...prompt, ...state.messages])] }));
        if (tools.length) {
          graph = graph.addNode(`${node.name}_tools`, new ToolNode(tools)).addEdge(`${node.name}_tools`, node.name);
          graph = graph.addConditionalEdges(node.name, (state) => (state.messages.at(-1).tool_calls?.length ? `${node.name}_tools` : after), [`${node.name}_tools`, after]);
        } else graph = graph.addEdge(node.name, after);
      });
      graph = graph.addEdge(START, nodes[0].name);
      const compiled = graph.compile(agent.checkpointer ? { checkpointer: new MemorySaver() } : {});
      const config = agent.checkpointer ? { configurable: { thread_id: "thread-1" } } : {};
      const go = async (request) => {
        if (!agent.stream) return compiled.invoke(request, config);
        let values;
        for await (const [mode, chunk] of await compiled.stream(request, { ...config, streamMode: ["messages", "values"] })) if (mode === "values") values = chunk;
        return values;
      };
      const input = { messages: [new HumanMessage("hi")] };
      const runInput = fixture.input ?? {};
      if (!withAirprompter || agent.scope === "none") await go(input);
      else if (!agent.checkpointer) await ap.run(runInput, async (run) => (await go(input), refs.push(run.runRef)));
      else {
        // A graph that interrupts owns its run: parked on the pause, reopened by its reference on the resume.
        const run = ap.openRun(runInput);
        const out = await ap.withRun(run, () => go(input));
        refs.push(run.runRef);
        if (!out?.__interrupt__ || !agent.resume) run.end();
        else {
          run.end({ interrupted: true });
          clock.ms += agent.resume.advanceMs ?? 0;
          const same = ap.openRun({ ...runInput, resume: run.runRef });
          await ap.withRun(same, () => go(new Command({ resume: agent.resume.value ?? "yes" })));
          refs.push(same.runRef);
          same.end();
        }
      }
      // What the checkpointer holds after the run: AirPrompter's text must never be in it.
      if (agent.checkpointer && withAirprompter) states.push(JSON.parse(JSON.stringify((await compiled.getState(config)).values)));
    }
    return { refs, states };
  };

  const provider = openAIChat(fixture.recorded.turns, { clock });
  const { refs, states } = await program(provider, true);
  const results = feedbackOf(ap, fixture, refs);
  let baseline;
  if (fixture.agent.baseline) {
    baseline = openAIChat(fixture.recorded.turns);
    await program(baseline, false);
  }
  return { calls: seenWithBaseline(provider, baseline), runRefs: refs, ...(states.length ? { state: states } : {}), ...(results ? { results } : {}) };
}
