/**
 * Rollout holds (protocol 4.2.0, `protocol/assignment-hash.md` › Rollout holds): the step of a signed ramp plan a host
 * serves when AirPrompter must clear each step first. `liveRampStep` is the one live-step function (the service's
 * domain twin and the Python `live_ramp_step` agree on `vectors/live-step.json`); `heldRampStep` applies it to one
 * experiment from the newest hold read; `newerHoldObservation` is the merge rule the facade's one merge point uses.
 * A read never lifts a host above min(the plan's step at the read's time, atStepIndex), and nothing a carrier says can
 * move a host past its signed plan.
 *
 * @example
 * ```ts
 * liveRampStep(plan, { at: "2026-09-14T06:00:00Z", atStepIndex: 1 }); // { index: 1, weightBps: plan[1].weightBps }
 * const held = heldRampStep({ experiment, nowMs: Date.now(), observation, autoAdvance: "on", lastIndex: null });
 * held.step; // -1: the arms' own weights; else the plan step served, with held.weightBps
 * observation = newerHoldObservation(observation, { holds: parseRolloutHolds(pointer.holds) ?? [], readAtMs: Date.now() });
 * ```
 */

import { validAudienceInstant } from "./assignment.js";
import type { Experiment, HoldObservation, RolloutHold } from "./types.js";

/** The local switch (`autoAdvance` at start): `"off"` never walks a plan inside a generation. Default `"on"`. */
export type AutoAdvance = "on" | "off";

/** The highest plan index a hold can name: plans have at most eight steps. */
const MAX_STEP_INDEX = 7;
const MAX_HOLDS = 32;

const timeIndex = (plan: readonly { notBefore: string }[], atMs: number): number => {
  let index = -1;
  for (let i = 0; i < plan.length; i += 1) if (Date.parse(plan[i]!.notBefore) <= atMs) index = i;
  return index;
};

/**
 * The live step: min(the last step whose `notBefore` ≤ `at` (else step 0), `atStepIndex`). `atStepIndex` null is the
 * clock alone. `weightBps` is that step's own, whatever its shape (per-arm weights here, a candidate share on the service).
 */
export function liveRampStep<W>(plan: readonly { notBefore: string; weightBps: W }[], input: { at: string; atStepIndex: number | null }): { index: number; weightBps: W } {
  if (plan.length === 0) throw new Error("liveRampStep needs a plan of at least one step");
  const walked = Math.max(0, timeIndex(plan, Date.parse(input.at)));
  const index = input.atStepIndex === null ? walked : Math.max(0, Math.min(walked, input.atStepIndex));
  return { index, weightBps: plan[index]!.weightBps };
}

/**
 * Holds as a carrier sent them, checked: an array of `{ experimentId, atStepIndex }`. Anything else is no read at all
 * (null), never a guess. Two entries for one experiment keep the lower index.
 */
export function parseRolloutHolds(value: unknown): RolloutHold[] | null {
  if (!Array.isArray(value) || value.length > MAX_HOLDS) return null;
  const byExperiment = new Map<string, number>();
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
    const { experimentId, atStepIndex } = entry as { experimentId?: unknown; atStepIndex?: unknown };
    if (typeof experimentId !== "string" || experimentId.length === 0 || typeof atStepIndex !== "number" || !Number.isInteger(atStepIndex) || atStepIndex < 0 || atStepIndex > MAX_STEP_INDEX) return null;
    byExperiment.set(experimentId, Math.min(atStepIndex, byExperiment.get(experimentId) ?? MAX_STEP_INDEX));
  }
  return [...byExperiment].map(([experimentId, atStepIndex]) => ({ experimentId, atStepIndex }));
}

/**
 * The merge rule: the newer read wins; an older one never replaces a newer one (equal times: the later arrival). A read
 * stamped after `nowMs` (a clock that stepped back) is not a read yet and changes nothing.
 */
export function newerHoldObservation(held: HoldObservation | null, next: HoldObservation | null, nowMs: number): HoldObservation | null {
  if (!next || !Number.isFinite(next.readAtMs) || next.readAtMs > nowMs) return held;
  if (!held || next.readAtMs >= held.readAtMs) return next;
  return held;
}

/** The datastore edge record's holds as a read at their `holdsFetchedAt`; null when absent or older than `leaseSeconds`. */
export function datastoreHoldObservation(edge: { holds?: readonly RolloutHold[]; holdsFetchedAt?: string } | null | undefined, input: { nowMs: number; leaseSeconds: number }): HoldObservation | null {
  if (!edge || edge.holdsFetchedAt === undefined || !validAudienceInstant(edge.holdsFetchedAt)) return null;
  const holds = parseRolloutHolds(edge.holds);
  const readAtMs = Date.parse(edge.holdsFetchedAt);
  if (!holds || !Number.isFinite(readAtMs) || readAtMs > input.nowMs || input.nowMs - readAtMs > input.leaseSeconds * 1000) return null;
  return { holds, readAtMs };
}

export interface HeldRampStep {
  /** The plan step served; -1 when the arms' own weights serve (no plan, the plan not walked, or before its first step). */
  step: number;
  weightBps: number[];
  /** A hold-gated experiment's computed index, for "stay on the last computed step"; null otherwise. */
  index: number | null;
}

/**
 * One experiment's step on this host (assignment-hash.md › Rollout holds):
 *   - local `"off"`, or the experiment's `autoAdvance: false`: the arms' own weights, the plan never walked;
 *   - not hold-gated: the plan walked on the clock, as before 4.2.0;
 *   - hold-gated: `liveRampStep` at the newest read's time and its entry for this experiment. No usable read (none
 *     yet, or one stamped after `nowMs`), or a read with no entry for it → the step last computed (`lastIndex`), else
 *     step 0. Never past the clock's step now.
 * A step whose `notBefore` is still ahead serves the arms' own weights.
 */
export function heldRampStep(input: { experiment: Pick<Experiment, "experimentId" | "arms" | "ramp" | "autoAdvance" | "holdGated">; nowMs: number; observation: HoldObservation | null; autoAdvance: AutoAdvance; lastIndex: number | null }): HeldRampStep {
  const { experiment, nowMs, observation } = input;
  const own = experiment.arms.map((arm) => arm.weightBps);
  const plan = experiment.ramp;
  if (!plan || plan.length === 0 || input.autoAdvance === "off" || experiment.autoAdvance === false) return { step: -1, weightBps: own, index: null };
  const walked = timeIndex(plan, nowMs);
  if (experiment.holdGated !== true) return { step: walked, weightBps: walked >= 0 ? [...plan[walked]!.weightBps] : own, index: null };
  const entry = observation && observation.readAtMs <= nowMs ? observation.holds.find((hold) => hold.experimentId === experiment.experimentId) : undefined;
  let index = entry ? liveRampStep(plan, { at: new Date(observation!.readAtMs).toISOString(), atStepIndex: entry.atStepIndex }).index : (input.lastIndex ?? 0);
  index = Math.max(0, Math.min(index, plan.length - 1, Math.max(walked, 0)));
  if (Date.parse(plan[index]!.notBefore) > nowMs) return { step: -1, weightBps: own, index };
  return { step: index, weightBps: [...plan[index]!.weightBps], index };
}
