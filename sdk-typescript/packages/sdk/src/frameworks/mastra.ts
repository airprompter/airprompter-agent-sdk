/**
 * Mastra as an adapter: one processor, listed in both of an agent's processor
 * lists, puts the approved instructions, the release's model and its sealed
 * settings on every step, and counts one user request as one run across every
 * step, tool call and delegated sub-agent. `@mastra/core` is never imported:
 * the processor is typed structurally, and a test holds it to Mastra's
 * `Processor` type.
 *
 * - The same object goes in `inputProcessors` (first) and `outputProcessors`:
 *   Mastra shares one `state` per request only within one processor object.
 * - `processInput` opens the run (or joins `ap.run`, or the parent agent's
 *   run through `airprompter.active` in `requestContext`); `processInputStep`
 *   places; `processOutputStep` records each model call with its own step's
 *   usage; `processOutputResult` counts tools from the steps and ends the run,
 *   a model error with its class from the stream's error part.
 * - A tool waiting for approval parks the run and moves its reference to
 *   `airprompter.resume`. Mastra skips `processInput` on a resume, so the
 *   first hook that fires picks the run up. Left alone, the sweep ends it as
 *   interrupted. Mastra's own snapshot of a suspended run keeps its message
 *   list, approved text included: the framework's storage, not ours.
 * - Only run references enter `requestContext`, never prompt text. A
 *   processor has no around-call seam, so there is no shadow mode.
 *
 * @example
 * ```ts
 * import { Agent } from "@mastra/core/agent";
 * import { RequestContext } from "@mastra/core/request-context";
 * import { airprompterProcessor } from "@airprompter/agent-sdk/frameworks/mastra";
 *
 * const p = airprompterProcessor(ap, { slots: "support.reply" });
 * const agent = new Agent({ id: "support", name: "support", instructions: "…", model, inputProcessors: [p], outputProcessors: [p] });
 * const requestContext = new RequestContext([["airprompter.subject", userId]]);
 * await agent.generate(question, { requestContext }); // one run; requestContext.get("airprompter.runRef") files feedback
 * ```
 */

import { ADAPTER_EVENTS, chooseModel, beginMeasure, classifyError, settingsFor, type AgentRuntime, type Measurement, type ModelResolver, type RunInput, type RunSession, type SettingsKeys } from "./contract.js";

/** Mastra's `RequestContext`, structurally. */
export interface RequestContextLike {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  delete(key: string): unknown;
}

/** A Mastra model: a `LanguageModelV2`-like object, or a router id such as `"openai/gpt-5"`. */
export type MastraModelLike = string | { modelId?: string; provider?: string };

export type MastraSystemMessage = { role: "system"; content: string };
/** The fields of a processor hook's arguments this adapter reads. */
export interface MastraHookArgs {
  state: Record<string, unknown>;
  requestContext?: RequestContextLike;
  agent?: { id?: string; name?: string };
  messageList?: { clearSystemMessages?(tag?: string): unknown };
}

/** The processor, structurally: assignable to `@mastra/core`'s `Processor` (a test pins it). */
export interface MastraProcessor {
  readonly id: string;
  readonly name?: string;
  processInput(args: MastraHookArgs & { messageList: unknown }): Promise<never>;
  processInputStep(args: MastraHookArgs & { stepNumber: number; model: unknown; systemMessages?: unknown[]; modelSettings?: Record<string, unknown>; providerOptions?: Record<string, unknown> }): Promise<undefined | { systemMessages: MastraSystemMessage[]; model?: never; modelSettings?: Record<string, unknown>; providerOptions?: never }>;
  processOutputStep(args: MastraHookArgs & { messageList: unknown; stepNumber: number; finishReason?: string; usage?: unknown; text?: string; toolCalls?: unknown[] }): Promise<never>;
  processOutputStream(args: MastraHookArgs & { part: { type: string; payload?: unknown } }): Promise<never>;
  processOutputResult(args: MastraHookArgs & { messageList: unknown; result: { finishReason?: string; steps?: unknown[] } }): Promise<never>;
  processAPIError(args: MastraHookArgs & { error: unknown }): undefined;
}

export interface MastraProcessorOptions {
  /** The slot every agent runs on, or a slot per agent id (else name); `default` allowed. An agent with none passes through, unmeasured. */
  slots: string | Readonly<Record<string, string>>;
  /** The release's model as a model object or a router id, when the caller's model is not it; undefined declines. */
  modelFor?: ModelResolver<MastraModelLike | undefined>;
  /** The agent's clock for latencies, so a recorded run replays the same. Defaults to `Date.now`. */
  now?: () => number;
  /** The processor's id in Mastra's lists. Defaults to `"airprompter"`. */
  id?: string;
}

/** The `requestContext` keys: the caller's run input, and the run references this processor writes. */
export const REQUEST_CONTEXT_KEYS = { subject: "airprompter.subject", tags: "airprompter.tags", variables: "airprompter.variables", runRef: "airprompter.runRef", active: "airprompter.active", resume: "airprompter.resume" } as const;
/** Contexts this module wrote `airprompter.active` into. Mastra gives a sub-agent a copy, so finding it here means a reuse. */
const wroteActive = new WeakSet<object>();
const KEYS: SettingsKeys = { temperatureMilli: "temperature", topPBps: "topP", maxOutputTokens: "maxOutputTokens", stopSequences: "stopSequences" };

/** One request's hold on its run, kept beside Mastra's `state` and never inside it: that object is the framework's. */
interface Held {
  run: RunSession;
  owned: boolean;
  placed?: { slot: string; model: string };
  pending?: { step: number; measurement: Measurement };
  /** The request's last model error, for its class only. */
  error?: unknown;
  said: Set<string>;
}

const record = (value: unknown): Record<string, unknown> | undefined => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);

/** What is usable from `requestContext`: a bad field is dropped, and bad tags end at the session's own check. */
function inputOf(context: RequestContextLike | undefined): RunInput {
  const [subject, thread] = [context?.get(REQUEST_CONTEXT_KEYS.subject), context?.get("mastra__threadId")];
  const [tags, variables] = [record(context?.get(REQUEST_CONTEXT_KEYS.tags)), record(context?.get(REQUEST_CONTEXT_KEYS.variables))];
  return {
    ...(typeof subject === "string" ? { subject } : {}),
    ...(typeof thread === "string" ? { conversationId: thread } : {}),
    ...(tags ? { tags: tags as Record<string, string> } : {}),
    ...(variables ? { variables: Object.fromEntries(Object.entries(variables).filter(([, v]) => v === null || ["string", "number", "boolean"].includes(typeof v))) as Record<string, string> } : {}),
  };
}

/** The ids a caller's model answers to: a router id with and without its provider, an object's id and `provider/id`. */
function idsOf(model: unknown): string[] {
  if (typeof model === "string") return [model, model.slice(model.indexOf("/") + 1)];
  const { modelId, provider } = (record(model) ?? {}) as { modelId?: unknown; provider?: unknown };
  if (typeof modelId !== "string") return [];
  return typeof provider === "string" ? [modelId, `${provider.split(".")[0]}/${modelId}`] : [modelId];
}

/** Tool results in Mastra's step content: a failed tool is a `tool-result` whose output is `error-text` (or a `tool-error`). */
function toolResultsOf(steps: unknown[] | undefined): boolean[] {
  const parts = (steps ?? []).flatMap((step) => (Array.isArray(record(step)?.content) ? (record(step)!.content as unknown[]) : []));
  return parts.flatMap((part) => (record(part)?.type === "tool-result" ? [record(record(part)?.output)?.type !== "error-text"] : record(part)?.type === "tool-error" ? [false] : []));
}

export function airprompterProcessor(ap: AgentRuntime, options: MastraProcessorOptions): MastraProcessor {
  const holds = new WeakMap<object, Held>();
  // Per run, each approved text and the agent's own system messages it replaced. Mastra hands a sub-agent the parent's
  // system messages, so one this run does not place gets the parent's own back: approved text stays on its slot.
  const replaced = new WeakMap<RunSession, Map<string, unknown[]>>();
  const now = options.now ?? Date.now;
  const log = (event: string, fields: Record<string, unknown>) => {
    try {
      ap.log({ event, adapter: "mastra", ...fields });
    } catch {} // the log is the customer's
  };
  const once = (held: Held, key: string, event: string, fields: Record<string, unknown>) => !held.said.has(key) && (held.said.add(key), log(event, fields));
  const agentOf = (args: MastraHookArgs): string | undefined => args.agent?.id ?? args.agent?.name;
  const stepOf = (args: MastraHookArgs) => (agentOf(args) !== undefined ? { step: agentOf(args)! } : {});
  /** The system messages with every approved text of this run swapped back for what it replaced; undefined when none was there. */
  const restored = (run: RunSession, messages: unknown[] | undefined): unknown[] | undefined => {
    const texts = replaced.get(run);
    if (!texts || !messages?.some((m) => texts.has(record(m)?.content as string))) return undefined;
    return messages.flatMap((m) => texts.get(record(m)?.content as string) ?? [m]);
  };

  /** Rule 3 of the contract: `ap.run`'s run, else the parent agent's, else a parked run being resumed, else a new one. */
  const holdOf = (args: MastraHookArgs): Held | undefined => {
    const existing = holds.get(args.state);
    if (existing) return existing;
    try {
      const context = args.requestContext;
      const current = ap.currentRun();
      let held: Held = { run: current!, owned: false, said: new Set() };
      if (!current) {
        // A context reused after a stream nobody read still holds its old `active`: that request opens a run of its own.
        const [active, resume] = [context && !wroteActive.has(context) ? context.get(REQUEST_CONTEXT_KEYS.active) : undefined, context?.get(REQUEST_CONTEXT_KEYS.resume)];
        if (resume !== undefined) context?.delete(REQUEST_CONTEXT_KEYS.resume);
        const ref = typeof active === "string" ? active : typeof resume === "string" ? resume : undefined;
        held = { run: ap.openRun({ ...inputOf(context), ...(ref ? { resume: ref } : {}) }), owned: typeof active !== "string", said: new Set() };
        if (held.owned && context) (context.set(REQUEST_CONTEXT_KEYS.active, held.run.runRef), wroteActive.add(context));
      }
      holds.set(args.state, held);
      return held;
    } catch (error) {
      log(ADAPTER_EVENTS.placementFailed, { method: "processInput", reason: (error as Error).message });
      return undefined;
    }
  };
  const leave = (context: RequestContextLike | undefined) => context && (context.delete(REQUEST_CONTEXT_KEYS.active), wroteActive.delete(context));
  /** The latest reference, read late (rule 1): it grows as slots pin. */
  const publish = (held: Held, context: RequestContextLike | undefined) => {
    try {
      context?.set(REQUEST_CONTEXT_KEYS.runRef, held.run.runRef);
    } catch {} // a context that refuses a key still runs the request
  };

  return {
    id: options.id ?? "airprompter",
    name: "AirPrompter",
    async processInput(args) {
      holdOf(args);
      return args.messageList as never;
    },
    async processInputStep(args) {
      const held = holdOf(args);
      if (!held) return undefined;
      const { run } = held;
      const own = () => {
        const messages = restored(run, args.systemMessages);
        return messages ? { systemMessages: messages as MastraSystemMessage[] } : undefined;
      };
      let slot: string | undefined;
      let pinned = false;
      try {
        slot = run.slotFor(options.slots, agentOf(args));
        if (slot === undefined) return own();
        // Late tags: a classifier step may have set them since the run opened. A pinned slot never moves.
        const tags = record(args.requestContext?.get(REQUEST_CONTEXT_KEYS.tags));
        if (tags && held.placed?.slot !== slot) run.setTags(tags as Record<string, string>);
        const placed = await run.place(slot);
        publish(held, args.requestContext);
        if (placed.kind !== "approved") return own();
        pinned = true;
        const ids = idsOf(args.model);
        const chosen = chooseModel<MastraModelLike | undefined>({ releaseModelId: placed.model, callerModel: args.model as MastraModelLike, callerModelId: ids.includes(placed.model) ? placed.model : ids[0], ...(options.modelFor ? { modelFor: options.modelFor } : {}), resolve: (id) => (id.includes("/") ? id : undefined) });
        if (chosen === undefined) {
          once(held, `unresolved:${slot}`, ADAPTER_EVENTS.modelUnresolved, { slot, method: "processInputStep", model: placed.model });
          run.decline(slot, "model_unresolved");
          return own();
        }
        const { values, unsupported, overridden } = settingsFor(placed.settings, KEYS, args.modelSettings);
        const effort = placed.settings.reasoningEffort;
        const provider = idsOf(chosen).find((id) => id.includes("/"))?.split("/")[0];
        // Mastra's settings have no reasoning effort; OpenAI's provider options do. Elsewhere it is not sent, and said once.
        const sendEffort = effort != null && provider === "openai";
        const unsent = unsupported.filter((setting) => !(setting === "reasoningEffort" && sendEffort));
        if (unsent.length > 0) once(held, `unsupported:${slot}`, ADAPTER_EVENTS.inferenceUnsupported, { slot, method: "processInputStep", settings: unsent.map((setting) => ({ setting, reason: "shape" })) });
        if (overridden.length > 0) once(held, `overridden:${slot}`, ADAPTER_EVENTS.inferenceOverridden, { slot, method: "processInputStep", parameters: overridden });
        // The call site's `system` option is tagged `user-provided`, so `systemMessages` alone would keep it.
        args.messageList?.clearSystemMessages?.("user-provided");
        if (!replaced.has(run)) replaced.set(run, new Map());
        if (!replaced.get(run)!.has(placed.instructions)) replaced.get(run)!.set(placed.instructions, restored(run, args.systemMessages) ?? args.systemMessages ?? []);
        held.placed = { slot, model: placed.model };
        // A retried step fires this hook again: the clock keeps the first attempt, and the step counts once.
        if (held.pending?.step !== args.stepNumber) held.pending = { step: args.stepNumber, measurement: beginMeasure(run, slot, { model: placed.model, now, toolsObserved: true, ...stepOf(args) }) };
        return {
          systemMessages: [{ role: "system", content: placed.instructions }],
          ...(chosen !== args.model ? { model: chosen as never } : {}),
          modelSettings: { ...args.modelSettings, ...values },
          ...(sendEffort ? { providerOptions: { ...args.providerOptions, openai: { ...record(args.providerOptions?.openai), reasoningEffort: effort } } as never } : {}),
        };
      } catch (error) {
        log(ADAPTER_EVENTS.placementFailed, { slot, method: "processInputStep", reason: (error as Error).message });
        // The slot pinned a version this step will not serve: decline it, so no row or feedback names that version.
        try {
          if (pinned && slot !== undefined) run.decline(slot, "model_unresolved");
        } catch {
          // the step still runs as written
        }
        return undefined;
      }
    },
    async processOutputStep(args) {
      const held = holds.get(args.state);
      const pending = held?.pending;
      if (held && pending?.step === args.stepNumber) {
        delete held.pending;
        const usage = record(args.usage);
        const reported = usage?.inputTokens !== undefined || usage?.outputTokens !== undefined;
        // A failed step carries no finish reason and no usage; its error came on the stream's error part.
        if (args.finishReason === undefined && !reported) pending.measurement.fail(held.error ?? new Error("model call failed"));
        else {
          const text = (args.toolCalls ?? []).length === 0 ? (args.text ?? "") : null;
          pending.measurement.settle({
            choices: [{ finish_reason: args.finishReason === "length" ? "length" : args.finishReason === "content-filter" ? "content_filter" : "stop", ...(text !== null ? { message: { role: "assistant", content: text } } : {}) }],
            // Mastra's `inputTokens` holds the cached ones, as OpenAI's do. This step's usage only: the result's is the sum.
            ...(reported ? { usage: { input_tokens: usage!.inputTokens, output_tokens: usage!.outputTokens, input_tokens_details: { cached_tokens: usage!.cachedInputTokens } } } : {}),
          });
        }
        publish(held, args.requestContext);
      }
      return args.messageList as never;
    },
    async processOutputStream(args) {
      const held = holds.get(args.state);
      const type = args.part?.type;
      if (held && type === "error") held.error = record(args.part.payload)?.error;
      else if (held && (type === "tool-call-approval" || type === "tool-call-suspended")) {
        publish(held, args.requestContext);
        // The turn ends suspended and no result hook follows: the resume picks the run up, else the sweep ends it.
        try {
          if (held.owned) (args.requestContext?.set(REQUEST_CONTEXT_KEYS.resume, held.run.runRef), leave(args.requestContext), held.run.end({ interrupted: true }));
        } catch {
          // the turn still ends as Mastra ends it
        }
      }
      return args.part as never;
    },
    async processOutputResult(args) {
      const held = holdOf(args);
      if (held) {
        holds.delete(args.state);
        try {
          if (held.placed) for (const ok of toolResultsOf(args.result?.steps)) held.run.recordToolCall(held.placed.slot, { ok, ...stepOf(args) });
          publish(held, args.requestContext);
          if (held.owned) (leave(args.requestContext), held.run.end(args.result?.finishReason === "error" ? { errorClass: classifyError(held.error) } : {}));
        } catch (error) {
          log(ADAPTER_EVENTS.placementFailed, { method: "processOutputResult", reason: (error as Error).message });
        }
      }
      return args.messageList as never;
    },
    processAPIError(args) {
      const held = holds.get(args.state);
      if (held) held.error = args.error;
      return undefined;
    },
  };
}
