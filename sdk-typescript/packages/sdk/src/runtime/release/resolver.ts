/**
 * The runtime over a verified release (S10): which slot a subject gets,
 * under which arm — the signed ramp plan walked on this host's clock (S9),
 * or only as far as the newest rollout hold allows (0.4.2),
 * a disabled arm's share handed to the control, a disabled agent or slot
 * refused — and the rendered text with its run reference. Pure over a
 * `LoadedRelease`: the slot store, a daemon, and a bundle the customer
 * loaded all look the same from here, and nothing here touches a file, a
 * socket or a clock it was not handed.
 *
 * The lease, the spool's refusal rows and the daemon's contact are the
 * facade's (`@airprompter/agent-sdk`): this class says *what* would be
 * refused and why; the facade decides what to record.
 *
 * @example
 * ```ts
 * const runtime = new ReleaseResolver({ release, runRefKey, agentId, target: "prod", instanceId, nowMs: Date.now });
 * const resolved = runtime.resolve("support.triage", userId); // sticky: the same user gets the same arm on every host
 * runtime.resolve("support.triage", userId, undefined, { value: conversationId ?? runId }); // what a run split hashes
 * // 0.4.4: a slot's variant rules run first, on the tags given (a run passes its merged tags once, at the slot's first place)
 * if (!resolved.ok) return refuse(resolved.reason); // "disabled" (a directive) | "no_slot"
 * const r = runtime.render(resolved, { team: "Billing", ticket: userMessage }); // ticket is end_user: fenced in the text
 * const flow = runtime.resolve("onboarding.flow");
 * if (flow.ok) runtime.workflow(flow).steps; // in ordinal order, each with its own text and runRef
 * ```
 */

import { randomBytes } from "node:crypto";
import { armForBucket, DEFAULT_VARIANT, frozenExperiment, resolveVariant, slotHashes, snapshotInference, disabledFrom, matchesAudience, capturedAudienceIds, readSegments, measureSegments, runAudienceIds, segmentAttributeIndex, minuteOf, assignArm, effectiveArms, heldRampStep, mintRunRef, newRunId, orderedSteps, renderTemplate, servableExperiments, servablePins, servableSlots, type AutoAdvance, type Delimiters, type Directive, type Experiment, type HeldRampStep, type HoldObservation, type ExperimentArm, type LoadedRelease, type Manifest, type ManifestSlot, type ReleaseSlot, type RunRefEntry, type RunRefFacts, type SlotInference, type SlotVariable, type SealedSegments, type SegmentIndex, type SegmentMembership, type Target } from "../../core/index.js";

export interface Rendered {
  text: string;
  model: string;
  /** How the model is called for this slot, as the version declared it: the wrappers apply it. */
  inference?: SlotInference;
  artifactId: string;
  versionId: string;
  arm: string;
  generation: number;
  runRef: string;
  tag: string;
  /** Original cohort, frozen at render. */
  audienceIds?: readonly string[];
  runMinute?: string;
  /** 0.4.4: the variant rule this render served; absent for the slot's own pin. Local only: never in a row or the reference. */
  variantId?: string;
}

export interface Disabled {
  agent: boolean;
  slots: string[];
  /** S16: the arm names disabled per experiment id. */
  armsByExperiment: Record<string, string[]>;
}

/** S16: the arms disabled for one experiment. */
export function disabledArmsFor(disabled: Disabled, experimentId: string): Set<string> {
  return new Set(disabled.armsByExperiment[experimentId] ?? []);
}

export interface ResolverInput {
  release: LoadedRelease;
  tags?: () => Readonly<Record<string,string>>;
  /** The run reference key (`runRefKeyFrom`), so a ref minted on one instance parses on another. */
  runRefKey: Uint8Array;
  agentId: string;
  target: Target;
  /** The subject only when the experiment says `subjectKey: "instance"`. */
  instanceId: string;
  nowMs: () => number;
  delimiters?: Delimiters;
  /**
   * Directives that outrank the release's own: the facade keeps the latest verified manifest's directives standing
   * across a downgrade, so a `disable` issued on generation N still binds a host serving N-1.
   */
  standingDirectives?: { generation: number; directives: readonly Directive[] } | null;
  /**
   * 0.4.2: the newest rollout-hold read, kept by the facade's one merge point (`agent.ts`); a hold-gated plan walks only
   * as far as it allows. Absent: no read (a hold-gated plan serves step 0).
   */
  holdObservation?: () => HoldObservation | null;
  /** 0.4.2: the local switch. `"off"` serves every experiment's own arm weights and never walks a plan. Default `"on"`. */
  autoAdvance?: AutoAdvance | (() => AutoAdvance);
  /**
   * 0.4.2: the step last computed per hold-gated experiment, owned by the caller so it outlives this resolver (a read
   * with no entry for an experiment keeps it there).
   */
  rampSteps?: Map<string, number>;
  /**
   * 0.4.8: called when more than one of a slot's variant rules matched a run's tags, a writer's bug served as the
   * slot's own pin. The facade logs `variant_rules_overlap` once per distinct `{ tag, generation }`.
   */
  onVariantRulesOverlap?: (tag: string) => void;
  /** Called when a run split hashes a run that named no conversation id. The facade logs `run_split_unnamed` once per slot. */
  onRunSplitUnnamed?: (tag: string, experimentId: string) => void;
}

/**
 * `variantId` (0.4.4): the variant rule that chose `slot`; absent when the slot serves its own pin (`"default"`).
 * `servedSegments` (0.4.8): that rule's segment combination, sorted `aud_` ids (a frozen copy); absent with
 * `variantId`, or when the rule names none. `segments` (0.4.8): the slot's bucket per sealed attribute of the served release (ids only, never
 * labels), from the same tag snapshot as the variant; absent exactly when nothing is measured (no block, or none of it
 * readable). Both are per slot: a run reads them through the slot's pin, never by measuring the tags again.
 * `segmentIndex` (AIR-2683, internal: stripped from the public types): the placing release's id → `{ key, unknown }`
 * over the attributes it can read; absent exactly when it has no block. `generation` (internal): the placing release's.
 * Both ride a served pin (never `cohort`), and are what `bySegment` reads through it.
 */
export type ResolveOutcome = ({
  ok: true; audienceIds?: readonly string[]; runMinute?: string; variantId?: string;
  /** The `subjectKey: "run"` experiment that placed the slot or sat it out; absent under every other kind. */
  experimentId?: string; servedSegments?: readonly string[]; segments?: Readonly<Record<string, SegmentMembership>>;
  /** @internal */ segmentIndex?: SegmentIndex;
  /** @internal */ generation?: number;
} & ReleaseSlot) | { ok: false; reason: "disabled" | "no_slot"; tag: string | null };

export { disabledFrom } from "../../core/index.js";

/**
 * What a `subjectKey: "run"` experiment splits by: the run's conversation id, else its run id. `named` is set by a
 * run: true when it named a conversation id, false when it named none (`onRunSplitUnnamed` is called); absent, no run
 * supplied the split and nothing is said. `recorded` is what the run's resume references recorded for the slot, at most one per experiment: the
 * one the experiment in force wrote wins over hashing again (assignment-hash.md › Split by run).
 */
export interface RunSplit {
  value: string;
  named?: boolean;
  recorded?: ReadonlyArray<Pick<RunRefEntry, "arm" | "bucket" | "experimentId">>;
}

/** An absent subject is a fresh id per call: hashing the instance would split instances, not users. */
export function newSubject(): string {
  return randomBytes(16).toString("hex");
}

export class ReleaseResolver {
  /** 0.4.8: the release's `segments` block, read once (null: none). */
  private readonly sealed: SealedSegments;
  /** @internal 0.4.8: false when part of the block went unread (the host logs `segments_unreadable`); true with none. */
  readonly segmentsWhole: boolean;
  /** AIR-2683: what a served pin carries for `bySegment`: the block's id → `{ key, unknown }` index (absent: no block) and this release's generation. */
  private readonly placing: { segmentIndex?: SegmentIndex; generation: number };

  constructor(private readonly input: ResolverInput) {
    this.sealed = readSegments(input.release.manifest.payload.segments);
    this.segmentsWhole = this.sealed === null || this.sealed.whole;
    const segmentIndex = segmentAttributeIndex(this.sealed);
    this.placing = { ...(segmentIndex ? { segmentIndex } : {}), generation: input.release.generation };
  }

  get release(): LoadedRelease {
    return this.input.release;
  }

  private get payload(): Manifest["payload"] {
    return this.input.release.manifest.payload;
  }

  /** The directives in force: the standing set when it is as new as this release, else the release's own. */
  directives(): readonly Directive[] {
    const standing = this.input.standingDirectives;
    if (standing && standing.generation >= this.payload.generation) return standing.directives;
    return this.payload.directives;
  }

  disabled(): Disabled {
    return disabledFrom(this.directives());
  }

  /** S16: every experiment this host acts on: one per slot it can serve. */
  experiments(): readonly Experiment[] {
    return servableExperiments(this.payload);
  }

  /** A run this experiment would decide, with every arm disabled: refused, on a host that sits the experiment out too. */
  frozen(tag: string, tags: Readonly<Record<string, string>>): boolean {
    return frozenExperiment(this.payload, (experimentId) => disabledArmsFor(this.disabled(), experimentId), tag, tags);
  }

  /** S16: the experiment that decides a slot, by tag, else null. */
  experimentFor(tag: string): Experiment | null {
    return this.experiments().find((experiment) => experiment.tag === tag) ?? null;
  }

  /**
   * S9: an experiment's arms as they stand now — the signed plan walked on this host's clock, then any disabled arm's
   * share handed to the control. Null when there is no such experiment, or when every arm is disabled (a freeze for
   * that slot). Without an argument: the first of `experiments[]`.
   */
  arms(experimentOrTag?: Experiment | string): ExperimentArm[] | null {
    const experiment = typeof experimentOrTag === "string" ? this.experimentFor(experimentOrTag) : (experimentOrTag ?? this.experiments()[0] ?? null);
    if (!experiment) return null;
    const step = this.rampStep(experiment);
    return effectiveArms({ arms: experiment.arms, ramp: experiment.ramp, disabledArms: disabledArmsFor(this.disabled(), experiment.experimentId), nowMs: this.input.nowMs(), weightBps: step.weightBps });
  }

  /**
   * 0.4.2: the plan step this host serves for an experiment now (`heldRampStep`): the clock's walk, a hold-gated plan's
   * step from the newest hold read, or the arms' own weights when the plan is not walked. A run reads it once per slot,
   * at its first place, so a clear or a re-hold changes the next run, never one in flight.
   */
  rampStep(experiment: Experiment): HeldRampStep {
    const memory = this.input.rampSteps;
    const step = heldRampStep({ experiment, nowMs: this.input.nowMs(), observation: this.input.holdObservation?.() ?? null, autoAdvance: (typeof this.input.autoAdvance === "function" ? this.input.autoAdvance() : this.input.autoAdvance) ?? "on", lastIndex: memory?.get(experiment.experimentId) ?? null });
    if (memory && step.index !== null) memory.set(experiment.experimentId, step.index);
    return step;
  }

  /** Whether this release holds a servable slot with this tag. Reads no disable and assigns nothing. */
  hasSlot(tag: string): boolean {
    return servableSlots(this.payload).some((entry) => entry.tag === tag);
  }

  /** Whether any prompt this release may serve, a variant or an arm's included, declares this variable. */
  declares(name: string): boolean {
    return servablePins(this.payload).some(({ pin }) => pin.variables?.some((variable) => variable.name === name));
  }

  /** The slot a subject gets for a tag, or why not. Refusals are data: the facade records them. Only a run split reads `split`. */
  resolve(tag: string, subject?: string, tagsOverride?: Readonly<Record<string,string>>, split?: RunSplit): ResolveOutcome {
    const payload = this.payload;
    const tags = tagsOverride ?? this.input.tags?.() ?? {};
    const disabled = this.disabled();
    if (disabled.agent) return { ok: false, reason: "disabled", tag: null };
    if (disabled.slots.includes(tag)) return { ok: false, reason: "disabled", tag };
    // A slot carrying `requires` whose payload this release does not hold is absent (trust-chain.md M9).
    const present = (entry: ManifestSlot) => {
      if (entry.requires === undefined) return true;
      const hashes = [...slotHashes(entry).keys()];
      return hashes.length > 0 && hashes.every((hash) => this.input.release.payloads.has(hash));
    };
    let slot = servableSlots(payload).find((entry) => entry.tag === tag);
    if (!slot || !present(slot)) return { ok: false, reason: "no_slot", tag };
    const cohort = this.cohort(tag, tags);
    // S16: the experiment for this slot — its own salt and arms, so two slots split independently.
    const experiment = this.experimentFor(tag);
    // 0.4.4: the slot's variant comes first. A chosen variant serves its own pin, and no experiment applies to the slot
    // for this run (arm none, bucket null), so an experiment's freeze does not stop it; a slot disable still does
    // (above). A variant pin this release does not hold serves the slot, as no match would.
    const variant = resolveVariant(slot, tags);
    // 0.4.8: two matching rules are a writer's bug. No winner is picked: the slot's own pin, and the host is told.
    if (variant.overlap) this.input.onVariantRulesOverlap?.(tag);
    if (variant.variantId !== DEFAULT_VARIANT && present(variant.pin)) return { ok: true, slot: variant.pin, arm: "none", bucket: null, variantId: variant.variantId, ...(variant.servedSegments ? { servedSegments: variant.servedSegments } : {}), ...cohort, ...this.placing };
    if (this.frozen(tag, tags)) return { ok: false, reason: "disabled", tag };
    // "run": the run's own value, never the subject, so one customer's runs land on arms independently.
    const byRun = experiment?.subjectKey === "run";
    // A run split names its experiment beside the placement, a sat-out one too, so a resume can tell whose it is.
    const none: ResolveOutcome = { ok: true, slot, arm: "none", bucket: null, ...(byRun ? { experimentId: experiment!.experimentId } : {}), ...cohort, ...this.placing };
    // An own-tag override this release does not hold: sit out before assignment, so control runs here keep no candidate share.
    if (experiment?.arms.some((arm) => arm.overrides.some((entry) => entry.tag === tag && !present(entry)))) return none;
    // What the run's reference recorded counts under a run split only, and only as this experiment's placement. A
    // sat-out entry naming no experiment (a host without `run_split` wrote it) counts too: that run stays out.
    const recorded = (byRun && split?.recorded) || [];
    const own = recorded.find((entry) => entry.experimentId === experiment!.experimentId) ?? recorded.find((entry) => entry.experimentId === undefined && entry.arm === "none");
    if (own?.arm === "none") return none;
    const kept = own && own.bucket !== null ? { arm: own.arm, bucket: own.bucket } : undefined;
    // A run that already started keeps its place: the audience is read at its first placement only.
    if (!experiment || (!kept && experiment.audience && !matchesAudience(experiment.audience.selector,tags))) return none;
    const subjectValue = experiment.subjectKey === "instance" ? this.input.instanceId : byRun ? split?.value ?? newSubject() : subject ?? newSubject();
    const arms = this.arms(experiment);
    if (!arms) return { ok: false, reason: "disabled", tag };
    let assigned: { arm: ExperimentArm; bucket: number };
    if (kept) {
      // The recorded arm while it stands (it exists, is not disabled and has a share), so new weights never move a run that started; else its bucket on the weights in force.
      const off = disabledArmsFor(this.disabled(), experiment.experimentId);
      assigned = { arm: arms.find((arm) => arm.arm === kept.arm && !off.has(arm.arm) && arm.weightBps > 0) ?? armForBucket(kept.bucket, arms), bucket: kept.bucket };
    } else {
      if (byRun && split?.named === false) this.input.onRunSplitUnnamed?.(tag, experiment.experimentId);
      assigned = assignArm({ salt: experiment.salt, subject: subjectValue, arms });
    }
    const override = assigned.arm.overrides.find((entry) => entry.tag === tag);
    if (override) slot = override;
    return { ok: true, slot, arm: assigned.arm.arm, bucket: assigned.bucket, ...(byRun ? { experimentId: experiment.experimentId } : {}), ...cohort, ...this.placing };
  }

  /**
   * 0.4.8: what a run is measured in, from the tag snapshot the variant reads. Every run carries `runMinute`; it carries
   * `audienceIds` and `segments` only when it was measured. `segments` is the slot's bucket per attribute this reader
   * can read; `audienceIds` is those bucket ids with the ids of the observations the run matched (`runAudienceIds`).
   */
  private cohort(tag: string, tags: Readonly<Record<string, string>>): { runMinute: string; audienceIds?: readonly string[]; segments?: Readonly<Record<string, SegmentMembership>> } {
    const now = this.input.nowMs();
    // No block, or none of it readable: no segments, so nothing to attach.
    const segments = this.sealed !== null && this.sealed.attributes.length > 0 ? measureSegments(this.sealed, tags) : undefined;
    // No observations in the release: none to match.
    const observed = this.payload.observations ? capturedAudienceIds(this.payload.observations, tag, tags, now) : undefined;
    if (segments === undefined && observed === undefined) return { runMinute: minuteOf(now) };
    const segmentIds = Object.values(segments ?? {}).map((membership) => membership.id);
    const audienceIds = Object.freeze(runAudienceIds(segmentIds, observed ?? []));
    return { runMinute: minuteOf(now), audienceIds, ...(segments ? { segments } : {}) };
  }

  /** A slot's verified payload as text. */
  textOf(slot: Pick<ManifestSlot, "contentHash">): string {
    const bytes = this.input.release.payloads.get(slot.contentHash);
    if (!bytes) throw new Error(`payload ${slot.contentHash} not loaded`);
    return Buffer.from(bytes).toString("utf8");
  }

  /** Render a resolved prompt. `fenced` can tighten declared trust; `text` avoids decoding a payload twice. */
  render(resolved: ReleaseSlot & {audienceIds?: readonly string[];runMinute?: string;variantId?: string;experimentId?: string}, values: Record<string, string | number | boolean | null | undefined> = {}, options: { fenced?: ReadonlySet<string>; text?: string } = {}): Rendered {
    const { slot, arm, bucket } = resolved;
    const generation = this.input.release.generation;
    if (resolved.audienceIds && !resolved.runMinute) throw new Error("audience_cohort_invalid");
    const cohort = {runMinute: resolved.runMinute ?? minuteOf(this.input.nowMs()), ...(resolved.audienceIds ? {audienceIds: resolved.audienceIds} : {})};
    const split = resolved.experimentId ? { experimentId: resolved.experimentId } : {};
    const text = this.renderText({ tag: slot.tag, text: options.text ?? this.textOf(slot), variables: slot.variables, values, fenced: options.fenced });
    const facts: RunRefFacts = { agentId: this.input.agentId, target: this.input.target, runId: newRunId(), entries: [{ tag: slot.tag, artifactId: slot.artifactId, versionId: slot.versionId, model: slot.model, arm, bucket, ...cohort, ...split }] };
    return { text, model: slot.model, ...(slot.inference ? { inference: snapshotInference(slot.inference) } : {}), artifactId: slot.artifactId, versionId: slot.versionId, arm, generation, runRef: mintRunRef(facts, Buffer.from(this.input.runRefKey)), tag: slot.tag, ...cohort, ...(resolved.variantId ? { variantId: resolved.variantId } : {}) };
  }

  /** Render prompt or workflow text with the slot declarations and configured delimiters. */
  renderText(input: { tag: string; text: string; variables: readonly SlotVariable[]; values: Record<string, string | number | boolean | null | undefined>; fenced?: ReadonlySet<string> | undefined }): string {
    const variables = input.fenced && input.fenced.size > 0 ? input.variables.map((variable) => (input.fenced!.has(variable.name) && variable.trust !== "end_user" ? { ...variable, trust: "end_user" as const } : variable)) : input.variables;
    return renderTemplate({ tag: input.tag, text: input.text, variables, values: input.values, ...(this.input.delimiters ? { delimiters: this.input.delimiters } : {}) });
  }

  /** A workflow slot's steps in ordinal order, each with its prompt text and run reference. */
  workflow(resolved: ReleaseSlot & {audienceIds?: readonly string[];runMinute?: string;experimentId?: string}): { model: string; arm: string; steps: Array<{ stepId: string; ordinal: number; artifactId: string; versionId: string; text: string; runRef: string; model: string; inference?: SlotInference; audienceIds?: readonly string[]; runMinute?: string }>; variables: ManifestSlot["variables"] } {
    const { slot, arm, bucket } = resolved;
    if (slot.kind !== "workflow" || !slot.steps) throw new Error(`${slot.tag} is not a workflow slot`);
    if (resolved.audienceIds && !resolved.runMinute) throw new Error("audience_cohort_invalid");
    const cohort = {runMinute: resolved.runMinute ?? minuteOf(this.input.nowMs()), ...(resolved.audienceIds ? {audienceIds: resolved.audienceIds} : {})};
    const split = resolved.experimentId ? { experimentId: resolved.experimentId } : {};
    // One ref per step, one entry each, sharing one run id. The entry's tag is the slot's: rows never carry a step in `tag`.
    const runId = newRunId();
    const steps = orderedSteps(slot.tag, slot.steps).map((step) => ({
      stepId: step.stepId,
      ordinal: step.ordinal,
      artifactId: step.promptArtifactId,
      versionId: step.promptVersionId,
      text: (() => {
        const bytes = this.input.release.payloads.get(step.contentHash);
        return bytes ? Buffer.from(bytes).toString("utf8") : "";
      })(),
      runRef: mintRunRef({ agentId: this.input.agentId, target: this.input.target, runId, entries: [{ tag: slot.tag, artifactId: step.promptArtifactId, versionId: step.promptVersionId, model: slot.model, arm, bucket, ...cohort, ...split }] }, Buffer.from(this.input.runRefKey)),
      ...cohort,
      // The workflow's pinned model (every step runs on it), and the step's own settings for it.
      model: slot.model,
      ...(step.inference ? { inference: snapshotInference(step.inference) } : {}),
    }));
    return { model: slot.model, arm, steps, variables: slot.variables };
  }
}
