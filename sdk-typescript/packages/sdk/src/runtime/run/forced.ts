/**
 * A forced run (AIR-2227): one run pinned to a version under test, so a golden
 * case (or a customer's CI through `testing(ap).run`) can run the whole agent
 * on a candidate that may still be staged. It is an ordinary run session in
 * every way a framework sees: `ap.currentRun()` answers it, `place(tag)` serves
 * the forced version, and a framework that opens a run of its own inside it
 * gets this one. It differs in three ways:
 *
 * - its release is the release under test, handed in by the caller (the golden
 *   runner's manifest and payloads, never re-read from the active release);
 * - it writes nothing: no run row, no step row, no passthrough count, no lease
 *   or disable stamp, no prompt label (a golden run is not a run);
 * - only its opener ends it: an `end()` from a framework inside does nothing.
 *
 * Each forced run's id maps to its release under test in a small bounded
 * registry (`ForcedReleases`), so a judge given the run's reference can grade it
 * against that release (the `"prompt"` judge reads its success criteria), not the
 * active one.
 *
 * @example
 * ```ts
 * const forced = forcedResolved(release.manifest.payload, "support.reply", "ver_2", Date.now());
 * const answer = await openForcedRun(runs, { release, resolver, forced: new Map([["support.reply", forced!]]), variables: { name: "Ada" } }, () => agent.invoke(input));
 * runs.forcedReleaseOf(runRef); // the release under test, for a judge
 * ```
 */

import { FORCED_RUN_MARK, minuteOf, servablePins, type LoadedRelease, type ManifestPayload } from "../../core/index.js";
import type { ReleaseResolver } from "../release/resolver.js";
import type { Resolved } from "./placement.js";
import type { RunHost, RunRecorder } from "./ports.js";
import { Session, type RegistryHooks } from "./session.js";
import type { RunInput } from "./types.js";

/** Forced runs whose release a judge (and the feedback refusal) can still find, newest kept: one golden pass is up to 50 cases × 5 repeats per pin, and an entry only points at a release already held. */
export const MAX_FORCED_RELEASES = 4096;

/** A forced run writes nothing. */
export const NO_ROWS: RunRecorder = { recordRun: () => {}, recordStep: () => {}, countPassthrough: () => {} };

/** What opening a forced run takes: the release under test, a resolver over it, and the version each forced slot serves. */
export interface ForcedRunInput {
  release: LoadedRelease;
  resolver: ReleaseResolver;
  forced: ReadonlyMap<string, Resolved>;
  variables?: RunInput["variables"];
}

/**
 * The pin a release serves for a slot at a version, as a resolution: the slot itself or a variant pin (arm `none`), or
 * an arm override (its arm). Null when the release pins no such version for the slot.
 */
export function forcedResolved(payload: Pick<ManifestPayload, "slots" | "experiments">, slot: string, versionId: string, nowMs: number): Resolved | null {
  const found = servablePins(payload).find(({ pin }) => pin.tag === slot && pin.versionId === versionId);
  return found ? { slot: found.pin, arm: found.arm, bucket: null, runMinute: minuteOf(nowMs) } : null;
}

/** The run host a forced run sees: the release under test, every write a run makes turned off, and references marked forced. */
export function forcedHost(base: RunHost, resolver: ReleaseResolver): RunHost {
  return { ...base, release: () => ({ resolver }), mintRunRef: (runId, entries, extra) => base.mintRunRef(runId, entries, [...(extra ?? []), FORCED_RUN_MARK]), registerLabel: () => {}, stampLease: () => {}, stampDisabled: () => {}, checksFor: () => [] };
}

export class ForcedSession extends Session {
  /** The discriminant the registry branches on (no `instanceof` on an SDK class). */
  readonly forcedRun = true as const;

  constructor(runId: string, input: RunInput, host: RunHost, hooks: RegistryHooks, readonly release: LoadedRelease, readonly resolver: ReleaseResolver, private readonly forced: ReadonlyMap<string, Resolved>) {
    super(runId, input, host, hooks);
    // Pinned before anything places: `place` and the direct path both serve these, and the run's reference names them.
    for (const [slot, resolved] of forced) this.resolveThrough(slot, () => resolved, { entry: true });
  }

  /** Whether this run forces a version for the slot. */
  forces(slot: string): boolean {
    return this.forced.has(slot);
  }

  /** Only the opener ends a forced run: a framework inside it may call `end` as it would on a run of its own. */
  override end(): void {}

  /** The opener's end. Writes nothing (the recorder is `NO_ROWS`). */
  close(): void {
    this.endIdle();
  }
}

/** The session as a forced run, when it is one. */
export function asForced(session: Session | undefined): ForcedSession | undefined {
  return (session as Partial<ForcedSession> | undefined)?.forcedRun === true ? (session as ForcedSession) : undefined;
}

/** Forced run id → its release under test, bounded: the oldest is forgotten first. */
export class ForcedReleases {
  private readonly byRunId = new Map<string, LoadedRelease>();

  remember(runId: string, release: LoadedRelease): void {
    this.byRunId.delete(runId);
    this.byRunId.set(runId, release);
    while (this.byRunId.size > MAX_FORCED_RELEASES) this.byRunId.delete(this.byRunId.keys().next().value!);
  }

  releaseOf(runId: string): LoadedRelease | undefined {
    return this.byRunId.get(runId);
  }
}

/** Open a forced run, run `fn` inside its scope, and end it however `fn` settles. */
export async function openForcedRun<T>(runs: { openForced(input: ForcedRunInput): ForcedSession; withRun<R>(run: ForcedSession, fn: () => R): R }, input: ForcedRunInput, fn: () => T | Promise<T>): Promise<T> {
  const session = runs.openForced(input);
  try {
    return await runs.withRun(session, fn);
  } finally {
    session.close();
  }
}
