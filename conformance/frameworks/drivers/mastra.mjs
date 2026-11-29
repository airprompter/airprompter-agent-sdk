// The Mastra driver (TypeScript): real `@mastra/core` agents with one
// `airprompterProcessor(ap, { slots, modelFor, now })` in both processor
// lists, over a scripted `LanguageModelV2` per model id whose answers are the
// fixture's turns, in order, across every agent. Mastra runs the tool loop,
// the delegation to sub-agents (`agent-<id>` tools) and the approval pause
// itself, as a developer's agent does. The run input rides on the
// request's `RequestContext`; the run references are what the processor wrote
// there.
//
//   const { calls, runRefs, state } = await driveRun({ ap, fixture, clock, load });
//
// `fixture.agent`: `slots`, `modelFor` (release id -> model id; null declines),
// `agents` (the first is the one asked; each `{ id, model, instructions,
// tools, agents }`, a tool a name or `{ name, fails, approval, setTags }`),
// `requests` (`{ input, stream, system, modelSettings }`, default one), `scope`
// (`"run"`: inside `ap.run`), `resume` (approve a paused tool), `feedback`.

import { feedbackOf, modelForOf } from "./program.mjs";
import { toolCallsOf } from "./recorded.mjs";

/** Scripted models by id over one sequence of turns; each call is kept as the provider saw it. */
function provider(turns, clock) {
  const calls = [];
  let next = 0;
  const take = (modelId, options, stream) => {
    // Mastra joins several system messages into one, with a blank line between.
    const system = options.prompt.filter((m) => m.role === "system").flatMap((m) => String(m.content).split("\n\n"));
    const settings = Object.fromEntries(["temperature", "topP", "maxOutputTokens", "stopSequences"].filter((k) => options[k] !== undefined).map((k) => [k, options[k]]));
    calls.push({ model: modelId, system, settings, stream });
    const turn = turns[Math.min(next, turns.length - 1)];
    const n = next++;
    if (clock) clock.ms += turn.latencyMs ?? 100;
    const tools = toolCallsOf(turn).map((call, i) => ({ type: "tool-call", toolCallId: `call_${n}_${i}`, toolName: call.name, input: call.arguments }));
    const usage = { inputTokens: turn.usage?.input ?? 3, outputTokens: turn.usage?.output ?? 2, totalTokens: (turn.usage?.input ?? 3) + (turn.usage?.output ?? 2), cachedInputTokens: turn.usage?.cachedInput ?? 0 };
    return { turn, tools, usage, finishReason: turn.finish ?? (tools.length ? "tool-calls" : "stop") };
  };
  const models = new Map();
  const model = (modelId) => {
    if (!models.has(modelId)) models.set(modelId, {
      specificationVersion: "v2", provider: "openai.chat", modelId, supportedUrls: {},
      async doGenerate(options) {
        const { turn, tools, usage, finishReason } = take(modelId, options, false);
        return { content: [...(turn.content ? [{ type: "text", text: turn.content }] : []), ...tools], finishReason, usage, warnings: [] };
      },
      async doStream(options) {
        const { turn, tools, usage, finishReason } = take(modelId, options, true);
        const parts = [{ type: "stream-start", warnings: [] }];
        if (turn.content) parts.push({ type: "text-start", id: "t" }, ...(turn.content.match(/.{1,6}/gs) ?? []).map((delta) => ({ type: "text-delta", id: "t", delta })), { type: "text-end", id: "t" });
        parts.push(...tools, { type: "finish", finishReason, usage });
        return { stream: new ReadableStream({ start: (c) => (parts.forEach((p) => c.enqueue(p)), c.close()) }) };
      },
    });
    return models.get(modelId);
  };
  return { model, seen: () => calls.map((c) => ({ ...c })) };
}

export async function driveRun({ ap, fixture, clock, load }) {
  const { Agent } = await load("@mastra/core/agent");
  const { Mastra } = await load("@mastra/core");
  const { InMemoryStore } = await load("@mastra/core/storage");
  const { RequestContext } = await load("@mastra/core/request-context");
  const { createTool } = await load("@mastra/core/tools");
  const { z } = await load("zod");
  const { airprompterProcessor } = await load("@airprompter/agent-sdk/frameworks/mastra");
  const spec = fixture.agent;
  const models = provider(fixture.recorded.turns, clock);
  const modelFor = modelForOf(spec.modelFor);
  const p = airprompterProcessor(ap, { slots: spec.slots, ...(modelFor ? { modelFor: (id) => (modelFor(id) === undefined ? undefined : models.model(modelFor(id))) } : {}), now: () => clock.ms });

  const toolOf = (entry) => {
    const t = typeof entry === "string" ? { name: entry } : entry;
    let n = 0;
    return [t.name, createTool({
      id: t.name, description: `the ${t.name} tool`, inputSchema: z.object({}), ...(t.approval ? { requireApproval: true } : {}),
      execute: async (_input, context) => {
        n += 1;
        if (t.setTags) context?.requestContext?.set("airprompter.tags", { ...(context.requestContext.get("airprompter.tags") ?? {}), ...t.setTags });
        if (t.fails === n) throw new Error(`${t.name} failed`);
        return "found it";
      },
    })];
  };
  const built = new Map();
  const agentOf = (id) => {
    if (built.has(id)) return built.get(id);
    const a = spec.agents.find((candidate) => candidate.id === id);
    const agent = new Agent({
      id: a.id, name: a.id, description: `the ${a.id} agent`, instructions: a.instructions ?? "The caller's own prompt.", model: models.model(a.model),
      tools: Object.fromEntries((a.tools ?? []).map(toolOf)), ...(a.agents ? { agents: Object.fromEntries(a.agents.map((sub) => [sub, agentOf(sub)])) } : {}),
      inputProcessors: [p], outputProcessors: [p],
    });
    built.set(id, agent);
    return agent;
  };
  const entry = agentOf(spec.agents[0].id);
  // A pause needs Mastra's storage to resume from; the agent is registered as a developer's would be.
  const mastra = spec.resume !== undefined || (spec.agents[0].tools ?? []).some((t) => t.approval) ? new Mastra({ agents: { [entry.id]: entry }, storage: new InMemoryStore(), logger: false }) : null;
  const agent = mastra ? mastra.getAgent(entry.id) : entry;

  const runRefs = [];
  const contexts = [];
  const ask = async (request) => {
    const requestContext = new RequestContext(Object.entries({ "airprompter.subject": fixture.input.subject, "airprompter.tags": fixture.input.tags, "airprompter.variables": fixture.input.variables }).filter(([, v]) => v !== undefined));
    contexts.push(requestContext);
    const options = { requestContext, maxSteps: 12, ...(request.system ? { system: request.system } : {}), ...(request.modelSettings ? { modelSettings: request.modelSettings } : {}) };
    let out;
    if (request.stream) {
      const streamed = await agent.stream(request.input ?? "hi", options);
      for await (const part of streamed.fullStream) void part;
      out = { finishReason: await streamed.finishReason, runId: streamed.runId };
    } else out = await agent.generate(request.input ?? "hi", options);
    const take = () => {
      const ref = requestContext.get("airprompter.runRef");
      if (typeof ref === "string" && ref !== runRefs[runRefs.length - 1]) runRefs.push(ref);
    };
    take();
    if (out.finishReason === "suspended" && spec.resume) {
      if (spec.resume.advanceMs) clock.ms += spec.resume.advanceMs;
      const resumed = await agent.approveToolCallGenerate({ runId: out.runId, requestContext });
      void resumed;
      take();
    }
  };
  const program = async () => {
    for (const request of spec.requests ?? [{}]) await ask(request);
  };
  if (spec.scope === "run") await ap.run(fixture.input, program);
  else await program();
  const results = feedbackOf(ap, fixture, runRefs);
  // What AirPrompter wrote into framework state: the request contexts, as Mastra would snapshot them.
  const state = contexts.map((context) => Object.fromEntries([...context.entries()].filter(([key]) => key.startsWith("airprompter."))));
  return { calls: models.seen(), runRefs, state, ...(results ? { results } : {}) };
}
