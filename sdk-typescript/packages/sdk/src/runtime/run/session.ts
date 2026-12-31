/**
 * One open run. A slot pins once, on its first `place` (or its first direct
 * `ap.prompt` / `ap.workflow` inside the run), and the rendered placement stays
 * in memory, because a release swap drops the old payload and a pin could not
 * be rendered again. Reductions are the exception: every `place` reads the
 * current disables (rule 2, `pin.ts`). Ramp steps and rollbacks reach the next
 * run.
 *
 * Records only add to counters here. Nothing reaches the writer until the run
 * ends: then, for every slot with a pin, one run row and its step rows, all at
 * one instant, `agentRun` 1 on the first row only. Tag values, prompt text and
 * output text are never kept in a field that outlives a call, logged or
 * written.
 *
 * @example
 * ```ts
 * const run = registry.open({ subject: userId });
 * const placed = await run.place("support.reply"); // pins the arm for this run
 * run.recordModelCall("support.reply", { step: "agent", model: "gpt-5", latencyMs: 300, usage });
 * run.recordToolCall("support.reply", { step: "tools", ok: true });
 * run.end(); // one run row with count 1, however many calls; one step row per step
 * ```
 *
 * A row cannot change once written, so a record that arrives after `end` is dropped with one log. What the row can say
 * is that a call began and had not settled: `beginMeasure` opens the call here (`callBegun`), and a slot with a call
 * still open at the end writes `callsReported: false` and `usageSource: "unavailable"`.
 */

import { evaluateChecks, latencyBucketIndex, LATENCY_BUCKET_EDGES_MS, RUN_REF_MAX_ENTRIES, stepName, type ErrorClass, type RunDimensions, type RunRefEntry, type UsageSource } from "../../core/index.js";
import { pinVerdict } from "./pin.js";
import { dimensionsOf, entryOf, placeSlot, type PlaceContext, type Resolved, type SlotFill, type SlotPin } from "./placement.js";
import type { RunSplit } from "../release/resolver.js";
import type { RunHost, RunRecorder } from "./ports.js";
import type { ModelCallRecord, Placement, RunInput, RunSession, ToolCallRecord, UnavailableReason } from "./types.js";

interface Counts {
  modelCalls: number;
  input: number;
  cachedInput: number;
  output: number;
  allReported: boolean;
  tools: { calls: number; errors: number };
}

interface StepCounts extends Counts {
  step: string;
  status: "ok" | "error";
  errorClass: ErrorClass | null;
  buckets: number[];
  latencySum: number;
}

/** A pinned slot's counters, against the version it pinned. */
interface SlotState extends Counts {
  pin: SlotPin;
  dims: RunDimensions;
  checks?: { passed: number; failed: number };
  steps: Map<string, StepCounts>;
  /** True once this slot's tool calls are known to be seen: a tool record, a model call with `toolsObserved`, or a folded observation with `toolCalls`. Its step rows take the same value. */
  toolsReported: boolean;
  /** Model calls begun through `callBegun` and not yet recorded. One still open when the run ends means a call the row does not hold. */
  inFlight: number;
  /** 0.4.6 (AIR-2576): a recorded call or folded observation went out without a sealed setting. */
  settingsLeftOff: boolean;
}

/** What the session needs from its registry. */
export interface RegistryHooks {
  recorder: RunRecorder;
  forget(session: Session): void;
  /**
   * AIR-2618: moves a listed run to the end of the registry's order. The session calls it after stamping its own `lastActive`,
   * and on `enter`, so a held run leaves the front and the sweep stops at the first live run no scope holds. (The Python twin
   * also documents its lock order here; a JavaScript registry needs no lock.)
   */
  touched(session: Session): void;
  /** True the first time a process sees this key (bounded), so a name is logged once. */
  firstTime(kind: string, key: string): boolean;
}

const emptyCounts = (): Counts => ({ modelCalls: 0, input: 0, cachedInput: 0, output: 0, allReported: true, tools: { calls: 0, errors: 0 } });
const usageOf = (counts: Counts): UsageSource => (counts.modelCalls > 0 && counts.allReported ? "reported" : "unavailable");
/**
 * Every call of the slot measured, a slot with none included: nothing recorded without usage, nothing still open. A slot
 * that declined or failed to render served nothing.
 */
const callsReportedOf = (state: SlotState): boolean => state.allReported && state.inFlight === 0 && !state.pin.rowError;
/** A call of the slot went out without a sealed setting. A declined or unrendered slot's error row served no version, so it never counts. */
const settingsLeftOffOf = (state: SlotState): boolean => state.settingsLeftOff && !state.pin.rowError;

/** What a resume reads of a placement: whole reference entries, and the four fields a slot with no entry of its own carries. */
type Recorded = Pick<RunRefEntry, "tag" | "arm" | "bucket" | "experimentId">;

/** The entries a reference carries outside its own, in `{ carried }` body elements (`spool-format.md` › Run reference): only a resume reads them. */
export function carriedEntries(extra: readonly unknown[] = []): Recorded[] {
  const fits = (entry: unknown): entry is Recorded => {
    const e = (entry ?? {}) as Record<string, unknown>;
    return typeof e.tag === "string" && typeof e.arm === "string" && (e.bucket === null || (Number.isInteger(e.bucket) && (e.bucket as number) >= 0 && (e.bucket as number) <= 9999)) && (e.experimentId === undefined || typeof e.experimentId === "string");
  };
  return extra.flatMap((element) => {
    const carried = (element as { carried?: unknown } | null)?.carried;
    return Array.isArray(carried) ? carried.filter(fits) : [];
  });
}

export class Session implements RunSession {
  readonly subject: string;
  /** What a `subjectKey: "run"` experiment hashes: the conversation id named at open, else the adapter's `runSplitId`, else the run id. An empty string names nothing. Fixed, like the subject. */
  readonly splitValue: string;
  private readonly splitNamed: boolean;
  /** What verified resume references recorded per slot, one per experiment, for slots not yet pinned here: a run split reads its own (`RunSplit.recorded`). */
  private readonly recorded = new Map<string, readonly Recorded[]>();
  /** Single flight: the promise is stored before anything is awaited, so concurrent calls render once. */
  private readonly pins = new Map<string, Promise<SlotPin>>();
  /** The settled pin per slot. A decline or a disabled reduction replaces what `place` answers, not the row's version. */
  private readonly answers = new Map<string, Placement>();
  /** Slots with a version, in pin order: the order of rows and of run reference entries. */
  private readonly states = new Map<string, SlotState>();
  /** What the direct path or `place` chose per slot, so both serve one version. */
  private readonly resolved = new Map<string, Resolved>();
  private readonly settled = new WeakSet<SlotPin>();
  private readonly counted = new Set<string>();
  private readonly logged = new Set<string>();
  private readonly stepNames = new Set<string>();
  private readonly lateTags: Record<string, string> = {};
  /** The merged tags each slot resolved on, read once at its first placement: a re-place reads them again, never newer ones. */
  private readonly slotTags = new Map<string, Readonly<Record<string, string>>>();
  private readonly openedAt: number;
  private lastErrorClass: ErrorClass | null = null;
  private lastActiveAt: number;
  private minted: string | undefined;
  private openScopes = 0;
  /** `hold()`s not yet released: an `end` that arrives while one is out waits for the last release. */
  private holds = 0;
  private deferredEnd: { errorClass?: ErrorClass } | undefined;
  /** The class a release reported (a stream's error): it decides the deferred end. */
  private heldError: ErrorClass | null = null;
  private parked = false;
  private ended = false;

  constructor(
    readonly runId: string,
    private readonly input: RunInput,
    private readonly host: RunHost,
    private readonly hooks: RegistryHooks,
    recorded: readonly Recorded[] = [],
  ) {
    this.subject = input.subject ?? input.conversationId ?? runId;
    // The subject above is as it always was: `runSplitId` never reaches it.
    const named = [input.conversationId, input.runSplitId].find((id) => typeof id === "string" && id !== "");
    this.splitValue = named ?? runId;
    this.splitNamed = named !== undefined;
    this.takeRecorded(recorded);
    this.openedAt = host.now();
    this.lastActiveAt = this.openedAt;
    if (input.tags) this.setTags(input.tags);
  }

  get runRef(): string {
    if (this.minted === undefined) {
      const entries: RunRefEntry[] = [];
      for (const state of this.states.values()) if (state.pin.entry) entries.push(state.pin.entry);
      // Outside the entries, where the next resume reads it and feedback never does: what a run split chose for a slot with no
      // entry of its own (a workflow, or a declined prompt), and a recorded run-split or sat-out placement this open has not placed.
      const chosen = [...this.states].flatMap(([tag, { pin }]): Recorded[] => (!pin.entry && pin.resolved?.experimentId !== undefined ? [{ tag, arm: pin.resolved.arm, bucket: pin.resolved.bucket, experimentId: pin.resolved.experimentId }] : []));
      const own = new Set([...entries, ...chosen].map(({ tag }) => tag));
      const recorded = [...this.recorded.values()].flat().filter((entry) => !own.has(entry.tag));
      // A placement naming its experiment goes first: at the limit it is a sat-out slot in no known test that is lost.
      const carried = [...chosen, ...recorded.filter((entry) => entry.experimentId !== undefined), ...recorded.filter((entry) => entry.experimentId === undefined && entry.arm === "none")].slice(0, Math.max(0, RUN_REF_MAX_ENTRIES - entries.length));
      const mint = (placed: RunRefEntry[]): string => {
        try {
          return this.host.mintRunRef(this.runId, placed, carried.length > 0 ? [{ carried }] : undefined);
        } catch {
          return this.host.mintRunRef(this.runId, placed); // it did not fit with what it carries
        }
      };
      if (entries.length > RUN_REF_MAX_ENTRIES) this.once("ref_capped", () => this.host.log({ event: "run_ref_slots_capped", runId: this.runId, slots: entries.length }));
      try {
        this.minted = mint(entries.slice(0, RUN_REF_MAX_ENTRIES));
      } catch {
        // Only an entry that cannot be minted is left out; the others and the run id stay.
        const mintable = entries.filter((entry) => {
          try {
            this.host.mintRunRef(this.runId, [entry]);
            return true;
          } catch {
            return false;
          }
        });
        this.minted = mint(mintable.slice(0, RUN_REF_MAX_ENTRIES));
      }
    }
    return this.minted;
  }

  get isEnded(): boolean {
    return this.ended;
  }

  setTags(tags: Readonly<Record<string, string>>): void {
    const merged = { ...this.lateTags, ...tags };
    try {
      this.host.tagsFor(merged);
    } catch {
      this.host.log({ event: "run_tags_invalid", runId: this.runId });
      return;
    }
    Object.assign(this.lateTags, tags);
  }

  slotFor(slots: string | Readonly<Record<string, string>>, name?: string): string | undefined {
    this.touch();
    if (typeof slots === "string") return this.inRelease(slots);
    const mapped = name !== undefined && Object.prototype.hasOwnProperty.call(slots, name) ? slots[name] : slots.default;
    if (mapped === undefined) {
      const key = name ?? "";
      if (this.hooks.firstTime("unmapped_step", key)) this.host.log({ event: "run_step_unmapped", runId: this.runId, name: key });
      this.countOnce(`unmapped\u0000${key}`, "unmapped_step");
      return undefined;
    }
    return this.inRelease(mapped);
  }

  place(slot: string): Promise<Placement> {
    return this.placeFilled(slot);
  }

  /**
   * @internal For `placeFilled` in the adapter contract only (LangChain prompt tools): `place`, rendered with `fill`. The
   * run's version, arm and row are `place`'s: one pin per slot. Only the text differs between two fills that carry a
   * model's values, so a second call of one tool renders its own arguments on the version the first one pinned.
   */
  async placeFilled(slot: string, fill?: SlotFill): Promise<Placement> {
    this.touch();
    let pending = this.pins.get(slot);
    if (!pending) {
      pending = this.firstPlacement(slot, fill);
      this.pins.set(slot, pending);
    }
    const pin = await pending;
    this.touch();
    this.settle(slot, pin);
    // A concurrent re-place may have cleared the answer: the pin this caller awaited still names what it served.
    const remembered = this.answers.get(slot) ?? pin.placement;
    if (remembered.kind === "passthrough" && remembered.reason !== "slot_disabled" && !retried(remembered, fill)) return this.refill(slot, pin, remembered, fill);
    const verdict = this.verdict(slot, pin.resolved?.arm);
    if (verdict === "replace") {
      if (this.pins.get(slot) === pending) {
        this.host.log({ event: "run_replaced", runId: this.runId, slot });
        this.resolved.delete(slot);
        this.answers.delete(slot);
        this.pins.set(slot, this.firstPlacement(slot, fill));
      }
      const next = await this.pins.get(slot)!;
      this.settle(slot, next);
      return this.refill(slot, next, this.answers.get(slot) ?? next.placement, fill);
    }
    if (verdict === "disabled") return { kind: "passthrough", slot, reason: "slot_disabled" };
    return this.refill(slot, pin, pin.placement, fill);
  }

  /**
   * What a fill gets from a settled pin. The pin's own text serves a fill that carries no model value, when none went into the
   * pin either. A render that fails here fails its caller alone: the version served others in this run, so its row stands. One
   * that succeeds where the pin's own failed served the version after all: its row and reference entry say so.
   */
  private async refill(slot: string, pin: SlotPin, answer: Placement, fill: SlotFill | undefined): Promise<Placement> {
    if (!fill || !pin.resolved) return answer;
    this.sayUndeclared(slot, pin.resolved, fill);
    if (answer.kind !== "approved" && !retried(answer, fill)) return answer;
    if (fill.rendered?.pin === pin) return fill.rendered.placement;
    const first = pin.filled?.by;
    if (fill === first || (answer.kind === "approved" && Object.keys({ ...first?.values, ...fill.values }).length === 0)) return answer;
    // A pin placed without a fill holds no release: it renders from the one served now.
    const again = await placeSlot(slot, this.contextOf(slot, fill), pin.filled?.resolver);
    const { placement } = again;
    fill.rendered = { pin, placement };
    if (placement.kind === "passthrough") {
      this.countOnce(`${slot}\0${placement.reason}`, placement.reason);
      this.host.log({ event: "run_passthrough", runId: this.runId, slot, reason: placement.reason, ...(again.detail ?? {}) });
      return placement;
    }
    const state = this.states.get(slot);
    if (state && retried(state.pin.placement, fill)) {
      state.pin = again;
      this.minted = undefined;
      this.registerLabel(slot);
    }
    return placement;
  }

  /** A fill drops what its version does not declare. Said, by name alone, for a model's argument (once per slot and version), and for a run's variable no prompt of the release declares (once): one that another prompt takes is in order. */
  private sayUndeclared(slot: string, { slot: { versionId, variables = [] } }: Resolved, fill: SlotFill): void {
    const declared = new Set(variables.map(({ name }) => name));
    const release = this.host.release();
    for (const name of Object.keys({ ...this.input.variables, ...fill.values })) {
      const argument = Object.hasOwn(fill.values, name);
      if (declared.has(name) || (!argument && "resolver" in release && release.resolver.declares(name))) continue;
      if (this.hooks.firstTime("variable_undeclared", argument ? `${slot}\0${versionId}\0${name}` : name)) this.host.log({ event: "run_variable_undeclared", runId: this.runId, slot, versionId, name });
    }
  }

  /** What only a later fill needs, let go with the run: the release a pin rendered from, and a model's values. */
  private letGo(): void {
    for (const { pin } of this.states.values()) delete pin.filled;
    for (const pending of this.pins.values()) void pending.then((pin) => delete pin.filled);
  }

  decline(slot: string, reason: "model_unresolved"): Placement {
    this.touch();
    const placement: Placement = { kind: "passthrough", slot, reason };
    const current = this.answers.get(slot);
    if (current?.kind === "passthrough" && current.reason === reason) return current;
    this.answers.set(slot, placement);
    const state = this.states.get(slot);
    if (state) {
      // Feedback on a version that never served would be misfiled, so its entry leaves the reference.
      if (state.pin.entry) this.minted = undefined;
      state.pin = { ...withoutEntry(state.pin), rowError: "model_unresolved" };
    }
    this.countOnce(`${slot}\u0000${reason}`, reason);
    this.host.log({ event: "run_passthrough", runId: this.runId, slot, reason });
    return placement;
  }

  recordModelCall(slot: string, call: ModelCallRecord): void {
    this.addModelCall(slot, call, undefined);
  }

  /**
   * @internal AIR-2547, for `beginMeasure` only: a model call on this slot has begun and settles later. The answer
   * records it, once, and closes it in the same step, answering false when the run had already ended. A run that ends
   * before then writes `callsReported: false` for the slot: the record can only arrive after the row was written, and
   * is dropped as late. With no pinned slot, or after the end, it opens nothing and records as `recordModelCall` does.
   * Kept in step with the Python twin (`_call_begun`); `stripInternal` keeps it out of the `.d.ts`.
   */
  callBegun(slot: string): (call: ModelCallRecord) => boolean {
    const state = this.ended ? undefined : this.states.get(slot);
    const open = { pending: state !== undefined };
    if (state) state.inFlight += 1;
    return (call) => this.addModelCall(slot, call, open);
  }

  /** False when the call was not taken: the run had ended (logged as late) or the slot is not pinned. */
  private addModelCall(slot: string, call: ModelCallRecord, open: { pending: boolean } | undefined): boolean {
    const state = this.recordable(slot);
    if (!state) return false;
    if (open?.pending) {
      open.pending = false;
      state.inFlight -= 1;
    }
    this.lastErrorClass = call.errorClass ?? null;
    if (call.toolsObserved === true) state.toolsReported = true;
    if (call.settingsLeftOff === true) state.settingsLeftOff = true;
    const reported = call.usage?.source === "reported";
    const tokens = { input: call.usage?.input ?? 0, cachedInput: call.usage?.cachedInput ?? 0, output: call.usage?.output ?? 0 };
    addCall(state, tokens, reported);
    if (call.step !== undefined) {
      const step = this.step(state, call.step, call.errorClass ? "error" : "ok", call.errorClass ?? null);
      addCall(step, tokens, reported);
      step.buckets[latencyBucketIndex(call.latencyMs)]! += 1;
      step.latencySum += Number.isFinite(call.latencyMs) ? Math.max(0, Math.round(call.latencyMs)) : 0;
    }
    if (call.outputText !== undefined && state.pin.placement.kind === "approved") {
      const declared = this.host.checksFor(slot, state.dims.arm, state.pin.resolved?.variantId);
      if (declared.length > 0) {
        const outcome = evaluateChecks(declared, { text: call.outputText, outputTokens: reported ? tokens.output : null });
        state.checks = { passed: (state.checks?.passed ?? 0) + outcome.passed, failed: (state.checks?.failed ?? 0) + outcome.failed };
      }
    }
    return true;
  }

  recordToolCall(slot: string, call: ToolCallRecord): void {
    const state = this.recordable(slot);
    if (!state) return;
    state.toolsReported = true;
    addTool(state, call.ok);
    if (call.step !== undefined) addTool(this.step(state, call.step, "ok", null), call.ok);
  }

  end(result: { errorClass?: ErrorClass; interrupted?: boolean } = {}): void {
    if (this.ended || this.parked) return;
    if (result.interrupted) {
      this.parked = true;
      this.touch();
      return;
    }
    if (this.holds > 0) {
      this.deferredEnd = result.errorClass ? { errorClass: result.errorClass } : {};
      this.touch();
      return;
    }
    const errorClass = this.heldError ?? result.errorClass ?? this.lastErrorClass;
    this.finish(errorClass ? { status: "error", errorClass } : { status: "ok", errorClass: null }, this.host.now());
  }

  hold(): (result?: { errorClass?: ErrorClass }) => void {
    if (this.ended) return () => {};
    this.holds += 1;
    let released = false;
    return (result = {}) => {
      if (released) return;
      released = true;
      this.holds -= 1;
      if (this.ended) return;
      if (result.errorClass) this.heldError = result.errorClass;
      this.touch();
      if (this.holds === 0 && this.deferredEnd) {
        const deferred = this.deferredEnd;
        this.deferredEnd = undefined;
        this.end(deferred);
      }
    };
  }

  /** The sweep's end, and `stop()`'s: the last record's class, else interrupted. An idle run's latency stops at its last activity. */
  endIdle(): void {
    const status = this.lastErrorClass ? { status: "error" as const, errorClass: this.lastErrorClass } : { status: "interrupted" as const, errorClass: null };
    this.finish(status, this.openScopes > 0 ? this.host.now() : this.lastActiveAt);
  }

  /** A resume of a live run: its tags merge in, the subject stays, a parked run carries on, and what the reference recorded on another host is taken for slots not yet pinned here. */
  resumed(input: RunInput, recorded: readonly Recorded[] = []): void {
    this.parked = false;
    this.touch();
    if (input.tags) this.setTags(input.tags);
    this.takeRecorded(recorded);
  }

  /** Per slot and experiment the first reference wins, so an old reference sent again displaces nothing; a slot this host already pinned keeps its own pin. */
  private takeRecorded(recorded: readonly Recorded[]): void {
    for (const entry of recorded) {
      const held = this.recorded.get(entry.tag) ?? [];
      if (this.pins.has(entry.tag) || this.resolved.has(entry.tag) || held.some(({ experimentId }) => experimentId === entry.experimentId)) continue;
      this.recorded.set(entry.tag, [...held, entry]);
      this.minted = undefined;
    }
  }

  /** `withRun` holds a scope open, so a long tool never looks idle to the sweep. */
  enter(): () => void {
    this.openScopes += 1;
    this.hooks.touched(this);
    let left = false;
    return () => {
      if (left) return;
      left = true;
      this.openScopes -= 1;
      this.touch();
    };
  }

  idle(nowMs: number): boolean {
    return this.openScopes === 0 && nowMs - this.lastActiveAt >= this.host.idleTimeoutMs;
  }

  /** Inside an open `withRun` scope: never idle, so never evicted. */
  get busy(): boolean {
    return this.openScopes > 0;
  }

  get lastActive(): number {
    return this.lastActiveAt;
  }

  // ---------------------------------------------------------------- the direct path (`ap.prompt`, `ap.workflow`, `observe`)

  /**
   * The version the direct path serves for a slot in this run: the pin, after rule 2, else what `resolve` chooses now,
   * which then pins. `resolve` is the facade's throwing path, so a refusal throws as `ap.prompt` always has.
   */
  resolveThrough(slot: string, resolve: (subject: string, tags: Readonly<Record<string, string>>, split: RunSplit) => Resolved, options: { entry: boolean }): Resolved {
    this.touch();
    const pinned = this.resolved.get(slot);
    if (pinned) {
      const verdict = this.verdict(slot, pinned.arm);
      if (verdict === "stands") return pinned;
      // A disable keeps the pin: `resolve` is the throwing path and refuses, and the run keeps its version if the
      // disable lifts. Only a disabled arm moves the run.
      if (verdict === "disabled") return resolve(this.subject, this.tagsOf(slot), this.splitFor(slot));
      this.host.log({ event: "run_replaced", runId: this.runId, slot });
      this.resolved.delete(slot);
      this.answers.delete(slot);
      this.pins.delete(slot);
    }
    const resolved = resolve(this.subject, this.tagsOf(slot), this.splitFor(slot));
    this.resolved.set(slot, resolved);
    if (!this.states.has(slot)) {
      const dims = dimensionsOf(slot, resolved);
      const pin: SlotPin = { placement: { kind: "passthrough", slot, reason: "no_slot" }, direct: true, dims, resolved, ...(options.entry ? { entry: entryOf(slot, resolved, dims.runMinute ?? "") } : {}) };
      this.adopt(slot, pin);
      this.once(`placed\u0000${slot}`, () => this.host.log({ event: "run_placed", runId: this.runId, slot, versionId: dims.versionId, artifactId: dims.artifactId, arm: dims.arm }));
    }
    return resolved;
  }

  private splitFor(slot: string): RunSplit {
    const recorded = this.recorded.get(slot);
    return { value: this.splitValue, named: this.splitNamed, ...(recorded ? { recorded } : {}) };
  }

  /** An observation of a slot this run pinned folds in here, so one request counts once. False when it is not this run's. */
  take(observation: { tag: string; arm: string; step?: string; status: string; errorClass?: ErrorClass | null; latencyMs: number; tokens?: { input?: number; cachedInput?: number; output?: number }; usageSource?: UsageSource; toolCalls?: { calls: number; errors: number }; checks?: { passed?: number; failed?: number }; settingsLeftOff?: boolean }): boolean {
    if (this.ended) return false;
    const state = this.states.get(observation.tag);
    // The slot's row takes a call on the arm it pinned, or on the arm a re-place now serves: one request, one row.
    if (!state || (state.dims.arm !== observation.arm && this.resolved.get(observation.tag)?.arm !== observation.arm)) return false;
    this.touch();
    const errorClass = observation.status === "ok" ? null : (observation.errorClass ?? null);
    this.lastErrorClass = errorClass;
    const tokens = { input: observation.tokens?.input ?? 0, cachedInput: observation.tokens?.cachedInput ?? 0, output: observation.tokens?.output ?? 0 };
    const reported = (observation.usageSource ?? "reported") === "reported";
    addCall(state, tokens, reported);
    if (observation.toolCalls !== undefined) state.toolsReported = true;
    if (observation.settingsLeftOff === true) state.settingsLeftOff = true;
    state.tools.calls += observation.toolCalls?.calls ?? 0;
    state.tools.errors += observation.toolCalls?.errors ?? 0;
    if (observation.checks) state.checks = { passed: (state.checks?.passed ?? 0) + (observation.checks.passed ?? 0), failed: (state.checks?.failed ?? 0) + (observation.checks.failed ?? 0) };
    if (observation.step !== undefined) {
      const step = this.step(state, observation.step, errorClass ? "error" : "ok", errorClass);
      addCall(step, tokens, reported);
      step.tools.calls += observation.toolCalls?.calls ?? 0;
      step.tools.errors += observation.toolCalls?.errors ?? 0;
      step.buckets[latencyBucketIndex(observation.latencyMs)]! += 1;
      step.latencySum += Math.max(0, Math.round(observation.latencyMs));
    }
    return true;
  }

  /** A direct-path render failed on a slot this run pinned: its row becomes the error row, and no one-call run is written. */
  renderFailed(slot: string): boolean {
    if (this.ended) return false;
    const state = this.states.get(slot);
    if (!state) return false;
    state.pin = { ...state.pin, rowError: "render_missing_variable" };
    return true;
  }

  // ---------------------------------------------------------------- internals

  private finish(result: { status: "ok" | "error" | "interrupted"; errorClass: ErrorClass | null }, endedAt: number): void {
    if (this.ended) return;
    this.ended = true;
    this.letGo();
    this.hooks.forget(this);
    const nowMs = this.host.now();
    const latencyMs = Math.max(0, endedAt - this.openedAt);
    let agentRun: 0 | 1 = 1;
    for (const state of this.states.values()) {
      const rowError = state.pin.rowError;
      const status = rowError ? "error" : result.status;
      const errorClass = rowError ?? result.errorClass;
      try {
        this.hooks.recorder.recordRun({
          dimensions: state.dims,
          status,
          errorClass,
          usageSource: callsReportedOf(state) ? usageOf(state) : "unavailable",
          toolsReported: state.toolsReported,
          callsReported: callsReportedOf(state),
          ...(settingsLeftOffOf(state) ? { settingsLeftOff: true } : {}),
          agentRun,
          modelCalls: state.modelCalls,
          latencyMs,
          tokens: { input: state.input, cachedInput: state.cachedInput, output: state.output },
          tools: { ...state.tools },
          ...(state.checks ? { checks: state.checks } : {}),
        }, nowMs);
        agentRun = 0;
      } catch (error) {
        this.host.log({ event: "observation_dropped", runId: this.runId, slot: state.dims.tag, reason: (error as Error).message });
        continue;
      }
      for (const step of state.steps.values()) {
        try {
          this.hooks.recorder.recordStep({
            dimensions: state.dims,
            step: step.step,
            status: step.status,
            errorClass: step.errorClass,
            usageSource: usageOf(step),
            toolsReported: state.toolsReported,
            modelCalls: step.modelCalls,
            latency: { buckets: step.buckets, sum: step.latencySum },
            tokens: { input: step.input, cachedInput: step.cachedInput, output: step.output },
            tools: { ...step.tools },
          }, nowMs);
        } catch (error) {
          this.host.log({ event: "observation_dropped", runId: this.runId, slot: state.dims.tag, reason: (error as Error).message });
        }
      }
    }
  }

  private recordable(slot: string): SlotState | undefined {
    if (this.ended) {
      this.once("late", () => this.host.log({ event: "run_late_record", runId: this.runId, slot }));
      return undefined;
    }
    this.touch();
    return this.states.get(slot);
  }

  private step(state: SlotState, name: string, status: "ok" | "error", errorClass: ErrorClass | null): StepCounts {
    const step = stepName(name, this.stepNames);
    const key = [step, status, errorClass ?? ""].join("\u0000");
    let counts = state.steps.get(key);
    if (!counts) state.steps.set(key, (counts = { ...emptyCounts(), step, status, errorClass, buckets: new Array<number>(LATENCY_BUCKET_EDGES_MS.length).fill(0), latencySum: 0 }));
    return counts;
  }

  /** Rule 2 against the release served now. */
  private verdict(slot: string, arm: string | undefined): "stands" | "replace" | "disabled" {
    const release = this.host.release();
    if (!("resolver" in release)) return "stands";
    const { resolver } = release;
    // 0.4.4: a slot pinned to a variant is out of its experiment for this run, so the experiment's freeze does not reach it.
    const frozen = this.resolved.get(slot)?.variantId !== undefined ? false : resolver.frozen(slot, this.tags());
    const verdict = pinVerdict({ slot, arm, disabled: resolver.disabled(), frozen, experimentId: resolver.experimentFor(slot)?.experimentId ?? null });
    if (verdict.kind === "disabled") {
      this.once(`stamp\u0000${slot}`, () => this.host.stampDisabled(resolver.release.generation, verdict.stampTag));
      this.countOnce(`${slot}\u0000slot_disabled`, "slot_disabled");
      return "disabled";
    }
    const pin = this.states.get(slot)?.pin;
    if (pin && (pin.placement.kind === "approved" || pin.direct)) this.host.stampLease();
    return verdict.kind;
  }

  private firstPlacement(slot: string, fill?: SlotFill): Promise<SlotPin> {
    return placeSlot(slot, this.contextOf(slot, fill));
  }

  private contextOf(slot: string, fill: SlotFill | undefined): PlaceContext {
    return { host: this.host, subject: this.subject, split: this.splitFor(slot), tags: () => this.tagsOf(slot), values: this.input.variables ?? {}, resolved: this.resolved.get(slot), fill };
  }

  /** The first settle of a pin: remember the answer, pin the version, count and log once. A pin settles once, however many callers awaited it. */
  private settle(slot: string, pin: SlotPin): void {
    if (this.settled.has(pin)) return;
    this.settled.add(pin);
    this.answers.set(slot, pin.placement);
    if (pin.resolved) this.resolved.set(slot, pin.resolved);
    if (pin.dims) this.adopt(slot, pin);
    if (this.ended) this.letGo();
    if (pin.placement.kind === "approved") this.registerLabel(slot);
    else {
      this.countOnce(`${slot}\u0000${pin.placement.reason}`, pin.placement.reason);
      this.host.log({ event: "run_passthrough", runId: this.runId, slot, reason: pin.placement.reason, ...(pin.detail ?? {}) });
    }
    this.once(`placed\u0000${slot}`, () => this.host.log({
      event: "run_placed",
      runId: this.runId,
      slot,
      ...(pin.dims ? { versionId: pin.dims.versionId, artifactId: pin.dims.artifactId, arm: pin.dims.arm } : {}),
      ...(pin.placement.kind === "passthrough" ? { reason: pin.placement.reason } : {}),
    }));
  }

  /**
   * Pin a version for the row. The first pin fixes the row's version and the reference entry: a re-placed arm serves
   * the new arm, but the run stays counted, and takes feedback, on the arm it started on. A direct-path pin that
   * `place` then renders keeps its counters.
   */
  private adopt(slot: string, pin: SlotPin): void {
    const existing = this.states.get(slot);
    if (existing) {
      const { entry: _entry, ...rest } = pin;
      const rowError = existing.pin.rowError ?? pin.rowError;
      existing.pin = { ...rest, ...(existing.pin.entry ? { entry: existing.pin.entry } : {}), ...(rowError ? { rowError } : {}) };
    } else {
      this.states.set(slot, { ...emptyCounts(), pin, dims: pin.dims!, steps: new Map(), toolsReported: false, inFlight: 0, settingsLeftOff: false });
    }
    this.minted = undefined;
  }

  /** A slot missing from the release is logged once per process and counted once per run. */
  private inRelease(slot: string): string | undefined {
    const release = this.host.release();
    if (!("resolver" in release) || release.resolver.hasSlot(slot)) return slot;
    if (this.hooks.firstTime("slot_not_in_release", slot)) this.host.log({ event: "run_slot_not_in_release", runId: this.runId, slot });
    this.countOnce(`missing\u0000${slot}`, "slot_not_in_release");
    return undefined;
  }

  private countOnce(key: string, reason: UnavailableReason | "unmapped_step" | "slot_not_in_release"): void {
    if (this.counted.has(key)) return;
    this.counted.add(key);
    this.hooks.recorder.countPassthrough(reason);
  }

  private once(key: string, fn: () => void): void {
    if (this.logged.has(key)) return;
    this.logged.add(key);
    fn();
  }

  private touch(): void {
    this.lastActiveAt = this.host.now();
    this.hooks.touched(this);
  }

  /** A label is only a display name on the heartbeat: a bad one must not stop a served call. */
  private registerLabel(slot: string): void {
    try {
      this.host.registerLabel(slot);
    } catch {
      this.host.log({ event: "run_label_invalid", runId: this.runId, slot });
    }
  }

  /**
   * The tags a slot resolves on: the run's merged tags at its first placement, kept for the run, so a later `setTags`
   * never moves a slot already placed (its variant and its experiment audience), even when a disabled arm re-places it.
   */
  private tagsOf(slot: string): Readonly<Record<string, string>> {
    let tags = this.slotTags.get(slot);
    if (!tags) {
      tags = this.tags();
      this.slotTags.set(slot, tags);
    }
    return tags;
  }

  /** Read at each slot's first placement, so a late tag reaches a later slot. Bad request data must not crash a served call. */
  private tags(): Readonly<Record<string, string>> {
    try {
      return this.host.tagsFor(this.lateTags);
    } catch {
      this.host.log({ event: "run_tags_invalid", runId: this.runId });
      return this.host.tagsFor();
    }
  }
}

/** Whether a fill renders again where the pin's variables could not be filled (`SlotFill.retries`). */
const retried = (answer: Placement, fill: SlotFill | undefined): boolean => fill?.retries === true && answer.kind === "passthrough" && answer.reason === "variables_unfilled";

function withoutEntry(pin: SlotPin): SlotPin {
  const { entry: _entry, ...rest } = pin;
  return rest;
}

function addCall(counts: Counts, tokens: { input: number; cachedInput: number; output: number }, reported: boolean): void {
  counts.modelCalls += 1;
  counts.input += tokens.input;
  counts.cachedInput += tokens.cachedInput;
  counts.output += tokens.output;
  counts.allReported &&= reported;
}

function addTool(counts: Counts, ok: boolean): void {
  counts.tools.calls += 1;
  if (!ok) counts.tools.errors += 1;
}

