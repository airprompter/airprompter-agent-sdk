/**
 * `ap.observe(rendered, () => llm.call(...))` (T11, D52/D66): time the
 * model call, read `usage` off whatever the provider answered — OpenAI,
 * Anthropic Messages, Bedrock Converse / InvokeModel — and classify a
 * failure into the protocol's closed `errorClass` set. The observation is a
 * content-free window increment: opaque artifact/audience IDs may be dimensions, but no subject, end-user ID, tag
 * value, prompt/output text, or error message is recorded.
 *
 * Usage shapes recognised (all optional, first match wins per field):
 *   OpenAI       usage.prompt_tokens / completion_tokens / prompt_tokens_details.cached_tokens
 *   Responses    usage.input_tokens / output_tokens / input_tokens_details.cached_tokens (cached inside input, as OpenAI)
 *   Anthropic    usage.input_tokens / output_tokens / cache_read_input_tokens
 *   Bedrock      usage.inputTokens / outputTokens / cacheReadInputTokens (Converse);
 *                InvokeModel with an Anthropic body reads as Anthropic
 * Truncation     choices[0].finish_reason === "length" | stop_reason === "max_tokens" | stopReason === "max_tokens"
 *                | status === "incomplete" && incomplete_details.reason === "max_output_tokens" (Responses)
 * Content filter choices[0].finish_reason === "content_filter" | stopReason === "content_filtered"
 *                | status === "incomplete" && incomplete_details.reason === "content_filter" (Responses)
 *
 * A result with no usage is reported as `usageSource: "unavailable"` with
 * zero tokens — the window still counts the run and its latency.
 *
 * @example
 * ```ts
 * const reply = await observeCall(
 *   { tag: r.tag, artifactId: r.artifactId, versionId: r.versionId, arm: r.arm, model: r.model },
 *   () => openai.chat.completions.create({ model: r.model, messages: [{ role: "user", content: r.text }] }),
 *   (observation) => writer.observe(observation, Date.now()), // content-free: status, errorClass, latency, tokens
 * );
 * // A thrown provider error is observed (classifyError → "provider_rate_limited", "provider_timeout", …) and re-thrown.
 * ```
 */

import type { ErrorClass, Observation } from "../core/index.js";

export type UsageNormalized = { input: number; cachedInput: number; output: number; source: "reported" | "unavailable" };

const int = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : null);
const obj = (value: unknown): Record<string, unknown> | null => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null);

/** Provider token counts, or "unavailable". Never throws on an unexpected shape. */
export function normalizeUsage(result: unknown): UsageNormalized {
  const root = obj(result);
  const usage = obj(root?.usage) ?? obj(obj(root?.response)?.usage) ?? obj(obj(root?.output)?.usage);
  if (!usage) return { input: 0, cachedInput: 0, output: 0, source: "unavailable" };
  const openaiCached = int(obj(usage.prompt_tokens_details)?.cached_tokens) ?? int(obj(usage.input_tokens_details)?.cached_tokens);
  const input = int(usage.prompt_tokens) ?? int(usage.input_tokens) ?? int(usage.inputTokens);
  const output = int(usage.completion_tokens) ?? int(usage.output_tokens) ?? int(usage.outputTokens);
  const cachedInput = openaiCached ?? int(usage.cache_read_input_tokens) ?? int(usage.cacheReadInputTokens) ?? 0;
  if (input === null && output === null) return { input: 0, cachedInput: 0, output: 0, source: "unavailable" };
  // OpenAI counts cached tokens inside prompt_tokens; Anthropic and Bedrock count them beside input. Windows carry
  // input as the UNCACHED count plus cachedInput, so the OpenAI shape is split here.
  const uncachedInput = openaiCached !== null && input !== null ? Math.max(0, input - openaiCached) : (input ?? 0);
  return { input: uncachedInput, cachedInput, output: output ?? 0, source: "reported" };
}

/** A completed call that still counts as an error class: truncation and content filtering. */
export function classifyResult(result: unknown): ErrorClass | null {
  const root = obj(result);
  if (!root) return null;
  const choice = obj(Array.isArray(root.choices) ? root.choices[0] : null);
  const incomplete = root.status === "incomplete" ? String(obj(root.incomplete_details)?.reason ?? "") : "";
  const finish = String(choice?.finish_reason ?? root.stop_reason ?? root.stopReason ?? "");
  if (finish === "length" || finish === "max_tokens" || incomplete === "max_output_tokens") return "truncated";
  if (finish === "content_filter" || finish === "content_filtered" || finish === "guardrail_intervened" || incomplete === "content_filter") return "content_filter";
  return null;
}

/** A thrown failure into the closed set; anything unrecognised is `provider_error`. Reads codes and statuses, never messages' free text into the window. */
export function classifyError(error: unknown): ErrorClass {
  const e = obj(error);
  const name = String(e?.name ?? "");
  const code = String(e?.code ?? e?.type ?? obj(e?.error)?.code ?? obj(e?.error)?.type ?? "");
  const status = int(e?.status) ?? int(e?.statusCode) ?? int(obj(e?.$metadata)?.httpStatusCode) ?? int(obj(e?.response)?.status);
  const message = String(e?.message ?? "").toLowerCase();
  if (name === "AbortError" || name === "TimeoutError" || code === "ETIMEDOUT" || code === "ECONNABORTED" || code === "UND_ERR_HEADERS_TIMEOUT" || code === "timeout" || status === 408 || status === 504 || /timed? ?out/.test(message)) return "provider_timeout";
  if (status === 429 || code === "rate_limit_exceeded" || code === "rate_limit_error" || name === "ThrottlingException" || code === "ThrottlingException" || code === "insufficient_quota") return "provider_rate_limited";
  if (code === "context_length_exceeded" || /context (length|window)|too many tokens|prompt is too long|input is too long|maximum context/.test(message)) return "context_length_exceeded";
  if (code === "content_filter" || code === "content_policy_violation" || /content (filter|policy)|guardrail/.test(message)) return "content_filter";
  if (name === "MissingVariableError" || code === "render_missing_variable") return "render_missing_variable";
  if (code === "output_schema_invalid" || name === "OutputSchemaError") return "output_schema_invalid";
  return "provider_error";
}

export interface ObserveTarget {
  runMinute?: string;
  audienceIds?: readonly string[];
  artifactId: string;
  tag: string;
  /** A workflow step's id, or a framework node or agent name. */
  step?: string;
  versionId: string;
  arm: string;
  model: string;
}

export interface ObserveOptions {
  /** Output checks already run (T29): counted on the same window. When given, the slot's declared checks are not run again. */
  checks?: { passed?: number; failed?: number };
  /** Override the model the window names (a router that picked another model than the slot's). */
  model?: string;
  /** Where a failure to record goes. Telemetry never replaces a model result. */
  log?: (event: Record<string, unknown>) => void;
  /** Tool calls this call made, and how many failed. Counts only. */
  toolCalls?: { calls: number; errors: number };
  /** Proposed protocol 4.6.0 (AIR-2576): the call went out without a sealed setting its release carries (`settingsLeftOffRuns`). */
  settingsLeftOff?: boolean;
  /**
   * T29: the slot's declared checks, evaluated on the result before the observation is recorded. Given the raw
   * provider result and its normalised usage; returns the counters, or undefined when there is nothing to count
   * (no checks declared, or no recognisable output text). Never throws into the request path.
   */
  evaluate?: (result: unknown, usage: UsageNormalized) => { passed: number; failed: number } | undefined;
}

/**
 * Time `call`, then hand one observation to `record`. The result is returned
 * unchanged; a thrown error is re-thrown after it is observed. Nothing about
 * the result but its usage and finish reason is read.
 */
export async function observeCall<T>(target: ObserveTarget, call: () => Promise<T> | T, record: (observation: Observation) => void, options: ObserveOptions & { now?: () => number } = {}): Promise<T> {
  const now = options.now ?? (() => Date.now());
  const started = now();
  const model = options.model ?? target.model;
  const safely = (observation: Observation): void => {
    try {
      record(observation);
    } catch (error) {
      options.log?.({ event: "observation_dropped", reason: (error as Error).message });
    }
  };
  let result: T;
  try {
    result = await call();
  } catch (error) {
    safely({
      ...(target.audienceIds ? {audienceIds: target.audienceIds} : {}), ...(target.runMinute ? {runMinute: target.runMinute} : {}), artifactId: target.artifactId, tag: target.tag,
      ...(target.step !== undefined ? { step: target.step } : {}),
      versionId: target.versionId,
      arm: target.arm,
      model,
      status: "error",
      errorClass: classifyError(error),
      latencyMs: Math.max(0, now() - started),
      usageSource: "unavailable",
      ...(options.toolCalls ? { toolCalls: options.toolCalls } : {}),
      ...(options.checks ? { checks: options.checks } : {}),
      ...(options.settingsLeftOff === true ? { settingsLeftOff: true } : {}),
    });
    throw error;
  }
  try {
    const usage = normalizeUsage(result);
    const errorClass = classifyResult(result);
    let checks = options.checks;
    if (!checks && options.evaluate) {
      try {
        checks = options.evaluate(result, usage);
      } catch {
        checks = undefined;
      }
    }
    safely({
      ...(target.audienceIds ? {audienceIds: target.audienceIds} : {}), ...(target.runMinute ? {runMinute: target.runMinute} : {}), artifactId: target.artifactId, tag: target.tag,
      ...(target.step !== undefined ? { step: target.step } : {}),
      versionId: target.versionId,
      arm: target.arm,
      model,
      status: errorClass ? "error" : "ok",
      errorClass,
      latencyMs: Math.max(0, now() - started),
      tokens: { input: usage.input, cachedInput: usage.cachedInput, output: usage.output },
      usageSource: usage.source,
      ...(options.toolCalls ? { toolCalls: options.toolCalls } : {}),
      ...(checks ? { checks } : {}),
      ...(options.settingsLeftOff === true ? { settingsLeftOff: true } : {}),
    });
  } catch (error) {
    options.log?.({ event: "observation_dropped", reason: (error as Error).message });
  }
  return result;
}
