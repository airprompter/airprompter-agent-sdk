/**
 * A direct provider client (OpenAI, Anthropic) as an adapter: the proxy over
 * its methods, placement from the run, and measurement into the run. Each
 * provider adapter passes its method table and its `applyPlacement`; this
 * file holds what they share.
 *
 * | Situation                         | Placement                                        | Measure                         |
 * | --------------------------------- | ------------------------------------------------ | ------------------------------- |
 * | `slot`, run open                  | `await run.place(slot)`, applied to a copy       | `run.recordModelCall(slot, …)`  |
 * | `slot`, no run                    | `ap.openRun()`, ended when the call settles      | same                            |
 * | `slot`, a `.stream()` helper      | untouched: it cannot await                       | not measured; one log           |
 * | no `slot`, inside `ap.attribute`  | the scope's settings, on the release's model     | `ap.observe` (not on another)   |
 * | no `slot`, no scope               | untouched                                        | not observed; one log           |
 * | placement is `passthrough`        | untouched                                        | not measured                    |
 *
 * The release's model wins or nothing is applied: a call naming another
 * model with no `modelFor` declines the slot (slot mode) or goes out as
 * written and unobserved (scope mode), with one `model_unresolved` log. A
 * slot-bound call is measured when the caller awaits it: one nobody awaits
 * settles with the run's idle sweep. A failure
 * here never fails the customer's call: the request goes out as the caller
 * wrote it.
 *
 * Every sealed setting left off (`shape`, `one_sampling_parameter`,
 * `thinking`, or `client`: a parameter the adapter's `refuses` names for the
 * call, as an Anthropic client on API version 2026-10-21 or later refuses
 * every sampling parameter) is logged as `adapter_inference_unsupported`
 * with `settings: [{ setting, reason }]` and the client's package version
 * (`clientVersion`, when its user agent names one): once per slot, method,
 * model and settings in slot mode; a `client` drop once per slot, method and
 * model in scope mode, the others on each call.
 *
 * @example
 * ```ts
 * const methods: ClientMethods = [{ path: ["chat", "completions", "create"], kind: "chat", accumulate: () => myAccumulator() }]; // a StreamAccumulator you write
 * const openai = instrumentClient(new OpenAI(), ap, { adapter: "openai", methods, slot: "support.reply", apply: applyPlacement });
 * await ap.run({ subject: userId }, () => openai.chat.completions.create({ model: "gpt-5", messages })); // the approved text, model and settings
 * ```
 */

import type { ObserveOptions, ObserveTarget } from "../observe.js";
import type { AgentRuntime, ModelResolver, Placement, RunSession } from "../run/index.js";
import { acquireRun, beginMeasure, chooseModel } from "./adapt.js";
import type { Attribution } from "./attribution.js";
import { ADAPTER_EVENTS } from "./events.js";
import { acceptedWithout, applyInference, type AppliedInference, type ApplyInferenceOptions } from "./inference.js";
import { deferred, proxyClient, settleValue, settleWithResponse, tapResult, type ClientMethod, type ClientMethods, type Pending } from "./proxy.js";

/** What a direct client needs from the agent: the run, the `ap.attribute` scope, and `ap.observe`. */
export interface InstrumentRuntime extends AgentRuntime {
  currentAttribution(): Attribution | undefined;
  observe<T>(rendered: ObserveTarget, call: () => Promise<T> | T, options?: ObserveOptions): Promise<T>;
}

export type ApprovedPlacement = Extract<Placement, { kind: "approved" }>;

/** The adapter's placement: instructions in the system position, the model and the settings, on a copy. */
export type ApplyPlacement = (params: Record<string, unknown>, placement: ApprovedPlacement, kind: ClientMethod["kind"]) => Record<string, unknown>;

/**
 * The parameters the client refuses for this call, from the client and the call's arguments: the Anthropic adapter's
 * API-version rule. A rule that throws refuses nothing.
 */
export type Refuses = (client: object, args: readonly unknown[]) => Iterable<string>;

export interface InstrumentClientOptions {
  /** The adapter's name, as its subpath has it (`openai`), on every log event. */
  adapter: string;
  methods: ClientMethods;
  slot?: string;
  /** Maps the release's model id onto the one the client sends (an Azure deployment, a gateway alias). Undefined declines. */
  modelFor?: ModelResolver<string | undefined>;
  /**
   * The approved text and model on a copy. `instrumentClient` hands it a placement with empty settings and puts them
   * on itself with `applyInference`, so it can log every setting left off: a setting `apply` writes is replaced.
   */
  apply: ApplyPlacement;
  /** Parameters the client refuses for a call (the Anthropic adapter's API-version rule): left off with reason `client`. */
  refuses?: Refuses;
  /** The agent's clock for latencies. Defaults to `Date.now`. */
  now?: () => number;
  /** The conversation a call's own parameters name, where the provider has one (OpenAI Responses `conversation`): what a test split by run hashes for a run this call opens (`RunInput.runSplitId`). Never the subject, never logged. */
  conversationOf?: (params: Record<string, unknown>) => string | undefined;
}

const noop = () => {};
const obj = (value: unknown): Record<string, unknown> | null => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null);
const modelOf = (params: Record<string, unknown> | null): string | undefined => (typeof params?.model === "string" ? params.model : undefined);

/** The client package's version from its user agent (`Anthropic/JS 0.129.0`, `OpenAI/JS 7.50.0`), or undefined. */
function clientVersionOf(client: object): string | undefined {
  try {
    const agent = (client as { getUserAgent?: () => unknown }).getUserAgent?.();
    return typeof agent === "string" ? /(\d+\.\d+\S*)$/.exec(agent)?.[1] : undefined;
  } catch {
    return undefined;
  }
}

/** `client` with its model calls placed and measured per the table above. Instrumenting twice is once: the first slot stays. */
export function instrumentClient<T extends object>(client: T, ap: InstrumentRuntime, options: InstrumentClientOptions): T {
  // rc.8 and earlier took the client first: a JavaScript caller on that order is told so here, not at the first call.
  if (typeof (client as { openRun?: unknown } | undefined)?.openRun === "function" && typeof (ap as { openRun?: unknown } | undefined)?.openRun !== "function") throw new TypeError("instrument(ap, client, { slot }): the AirPrompter agent is the first argument, the client the second");
  const said = new Set<string>();
  const { slot, adapter } = options;
  // A customer logger that throws never reaches the call.
  const log = (event: string, fields: Record<string, unknown>) => {
    try {
      ap.log({ event, adapter, ...fields });
    } catch {
      // nothing to do: the log is the customer's
    }
  };
  const once = (event: string, fields: Record<string, unknown>, key: unknown[] = [fields.method, fields.model]) => {
    const seen = JSON.stringify([event, ...key]);
    if (said.has(seen)) return;
    said.add(seen);
    log(event, fields);
  };
  const clientVersion = clientVersionOf(client);
  const version = clientVersion ? { clientVersion } : {};
  /** One log per slot, method, model and settings for the sealed settings left off: every later call would say the same. */
  const sayUnsupported = (entries: AppliedInference["unsupported"], name: string, tag: string, model: string) => {
    if (entries.length > 0) once(ADAPTER_EVENTS.inferenceUnsupported, { slot: tag, method: name, settings: entries, ...version }, [tag, name, model, entries]);
  };
  /** What this call's client takes, for `applyInference`: anything, less what the adapter's `refuses` names. */
  const acceptedFor = (kind: ClientMethod["kind"], params: Record<string, unknown>, args: unknown[]): ApplyInferenceOptions => {
    let refused: Iterable<string> = [];
    try {
      refused = [...(options.refuses?.(client, args) ?? [])];
    } catch {
      refused = [];
    }
    const accepted = acceptedWithout(undefined, refused, kind, params);
    return accepted === undefined ? {} : { accepted };
  };
  /** The release's model for this call, or undefined when it runs elsewhere and nothing maps it. */
  const modelFrom = (releaseModelId: string, params: Record<string, unknown>): string | undefined => {
    const callerModelId = modelOf(params);
    const chosen = chooseModel<string | undefined>({ releaseModelId, callerModel: callerModelId, callerModelId, ...(options.modelFor ? { modelFor: options.modelFor } : {}), ...(callerModelId === undefined ? { resolve: (id: string) => id } : {}) });
    return typeof chosen === "string" ? chosen : undefined;
  };

  return proxyClient(client, options.methods, (method, original, args, name) => {
    if (slot === undefined) return scopeCall(method, original, args, name);
    if (method.helper) {
      once(ADAPTER_EVENTS.streamHelperUnmeasured, { slot, method: name });
      return original(...args);
    }
    let acquired: { run: RunSession; owned: boolean };
    try {
      const runSplitId = options.conversationOf?.(obj(args[0]) ?? {});
      acquired = acquireRun(ap, runSplitId ? { runSplitId } : {});
    } catch (error) {
      log(ADAPTER_EVENTS.placementFailed, { slot, method: name, reason: (error as Error).message });
      return original(...args);
    }
    return slotCall(slot, acquired.run, acquired.owned, method, original, args, name);
  });

  function slotCall(slotName: string, run: RunSession, owned: boolean, method: ClientMethod, original: (...args: unknown[]) => unknown, args: unknown[], name: string): unknown {
    const end = () => owned && run.end();
    // Boxed: an async function would adopt the `APIPromise` and lose `withResponse()` and `asResponse()`.
    const issued = (async (): Promise<{ out: unknown; pending: Pending }> => {
      const placed = await placement(run, slotName, method, args, name);
      if (!placed) {
        try {
          return { out: original(...args), pending: { settle: end, fail: end } };
        } catch (error) {
          end();
          throw error;
        }
      }
      const pending = beginMeasure(run, slotName, { model: placed.model, onSettled: end, ...(placed.settingsLeftOff ? { settingsLeftOff: true } : {}), ...(options.now ? { now: options.now } : {}) });
      try {
        return { out: original(...placed.args), pending };
      } catch (error) {
        pending.fail(error);
        throw error;
      }
    })();
    return slotThenable(issued, method);
  }

  /** The arguments to send with the approved placement and the release's model id, or undefined to send the caller's untouched. Never throws. */
  async function placement(run: RunSession, slotName: string, method: ClientMethod, args: unknown[], name: string): Promise<{ args: unknown[]; model: string; settingsLeftOff: boolean } | undefined> {
    const params = obj(args[0]);
    if (!params) return undefined;
    let pinned = false;
    try {
      const placed = await run.place(slotName);
      if (placed.kind !== "approved") return undefined;
      pinned = true;
      const model = modelFrom(placed.model, params);
      if (model === undefined) {
        once(ADAPTER_EVENTS.modelUnresolved, { slot: slotName, method: name, model: placed.model });
        run.decline(slotName, "model_unresolved");
        return undefined;
      }
      const applied = applyInference(method.kind, options.apply(params, { ...placed, model, settings: {} }, method.kind), placed.settings ?? {}, acceptedFor(method.kind, params, args));
      sayUnsupported(applied.unsupported, name, slotName, placed.model);
      return { args: [applied.params, ...args.slice(1)], model: placed.model, settingsLeftOff: applied.unsupported.length > 0 };
    } catch (error) {
      log(ADAPTER_EVENTS.placementFailed, { slot: slotName, method: name, reason: (error as Error).message });
      // The slot pinned a version this call will not serve: decline it, so no row or feedback names that version.
      if (pinned) {
        try {
          run.decline(slotName, "model_unresolved");
        } catch {
          // the call still goes out as written
        }
      }
      return undefined;
    }
  }

  function scopeCall(method: ClientMethod, original: (...args: unknown[]) => unknown, args: unknown[], name: string): unknown {
    let attribution: Attribution | undefined;
    try {
      attribution = ap.currentAttribution();
    } catch (error) {
      log(ADAPTER_EVENTS.attributionFailed, { method: name, reason: (error as Error).message });
    }
    if (!attribution) {
      once(ADAPTER_EVENTS.unattributed, { method: name });
      return original(...args);
    }
    const params = obj(args[0]);
    let unresolved = false;
    let settingsLeftOff = false;
    if (params) {
      try {
        // The caller placed the text. The release's model and sealed settings go on, or nothing does.
        const model = modelFrom(attribution.model, params);
        if (model === undefined) {
          unresolved = true;
          once(ADAPTER_EVENTS.modelUnresolved, { slot: attribution.tag, method: name, model: attribution.model });
        } else {
          const applied = applyInference(method.kind, { ...params, model }, attribution.inference ?? {}, acceptedFor(method.kind, params, args));
          if (applied.overridden.length > 0) log(ADAPTER_EVENTS.inferenceOverridden, { slot: attribution.tag, method: name, parameters: applied.overridden });
          const skipped = applied.unsupported.filter((entry) => entry.reason !== "client");
          if (skipped.length > 0) log(ADAPTER_EVENTS.inferenceUnsupported, { slot: attribution.tag, method: name, settings: skipped, ...version });
          sayUnsupported(applied.unsupported.filter((entry) => entry.reason === "client"), name, attribution.tag, attribution.model);
          settingsLeftOff = applied.unsupported.length > 0;
          args = [applied.params, ...args.slice(1)];
        }
      } catch (error) {
        log(ADAPTER_EVENTS.placementFailed, { slot: attribution.tag, method: name, reason: (error as Error).message });
      }
    }
    // Another model's numbers must not count against this version: the call goes out as written, unobserved.
    if (unresolved) return original(...args);
    // The clock starts now; the observation settles when the response (or the whole stream) has gone by.
    const final = deferred();
    // Under the release's id, as every adapter measures, whatever id `modelFor` sent the call under.
    void ap.observe(attribution, () => final.promise, { model: attribution.model, ...(settingsLeftOff ? { settingsLeftOff: true } : {}) }).catch(noop);
    let out: unknown;
    try {
      out = original(...args);
    } catch (error) {
      final.fail(error);
      throw error;
    }
    try {
      return tapResult(out, method, final);
    } catch (error) {
      log(ADAPTER_EVENTS.tapFailed, { slot: attribution.tag, method: name, reason: (error as Error).message });
      final.settle(undefined);
      return out;
    }
  }
}

/**
 * A slot-bound call awaits its placement first, so it answers a thenable chained on the awaited call that keeps the
 * `APIPromise` surface: `then`, `catch`, `finally`, `withResponse()` and `asResponse()`. The body is parsed only when
 * the caller asks for it through `then`, so `asResponse()` hands back a response nobody has read.
 */
function slotThenable(issued: Promise<{ out: unknown; pending: Pending }>, method: ClientMethod): PromiseLike<unknown> & Record<string, unknown> {
  issued.catch(noop); // the caller's own handlers see a rejection; this one only keeps it from going unhandled
  const failed = (pending: Pending) => (error: unknown): never => {
    pending.fail(error);
    throw error;
  };
  let parsed: Promise<unknown> | undefined;
  const value = () => (parsed ??= issued.then(({ out, pending }) => Promise.resolve(out).then((resolved) => settleValue(resolved, method, pending), failed(pending))));
  const member = <R>(name: string, settle: (result: unknown, pending: Pending) => R) => () =>
    issued.then(({ out, pending }) => {
      const fn = obj(out)?.[name];
      if (typeof fn !== "function") return Promise.resolve(out).then((resolved) => settle(resolved, pending), failed(pending));
      return (fn as () => Promise<unknown>).call(out).then((result) => settle(result, pending), failed(pending));
    });
  return {
    then: (...args: Parameters<Promise<unknown>["then"]>) => value().then(...args),
    catch: (...args: Parameters<Promise<unknown>["catch"]>) => value().catch(...args),
    finally: (...args: Parameters<Promise<unknown>["finally"]>) => value().finally(...args),
    withResponse: member("withResponse", (result, pending) => settleWithResponse(result, method, pending)),
    // The raw response: its body is the caller's to read, so only the latency is measured.
    asResponse: member("asResponse", (result, pending) => (pending.settle(undefined), result)),
  } as PromiseLike<unknown> & Record<string, unknown>;
}
