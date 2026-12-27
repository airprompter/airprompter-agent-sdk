/**
 * LangChain middleware: one line in `createAgent`, and the agent runs on the
 * approved prompt, model and sealed settings, with one request counted as one
 * run however many model and tool calls it makes. This file translates hooks
 * to run calls on the contract. It renders nothing, assigns nothing, and reads
 * no release.
 *
 * Middleware has no scope that spans its hooks, so each hook finds its run by
 * the reference kept in graph state (`airprompter_run_ref`, the one key it
 * writes, never prompt text). `slots` is one slot, or a map from an agent's
 * `name` to its slot; the name is the step, and an unmapped name passes
 * through unmeasured; an unnamed agent writes no step row. A nested agent
 * run in a tool joins the run.
 *
 * Put `airprompter(...)` last in `middleware`. The list runs outermost first,
 * so anything listed after it would see the approved text and could send it
 * to a model the release did not pin. A thrown provider error reaches the
 * caller as LangChain's `MiddlewareError`, the original in `e.cause`. A resume
 * after the idle sweep, or on another host, is a new run on the same subject.
 * With `ownPrompt`, text a middleware before it added to the system message stays.
 *
 * @example
 * ```ts
 * import { airprompter } from "@airprompter/agent-sdk/frameworks/langchain";
 *
 * const agent = createAgent({ model: "openai:gpt-5", tools, middleware: [airprompter(ap, { slots: "support-reply" })] });
 * await agent.invoke({ messages }, { context: { airprompter: { subject: userId } } }); // the subject decides the arm
 * ```
 */

import { AIMessage, ToolInvocationError, SystemMessage, ToolMessage, createMiddleware, initChatModel } from "langchain";
import { MODEL_PROVIDER_CONFIG, _inferModelProvider } from "langchain/chat_models/universal";
import type { AgentMiddleware } from "langchain";
import { AsyncLocalStorageProviderSingleton } from "@langchain/core/singletons";
import { z } from "zod";
import { ADAPTER_EVENTS, classifyError, classifyResult, normalizeUsage, placeFilled, settingsFor, swapOwnPrompt } from "../contract.js";
import type { AgentRuntime, ModelResolver, Placement, RunInput, RunSession, SlotInference } from "../contract.js";
import { PromptToolError, buildTool, callersOf, checkTools, isBubbleUp, refusal, sayFailed } from "./tools.js";
import type { CallKey, CallModel, PromptTool, ToolCall } from "./tools.js";

export type { PromptTool } from "./tools.js";

export interface AirPrompterMiddlewareOptions {
  /** The slot every agent runs on, or a map from an agent's `name` to its slot (`default` for the rest). */
  slots: string | Readonly<Record<string, string>>;
  /** The agent's own prompt: the whole `systemPrompt` given to `createAgent` (a string or a `SystemMessage`), or in LangSmith Managed Agents the text of `instructions.md`; or a map of them keyed like `slots`. Give it as one text block: a `SystemMessage` with several is never matched. Found exactly once, the approved text replaces it alone and what a middleware before this one added stays; otherwise the whole message, as unset. LangChain never says which part is the agent's own. */
  ownPrompt?: string | SystemMessage | Readonly<Record<string, string | SystemMessage>>;
  /** Prompts of this agent the model may call as tools, by tool name. Every agent built with this middleware gets them. */
  tools?: Readonly<Record<string, PromptTool>>;
  /** The chat model prompt tools run on, or a sync function of the runtime context answering one (a key per customer). Without it they run on the agent's own, held in this process for up to an hour while a call waits (the newest 1,000 approvals): an approval that may take longer, outlive a restart or be answered by another replica needs it. */
  toolModel?: object | ((context: any) => object | undefined);
  /** Builds the run's input from the agent's context and state, by default from `context.airprompter`. Read again before each model call, so tags a classifier step wrote to state reach a later slot. */
  input?: (context: unknown, state: Record<string, unknown>) => RunInput;
  /** LangChain hands a middleware only the context keys it declares, so `input` sees only the keys listed here. */
  contextSchema?: { shape: z.ZodRawShape };
  /** Likewise for state: the keys `input` reads from it. */
  stateSchema?: { shape: z.ZodRawShape };
  /** Maps the release's model id onto a chat model, or an id for `initChatModel`; undefined declines. */
  modelFor?: ModelResolver<unknown>;
  /** The agent's clock, for latencies. */
  now?: () => number;
}

type Approved = Extract<Placement, { kind: "approved" }>;
type RuntimeLike = { context?: unknown; configurable?: { thread_id?: unknown } };
type StateLike = { airprompter_run_ref?: string } & Record<string, unknown>;
type ModelLike = { model?: string; modelName?: string; lc_kwargs?: Record<string, unknown>; _defaultConfig?: Record<string, unknown>; _llmType?: () => string; constructor: new (fields: Record<string, unknown>) => unknown };

/** Sealed settings a chat model reads only from its constructor (passed as `modelSettings` they never reach the wire), and those it takes per call. */
const FIELD_KEYS = { temperatureMilli: "temperature", topPBps: "topP", maxOutputTokens: "maxTokens" } as const;
const CALL_KEYS = { stopSequences: "stop", reasoningEffort: "reasoningEffort" } as const;
const fieldsOf = (settings: SlotInference) => settingsFor(settings, FIELD_KEYS).values;

function withoutModel(config: Record<string, unknown>): Record<string, unknown> {
  const { model: _model, ...defaults } = config;
  return defaults;
}

/** A release id may name its provider, as `initChatModel` reads it. Worked out without building a model, which needs a key. */
function parseModelId(id: string): { provider: string | undefined; id: string } {
  const separator = id.indexOf(":");
  const prefix = id.slice(0, Math.max(separator, 0));
  if (prefix in MODEL_PROVIDER_CONFIG) return { provider: prefix, id: id.slice(separator + 1) };
  return { provider: _inferModelProvider(id), id };
}

function providerOf(model: ModelLike): string | undefined {
  const configured = model._defaultConfig;
  if (!configured) return model._llmType?.();
  return (configured.modelProvider as string | undefined) ?? _inferModelProvider(configured.model as string);
}

/** Whether the caller set its own endpoint, as a gateway does. An id no provider claims can only run there. */
function hasOwnEndpoint(model: ModelLike): boolean {
  const fields = (model._defaultConfig ?? model.lc_kwargs ?? {}) as { baseURL?: unknown; baseUrl?: unknown; anthropicApiUrl?: unknown; configuration?: { baseURL?: unknown }; clientOptions?: { baseURL?: unknown } };
  return Boolean(fields.baseURL ?? fields.baseUrl ?? fields.anthropicApiUrl ?? fields.configuration?.baseURL ?? fields.clientOptions?.baseURL);
}

/** The model that runs this placement. The release's model wins, and approved text never runs on another. */
async function buildModel(model: ModelLike, placed: Approved): Promise<unknown> {
  const fields = fieldsOf(placed.settings);
  const released = parseModelId(placed.model);
  const configured = model._defaultConfig;
  const caller = providerOf(model);
  const sameId = (model.model ?? model.modelName ?? configured?.model) === released.id;
  if (sameId && Object.keys(fields).length === 0) return model;
  const keepRoute = () => {
    // A string-built model keeps its fields in `_defaultConfig`, so rebuilding from `lc_kwargs` would silently drop them.
    if (configured) return initChatModel(released.id, { ...withoutModel(configured), ...(caller ? { modelProvider: caller } : {}), ...fields } as never);
    return new model.constructor({ ...model.lc_kwargs, model: released.id, ...fields });
  };
  if (sameId) return keepRoute();
  // An Azure deployment is a private route, and it serves only its own model. Moving off it would send the customer's messages to the public endpoint.
  if (caller === "azure_openai") throw new Error("model_unresolved");
  // The caller's key and base URL stay on its own provider, so a gateway is not bypassed.
  if (released.provider === caller) return keepRoute();
  if (released.provider === undefined) {
    if (hasOwnEndpoint(model)) return keepRoute();
    throw new Error("model_unresolved");
  }
  // Another provider takes nothing of the caller's: `_defaultConfig` holds `modelProvider`, and keeping it sent a Claude id down the OpenAI path.
  return initChatModel(released.id, { modelProvider: released.provider, ...fields } as never);
}

/** The config LangChain runs the hook in, with the caller's whole context: a middleware is handed only the keys it declares. */
const runConfig = () => (AsyncLocalStorageProviderSingleton.getRunnableConfig() ?? {}) as { metadata?: { lc_agent_name?: unknown }; configurable?: { thread_id?: unknown }; context?: unknown };

/** The `name` given to `createAgent`, which LangChain carries in the run's config: the slot map's key and the step. */
function agentName(): string | undefined {
  const name = runConfig().metadata?.lc_agent_name;
  return typeof name === "string" ? name : undefined;
}

type MessageLike = { usage_metadata?: Record<string, unknown> & { input_token_details?: { cache_read?: unknown } }; response_metadata?: { finish_reason?: unknown; stop_reason?: unknown }; tool_calls?: Array<{ id?: string; name: string }>; id?: string; text?: unknown };

/** With `responseFormat` the handler answers { structuredResponse, messages }. */
const messageOf = (result: unknown) => ((result as { messages?: unknown[] }).messages?.[0] ?? result) as MessageLike;

/** What one answered call adds to the run: usage (LangChain counts cached tokens inside input_tokens, as OpenAI does), a finish that is an error, the text for checks. */
function measured(message: MessageLike) {
  const usage = message.usage_metadata;
  const errorClass = classifyResult({ stop_reason: message.response_metadata?.finish_reason ?? message.response_metadata?.stop_reason });
  return {
    usage: normalizeUsage(usage ? { usage: { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, input_tokens_details: { cached_tokens: usage.input_token_details?.cache_read } } } : undefined),
    ...(errorClass ? { errorClass } : {}),
    ...(!message.tool_calls?.length && typeof message.text === "string" ? { outputText: message.text } : {}),
  };
}

// The field is unknown, because a schema here would reject the caller's request over a bad subject. `softInput` reads it.
const contextSchema = z.object({ airprompter: z.unknown().optional() });

/** What is usable from `context.airprompter`. A bad field is dropped, and bad tags end at the session's own check. */
function softInput(value: unknown): RunInput {
  const input = (typeof value === "object" && value !== null ? value : {}) as { subject?: unknown; tags?: unknown; variables?: unknown };
  const isRecord = (field: unknown): field is Record<string, never> => typeof field === "object" && field !== null;
  const isValue = ([, field]: [string, unknown]) => field === null || ["string", "number", "boolean"].includes(typeof field);
  return {
    ...(typeof input.subject === "string" ? { subject: input.subject } : {}),
    ...(isRecord(input.tags) ? { tags: input.tags } : {}),
    ...(isRecord(input.variables) ? { variables: Object.fromEntries(Object.entries(input.variables).filter(isValue)) } : {}),
  };
}

// Ids only: the run reference names versions and the run, never prompt text (rule 6).
const stateSchema = z.object({ airprompter_run_ref: z.string().optional() });

/** What a middleware and the copies serving its prompt tools share: built models and what was logged once. */
const sharedState = () => ({ built: new WeakMap<object, Map<string, Promise<unknown>>>(), unresolved: new Set<string>(), missed: new Set<string>() });

export function airprompter(ap: AgentRuntime, options: AirPrompterMiddlewareOptions): AgentMiddleware {
  return governed(ap, options, sharedState());
}

/** Whether a prompt's own tool ran before this process resumed it. A rejected call reads as an error too: that is an error among the latest answers, which this process would have seen run. */
const actedBefore = (messages: unknown[]) => {
  const latest = messages.map((message) => AIMessage.isInstance(message)).lastIndexOf(true);
  return messages.some((message, at) => ToolMessage.isInstance(message) && (at < latest || message.status !== "error"));
};

/** `call` is set on the copy that serves one prompt tool call: it has no caller's prompt to pass through to, so it stops. */
function governed(ap: AgentRuntime, options: AirPrompterMiddlewareOptions, shared: ReturnType<typeof sharedState>, call?: ToolCall): AgentMiddleware {
  const { slots, toolModel } = options;
  if (toolModel !== undefined && typeof toolModel !== "function" && (typeof toolModel !== "object" || toolModel === null)) throw new TypeError("airprompter: toolModel takes a chat model, or a function of the runtime context that answers one");
  const now = options.now ?? Date.now;
  const { built, unresolved, missed } = shared;
  // Read once, here: a value that is not text fails construction, never an approved call. A plain message or text block (by its `role` or `type`) is no map of agents.
  const textOf = (value: unknown): string => {
    if (typeof value === "string" || (SystemMessage.isInstance(value) && typeof value.text === "string")) return typeof value === "string" ? value : value.text;
    throw new TypeError("airprompter: ownPrompt takes the agent's own prompt (a string or a SystemMessage) or a map of them by agent name, not a plain message object: pass its text");
  };
  const given = options.ownPrompt;
  const own = given === undefined ? undefined : typeof given === "object" && given !== null && !Array.isArray(given) && !SystemMessage.isInstance(given) && !/^(system|developer|user|human|assistant|ai|tool|text)$/.test(String((given as Record<string, unknown>).role || (given as Record<string, unknown>).type)) ? new Map(Object.entries(given).map(([name, value]) => [name, textOf(value)])) : textOf(given);
  const systemFor = (received: unknown, placed: Approved, slot: string, step: string | undefined): SystemMessage => {
    // A map is read like `slots`: the agent's name, else `default`; no entry is as unset.
    const mine = own instanceof Map ? own.get(step !== undefined && own.has(step) ? step : "default") : own;
    if (mine === undefined) return new SystemMessage(placed.instructions);
    const swapped = swapOwnPrompt(SystemMessage.isInstance(received) ? received.content : "", mine, placed.instructions);
    // A fresh message, never `received`'s fields: its `lc_kwargs` hold the caller's prompt, which traces would show.
    if ("content" in swapped) return new SystemMessage({ content: swapped.content } as never);
    // Blank, not found or more than once: the whole message, never the own prompt beside the approved, said once per slot and reason.
    if (!missed.has(`${slot}\0${swapped.miss}`) && missed.add(`${slot}\0${swapped.miss}`)) ap.log({ event: ADAPTER_EVENTS.ownPromptNotFound, adapter: "langchain", slot, method: "wrapModelCall", reason: swapped.miss });
    return new SystemMessage(placed.instructions);
  };

  const inputOf = (runtime: RuntimeLike | undefined, state: StateLike): RunInput => {
    const threadId = runtime?.configurable?.thread_id;
    const conversation = typeof threadId === "string" ? { conversationId: threadId } : {};
    if (options.input) return { ...conversation, ...options.input(runtime?.context, state) };
    return { ...conversation, ...softInput((runtime?.context as { airprompter?: unknown } | undefined)?.airprompter) };
  };

  // Rule 3: the run this hook is inside, else get-or-create on the reference in state, with the input, so a run
  // reopened after a sweep keeps its subject and arm. The middleware is shared across requests and holds no session.
  const findRun = (state: StateLike, runtime: RuntimeLike | undefined): RunSession => {
    const current = ap.currentRun();
    if (current) return current;
    const { airprompter_run_ref: resume } = state;
    return ap.openRun({ ...inputOf(runtime, state), ...(resume ? { resume } : {}) });
  };

  const modelFor = async (model: ModelLike, placed: Approved, run: RunSession, slot: string): Promise<unknown> => {
    let perPlacement = built.get(model);
    if (!perPlacement) built.set(model, (perPlacement = new Map()));
    const key = JSON.stringify([placed.model, placed.settings]);
    let building = perPlacement.get(key);
    if (!building) {
      const viaModelFor = async () => {
        const chosen = options.modelFor!(placed.model, model);
        if (chosen === undefined || chosen === null) throw new Error("model_unresolved");
        return typeof chosen === "string" ? initChatModel(chosen, fieldsOf(placed.settings) as never) : chosen;
      };
      perPlacement.set(key, (building = options.modelFor ? viaModelFor() : buildModel(model, placed)));
    }
    try {
      return await building;
    } catch (error) {
      perPlacement.delete(key);
      if (!unresolved.has(`${slot}\0${placed.model}`)) {
        unresolved.add(`${slot}\0${placed.model}`);
        ap.log({ event: ADAPTER_EVENTS.modelUnresolved, adapter: "langchain", slot, method: "wrapModelCall", model: placed.model, error: (error as Error).name });
      }
      // The slot passes through for the rest of this run, with one error row against the version it could not serve.
      run.decline(slot, "model_unresolved");
      return null;
    }
  };

  const specs = new Map(options.tools ? checkTools(options.tools, slots) : []);
  /** The tool as listed, or, with a `model`, for one call: its agent runs on this middleware bound to its slot and variables, with no tools of its own. */
  const toolFor = (name: string, on?: CallModel) => buildTool(ap, name, specs.get(name)!, (slot, toolCall) => governed(ap, { slots: slot, ...(options.modelFor ? { modelFor: options.modelFor } : {}), now }, shared, toolCall), on);
  const tools = [...specs.keys()].map((name) => toolFor(name));
  /** Each prompt tool call in a message, as its model is looked up. */
  const callsOf = (run: RunSession, message: MessageLike | undefined): CallKey[] => {
    const asked = (message?.tool_calls ?? []).filter(({ name }) => specs.has(name));
    const { runId } = run as { runId?: string };
    const thread = runConfig().configurable?.thread_id;
    return asked.map(({ id }) => ({ thread, call: id, message: message!.id, run: runId }));
  };
  /** Holds the model that asked for a prompt tool, as this request came with it, for that call alone. */
  const answered = <T>(run: RunSession, model: object, result: T): T => {
    if (toolModel === undefined) for (const key of callsOf(run, messageOf(result))) callersOf(ap).keep(now(), key, model);
    return result;
  };
  const letGo = (run: RunSession, state: StateLike) => {
    if (specs.size > 0) for (const message of (state.messages ?? []) as MessageLike[]) for (const key of callsOf(run, message)) callersOf(ap).drop(now(), key);
  };
  /** The model a prompt tool call runs on, or none, with what the log adds. `toolModel` decides alone when given. */
  const modelOf = (run: RunSession, state: StateLike, id: string | undefined): CallModel & { stop?: (paused: boolean) => void } => {
    if (toolModel === undefined) {
      const asked = [...((state.messages ?? []) as MessageLike[])].reverse().find((message) => message.tool_calls?.some((each) => each.id === id));
      const key = callsOf(run, asked).find(({ call }) => call === id);
      const model = key && callersOf(ap).start(now(), key);
      return model ? { model, stop: (paused) => callersOf(ap).stop(now(), key!, model, paused) } : {};
    }
    try {
      const given = (typeof toolModel === "function" ? (toolModel as (context: unknown) => unknown)(runConfig().context) : toolModel) as { invoke?: unknown } | undefined;
      if (typeof given?.invoke === "function") return { model: given };
      void Promise.resolve(given).catch(() => {}); // a promise is no model, and its rejection is nobody's
      return { why: { error: "not_a_chat_model" } };
    } catch (error) {
      // Its text may name a customer or a key: the class alone is logged.
      return { why: { error: (error as Error | null)?.name } };
    }
  };
  // With prompt tools, the run's variables serve several prompts, so each takes those it declares.
  const fill = call?.fill ?? (tools.length > 0 ? { values: {}, wins: [] } : undefined);
  /** Two tools of one name are a mistake in the agent's code, which LangChain refuses in words that blame this middleware. */
  const refuseTwins = ({ tools: offered = [] }: { tools?: Array<{ name?: string }> }) => {
    for (const name of specs.keys()) if (offered.filter((entry) => entry.name === name).length > 1) throw new TypeError(`airprompter: this agent has another tool named "${name}": rename it, or the one in airprompter's tools`);
  };

  return createMiddleware({
    name: "AirPrompter",
    ...(tools.length > 0 ? { tools } : {}),
    contextSchema: options.contextSchema ? contextSchema.extend(options.contextSchema.shape) : contextSchema,
    stateSchema: options.stateSchema ? stateSchema.extend(options.stateSchema.shape) : stateSchema,
    beforeAgent: (state: StateLike, runtime: unknown) => {
      // Always a new run, or the enclosing one: a resume re-enters at the interrupted node and this hook does not fire.
      const run = ap.currentRun() ?? ap.openRun(inputOf(runtime as RuntimeLike, state));
      return { airprompter_run_ref: run.runRef };
    },
    wrapModelCall: async (request: never, handler: (request: never) => Promise<never>) => {
      const { state, runtime, model, modelSettings, systemMessage } = request as unknown as { state: StateLike; runtime?: RuntimeLike; model: ModelLike; modelSettings?: Record<string, unknown>; systemMessage?: unknown };
      if (call) {
        call.acted ||= actedBefore((state.messages ?? []) as unknown[]);
        call.spend();
      }
      const run = findRun(state, runtime);
      const step = agentName();
      const slot = run.slotFor(slots, step);
      refuseTwins(request);
      letGo(run, state);
      const passThrough = async (reason: string) => {
        if (call) throw new PromptToolError(reason);
        return answered(run, model, await handler(request));
      };
      // An unmapped agent passes through unmeasured.
      if (slot === undefined) return passThrough("slot_not_in_release");
      // A custom `input` reads graph state: tags a classifier step set reach a slot not yet placed. Pinned slots stay.
      if (options.input) {
        try {
          const { tags } = options.input(runtime?.context, state);
          if (tags) run.setTags(tags);
        } catch {
          // The caller's function never fails the call.
        }
      }
      const placed = await placeFilled(run, slot, fill);
      if (placed.kind !== "approved") return ap.withRun(run, () => passThrough(placed.reason));
      const approvedModel = await modelFor(model, placed, run, slot);
      if (!approvedModel) return ap.withRun(run, () => passThrough("model_unresolved"));
      const override = { ...(request as object), model: approvedModel, systemMessage: systemFor(systemMessage, placed, slot, step), modelSettings: { ...modelSettings, ...settingsFor(placed.settings, CALL_KEYS).values } };
      const started = now();
      const base = { model: placed.model, toolsObserved: true, ...(step ? { step } : {}) };
      try {
        const result = await ap.withRun(run, () => handler(override as never));
        run.recordModelCall(slot, { ...base, latencyMs: Math.max(0, now() - started), ...measured(messageOf(result)) });
        return answered(run, model, result);
      } catch (error) {
        // No `end` here: an outer retry middleware calls this hook again. A failed run reaches the console through the sweep.
        if (!isBubbleUp(error)) run.recordModelCall(slot, { ...base, latencyMs: Math.max(0, now() - started), errorClass: classifyError(error) });
        throw error;
      }
    },
    // The reference grows as slots pin, and wrapModelCall cannot write state: saved here, before an approval interrupt.
    afterModel: (state: StateLike, runtime: unknown) => ({ airprompter_run_ref: findRun(state, runtime as RuntimeLike).runRef }),
    wrapToolCall: async (request: never, handler: (request: never) => Promise<never>) => {
      const { state, runtime, toolCall } = request as unknown as { state: StateLike; runtime?: RuntimeLike; toolCall: ConstructorParameters<typeof ToolInvocationError>[1] & { id?: string } };
      const run = findRun(state, runtime);
      const step = agentName();
      const slot = run.slotFor(slots, step);
      const spec = specs.get(toolCall.name);
      if (call) call.acted = true;
      const count = (ok: boolean) => slot !== undefined && run.recordToolCall(slot, { ok, ...(step ? { step } : {}) });
      try {
        // Inside the run's scope, so a nested agent in this tool joins it.
        const result = await ap.withRun(run, async () => {
          if (!spec) return handler(request);
          const { stop, ...on } = modelOf(run, state, toolCall.id);
          let paused = false;
          try {
            return await handler({ ...(request as object), tool: toolFor(toolCall.name, on) } as never);
          } catch (error) {
            paused = isBubbleUp(error);
            throw error;
          } finally {
            stop?.(paused);
          }
        });
        count((result as { status?: unknown }).status !== "error");
        return result;
      } catch (error) {
        // It runs again on resume, so it is not counted.
        if (isBubbleUp(error)) throw error;
        count(false);
        if (spec && ToolInvocationError.isInstance(error)) {
          // The schema refused what the model wrote, before the tool ran. LangChain's own text would show the model a stack trace.
          ap.withRun(run, () => sayFailed(ap, toolCall.name, spec, "arguments_invalid"));
          return refusal(toolCall.name, "arguments_invalid", toolCall.id) as never;
        }
        if (ToolInvocationError.isInstance(error)) throw error;
        // A plain rethrow here would turn a recoverable tool error fatal. The model sees LangChain's own text.
        const wrapped = new ToolInvocationError(error, toolCall);
        wrapped.message = `${error}\n Please fix your mistakes.`;
        throw wrapped;
      }
    },
    afterAgent: (state: StateLike, runtime: unknown) => {
      const run = findRun(state, runtime as RuntimeLike);
      // Inside a scope this agent is nested, and the run belongs to its parent, or to `ap.run`.
      if (!ap.currentRun()) run.end();
      letGo(run, state);
      return { airprompter_run_ref: run.runRef };
    },
  } as never) as unknown as AgentMiddleware;
}
