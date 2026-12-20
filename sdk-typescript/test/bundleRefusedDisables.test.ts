/**
 * AIR-2610 follow-ups (2026-11-30).
 *
 * (a) A bundle this host holds back (a rolled-back generation) or refuses as expired still carries a Freeze: its
 * disables stand when its envelope verifies against this host's own trusted root, exactly as on a sync pass, and
 * never its lifts. A bundle whose envelope does not verify (a rogue signing key) contributes nothing.
 *
 * (b) A `store.stage` that fails after it cleared the staged slot's payloads leaves a staged release that cannot load
 * at restart; the disables of the manifest still in that slot stand at start when its envelope verifies.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AirPrompterAgent } from "../packages/sdk/src/agent.js";
import { createEncryptedBundle } from "../packages/sdk/src/core/bundle/apbundle.js";
import { generateX25519KeyPair } from "../packages/sdk/src/core/bundle/hpke.js";
import type { Directive, Manifest } from "../packages/sdk/src/core/index.js";
import { publicJwkOf } from "../packages/sdk/src/core/protocol/trust.js";
import { FakeControlPlane } from "./helpers/controlPlane.js";

const scope: { organizationId: string; agentId: string; target: "prod" } = { organizationId: "org_1", agentId: "agt_bundle", target: "prod" };
const tempDir = () => mkdtempSync(join(tmpdir(), "ap-bundle-disables-"));
const disable = (tag: string): Directive => ({ kind: "disable", scope: "slot", tag, issuedAt: new Date().toISOString() }) as Directive;
const offline = async (): Promise<Response> => {
  throw new Error("offline");
};

/** A bundle of `manifest` as the puller writes it, with the plane's payloads, sealed to the fleet key. */
function bundleOf(plane: FakeControlPlane, manifest: Manifest, publicRaw: Uint8Array, notAfter = new Date(Date.now() + 90 * 86_400_000).toISOString()): string {
  const payloads = [...plane.payloads].map(([contentHash, bytes]) => ({ contentHash: contentHash as `sha256:${string}`, byteLength: bytes.length, bytes: bytes.toString("base64url") }));
  return JSON.stringify(createEncryptedBundle({ createdAt: new Date().toISOString(), notAfter, manifest, keySet: plane.root, payloads }, publicRaw));
}

function fleet() {
  const key = generateX25519KeyPair();
  return { publicRaw: key.publicRaw, distributionKey: { privateKey: key.privateKey, publicRaw: key.publicRaw } };
}

const release = (plane: FakeControlPlane, version: number) => [plane.slot({ tag: "support.reply", text: `Reply v${version}.`, versionId: `ver_r${version}` }), plane.slot({ tag: "support.triage", text: `Triage v${version}.`, versionId: `ver_t${version}` })];

test("(a) an expired bundle's verified disable stands, and its lift does not; a rogue-signed expired bundle adds nothing", async () => {
  const plane = new FakeControlPlane(scope);
  const keys = fleet();
  const first = bundleOf(plane, plane.promote(release(plane, 1), { directives: [disable("support.reply")] }), keys.publicRaw);
  const dir = tempDir();
  const events: Record<string, unknown>[] = [];
  const ap = await AirPrompterAgent.start({ ...scope, stateDir: dir, root: { pinned: publicJwkOf(plane.rootKey) }, fetch: offline, distributionKey: keys.distributionKey, logger: (event) => void events.push(event), vendoredBundle: { bundle: JSON.parse(first) } });
  try {
    assert.deepEqual(ap.status().disabled.slots, ["support.reply"]);
    // Generation 2 lifts support.reply and freezes support.triage, in a bundle past its notAfter.
    const expired = bundleOf(plane, plane.promote(release(plane, 2), { directives: [disable("support.triage")] }), keys.publicRaw, "2020-01-01T00:00:00Z");
    const outcome = await ap.applyBundle(expired);
    assert.equal((outcome as { reason?: string }).reason, "expired");
    assert.equal(ap.generation, 1, "the release in hand keeps serving");
    assert.deepEqual(ap.status().disabled.slots, ["support.reply", "support.triage"], "the Freeze reaches the host; the lift does not");

    // A rogue signing key under the same root: the envelope does not verify, so nothing of it stands.
    // A rogue root and signing key, its own root carried as the bundle's keySet: the bundle cannot vouch for itself.
    const rogue = new FakeControlPlane(scope, "apa_live_testkey");
    const forged = rogue.promote([rogue.slot({ tag: "support.reply", text: "x", versionId: "ver_x" })], { directives: [{ kind: "disable", scope: "agent", issuedAt: new Date().toISOString() } as Directive], generation: 3 });
    const forgedOutcome = await ap.applyBundle(bundleOf(rogue, forged, keys.publicRaw, "2020-01-01T00:00:00Z"));
    assert.equal((forgedOutcome as { reason?: string }).reason, "expired");
    assert.equal(ap.status().disabled.agent, false, "an envelope that does not verify adds nothing");
    assert.ok(events.some((event) => event.event === "refused_disables_unverified" && event.generation === 3), JSON.stringify(events));
  } finally {
    await ap.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("(a) a held-back bundle's verified disable stands, as on a sync pass", async () => {
  const plane = new FakeControlPlane(scope);
  const keys = fleet();
  const first = bundleOf(plane, plane.promote(release(plane, 1)), keys.publicRaw);
  const dir = tempDir();
  const ap = await AirPrompterAgent.start({ ...scope, stateDir: dir, root: { pinned: publicJwkOf(plane.rootKey) }, fetch: offline, distributionKey: keys.distributionKey, vendoredBundle: { bundle: JSON.parse(first) } });
  try {
    // The fleet's rollback holds back every generation up to 3 (as a datastore rollback sets it on this host).
    (ap as unknown as { store: { holdBack: (below: number) => void } }).store.holdBack(3);
    const frozen = bundleOf(plane, plane.promote(release(plane, 2), { directives: [disable("support.triage")] }), keys.publicRaw);
    const outcome = await ap.applyBundle(frozen);
    assert.equal(outcome.outcome, "held_back");
    assert.equal(ap.generation, 1);
    assert.deepEqual(ap.status().disabled.slots, ["support.triage"], "a held-back release's disable reaches the host");
    assert.equal(ap.prompt("support.reply").render({}).text, "Reply v1.");
  } finally {
    await ap.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const persist of [false, undefined]) {
  test(`(b) a stage that fails after clearing the staged slot does not lose the staged release's Freeze at restart (persistRefusedDisables ${persist ?? "default, on"})`, async () => {
    const plane = new FakeControlPlane(scope);
    const keys = fleet();
    const first = bundleOf(plane, plane.promote(release(plane, 1)), keys.publicRaw);
    const dir = tempDir();
    const boot = (logger?: (event: Record<string, unknown>) => void) =>
      AirPrompterAgent.start({ ...scope, stateDir: dir, root: { pinned: publicJwkOf(plane.rootKey) }, fetch: offline, distributionKey: keys.distributionKey, vendoredBundle: { bundle: JSON.parse(first) }, ...(persist === false ? { persistRefusedDisables: false } : {}), ...(logger ? { logger } : {}) });
    const ap = await boot();
    try {
      // Generation 2 freezes support.reply and waits for an unlock: staged, not active.
      const staged = bundleOf(plane, plane.promote(release(plane, 2), { directives: [disable("support.reply")], applyPolicy: "unlock_required" }), keys.publicRaw);
      assert.equal((await ap.applyBundle(staged)).outcome, "staged");
      assert.deepEqual(ap.status().disabled.slots, ["support.reply"]);
      // Generation 3 arrives; the disk fails part-way through writing it into the staged slot.
      const store = (ap as unknown as { store: { fs: { writeFile: (...args: unknown[]) => void } } }).store;
      const writeFile = store.fs.writeFile.bind(store.fs);
      store.fs.writeFile = (path: unknown, ...rest: unknown[]) => {
        if (String(path).includes("payloads")) throw new Error("ENOSPC: no space left on device");
        writeFile(path, ...rest);
      };
      const third = bundleOf(plane, plane.promote(release(plane, 3), { applyPolicy: "unlock_required" }), keys.publicRaw);
      assert.equal((await ap.applyBundle(third)).outcome, "refused");
      store.fs.writeFile = writeFile;
    } finally {
      await ap.stop();
    }
    try {
      const events: Record<string, unknown>[] = [];
      const again = await boot((event) => void events.push(event));
      assert.equal(again.generation, 1);
      assert.deepEqual(again.status().disabled.slots, ["support.reply"], `the staged Freeze survives the failed stage and the restart: ${JSON.stringify(events)}`);
      assert.equal(again.prompt("support.triage").render({}).text, "Triage v1.");
      await again.stop();
      // The slot is discarded at that start; a second restart keeps the Freeze only through the store.json record.
      const third = await boot();
      assert.deepEqual(third.status().disabled.slots, persist !== false ? ["support.reply"] : [], persist !== false ? "kept in store.json across the second restart" : "without the record, one restart only");
      await third.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
