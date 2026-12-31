/**
 * A slot's first placement: resolve on the data path (never the facade's
 * throwing `resolveSlot`), then render with the run's variables. Every
 * refusal is data: a passthrough with its reason. A render failure keeps the
 * version it failed on, so the run writes one error row against it and the
 * gates see a broken candidate.
 *
 * @example
 * ```ts
 * const pin = await placeSlot("support.reply", { host, subject, tags, values, resolved: undefined });
 * if (pin.placement.kind === "approved") pin.entry; // the slot's run reference entry
 * ```
 */

import type { ErrorClass, ReleaseSlot, RunDimensions, RunRefEntry, SegmentIndex, SegmentMembership } from "../../core/index.js";
import type { ReleaseResolver, RunSplit } from "../release/resolver.js";
import { fillAsync, planFill, withModelValues } from "../variables/fill.js";
import type { RunHost } from "./ports.js";
import type { Placement, UnavailableReason } from "./types.js";

/**
 * A resolved slot: what `resolver.resolve` answers when it serves, and what the facade's `resolveSlot` returns.
 * `servedSegments` (0.4.8): the segment combination of the variant rule that served it, if any. `segments` (0.4.8):
 * the slot's bucket per sealed attribute, measured once at its first place. Read both here, through the pin, never by
 * measuring the tags again. `segmentIndex` and `generation` (AIR-2683, internal: stripped from the public types): the
 * placing release's id → `{ key, unknown }` index (absent: no block) and generation, which `bySegment` reads; a forced
 * pin carries neither.
 */
export type Resolved = ReleaseSlot & {
  audienceIds?: readonly string[]; runMinute?: string; variantId?: string; experimentId?: string; servedSegments?: readonly string[]; segments?: Readonly<Record<string, SegmentMembership>>;
  /** @internal */ segmentIndex?: SegmentIndex;
  /** @internal */ generation?: number;
};

/**
 * Internal (`Session.placeFilled`): how one caller fills a slot. It renders with the run's variables its version declares,
 * the others dropped, plus `values` a model wrote (`withModelValues`). One per tool call: it remembers its own rendering,
 * so a call that asks the model several times keeps one text.
 */
export interface SlotFill {
  readonly values: Readonly<Record<string, string>>;
  /** The names whose model value beats the caller's own and a source's. */
  readonly wins: readonly string[];
  /** A prompt tool's call: it renders again on a pin whose variables could not be filled, so one failed lookup, or a `place` without the model's values, does not fail the tool for the rest of the run. */
  readonly retries?: boolean;
  /** The pin this fill rendered against, and what it rendered. */
  rendered?: { pin: SlotPin; placement: Placement };
}

export interface SlotPin {
  placement: Placement;
  /** The version the slot's run row is written against. Absent for a passthrough that never chose a version. */
  dims?: RunDimensions;
  /** The run reference entry, for an approved prompt. */
  entry?: RunRefEntry;
  /** What `resolve` chose, so the direct path and `place` share one pin. */
  resolved?: Resolved;
  /** A row error fixed at placement: the render failed on this version. */
  rowError?: ErrorClass;
  /** Pinned by the direct path (`ap.prompt`, `ap.workflow`): `place` has not rendered it. */
  direct?: true;
  /** Why the passthrough came about, for the log. Never a value. */
  detail?: Record<string, unknown>;
  /** Only for a pin placed with a `SlotFill`: that fill, and the release it rendered from, so a later fill renders the same version after a release swap. The run lets both go when it ends. */
  filled?: { by: SlotFill; resolver: ReleaseResolver };
}

export const passthroughPin = (slot: string, reason: UnavailableReason, extra: Partial<SlotPin> = {}): SlotPin => ({ placement: { kind: "passthrough", slot, reason }, ...extra });

export function dimensionsOf(slot: string, resolved: Resolved): RunDimensions {
  return {
    tag: slot,
    artifactId: resolved.slot.artifactId,
    versionId: resolved.slot.versionId,
    arm: resolved.arm,
    model: resolved.slot.model,
    ...(resolved.audienceIds ? { audienceIds: resolved.audienceIds } : {}),
    ...(resolved.runMinute ? { runMinute: resolved.runMinute } : {}),
  };
}

export function entryOf(slot: string, resolved: Resolved, runMinute: string): RunRefEntry {
  return {
    tag: slot,
    artifactId: resolved.slot.artifactId,
    versionId: resolved.slot.versionId,
    model: resolved.slot.model,
    arm: resolved.arm,
    bucket: resolved.bucket,
    runMinute: resolved.runMinute ?? runMinute,
    ...(resolved.audienceIds ? { audienceIds: resolved.audienceIds } : {}),
    ...(resolved.experimentId ? { experimentId: resolved.experimentId } : {}),
  };
}

export interface PlaceContext {
  host: RunHost;
  subject: string;
  /** What a run split hashes for this run. */
  split?: RunSplit;
  /** Read at this slot's first placement, so a late tag reaches it. */
  tags: () => Readonly<Record<string, string>>;
  values: Readonly<Record<string, string | number | boolean | null>>;
  /** A version the direct path already chose for this slot in this run. */
  resolved: Resolved | undefined;
  fill?: SlotFill | undefined;
}

/** Resolve and render one slot, from `held` when a pin kept its release. Never throws. */
export async function placeSlot(slot: string, context: PlaceContext, held?: ReleaseResolver): Promise<SlotPin> {
  const { host } = context;
  const release = host.release();
  if (!("resolver" in release)) return passthroughPin(slot, release.unavailable);
  const resolver = held ?? release.resolver;
  let resolved = context.resolved;
  if (!resolved) {
    const outcome = resolver.resolve(slot, context.subject, context.tags(), context.split);
    if (!outcome.ok) {
      if (outcome.reason === "no_slot") return passthroughPin(slot, "no_slot");
      host.stampDisabled(resolver.release.generation, outcome.tag);
      return passthroughPin(slot, "slot_disabled");
    }
    const { ok: _ok, ...served } = outcome;
    resolved = served;
  }
  if (resolved.slot.kind !== "prompt") return passthroughPin(slot, "slot_kind_unsupported");
  return render(slot, resolver, resolved, context);
}

async function render(slot: string, resolver: ReleaseResolver, resolved: Resolved, context: PlaceContext): Promise<SlotPin> {
  const dims = dimensionsOf(slot, resolved);
  const filled = context.fill ? { filled: { by: context.fill, resolver } } : {};
  try {
    const text = resolver.textOf(resolved.slot);
    const { variables } = resolved.slot;
    const registry = context.host.variables;
    const { fill } = context;
    const { values, byModel } = fill ? withModelValues({ variables, values: context.values, registry, model: fill.values, wins: fill.wins }) : { values: context.values, byModel: undefined };
    const plan = planFill({ tag: slot, variables, text, values, registry });
    const answers = await fillAsync(plan, { tag: slot, subject: context.subject, versionId: resolved.slot.versionId, arm: resolved.arm }, context.host.variables);
    const rendered = resolver.render(resolved, answers.values, { fenced: byModel?.size ? new Set([...answers.fenced, ...byModel]) : answers.fenced, text });
    return {
      placement: { kind: "approved", slot, instructions: rendered.text, model: rendered.model, settings: rendered.inference ?? {} },
      dims: { ...dims, ...(rendered.runMinute ? { runMinute: rendered.runMinute } : {}) },
      entry: entryOf(slot, resolved, rendered.runMinute ?? ""),
      resolved,
      ...filled,
    };
  } catch (error) {
    return passthroughPin(slot, "variables_unfilled", { dims, resolved, rowError: "render_missing_variable", detail: { error: (error as Error).name }, ...filled });
  }
}
