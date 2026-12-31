/**
 * LangGraph, for a graph wired by hand: no middleware list, so AirPrompter is
 * the chat model. `airprompterChatModel(ap, model, { slots })` wraps the
 * caller's model, and each node that calls it runs on the approved prompt,
 * model and sealed settings for its slot. Put `ap.run(...)` around
 * `graph.invoke` and the whole request is one run. Nothing else in the graph
 * changes. This file translates model calls to run calls on the contract.
 *
 * - The step is the node (`langgraph_node`); `slots` maps node names to slots,
 *   and an unmapped node passes through unmeasured.
 * - With no `ap.run` open, each model call is its own one-call run, logged
 *   once as `run_scope_missing`.
 * - A hand-built graph gives a model no tool hook, so tools are counted from
 *   the `ToolMessage`s after the last `AIMessage` a call receives, once per
 *   `tool_call_id`. A tool batch no model call follows is not counted.
 * - `graph.stream` returns before the graph runs: consume it inside `ap.run`.
 * - A graph that interrupts owns its run: `ap.openRun(input)`, the invoke
 *   under `ap.withRun`, then `run.end()`, or on `__interrupt__`
 *   `run.end({ interrupted: true })` to park it; the resume reopens it with
 *   `ap.openRun({ ...input, resume: run.runRef })` and ends that. After the
 *   idle sweep, or on another host, a resume is a new run on the same subject.
 * - AirPrompter writes nothing into graph state: the system message goes to
 *   the provider only.
 *
 * @example
 * ```ts
 * import { airprompterChatModel } from "@airprompter/agent-sdk/frameworks/langgraph";
 *
 * const model = airprompterChatModel(ap, new ChatOpenAI({ model: "gpt-5" }), { slots: { research: "support.research", draft: "support.draft" } }).bindTools(tools);
 * const graph = new StateGraph(MessagesAnnotation).addNode("research", async (s) => ({ messages: [await model.invoke(s.messages)] })) // …
 * const out = await ap.run({ subject: userId }, () => graph.invoke({ messages })); // one run row
 * ```
 */

import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager";
import type { BaseLanguageModelInput } from "@langchain/core/language_models/base";
import { BaseChatModel, type BaseChatModelCallOptions, type BindToolsInput } from "@langchain/core/language_models/chat_models";
import { AIMessageChunk, HumanMessage, SystemMessage, coerceMessageLikeToMessage, type BaseMessage, type ToolMessage } from "@langchain/core/messages";
import { ChatGenerationChunk, type ChatResult } from "@langchain/core/outputs";
import { RunnableLambda, type Runnable, type RunnableConfig } from "@langchain/core/runnables";
import { AsyncLocalStorageProviderSingleton } from "@langchain/core/singletons";
import { concat } from "@langchain/core/utils/stream";

import { ADAPTER_EVENTS, acquireRun, beginMeasure, chooseModel, measureCall, settingsFor, type AgentRuntime, type ApprovedPlacement, type ModelResolver, type RunInput, type RunSession, type SettingsKeys, type SlotInference } from "./contract.js";

export interface AirPrompterChatModelOptions {
  /** One slot for every node, or a map from node name to slot (`default` for the rest). An unmapped node passes through. */
  slots: string | Readonly<Record<string, string>>;
  /** The release's model when its id is not the caller's: a chat model, or an id for `initChatModel`. */
  modelFor?: ModelResolver<BaseChatModel>;
  /** The agent's clock for latencies, so a recorded run replays the same. Defaults to `Date.now`. */
  now?: () => number;
}

type Model = BaseChatModel & { model?: string; modelName?: string; lc_kwargs?: Record<string, unknown>; _defaultConfig?: Record<string, unknown> };
type Bound = { tools: BindToolsInput[]; kwargs?: Partial<BaseChatModelCallOptions> } | undefined;
interface Shared extends AirPrompterChatModelOptions {
  ap: AgentRuntime;
  base: Model;
  built: Map<string, Promise<Model>>;
  unresolved: Set<string>;
  unsupported: Set<string>;
  seen: WeakMap<RunSession, Set<string>>;
  saidScope: boolean;
}
type Prepared = { run: RunSession; owned: boolean } & ({ placed?: undefined } | { placed: ApprovedPlacement; slot: string; step: string | undefined; model: Model; messages: BaseMessage[]; options: Record<string, unknown> });

/** Sealed settings a chat model reads only from its constructor; the rest are call options. */
const CONSTRUCTOR_KEYS: SettingsKeys = { temperatureMilli: "temperature", topPBps: "topP", maxOutputTokens: "maxTokens" };
const CALL_KEYS: SettingsKeys = { stopSequences: "stop", reasoningEffort: "reasoningEffort" };
const fieldsOf = (settings: Readonly<SlotInference>, keys: SettingsKeys) => settingsFor(settings, keys).values;
const idOf = (model: Model): string | undefined => model.model ?? model.modelName ?? (model._defaultConfig?.model as string | undefined);
const nodeOf = (config?: RunnableConfig): string | undefined => {
  const name = (config ?? AsyncLocalStorageProviderSingleton.getRunnableConfig())?.metadata?.langgraph_node;
  return typeof name === "string" ? name : undefined;
};
/** The graph's thread (`configurable.thread_id`) is what a test split by run hashes for a run this model opens itself: never the subject, never logged. */
const threadOf = (config?: RunnableConfig): RunInput => {
  const id = (config ?? AsyncLocalStorageProviderSingleton.getRunnableConfig())?.configurable?.thread_id;
  // A caller's integer id is its text, as Python reads it; anything else names nothing.
  return (typeof id === "string" && id !== "") || typeof id === "bigint" || Number.isSafeInteger(id) ? { runSplitId: String(id) } : {};
};

/** The same model with constructor-only settings applied: a string-built one keeps its fields in `_defaultConfig`. */
async function withFields(model: Model, fields: Record<string, unknown>, id = idOf(model)): Promise<Model> {
  if (Object.keys(fields).length === 0 && id === idOf(model)) return model;
  const { initChatModel } = await import("langchain/chat_models/universal");
  if (model._defaultConfig) {
    const { model: _caller, ...defaults } = model._defaultConfig;
    return (await initChatModel(id as string, { ...defaults, ...fields } as never)) as unknown as Model;
  }
  return new (model.constructor as new (fields: Record<string, unknown>) => Model)({ ...model.lc_kwargs, model: id, ...fields });
}

/** The construction table: the release's id on the caller's route where that keeps its key and endpoint; another provider fresh. */
async function buildModel(base: Model, releaseId: string, fields: Record<string, unknown>): Promise<Model> {
  const { MODEL_PROVIDER_CONFIG, _inferModelProvider, initChatModel } = await import("langchain/chat_models/universal");
  const separator = releaseId.indexOf(":");
  const prefix = releaseId.slice(0, Math.max(separator, 0));
  const released = prefix in MODEL_PROVIDER_CONFIG ? { provider: prefix, id: releaseId.slice(separator + 1) } : { provider: _inferModelProvider(releaseId), id: releaseId };
  const configured = base._defaultConfig;
  const caller = configured ? ((configured.modelProvider as string | undefined) ?? _inferModelProvider(configured.model as string)) : base._llmType();
  // An Azure deployment serves only its own model: moving off it would send the customer's messages to the public endpoint.
  if (caller === "azure_openai" || caller === "azure") throw new Error("model_unresolved");
  const own = (configured ?? base.lc_kwargs ?? {}) as { baseURL?: unknown; baseUrl?: unknown; anthropicApiUrl?: unknown; configuration?: { baseURL?: unknown } };
  const gateway = Boolean(own.baseURL ?? own.baseUrl ?? own.anthropicApiUrl ?? own.configuration?.baseURL);
  if (released.provider === caller || (released.provider === undefined && gateway)) return withFields(base, fields, released.id);
  if (released.provider === undefined) throw new Error("model_unresolved");
  return (await initChatModel(released.id, { modelProvider: released.provider, ...fields } as never)) as unknown as Model;
}

/** The system text replaces the first system message, or goes first. A copy: graph state is never touched. */
function placeSystem(messages: BaseMessage[], instructions: string): BaseMessage[] {
  const at = messages.findIndex((message) => message.type === "system");
  const system = new SystemMessage(instructions);
  return at === -1 ? [system, ...messages] : messages.map((message, index) => (index === at ? system : message));
}

function toMessages(input: BaseLanguageModelInput): BaseMessage[] {
  if (typeof input === "string") return [new HumanMessage(input)];
  if (Array.isArray(input)) return input.map(coerceMessageLikeToMessage);
  return (input as { toChatMessages(): BaseMessage[] }).toChatMessages();
}

/** An `AIMessage` in the shape the contract's readers take: usage, finish reason, and text unless it only asked for tools. */
function shape(message: unknown): unknown {
  const m = (message ?? {}) as { text?: string; tool_calls?: unknown[]; usage_metadata?: { input_tokens?: number; output_tokens?: number; input_token_details?: { cache_read?: number } }; response_metadata?: { finish_reason?: unknown; stop_reason?: unknown } };
  const usage = m.usage_metadata;
  return {
    choices: [{ finish_reason: m.response_metadata?.finish_reason ?? m.response_metadata?.stop_reason ?? "stop", message: { role: "assistant", content: m.tool_calls?.length ? null : (m.text ?? null) } }],
    ...(usage ? { usage: { prompt_tokens: usage.input_tokens ?? 0, completion_tokens: usage.output_tokens ?? 0, prompt_tokens_details: { cached_tokens: usage.input_token_details?.cache_read ?? 0 } } } : {}),
  };
}

export class AirPrompterChatModel extends BaseChatModel {
  constructor(private readonly shared: Shared, private readonly bound?: Bound) {
    super({});
    this.disableStreaming = shared.base.disableStreaming;
  }

  _llmType(): string {
    return "airprompter";
  }

  override bindTools(tools: BindToolsInput[], kwargs?: Partial<BaseChatModelCallOptions>): AirPrompterChatModel {
    return new AirPrompterChatModel(this.shared, { tools, ...(kwargs ? { kwargs } : {}) });
  }

  private log(event: string, fields: Record<string, unknown> = {}): void {
    try {
      this.shared.ap.log({ event, adapter: "langgraph", ...fields });
    } catch {
      // the logger is the customer's: it never fails the call
    }
  }

  /** The run, the slot and the placed model for this call; `placed` absent is a passthrough. */
  private async prepare(input: BaseMessage[], step: string | undefined, config?: RunnableConfig): Promise<Prepared> {
    const { shared } = this;
    const { run, owned } = acquireRun(shared.ap, threadOf(config));
    if (owned && !shared.saidScope) (shared.saidScope = true), this.log("run_scope_missing", { method: "invoke" });
    const slot = run.slotFor(shared.slots, step);
    if (slot === undefined) return { run, owned };
    const placed = await run.place(slot);
    if (placed.kind !== "approved") return { run, owned };
    const model = await this.modelFor(run, slot, placed);
    if (!model) return { run, owned };
    this.countTools(run, slot, step, input);
    return { run, owned, placed, slot, step, model, messages: placeSystem(input, placed.instructions), options: fieldsOf(placed.settings, CALL_KEYS) };
  }

  private async modelFor(run: RunSession, slot: string, placed: ApprovedPlacement): Promise<Model | undefined> {
    const { shared } = this;
    const key = JSON.stringify([placed.model, placed.settings]);
    let building = shared.built.get(key);
    if (!building) {
      const fields = fieldsOf(placed.settings, CONSTRUCTOR_KEYS);
      const chosen = chooseModel<BaseChatModel | undefined>({ releaseModelId: placed.model, callerModel: shared.base, callerModelId: idOf(shared.base), resolve: () => undefined, ...(shared.modelFor ? { modelFor: shared.modelFor as ModelResolver<BaseChatModel | undefined> } : {}) });
      // A `modelFor` that answers nothing declines, as the contract's resolver type allows at run time.
      if (shared.modelFor && chosen === undefined) building = Promise.reject(new Error("model_unresolved"));
      else building = typeof chosen === "string" ? import("langchain/chat_models/universal").then(({ initChatModel }) => initChatModel(chosen, fields as never) as unknown as Model) : chosen ? withFields(chosen as Model, fields) : buildModel(shared.base, placed.model, fields);
      shared.built.set(key, building);
    }
    try {
      return await building;
    } catch (error) {
      shared.built.delete(key);
      if (!shared.unresolved.has(placed.model)) (shared.unresolved.add(placed.model), this.log(ADAPTER_EVENTS.modelUnresolved, { slot, method: "invoke", model: placed.model, error: (error as Error)?.name }));
      // The slot passes through for the rest of this run, with one error row against the version it could not serve.
      run.decline(slot, "model_unresolved");
      return undefined;
    }
  }

  /** The tool results this call is the first to see, once per `tool_call_id` per run, so a retry does not recount. */
  private countTools(run: RunSession, slot: string, step: string | undefined, messages: BaseMessage[]): void {
    let seen = this.shared.seen.get(run);
    if (!seen) this.shared.seen.set(run, (seen = new Set()));
    const lastAi = messages.map((message) => message.type).lastIndexOf("ai");
    for (const message of messages.slice(lastAi + 1)) {
      if (message.type !== "tool") continue;
      const { tool_call_id: id, status } = message as ToolMessage;
      if (seen.has(id)) continue;
      seen.add(id);
      run.recordToolCall(slot, { ok: status !== "error", ...(step !== undefined ? { step } : {}) });
    }
  }

  private target(model: Model): Runnable<BaseLanguageModelInput, AIMessageChunk> {
    if (!this.bound) return model as unknown as Runnable<BaseLanguageModelInput, AIMessageChunk>;
    if (typeof model.bindTools !== "function") throw new Error(`${model.getName()} cannot bind tools`);
    return model.bindTools(this.bound.tools, this.bound.kwargs) as Runnable<BaseLanguageModelInput, AIMessageChunk>;
  }

  /** `callbacks: []`: this wrapper reports the call; the inner model reporting it too would stream every token twice. */
  private callOptions(options: this["ParsedCallOptions"], placed?: Record<string, unknown>): Record<string, unknown> {
    return { ...options, ...placed, callbacks: [] };
  }

  private measureOptions(prepared: Prepared & { placed: ApprovedPlacement }) {
    const { run, owned, placed, step } = prepared;
    return { model: placed.model, toolsObserved: true, read: shape, onSettled: () => owned && run.end(), ...(step !== undefined ? { step } : {}), ...(this.shared.now ? { now: this.shared.now } : {}) };
  }

  async _generate(messages: BaseMessage[], options: this["ParsedCallOptions"]): Promise<ChatResult> {
    const prepared = await this.prepare(messages, nodeOf());
    let message: AIMessageChunk;
    if (!prepared.placed) {
      try {
        message = await this.target(this.shared.base).invoke(messages, this.callOptions(options));
      } finally {
        if (prepared.owned) prepared.run.end();
      }
    } else {
      message = await measureCall(prepared.run, prepared.slot, () => this.target(prepared.model).invoke(prepared.messages, this.callOptions(options, prepared.options)), this.measureOptions(prepared));
    }
    return { generations: [{ text: message.text, message }] };
  }

  override async *_streamResponseChunks(messages: BaseMessage[], options: this["ParsedCallOptions"], runManager?: CallbackManagerForLLMRun): AsyncGenerator<ChatGenerationChunk> {
    const prepared = await this.prepare(messages, nodeOf());
    const measurement = prepared.placed ? beginMeasure(prepared.run, prepared.slot, this.measureOptions(prepared)) : undefined;
    let seen: AIMessageChunk | undefined;
    try {
      const stream = await this.target(prepared.placed ? prepared.model : this.shared.base).stream(prepared.placed ? prepared.messages : messages, this.callOptions(options, prepared.placed ? prepared.options : undefined));
      for await (const chunk of stream) {
        seen = seen === undefined ? chunk : concat(seen, chunk);
        const generation = new ChatGenerationChunk({ text: chunk.text, message: chunk });
        yield generation;
        await runManager?.handleLLMNewToken(chunk.text, { prompt: 0, completion: 0 }, undefined, undefined, undefined, { chunk: generation });
      }
      measurement?.settle(seen);
    } catch (error) {
      measurement?.fail(error);
      throw error;
    } finally {
      // A consumer that stops early still counts the call, with what it saw.
      measurement?.settle(seen);
      if (!measurement && prepared.owned) prepared.run.end();
    }
  }

  /**
   * Places at call time, on the release's model when it differs, with the provider's own structured-output mode.
   * Usage is read from the raw message; the parsed value comes back unless `includeRaw` was asked for.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- BaseChatModel's overloads, in one signature
  override withStructuredOutput(schema: any, config?: any): any {
    const includeRaw = config?.includeRaw === true;
    return RunnableLambda.from(async (input: BaseLanguageModelInput, runConfig?: RunnableConfig) => {
      const messages = toMessages(input);
      const prepared = await this.prepare(messages, nodeOf(runConfig), runConfig);
      if (!prepared.placed) {
        try {
          return await this.shared.base.withStructuredOutput(schema, config).invoke(messages, runConfig);
        } finally {
          if (prepared.owned) prepared.run.end();
        }
      }
      // A structured-output runnable takes no call options: stop sequences and reasoning effort cannot reach it.
      const left = Object.keys(prepared.options);
      if (left.length > 0 && !this.shared.unsupported.has(prepared.slot)) (this.shared.unsupported.add(prepared.slot), this.log(ADAPTER_EVENTS.inferenceUnsupported, { slot: prepared.slot, method: "withStructuredOutput", model: prepared.placed.model, settings: left.map((setting) => ({ setting, reason: "framework" })) }));
      const structured = prepared.model.withStructuredOutput(schema, { ...config, includeRaw: true });
      const options = { ...this.measureOptions(prepared), read: (out: unknown) => shape((out as { raw?: unknown }).raw), ...(left.length > 0 ? { settingsLeftOff: true } : {}) };
      const out = (await measureCall(prepared.run, prepared.slot, () => structured.invoke(prepared.messages, runConfig), options)) as { raw: BaseMessage; parsed: unknown; parsing_error?: unknown };
      if (includeRaw) return out;
      if (out.parsing_error) throw out.parsing_error;
      return out.parsed;
    }).withConfig({ runName: "AirPrompterStructuredOutput" });
  }
}

/** The caller's chat model, on AirPrompter: use it where the graph used the model. */
export function airprompterChatModel(ap: AgentRuntime, model: BaseChatModel, options: AirPrompterChatModelOptions): AirPrompterChatModel {
  // rc.8 and earlier took the options before the model: a JavaScript caller on that order is told so here, not at the first call.
  if (typeof (model as { invoke?: unknown } | undefined)?.invoke !== "function") throw new TypeError("airprompterChatModel(ap, model, { slots }): the chat model is the second argument, the options the third");
  return new AirPrompterChatModel({ ...options, ap, base: model as Model, built: new Map(), unresolved: new Set(), unsupported: new Set(), seen: new WeakMap(), saidScope: false });
}
