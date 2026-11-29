/**
 * The slot's inference settings (protocol 0.3.1, `slots[].inference`;
 * 0.3.2 on a workflow step), applied to a wrapped provider call. The
 * release owns them: a version's temperature, top-p, output cap, stop
 * sequences and reasoning effort are reviewed and sealed with the prompt
 * text, so the call goes out with those values whatever the call site wrote
 * — and a call site that wrote a different value is told once, in the log,
 * never failed. The wire carries integers (canonical-json.md); the providers
 * take floats, converted here.
 *
 * Settings are sealed for the release's model, and the adapter has already
 * put that model on the call (`chooseModel`): a call to another model is
 * declined before it gets here.
 *
 * @example
 * ```ts
 * // The slot sealed { temperatureMilli: 200, maxOutputTokens: 800 }; the call site wrote temperature: 0.7.
 * const applied = applyInference("chat", params, r.inference!);
 * applied.params; // { ...params, temperature: 0.2, max_completion_tokens: 800 } — a copy; params is untouched
 * applied.overridden; // ["temperature"]: logged once, never a failure
 *
 * // With `accepted` (every keyword the client's method takes), a setting the client would refuse is left off:
 * applyInference("messages", { max_tokens: 10 }, { temperatureMilli: 200 }, { accepted: ["max_tokens"] }).unsupported;
 * // [{ setting: "temperatureMilli", reason: "client" }]
 * ```
 */
import type { SlotInference } from "../../core/index.js";

/** The request shape a direct client call takes: OpenAI chat, OpenAI Responses, Anthropic Messages. */
export type RequestKind = "chat" | "responses" | "messages";

/** The settings in one order, so every log line and every SDK names them alike. */
export const INFERENCE_KEYS = ["temperatureMilli", "topPBps", "maxOutputTokens", "stopSequences", "reasoningEffort"] as const satisfies readonly (keyof SlotInference)[];

/** A JSON `null` in the block is unset (the schema forbids it; a lenient reader treats it as absent). */
const unset = (value: unknown): value is null | undefined => value === undefined || value === null;

export const temperatureOf = (inference: SlotInference): number | undefined => (unset(inference.temperatureMilli) ? undefined : inference.temperatureMilli / 1000);
export const topPOf = (inference: SlotInference): number | undefined => (unset(inference.topPBps) ? undefined : inference.topPBps / 10000);

/** The provider parameter each setting lands on, per request shape; `null` when the shape has no such parameter. */
const PARAMETER: Record<RequestKind, Record<keyof SlotInference, string | null>> = {
  chat: { temperatureMilli: "temperature", topPBps: "top_p", maxOutputTokens: "max_completion_tokens", stopSequences: "stop", reasoningEffort: "reasoning_effort" },
  responses: { temperatureMilli: "temperature", topPBps: "top_p", maxOutputTokens: "max_output_tokens", stopSequences: null, reasoningEffort: "reasoning" },
  messages: { temperatureMilli: "temperature", topPBps: "top_p", maxOutputTokens: "max_tokens", stopSequences: "stop_sequences", reasoningEffort: null },
};

function valueFor(key: keyof SlotInference, inference: Readonly<SlotInference>, kind: RequestKind): unknown {
  switch (key) {
    case "temperatureMilli": return temperatureOf(inference);
    case "topPBps": return topPOf(inference);
    case "maxOutputTokens": return unset(inference.maxOutputTokens) ? undefined : inference.maxOutputTokens;
    case "stopSequences": return unset(inference.stopSequences) ? undefined : [...inference.stopSequences];
    case "reasoningEffort": return unset(inference.reasoningEffort) ? undefined : inference.reasoningEffort;
  }
}

/** Why a setting was not applied. */
export type InferenceUnsupportedReason =
  /** The request shape has no such parameter (a stop sequence on Responses, a reasoning effort on Messages). */
  | "shape"
  /** Anthropic Messages takes one of `temperature` / `top_p`; the slot carries both, and temperature goes. */
  | "one_sampling_parameter"
  /** Anthropic Messages takes no sampling parameter beside a `thinking` block the call site set. */
  | "thinking"
  /**
   * The client refuses the parameter (it is not in `accepted`), so the call goes out without it. Python's adapters
   * pass the keywords read from the installed client's signature (`anthropic` 2.14 dropped `temperature` and `top_p`
   * and refuses them with a `TypeError` before sending). A TypeScript client sends its params object as given, so the
   * only refusal TypeScript reports is the API version's: an Anthropic client sending `anthropic-version` 2026-10-21 or
   * later, which refuses every sampling parameter (`refusedAtApiVersion`).
   */
  | "client";

/**
 * From this Anthropic API version (the `anthropic-version` header the client sends) the Messages API refuses
 * `temperature`, `top_p` and `top_k` on every model with a 400, so a sealed sampling setting is left off with reason
 * `client`.
 */
export const SAMPLING_REFUSED_FROM_API_VERSION = "2026-10-21";
const SAMPLING_PARAMETERS: readonly string[] = ["temperature", "top_p", "top_k"];

/**
 * The Messages parameters an `anthropic-version` of `version` refuses; none for an older version, or for one that is
 * not a date (a Bedrock `bedrock-2023-05-31`, an unreadable header): nothing is guessed.
 */
export function refusedAtApiVersion(version: unknown): readonly string[] {
  const date = typeof version === "string" ? version.trim() : "";
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && date >= SAMPLING_REFUSED_FROM_API_VERSION ? SAMPLING_PARAMETERS : [];
}

/**
 * `accepted` (for `applyInference`) with the parameters in `refused` taken out. `accepted` undefined (the client takes
 * anything) becomes every key the call names plus every parameter a setting lands on for `kind`.
 */
export function acceptedWithout(accepted: Iterable<string> | undefined, refused: Iterable<string>, kind: RequestKind, params: Record<string, unknown>): string[] | undefined {
  const out = new Set(refused);
  if (out.size === 0) return accepted === undefined ? undefined : [...accepted];
  const base = accepted !== undefined ? [...accepted] : [...Object.keys(params), ...Object.values(PARAMETER[kind]).filter((p): p is string => p !== null)];
  return [...new Set(base)].filter((p) => !out.has(p));
}

export interface AppliedInference {
  params: Record<string, unknown>;
  /** Parameters the call site had set to something else: the release's value replaced them. */
  overridden: string[];
  /** Settings that were not applied, each with why. */
  unsupported: Array<{ setting: keyof SlotInference; reason: InferenceUnsupportedReason }>;
}

const same = (left: unknown, right: unknown): boolean => {
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
};

export interface ApplyInferenceOptions {
  /**
   * Every keyword the client's method takes. A setting whose parameter is not among them is left off (with any value
   * the call site wrote under that parameter, which the client would refuse the same way) and reported with reason
   * `client`. One exception: an OpenAI chat client that takes no `max_completion_tokens` but takes `max_tokens` gets
   * the cap as `max_tokens`, the same lever. Absent, the client takes anything and nothing is reported.
   */
  accepted?: Iterable<string>;
}

/**
 * A copy of `params` with the slot's settings applied; the original object is never mutated. A keyword the call site
 * wrote that no setting covers is the call site's, and is left as written.
 */
export function applyInference(kind: RequestKind, params: Record<string, unknown>, inference: Readonly<SlotInference>, options: ApplyInferenceOptions = {}): AppliedInference {
  const out: Record<string, unknown> = { ...params };
  const overridden: string[] = [];
  const unsupported: AppliedInference["unsupported"] = [];
  const takes = options.accepted === undefined ? undefined : new Set(options.accepted);
  const thinking = kind === "messages" && !unset(out.thinking);
  const bothSampling = kind === "messages" && !unset(inference.temperatureMilli) && !unset(inference.topPBps);
  for (const key of INFERENCE_KEYS) {
    const value = valueFor(key, inference, kind);
    if (value === undefined) continue;
    let parameter = PARAMETER[kind][key];
    if (parameter === null) { unsupported.push({ setting: key, reason: "shape" }); continue; }
    if (thinking && (key === "temperatureMilli" || key === "topPBps")) { unsupported.push({ setting: key, reason: "thinking" }); continue; }
    if (bothSampling && key === "topPBps") { unsupported.push({ setting: key, reason: "one_sampling_parameter" }); continue; }
    if (takes !== undefined && !takes.has(parameter)) {
      delete out[parameter];
      // An OpenAI release older than `max_completion_tokens` takes the cap as `max_tokens`: the same lever.
      if (kind === "chat" && parameter === "max_completion_tokens" && takes.has("max_tokens")) parameter = "max_tokens";
      else { unsupported.push({ setting: key, reason: "client" }); continue; }
    }
    if (key === "reasoningEffort" && kind === "responses") {
      // The Responses `reasoning` object has other members (`summary`): the effort is set, the rest kept.
      const existing = typeof out.reasoning === "object" && out.reasoning !== null ? (out.reasoning as Record<string, unknown>) : {};
      if (!unset(existing.effort) && existing.effort !== value) overridden.push("reasoning.effort");
      out.reasoning = { ...existing, effort: value };
      continue;
    }
    if (!unset(out[parameter]) && !same(out[parameter], value)) overridden.push(parameter);
    out[parameter] = value;
    // OpenAI chat: the legacy cap is the same lever; a call site still writing it would otherwise send both.
    if (kind === "chat" && parameter === "max_completion_tokens" && !unset(out.max_tokens)) { delete out.max_tokens; if (!overridden.includes("max_tokens")) overridden.push("max_tokens"); }
  }
  return { params: out, overridden, unsupported };
}
