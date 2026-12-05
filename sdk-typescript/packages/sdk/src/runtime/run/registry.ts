/**
 * The open runs of one agent. `open` is get-or-create on a resume reference's
 * run id, so a hook can always ask for the run it belongs to. With no live run
 * it opens a new one with the same id: a repeat resume then finds it, and the
 * subject hashes the same, so a resume after a sweep keeps its arm and counts
 * as a new run. An idle sweep ends what no hook will end, such as a model
 * error a framework gives no hook for. A scope held by `withRun` keeps a run
 * alive. The registry holds the recorder, so rows can be written after a
 * session ends.
 *
 * @example
 * ```ts
 * const runs = new RunRegistry(host, recorder);
 * const run = runs.open({ subject: userId });
 * await runs.withRun(run, () => doWork()); // runs.current() is `run` in here, across awaits
 * runs.open({ resume: run.runRef }) === run; // true while it is live
 * runs.sweep(); // on a timer; ends runs idle past host.idleTimeoutMs
 * ```
 */

import { AsyncLocalStorage } from "node:async_hooks";

import { isForcedRunRef, newRunId, type ErrorClass, type LoadedRelease, type UsageSource } from "../../core/index.js";
import type { ReleaseResolver } from "../release/resolver.js";
import { asForced, ForcedReleases, ForcedSession, forcedHost, NO_ROWS, type ForcedRunInput } from "./forced.js";
import type { Resolved } from "./placement.js";
import type { RunHost, RunRecorder } from "./ports.js";
import { Session, type RegistryHooks } from "./session.js";
import type { RunInput, RunSession } from "./types.js";

export const DEFAULT_RUN_IDLE_TIMEOUT_MS = 15 * 60_000;
/** Past this many open runs, the one idle longest ends by the idle rule. */
export const MAX_OPEN_RUNS = 10_000;
/** Names logged once per process, per kind. */
const MAX_NAMES_SAID = 64;

/** An observation the direct path would write as a one-call run. */
export interface TakenObservation {
  tag: string;
  arm: string;
  step?: string;
  status: string;
  errorClass?: ErrorClass | null;
  latencyMs: number;
  tokens?: { input?: number; cachedInput?: number; output?: number };
  usageSource?: UsageSource;
  toolCalls?: { calls: number; errors: number };
  checks?: { passed?: number; failed?: number };
  settingsLeftOff?: boolean;
}

export class RunRegistry {
  /** AIR-2618: in last-activity order, so the sweep and eviction stop at the first live run. */
  private readonly live = new Map<string, Session>();
  /** A clock stepped back: rebuild the order before relying on it. */
  private unordered = false;
  private newestActive = -Infinity;
  private readonly scope = new AsyncLocalStorage<Session>();
  private readonly said = new Map<string, Set<string>>();
  private readonly hooks: RegistryHooks;
  private readonly forcedReleases = new ForcedReleases();

  constructor(private readonly host: RunHost, recorder: RunRecorder) {
    this.hooks = {
      recorder,
      forget: (session) => {
        if (this.live.get(session.runId) === session) this.live.delete(session.runId);
      },
      touched: (session) => {
        if (this.live.get(session.runId) !== session) return;
        this.live.delete(session.runId);
        this.add(session);
      },
      firstTime: (kind, key) => {
        let names = this.said.get(kind);
        if (!names) this.said.set(kind, (names = new Set()));
        if (names.has(key) || names.size >= MAX_NAMES_SAID) return false;
        names.add(key);
        return true;
      },
    };
  }

  open(input: RunInput = {}): RunSession {
    this.sweep();
    // AIR-2227: inside a forced run, a framework that opens or resumes a run gets the forced one, whatever it resumes.
    const forced = asForced(this.current());
    if (forced) {
      if (input.resume !== undefined && (typeof input.resume !== "string" || this.host.parseRunRef(input.resume)?.runId !== forced.runId)) {
        if (this.hooks.firstTime("resume_ignored", "forced_run")) this.host.log({ event: "run_resume_ignored", reason: "forced_run" });
      }
      return forced;
    }
    let runId: string | undefined;
    if (input.resume !== undefined) {
      const facts = typeof input.resume === "string" ? this.host.parseRunRef(input.resume) : null;
      runId = facts?.runId;
      if (runId === undefined) this.host.log({ event: "run_resume_refused" });
      // A forced run's reference never resumes outside it: no production run carries a forced run's id.
      else if (isForcedRunRef(facts) || this.forcedReleases.releaseOf(runId) || asForced(this.live.get(runId))) {
        if (this.hooks.firstTime("resume_refused", "forced_run")) this.host.log({ event: "run_resume_refused", reason: "forced_run" });
        runId = undefined;
      }
    }
    const existing = runId === undefined ? undefined : this.live.get(runId);
    if (existing) {
      existing.resumed(input);
      return existing;
    }
    if (this.live.size >= MAX_OPEN_RUNS) this.endOldest();
    const session = new Session(runId ?? newRunId(), input, this.host, this.hooks);
    this.add(session);
    return session;
  }

  /**
   * @internal AIR-2227 (`forced.ts`): a run pinned to versions of a release under test, which writes nothing. Its id is
   * remembered with that release, so a judge given its reference grades it against the release under test.
   */
  openForced(input: ForcedRunInput): ForcedSession {
    this.sweep();
    if (this.live.size >= MAX_OPEN_RUNS) this.endOldest();
    const session = new ForcedSession(newRunId(), input.variables ? { variables: input.variables } : {}, forcedHost(this.host, input.resolver), { ...this.hooks, recorder: NO_ROWS }, input.release, input.resolver, input.forced);
    this.add(session);
    this.forcedReleases.remember(session.runId, input.release);
    return session;
  }

  /** @internal AIR-2227: the release under test of the forced run a verified reference names, else undefined (an ordinary run, or one long forgotten). */
  forcedReleaseOf(runRef: unknown): LoadedRelease | undefined {
    const runId = typeof runRef === "string" ? this.host.parseRunRef(runRef)?.runId : undefined;
    return runId === undefined ? undefined : this.forcedReleases.releaseOf(runId);
  }

  /** @internal AIR-2227: the resolver the direct path renders a slot with inside a forced run that forces it, else undefined. */
  forcedResolverFor(slot: string): ReleaseResolver | undefined {
    const forced = asForced(this.current());
    return forced?.forces(slot) ? forced.resolver : undefined;
  }

  /** @internal AIR-2227: the forced run this scope is inside, else undefined. */
  currentForced(): ForcedSession | undefined {
    return asForced(this.current());
  }

  /**
   * @internal AIR-2231, the adapter contract only: the live run a verified reference names, or undefined. Lookup only: it
   * never opens, extends, resumes or revives a run, and an unknown, ended, parked, idle-expired or badly signed reference answers
   * undefined. The reference verifies only under this agent's own key, so it cannot name another agent's run. Kept in step
   * with the Python twin (`_find_live`, which LiteLLM's late logger needs); `stripInternal` keeps it out of the `.d.ts`.
   */
  findLive(runRef: unknown): RunSession | undefined {
    if (typeof runRef !== "string") return undefined;
    const runId = this.host.parseRunRef(runRef)?.runId;
    const session = runId === undefined ? undefined : this.live.get(runId);
    if (!session || session.isEnded || (session as unknown as { parked: boolean }).parked || session.idle(this.host.now())) return undefined;
    // AIR-2227: a forced run is found only from inside it.
    if (asForced(session) && this.current() !== session) return undefined;
    return session;
  }

  /** Only an open run of this registry: work a scope left running after `end` must not write to a run already counted. */
  current(): Session | undefined {
    const session = this.scope.getStore();
    return session && this.live.get(session.runId) === session ? session : undefined;
  }

  /** A promise `fn` returns holds the scope until it settles. */
  withRun<T>(run: RunSession, fn: () => T): T {
    const session = run as Session;
    const leave = session.enter();
    let result: T;
    try {
      result = this.scope.run(session, fn);
    } catch (error) {
      leave();
      throw error;
    }
    if (result instanceof Promise) result.then(leave, leave);
    else leave();
    return result;
  }

  /** The current run takes an observation of a slot it pinned; false sends it on as a one-call run. */
  take(observation: TakenObservation): boolean {
    return this.current()?.take(observation) ?? false;
  }

  /** A direct-path render failure inside the current run marks that slot's row; false writes the one-call error row. */
  renderFailed(slot: string): boolean {
    return this.current()?.renderFailed(slot) ?? false;
  }

  /** The version the direct path serves inside the current run, pinned there; outside a run, `resolve` decides alone. */
  resolveThrough(slot: string, subject: string, tags: Readonly<Record<string, string>> | undefined, resolve: (subject: string, tags?: Readonly<Record<string, string>>) => Resolved, options: { entry: boolean }): { resolved: Resolved; run: Session | undefined } {
    const run = this.current();
    if (!run) return { resolved: resolve(subject, tags), run: undefined };
    if (tags) run.setTags(tags);
    return { resolved: run.resolveThrough(slot, (runSubject, runTags) => resolve(runSubject, runTags), options), run };
  }

  sweep(): void {
    const nowMs = this.host.now();
    const idle: Session[] = [];
    for (const session of this.ordered()) {
      if (session.busy) continue;
      if (!session.idle(nowMs)) break;
      idle.push(session);
    }
    for (const session of idle) session.endIdle();
  }

  endAll(): void {
    for (const session of [...this.live.values()]) session.endIdle();
  }

  get openRuns(): number {
    return this.live.size;
  }

  /** By the idle rule: the run idle longest that no `withRun` scope holds, and only when every run is held, the oldest. */
  private endOldest(): void {
    let oldestHeld: Session | undefined;
    for (const session of this.ordered()) {
      if (!session.busy) return session.endIdle();
      oldestHeld ??= session;
    }
    oldestHeld?.endIdle();
  }

  private add(session: Session): void {
    if (session.lastActive < this.newestActive) this.unordered = true;
    else this.newestActive = session.lastActive;
    this.live.set(session.runId, session);
  }

  private ordered(): Iterable<Session> {
    if (this.unordered) {
      const sessions = [...this.live.values()].sort((a, b) => a.lastActive - b.lastActive);
      this.live.clear();
      for (const session of sessions) this.live.set(session.runId, session);
      this.unordered = false;
      this.newestActive = sessions[sessions.length - 1]?.lastActive ?? -Infinity;
    }
    return this.live.values();
  }
}
