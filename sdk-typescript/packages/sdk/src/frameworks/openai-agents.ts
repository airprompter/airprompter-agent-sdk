/**
 * The OpenAI Agents SDK as an adapter. `governAgent(ap, agent, { slots })`
 * returns a copy of the agent and of every agent it can hand off to: each
 * copy's wrapped `Model` places the agent's slot on every call, swaps in the
 * approved system text, the release's model (built by `modelProvider`) and
 * its sealed settings, measures usage into the run, and strips the approved
 * text from provider data, so a `RunState` you store never holds it. Tool
 * calls are counted from each copy's lifecycle events, which still reach your
 * own listeners. Run it with your usual runner inside `ap.run`: one request is
 * one run across every agent, tool and handoff. Your agents are not changed,
 * and nothing here reads tracing. The README names the limits: hosted tools
 * are not counted, a custom `Runner` provider goes in `modelProvider` too, an
 * agent is governed before `asTool`, and a stream is consumed inside `ap.run`
 * or returned through `heldStream`.
 *
 * @example
 * ```ts
 * import { Agent, run } from "@openai/agents";
 * import { governAgent, heldStream } from "@airprompter/agent-sdk/frameworks/openai-agents";
 *
 * const triage = new Agent({ name: "triage", instructions: "Route the request.", handoffs: [billing] });
 * const governed = governAgent(ap, triage, { slots: { triage: "triage", billing: "billing-reply" } });
 * const result = await ap.run({ subject: userId }, () => run(governed, message)); // one run row per slot
 * const stream = await ap.run({ subject: userId }, (session) => heldStream(session, run(governed, message, { stream: true })));
 * ```
 */

import type { Agent, Handoff, Model, ModelProvider, ModelRequest, ModelResponse, ModelRetryAdviceRequest, ModelSettings, StreamEvent } from "@openai/agents";
import { ADAPTER_EVENTS, acquireRun, beginMeasure, chooseModel, classifyError, settingsFor, type AgentRuntime, type Measurement, type ModelResolver, type RunSession, type SettingsKeys } from "./contract.js";

export interface GovernAgentOptions {
  /** Agent name to slot, `default` allowed; a string serves every agent from one slot. */
  slots: string | Readonly<Record<string, string>>;
  /** Builds the release's model when the provider should not: a `Model`, an id for `modelProvider`, or undefined to decline. */
  modelFor?: ModelResolver<Model | string | undefined>;
  /** The provider the release's model id is built with; the same one you give your `Runner`. Defaults to the SDK's default. */
  modelProvider?: ModelProvider;
  /** The agent's clock for latencies, so a recorded run replays the same. Defaults to `Date.now`. */
  now?: () => number;
}

type AnyAgent = Agent<any, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
/** The fixed outputs a failed function tool reports through the same hook as a success (`tool.ts` 0.21, 0.22; `functionToolTracing.ts`). */
const TOOL_ERROR_OUTPUTS: readonly string[] = ["An error occurred while running the tool. Please try again.", "An error occurred while running the tool.", "Tool execution failed. Error details are redacted."];
const LIFECYCLE = ["agent_start", "agent_end", "agent_handoff", "agent_tool_start", "agent_tool_end"] as const;
const KEYS: SettingsKeys = { temperatureMilli: "temperature", topPBps: "topP", maxOutputTokens: "maxTokens", reasoningEffort: "reasoningEffort" };
const NESTED = ["reasoning", "text", "providerData"] as const;
const obj = (value: unknown): Record<string, unknown> | undefined => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined);
const without = (record: unknown, key: string): unknown => {
  const found = obj(record);
  if (!found || !(key in found)) return record;
  const { [key]: _dropped, ...rest } = found;
  return rest;
};

type AgentsModule = typeof import("@openai/agents");
let loading: Promise<AgentsModule> | undefined;
/** The SDK's own defaults, loaded at the first call: this subpath imports with `@openai/agents` absent. */
const agentsSdk = (): Promise<AgentsModule> =>
  (loading ??= import("@openai/agents").catch((error: unknown) => {
    loading = undefined;
    throw new Error(`@airprompter/agent-sdk/frameworks/openai-agents needs @openai/agents: npm install @openai/agents (${(error as Error).message})`);
  }));

/** `mergeModelSettings`: the nested objects merge a level down, as the Runner merges agent and run settings. */
function merge(under: ModelSettings | undefined, over: ModelSettings): ModelSettings {
  if (!under) return over;
  const out: Record<string, unknown> = { ...under, ...over };
  for (const key of NESTED) if (obj(under[key]) && obj(over[key])) out[key] = { ...obj(under[key]), ...obj(over[key]) };
  return out as ModelSettings;
}

/** A `Usage` or streamed usage, with its message text when the turn asked for no tool, in the shape the run reads. */
function readResponse(response: { usage?: unknown; output?: unknown } | undefined): unknown {
  const usage = obj(response?.usage) ?? {};
  const details = usage.inputTokensDetails ?? usage.input_tokens_details;
  const cached = (Array.isArray(details) ? details : [details]).reduce<number>((sum, entry) => sum + (Number(obj(entry)?.cached_tokens ?? obj(entry)?.cachedTokens) || 0), 0);
  const input = usage.inputTokens ?? usage.input_tokens;
  const output = usage.outputTokens ?? usage.output_tokens;
  const items: unknown[] = Array.isArray(response?.output) ? response.output : [];
  const toolTurn = items.some((item) => obj(item)?.type !== "message" && obj(item)?.type !== "reasoning");
  return { ...(input !== undefined || output !== undefined ? { usage: { input_tokens: input, output_tokens: output, input_tokens_details: { cached_tokens: cached } } } : {}), output: toolTurn ? [] : items };
}

/** Approved text never rides back in provider data: a copy of each event and response without `instructions`. */
function stripEvent(event: StreamEvent): StreamEvent {
  const record = event as unknown as Record<string, unknown>;
  if (event.type === "response_done") return { ...event, response: { ...event.response, providerData: without(event.response.providerData, "instructions") } } as StreamEvent;
  if (event.type === "response_started" && obj(obj(record.providerData)?.response)) return { ...event, providerData: { ...obj(record.providerData), response: without(obj(record.providerData)!.response, "instructions") } } as StreamEvent;
  if (event.type === "model" && obj(obj(record.event)?.response)) return { ...event, event: { ...obj(record.event), response: without(obj(record.event)!.response, "instructions") } } as unknown as StreamEvent;
  return event;
}

/** `measurement` is absent on a passthrough: the caller's request on the caller's model, unmeasured. */
type Prepared = { model: Model; request: ModelRequest; measurement?: Measurement; finish?: () => void };
class Governor {
  readonly models = new Map<string, Promise<Model>>();
  readonly said = new Set<string>();
  private provider: ModelProvider | undefined;
  constructor(readonly ap: AgentRuntime, readonly options: GovernAgentOptions) {
    this.provider = options.modelProvider;
  }
  /** Once per key. The logger is the customer's: a throw never reaches the call. */
  log(key: string, event: string, fields: Record<string, unknown>): void {
    if (this.said.has(key)) return;
    this.said.add(key);
    try {
      this.ap.log({ event, adapter: "openai-agents", ...fields });
    } catch {
      // nothing to do: the log is the customer's
    }
  }
  /** Built lazily, cached per id: a key may be set after `governAgent`. A failure is not kept; `strict` rethrows it, as the Runner would. */
  async build(id: string | undefined, strict = false): Promise<Model | undefined> {
    const key = id ?? "";
    const model = this.models.get(key) ?? (async () => (this.provider ??= new (await agentsSdk()).Runner().config.modelProvider).getModel(id))();
    this.models.set(key, model);
    try {
      return await model;
    } catch (error) {
      this.models.delete(key);
      if (strict) throw error;
      return undefined;
    }
  }
  defaults = async (name: string | undefined): Promise<ModelSettings> => (await agentsSdk()).getDefaultModelSettings(name);
}

class GovernedModel implements Model {
  /** The model this agent's last call ran on: the Runner asks it for retry advice, with its own copy of the request. */
  private last: Model | undefined;
  /** `implicit`: a named model and no settings of the agent's own, so the Runner would add its defaults for that model. */
  constructor(private readonly gov: Governor, private readonly agent: AnyAgent, private readonly implicit: boolean) {}

  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    const call = await this.prepare(request);
    try {
      const response = await call.model.getResponse(call.request);
      if (!call.measurement) return response;
      call.measurement.settle(readResponse(response));
      return response.providerData ? { ...response, providerData: without(response.providerData, "instructions") as Record<string, unknown> } : response;
    } catch (error) {
      call.measurement?.fail(error);
      throw error;
    } finally {
      call.finish?.();
    }
  }

  async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    const call = await this.prepare(request);
    let done: { usage?: unknown; output?: unknown } | undefined;
    try {
      for await (const event of call.model.getStreamedResponse(call.request)) {
        if (!call.measurement) yield event;
        else {
          if (event.type === "response_done") done = event.response;
          yield stripEvent(event);
        }
      }
      call.measurement?.settle(readResponse(done));
    } catch (error) {
      call.measurement?.fail(error);
      throw error;
    } finally {
      // A consumer that stopped early still made the call: it counts, with what was seen.
      if (call.measurement && !call.measurement.settled) call.measurement.settle(readResponse(done));
      call.finish?.();
    }
  }

  getRetryAdvice(args: ModelRetryAdviceRequest) {
    return this.last?.getRetryAdvice?.(args);
  }
  /** Placement for one call: approved text, model and settings, or the caller's own request on the caller's model. */
  private async prepare(request: ModelRequest): Promise<Prepared> {
    const { ap, options } = this.gov;
    const name = this.agent.name;
    const own = this.agent.model;
    const named = typeof own === "string";
    let session: { run: RunSession; owned: boolean } | undefined;
    let pinned: string | undefined;
    let passing = false;
    const finish = () => session?.owned && session.run.end();
    const passthrough = async (): Promise<Prepared> => {
      passing = true;
      // The caller's own model, or the provider's own error, as the Runner would raise it; an owned run still ends.
      const model = named ? await this.gov.build(own || undefined, true).catch((error: unknown) => Promise.reject((finish(), error))) : own;
      if (!model) throw (finish(), new Error(`openai-agents: the provider built no model for agent ${name}`));
      // With no model of its own and a prompt, the stored prompt's model runs, with no implicit settings (`promptOwnsModel`).
      const promptOwns = own === "" && request.prompt !== undefined && model.supportsPromptModelSelection === true;
      const { overridePromptModel: _override, ...unpinned } = request;
      const out = promptOwns ? unpinned : this.implicit ? this.withImplicit(request, await this.gov.defaults((own as string) || undefined), false) : request;
      this.last = model;
      return { model, request: out as ModelRequest, finish };
    };
    try {
      // The stored conversation the Runner was given (`conversationId`) is what a test split by run hashes for a run opened here: never the subject, never logged.
      session = acquireRun(ap, typeof request.conversationId === "string" && request.conversationId !== "" ? { runSplitId: request.conversationId } : {});
      if (session.owned) this.gov.log("scope", "run_scope_missing", { name });
      const { run } = session;
      const slot = run.slotFor(options.slots, name);
      if (slot === undefined) return await passthrough();
      const placed = await run.place(slot);
      if (placed.kind !== "approved") return await passthrough();
      pinned = slot;
      const chosen = chooseModel<Model | string | undefined>({ releaseModelId: placed.model, callerModel: own, callerModelId: named && own ? own : undefined, ...(options.modelFor ? { modelFor: options.modelFor } : {}), resolve: (id) => id });
      const model = typeof chosen === "string" ? await this.gov.build(chosen) : chosen;
      if (!model) {
        this.gov.log(`unresolved\u0000${placed.model}`, ADAPTER_EVENTS.modelUnresolved, { slot, method: "getResponse", model: placed.model });
        run.decline(slot, "model_unresolved");
        pinned = undefined;
        return await passthrough();
      }
      const { values, unsupported, overridden } = settingsFor(placed.settings, KEYS, request.modelSettings as Record<string, unknown>);
      if (unsupported.length > 0) this.gov.log(`unsupported\u0000${slot}`, ADAPTER_EVENTS.inferenceUnsupported, { slot, method: "getResponse", settings: unsupported.map((setting) => ({ setting, reason: "shape" })) });
      if (overridden.length > 0) this.gov.log(`overridden\u0000${slot}`, ADAPTER_EVENTS.inferenceOverridden, { slot, method: "getResponse", parameters: overridden });
      const { reasoningEffort, ...flat } = values;
      const implicit = this.implicit ? await this.gov.defaults(typeof chosen === "string" ? chosen : placed.model) : undefined;
      const base = implicit ? this.withImplicit(request, implicit, reasoningEffort !== undefined) : request;
      const sealed = { ...base.modelSettings, ...flat, ...(reasoningEffort !== undefined ? { reasoning: { ...base.modelSettings.reasoning, effort: reasoningEffort } } : {}) } as ModelSettings;
      const { prompt: _prompt, overridePromptModel: _override, ...rest } = base;
      const out: ModelRequest = { ...rest, systemInstructions: placed.instructions, modelSettings: sealed };
      this.last = model;
      const toolsObserved = request.tools.every((tool) => tool.type !== "hosted_tool");
      const measurement = beginMeasure(run, slot, { model: placed.model, step: name, toolsObserved, ...(unsupported.length > 0 ? { settingsLeftOff: true } : {}), ...(options.now ? { now: options.now } : {}) });
      return { model, request: out, measurement, finish };
    } catch (error) {
      if (passing) throw error;
      this.gov.log(`failed\u0000${name}`, ADAPTER_EVENTS.placementFailed, { name, method: "getResponse", reason: classifyError(error) });
      // The slot pinned a version this call will not serve: decline it, so no row or feedback names that version.
      if (pinned !== undefined) session?.run.decline(pinned, "model_unresolved");
      return passthrough();
    }
  }

  /**
   * A string or empty `Agent.model` gets the Runner's implicit settings for that model; a `Model` object gets none, so
   * the copy would otherwise lose them. Under the request's own, as the Runner merges them.
   */
  private withImplicit(request: ModelRequest, implicit: ModelSettings, sealedEffort: boolean): ModelRequest {
    const internal = obj((request as unknown as Record<string, unknown>)._internal);
    const effortImplicit = implicit.reasoning?.effort !== undefined && request.modelSettings.reasoning?.effort === undefined && !sealedEffort;
    return { ...request, modelSettings: merge(implicit, request.modelSettings), _internal: { ...internal, reasoningEffortImplicit: effortImplicit } } as ModelRequest;
  }
}

const isHandoff = (entry: unknown): entry is Handoff<any, any> => typeof obj(entry)?.onInvokeHandoff === "function" && !Array.isArray(obj(entry)?.handoffs); // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * A governed copy of `agent` and of every agent it can hand off to, cycles included: each copy's model calls run on
 * its slot's approved prompt, model and settings. Synchronous and done once; the originals are never changed.
 */
export function governAgent<TAgent extends Agent<any, any>>(ap: AgentRuntime, agent: TAgent, options: GovernAgentOptions): TAgent { // eslint-disable-line @typescript-eslint/no-explicit-any
  const gov = new Governor(ap, options);
  const clones = new Map<AnyAgent, AnyAgent>();
  const visit = (original: AnyAgent): AnyAgent => {
    const seen = clones.get(original);
    if (seen) return seen;
    const explicit = (original as { hasExplicitModelSettings?: () => boolean }).hasExplicitModelSettings?.() ?? false;
    const clone = original.clone({ model: new GovernedModel(gov, original, typeof original.model === "string" && !explicit) });
    clones.set(original, clone); // before recursing: the cycle guard
    for (const type of LIFECYCLE) clone.on(type, (...args: unknown[]) => (original.emit as (type: string, ...args: unknown[]) => boolean)(type, ...args));
    clone.on("agent_tool_end", (_context: unknown, _tool: unknown, output: unknown) => {
      try {
        const run = ap.currentRun();
        const slot = run?.slotFor(options.slots, original.name);
        if (run && slot !== undefined) run.recordToolCall(slot, { step: original.name, ok: !TOOL_ERROR_OUTPUTS.includes(output as string) });
      } catch {
        // counting never fails the customer's tool
      }
    });
    clone.handoffs = original.handoffs.map((entry) => (isHandoff(entry) ? entry.clone({ agent: visit(entry.agent) }) : visit(entry as AnyAgent)));
    return clone;
  };
  const governed = visit(agent) as TAgent;
  const reached = new Set([...clones.keys()].map((original) => original.name));
  if (typeof options.slots !== "string") for (const name of Object.keys(options.slots)) if (name !== "default" && !reached.has(name)) gov.log(`unreached\u0000${name}`, "slot_unreached", { name, slot: options.slots[name] });
  return governed;
}

/**
 * A stream returned out of `ap.run` stays one run: the session is held now and released when the stream completes,
 * with the error's class if it fails. `started` is what `run(agent, input, { stream: true })` returns.
 */
export async function heldStream<TStream extends { completed: Promise<unknown>; error?: unknown }>(session: RunSession, started: Promise<TStream> | TStream): Promise<TStream> {
  const release = session.hold();
  let stream: TStream;
  try {
    stream = await started;
  } catch (error) {
    release({ errorClass: classifyError(error) });
    throw error;
  }
  stream.completed.then(
    () => release(stream.error ? { errorClass: classifyError(stream.error) } : {}),
    (error: unknown) => release({ errorClass: classifyError(error) }),
  );
  return stream;
}
