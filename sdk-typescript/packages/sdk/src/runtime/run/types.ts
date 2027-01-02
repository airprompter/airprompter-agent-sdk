/**
 * The run: one user request to an agent, from its first model call to its
 * last, across tools, steps, sub-agents and several prompts. One run holds one
 * version per slot, chosen at that slot's first `place`, and one run
 * reference that grows an entry per slot. An adapter sees only these types; it
 * never renders, assigns, reads a manifest or writes a row.
 *
 * @example
 * ```ts
 * await ap.run({ subject: userId }, async (run) => {
 *   const placed = await run.place("support.reply");
 *   if (placed.kind !== "approved") return callModel(ownPrompt, ownModel); // the framework's own prompt runs; so does a kind a later patch adds
 *   const started = Date.now();
 *   const reply = await callModel(placed.instructions, placed.model);
 *   run.recordModelCall("support.reply", { model: placed.model, latencyMs: Date.now() - started, usage: normalizeUsage(reply) });
 *   return reply;
 * }); // one run row per slot the run pinned, `agentRun` 1 on the first only
 * ```
 */

import type { ExternalTool } from "../externalTools.js";
import type { ErrorClass, SlotInference } from "../../core/index.js";
import type { UsageNormalized } from "../observe.js";

export interface RunInput {
  subject?: string;
  conversationId?: string;
  /**
   * The framework's own thread or conversation id, set by an adapter that opens the run. Only a test split by run reads
   * it, after `conversationId`: it is never the subject and no variable source sees it.
   */
  runSplitId?: string;
  tags?: Readonly<Record<string, string>>;
  variables?: Readonly<Record<string, string | number | boolean | null>>;
  /** A run reference. `openRun` is get-or-create on its `runId`: a live run comes back, and with none a new run opens with that id. */
  resume?: string;
}

/**
 * Why a slot passes through: the framework's own prompt and model run unchanged. A closed list; a new reason is a
 * contract change, made in both SDKs and in conformance/frameworks/vectors/placement-reasons.json together.
 */
export type UnavailableReason =
  | "no_verified_release"
  | "awaiting_unlock"
  | "release_past_grace"
  | "slot_disabled"
  | "no_slot"
  | "slot_kind_unsupported"
  | "model_unresolved"
  | "variables_unfilled";

/**
 * The same list as a value, frozen, as Python's `UNAVAILABLE_REASONS` (internal: the conformance adapter reads it from
 * the runtime barrel). The two type checks below fail the build if the list and the union ever differ.
 */
export const UNAVAILABLE_REASONS = Object.freeze(["no_verified_release", "awaiting_unlock", "release_past_grace", "slot_disabled", "no_slot", "slot_kind_unsupported", "model_unresolved", "variables_unfilled"] as const) satisfies readonly UnavailableReason[];
type Exhaustive<T extends true> = T;
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- a compile-time check, never used
type UnavailableReasonsCoverTheUnion = Exhaustive<UnavailableReason extends (typeof UNAVAILABLE_REASONS)[number] ? true : false>;

export type Placement =
  | { kind: "approved"; slot: string; instructions: string; model: string; settings: Readonly<SlotInference> }
  | { kind: "passthrough"; slot: string; reason: UnavailableReason };

export type TokenUsage = UsageNormalized;

export interface ModelCallRecord {
  /** An opaque step name, such as a framework node. Past `STEP_BOUNDS` it is written as `other`. */
  step?: string;
  model: string;
  latencyMs: number;
  usage?: TokenUsage;
  errorClass?: ErrorClass;
  /** Read once for the slot's declared output checks, then dropped: never kept, never recorded. Absent when the call only asked for tools. */
  outputText?: string;
  /**
   * The caller sees every tool call this slot's requests make, so a run with none recorded reports zero tools, not
   * unknown. Once true on a slot in a run, its run row and step rows carry `toolsReported: true`.
   */
  toolsObserved?: boolean;
  /**
   * Protocol 0.4.6 (AIR-2576): this call went out without a sealed setting its release carries, the one the
   * adapter logged as `adapter_inference_unsupported`. Once true on a slot in a run, its run row counts the run in
   * `settingsLeftOffRuns`, so the platform can tell runs measured at other settings apart.
   */
  settingsLeftOff?: boolean;
}

export interface ToolCallRecord {
  step?: string;
  ok: boolean;
}

export interface RunSession {
  /** A getter, re-minted when a new slot pins: re-read it, never cache it. It carries the run id from the start. */
  readonly runRef: string;
  /** Merge tags for slots not yet placed. A pinned slot never changes, and the subject stays fixed. Values never leave the process. */
  setTags(tags: Readonly<Record<string, string>>): void;
  /** The slot a framework name maps to, `default` allowed, else undefined. A miss is logged once per name and counted. */
  slotFor(slots: string | Readonly<Record<string, string>>, name?: string): string | undefined;
  /** Never throws for unavailability: it answers `passthrough`, and the framework's own prompt and model run. */
  place(slot: string): Promise<Placement>;
  /** The adapter could not build the released model: the slot passes through for the rest of the run, with one error row. */
  decline(slot: string, reason: "model_unresolved"): Placement;
  recordModelCall(slot: string, call: ModelCallRecord): void;
  recordToolCall(slot: string, call: ToolCallRecord): void;
  /**
   * Idempotent. With no class given, the last model call's error class decides, so a truncated reply counts.
   * `interrupted: true` parks the run: it stays open and writes nothing until a resume picks it up and ends it, or the
   * idle sweep does. A plain `end()` on a parked run does nothing.
   */
  end(result?: { errorClass?: ErrorClass; interrupted?: boolean }): void;
  /**
   * Defer `end` until every hold is released, for work that outlives the function that opened the run: a stream
   * returned out of `ap.run`. The returned function releases once; a later call does nothing. A release with an error
   * class (the stream failed) decides the run's class. A hold is not a scope: once the function has settled, the idle
   * sweep still ends a run with no record for `runIdleTimeoutMs`, and a release after that does nothing.
   */
  hold(): (result?: { errorClass?: ErrorClass }) => void;
}

export interface AgentRuntime {
  openRun(input?: RunInput): RunSession;
  currentRun(): RunSession | undefined;
  withRun<T>(run: RunSession, fn: () => T): T;
  log(event: Record<string, unknown>): void;
  /**
   * The customer's own tools one agent offers its model now, for `start({ reportTools: true })`; `read` runs only then.
   * Optional, so a runtime of your own needs none. It never throws.
   */
  noteTools?(input: { slot: string; step?: string | undefined; read: () => readonly ExternalTool[] }): void;
}

/** Maps a release's model id onto the framework's model object, or returns the id for the adapter to build. */
export type ModelResolver<TModel> = (releaseModelId: string, callerModel: TModel) => TModel | string;
