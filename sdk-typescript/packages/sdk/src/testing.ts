/**
 * `@airprompter/agent-sdk/testing`: the CI kit, re-exported from `core/testing`; never loaded by
 * the runtime. A customer's tests start the facade against `FakeControlPlane` and run the spool over `MemoryFs`.
 *
 * `testing(ap).run({ force: { [slot]: versionId } }, fn)` (AIR-2227) runs `fn` inside a run forced to those versions:
 * framework middleware calling `session.place(slot)` gets the forced version, staged or active, so the customer's CI can
 * run the whole agent on a candidate before it serves anyone. Each version must be pinned for its slot by the staged or
 * the active release (the slot, a variant pin or an arm override), else `ForceVersionUnknownError`
 * (`force_version_unknown`). The run writes no run row, and nothing files against its reference. No production entry
 * point exports a way to force a version.
 *
 * @example
 * ```ts
 * import { AirPrompterAgent } from "@airprompter/agent-sdk";
 * import { publicJwkOf } from "@airprompter/agent-sdk/core";
 * import { FakeControlPlane, testing } from "@airprompter/agent-sdk/testing";
 *
 * const plane = new FakeControlPlane({ organizationId: "org_1", agentId: "agt_1", target: "prod" });
 * plane.promote([plane.slot({ tag: "support.reply", text: "Reply politely." })]);
 * const ap = await AirPrompterAgent.start({ ...plane.scope, apiKey: plane.apiKey, baseUrl: "https://api.test", stateDir, root: { pinned: publicJwkOf(plane.rootKey) }, sync: { rootUrl: "https://api.test/roots/prod/root.json" }, fetch: plane.fetch() }); // the fake's own root: not a hosted one, so its rootUrl is named
 * const answer = await testing(ap).run({ force: { "support.reply": "ver_candidate" } }, () => agentWithToolStubs.invoke(input)); // tools stubbed: real ones run for real
 * ```
 *
 * The names the SDK promises are listed, never a star export: `test/publicSurface.test.ts` pins them.
 */
import type { AirPrompterAgent } from "./agent.js";
import { FORCED_RUN, ForceVersionUnknownError, type ForcedRunDoor } from "./runtime/index.js";

export { FakeClock, FakeControlPlane, MemoryFs, serveOverHttp } from "./core/testing/index.js";
export type { SlotSpec } from "./core/testing/index.js";
export { ForceVersionUnknownError };

/** What `testing(ap)` offers: runs forced to a version under test. */
export interface AgentTesting {
  /**
   * Run `fn` inside a run forced to `force` (slot → versionId), with `variables` filling the forced slots' variables.
   * The run ends when `fn` settles and writes no run row. Throws `ForceVersionUnknownError` when neither the staged nor
   * the active release pins a forced version for its slot.
   */
  run<T>(options: { force: Readonly<Record<string, string>>; variables?: Readonly<Record<string, string | number | boolean | null>> }, fn: () => T | Promise<T>): Promise<T>;
}

/** The test-only door to an agent: production code imports the root entry, which exports no way to force a version. */
export function testing(ap: AirPrompterAgent): AgentTesting {
  const door = (ap as unknown as Record<typeof FORCED_RUN, ForcedRunDoor | undefined>)[FORCED_RUN];
  if (typeof door !== "function") throw new TypeError("testing(ap): ap is not an AirPrompterAgent of this SDK");
  return { run: (options, fn) => door(options, fn) };
}
