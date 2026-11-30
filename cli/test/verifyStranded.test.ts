/**
 * AIR-2610: `airprompter verify <state-dir>` reads a store's slots the way `store.load` and the runtime at start read
 * them (M9 with `optionalPayloads`). A slot stored before this SDK gained its capability is absent, not corrupt:
 * verify passes and names it. A payload the release needs regardless is still `payload_missing`.
 *
 * @example
 * ```sh
 * node --import tsx --test test/verifyStranded.test.ts
 * ```
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AirPrompterAgent } from "../../sdk-typescript/packages/sdk/src/agent.js";
import { SUPPORTED_CAPABILITIES } from "../../sdk-typescript/packages/sdk/src/core/protocol/capabilities.js";
import { publicJwkOf } from "../../sdk-typescript/packages/sdk/src/core/protocol/trust.js";
import type { ManifestSlot } from "../../sdk-typescript/packages/sdk/src/core/protocol/types.js";
import { SlotStore } from "../../sdk-typescript/packages/sdk/src/sync/store/slotStore.js";
import { FakeControlPlane } from "../../sdk-typescript/test/helpers/controlPlane.js";
import { run } from "../src/cli.js";
import { EXIT, type Context } from "../src/io.js";

const scope = { organizationId: "org_1", agentId: "agt_1", target: "prod" as const };
const scopeArgs = ["--org", scope.organizationId, "--agent", scope.agentId, "--environment", scope.target];
const FUTURE = "future_slots";

function harness(work: string) {
  const stdout: string[] = [];
  const ctx: Context = { stdout: (l) => stdout.push(l), stderr: () => {}, env: { HOME: work }, cwd: work, now: () => Date.now(), fetch: null, isTTY: false };
  return { ctx, stdout, json: () => JSON.parse(stdout[stdout.length - 1]!) as { ok: boolean; slots: Record<string, { ok: boolean; reason?: string | null; absent?: { payloads: number; slots: string[] } }> } };
}

async function strandedStore() {
  const work = mkdtempSync(join(tmpdir(), "ap-cli-stranded-"));
  const plane = new FakeControlPlane(scope);
  const base = plane.slot({ tag: "support.reply", text: "Reply politely." });
  const future = { ...plane.slot({ tag: "support.future", text: "From the future." }), requires: [FUTURE] } as ManifestSlot;
  plane.promote([base, future]);
  const stateDir = join(work, "state");
  // Stored by an SDK without the capability: the future slot's payload is never fetched.
  const ap = await AirPrompterAgent.start({ ...scope, apiKey: plane.apiKey, baseUrl: "https://api.test", stateDir, root: { pinned: publicJwkOf(plane.rootKey) }, sync: { mode: "resident", pollSeconds: 3600, rootUrl: "https://edge.test/roots/prod/root.json" }, fetch: plane.fetch() });
  assert.equal(ap.generation, 1);
  await ap.stop();
  const rootPath = join(work, "root.jwk.json");
  writeFileSync(rootPath, JSON.stringify(publicJwkOf(plane.rootKey)));
  return { work, stateDir, rootPath, base };
}

async function gaining<T>(fn: () => Promise<T>): Promise<T> {
  const set = SUPPORTED_CAPABILITIES as Set<string>;
  set.add(FUTURE);
  try {
    return await fn();
  } finally {
    set.delete(FUTURE);
  }
}

test("a store stranded by a gained capability verifies, and names the absent slot", async () => {
  const { work, stateDir, rootPath } = await strandedStore();
  try {
    await gaining(async () => {
      const h = harness(work);
      assert.equal(await run(["verify", stateDir, ...scopeArgs, "--root", rootPath, "--json"], h.ctx), EXIT.ok, h.stdout.join("\n"));
      const report = h.json();
      assert.equal(report.ok, true);
      assert.equal(report.slots.active!.ok, true);
      assert.deepEqual(report.slots.active!.absent, { payloads: 1, slots: ["support.future"] });
      const text = harness(work);
      assert.equal(await run(["verify", stateDir, ...scopeArgs, "--root", rootPath], text.ctx), EXIT.ok);
      assert.match(text.stdout.join("\n"), /1 payload not stored \(support\.future\).*absent until the next sync/);
    });
    // Without the capability the slot is not referenced at all: nothing absent to report.
    const h = harness(work);
    assert.equal(await run(["verify", stateDir, ...scopeArgs, "--root", rootPath, "--json"], h.ctx), EXIT.ok);
    assert.deepEqual(h.json().slots.active!.absent, { payloads: 0, slots: [] });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("a payload the release needs regardless is still payload_missing: only a requires slot is excused", async () => {
  const { work, stateDir, rootPath, base } = await strandedStore();
  try {
    const dir = SlotStore.path({ stateDir, agentId: scope.agentId, target: scope.target });
    rmSync(join(dir, "slots", "A", "payloads", `${base.contentHash.replace(":", "-")}.enc`));
    const h = harness(work);
    assert.equal(await run(["verify", stateDir, ...scopeArgs, "--root", rootPath, "--json"], h.ctx), EXIT.refused);
    assert.equal(h.json().slots.active!.ok, false);
    assert.equal(h.json().slots.active!.reason, "slot_corrupt/payload_missing");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
