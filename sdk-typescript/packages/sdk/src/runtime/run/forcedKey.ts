/**
 * The one door to a forced run from outside the runtime (AIR-2227): the facade's method under this key, which only
 * `@airprompter/agent-sdk/testing` calls (`testing(ap).run`). No production entry point names it, so production code has
 * no way to force a version. Kept tiny and import-free so the testing subpath stays small. A registered symbol, so an
 * ESM `testing` and a CommonJS facade (or the reverse) still meet.
 *
 * @example
 * ```ts
 * import { FORCED_RUN, ForceVersionUnknownError } from "./forcedKey.js";
 * await (ap as unknown as Record<symbol, ForcedRunDoor>)[FORCED_RUN]!({ force: { "support.reply": "ver_2" } }, fn);
 * ```
 */

export const FORCED_RUN: unique symbol = Symbol.for("@airprompter/agent-sdk/testing#forcedRun");

/** What the facade exposes under `FORCED_RUN`: open a run forced to these versions, run `fn` inside it, end it. */
export type ForcedRunDoor = <T>(options: { force: Readonly<Record<string, string>>; variables?: Readonly<Record<string, string | number | boolean | null>> }, fn: () => T | Promise<T>) => Promise<T>;

/** A forced version that neither the active nor the staged release pins for that slot (as the slot, a variant pin or an arm override). */
export class ForceVersionUnknownError extends Error {
  readonly code = "force_version_unknown";
  constructor(readonly slot: string, readonly versionId: string) {
    super(`force_version_unknown: neither the active nor the staged release pins ${versionId} for ${slot}`);
    this.name = "ForceVersionUnknownError";
  }
}
