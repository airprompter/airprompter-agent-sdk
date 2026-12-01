/**
 * AIR-2610, owner rulings 2026-11-30.
 *
 * (a1) A lift takes effect only once its release is staged. A refused or unstaged release, or a sync pass with a
 * payload missing, contributes its disables and never a lift, on the sync path and the bundle path alike; the next
 * pass that stages the release applies the lift; the last verified release keeps serving throughout.
 *
 * (b1) With `persistRefusedDisables` (on by default since AIR-2631), those disables are kept in store.json (format 3) as the signed manifest and
 * re-verified against the trusted root at start: a restart keeps them, a tampered record is dropped and logged, and
 * the release in hand keeps serving. A format-2 store still loads.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AirPrompterAgent, RenderRefusedError, type StartOptions } from "../packages/sdk/src/agent.js";
import { generateX25519KeyPair } from "../packages/sdk/src/core/bundle/hpke.js";
import { SyncClient } from "../packages/sdk/src/core/control/client.js";
import { publicJwkOf, trustedRootFromPinnedKey } from "../packages/sdk/src/core/protocol/trust.js";
import type { Directive } from "../packages/sdk/src/core/index.js";
import { SlotStore } from "../packages/sdk/src/sync/store/slotStore.js";
import { pullBundle } from "../packages/sdk/src/sync/sync/pullBundle.js";
import { FakeControlPlane } from "./helpers/controlPlane.js";

const scope: { organizationId: string; agentId: string; target: "prod" } = { organizationId: "org_1", agentId: "agt_lift", target: "prod" };
const tempDir = () => mkdtempSync(join(tmpdir(), "ap-refused-disables-"));
const disable = (tag: string): Directive => ({ kind: "disable", scope: "slot", tag, issuedAt: "2026-11-30T10:00:00Z" }) as Directive;
const noNetwork = async (): Promise<Response> => {
  throw new Error("offline");
};

function release(plane: FakeControlPlane, version = 1) {
  return [plane.slot({ tag: "support.reply", text: `Reply v${version}.`, versionId: `ver_r${version}` }), plane.slot({ tag: "support.triage", text: `Triage v${version}.`, versionId: `ver_t${version}` })];
}

async function start(plane: FakeControlPlane, dir: string, extra: Partial<StartOptions> = {}): Promise<AirPrompterAgent> {
  return AirPrompterAgent.start({ ...scope, apiKey: plane.apiKey, baseUrl: "https://api.test", stateDir: dir, root: { pinned: publicJwkOf(plane.rootKey) }, sync: { mode: "resident", pollSeconds: 3600, rootUrl: "https://edge.test/roots/prod/root.json" }, fetch: plane.fetch(), ...extra } as StartOptions);
}

const isDisabled = (ap: AirPrompterAgent, tag: string) => {
  try {
    ap.prompt(tag).render({});
    return false;
  } catch (error) {
    if (error instanceof RenderRefusedError && error.reason === "disabled") return true;
    throw error;
  }
};
const storeFile = (dir: string) => join(SlotStore.path({ stateDir: dir, ...scope }), "store.json");
const readStore = (dir: string) => JSON.parse(readFileSync(storeFile(dir), "utf8")) as { version: number; refusedDisables?: { manifest: { payload: { generation: number; directives: Directive[] } } } };

/** Promote a release whose new payloads the plane will not serve: the sync pass refuses it with payload_missing. */
function promoteWithoutPayloads(plane: FakeControlPlane, version: number, directives: Directive[]) {
  const slots = release(plane, version);
  for (const slot of slots) plane.payloads.delete(slot.contentHash);
  const held = new Map(slots.map((slot) => [slot.contentHash, Buffer.from(`${slot.tag === "support.reply" ? "Reply" : "Triage"} v${version}.`, "utf8")]));
  plane.promote(slots, { directives });
  return () => {
    for (const [hash, bytes] of held) plane.payloads.set(hash, bytes);
  };
}

test("sync path: a refused release (payload missing) that carries a lift does not lift; the next pass that stages it does; serving never stops", async () => {
  const plane = new FakeControlPlane(scope);
  plane.promote(release(plane, 1), { directives: [disable("support.reply")] });
  const dir = tempDir();
  const events: Record<string, unknown>[] = [];
  const ap = await start(plane, dir, { logger: (event) => void events.push(event) });
  try {
    assert.equal(ap.generation, 1);
    assert.deepEqual(ap.status().disabled.slots, ["support.reply"]);

    // Generation 2 lifts the disable, and its payloads cannot be fetched.
    const restore = promoteWithoutPayloads(plane, 2, []);
    await ap.syncNow();
    assert.equal(ap.status().lastRefusal, "payload_missing");
    assert.equal(ap.generation, 1, "the last verified release keeps serving");
    assert.deepEqual(ap.status().disabled.slots, ["support.reply"], "a release never staged lifts nothing");
    assert.ok(isDisabled(ap, "support.reply"));
    assert.equal(ap.prompt("support.triage").render({}).text, "Triage v1.", "the rest serves");
    assert.equal(events.some((event) => event.event === "disable_lifted"), false, JSON.stringify(events));

    // The payloads come back: the pass stages (and activates) generation 2, and only now the lift lands.
    restore();
    await ap.syncNow();
    assert.equal(ap.generation, 2);
    assert.deepEqual(ap.status().disabled.slots, []);
    assert.equal(ap.prompt("support.reply").render({}).text, "Reply v2.");
  } finally {
    await ap.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sync path: a refused release's disables still apply, on top of what serves", async () => {
  const plane = new FakeControlPlane(scope);
  plane.promote(release(plane, 1));
  const dir = tempDir();
  const ap = await start(plane, dir);
  try {
    promoteWithoutPayloads(plane, 2, [disable("support.triage")]);
    await ap.syncNow();
    assert.equal(ap.generation, 1);
    assert.deepEqual(ap.status().disabled.slots, ["support.triage"], "a Freeze rides a release the host cannot take");
    assert.equal(ap.prompt("support.reply").render({}).text, "Reply v1.", "serving continues");
    // A capability this SDK lacks refuses generation 3; its disable still lands, and generation 2's is replaced.
    plane.promote(release(plane, 1), { directives: [disable("support.reply")], requiredCapabilities: ["capability_from_the_future"] });
    await ap.syncNow();
    assert.equal(ap.status().lastRefusal, "protocol_unsupported");
    assert.deepEqual(ap.status().disabled.slots, ["support.reply"]);
    assert.equal(ap.prompt("support.triage").render({}).text, "Triage v1.");
  } finally {
    await ap.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sync path: a release staged under unlock_required lifts once staged, before its unlock", async () => {
  const plane = new FakeControlPlane(scope);
  plane.promote(release(plane, 1), { directives: [disable("support.reply")], applyPolicy: "unlock_required" });
  const dir = tempDir();
  const ap = await start(plane, dir);
  try {
    await ap.unlock();
    assert.equal(ap.generation, 1);
    assert.deepEqual(ap.status().disabled.slots, ["support.reply"]);
    plane.promote(release(plane, 2), { directives: [], applyPolicy: "unlock_required" });
    await ap.syncNow();
    assert.equal(ap.status().stagedGeneration, 2);
    assert.equal(ap.generation, 1);
    assert.deepEqual(ap.status().disabled.slots, [], "staged is staged: the lift stands");
  } finally {
    await ap.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("persisted: a restart during the outage keeps a refused release's disable, re-verified at start, until a release supersedes it", async () => {
  const plane = new FakeControlPlane(scope);
  plane.promote(release(plane, 1));
  const dir = tempDir();
  const first = await start(plane, dir);
  assert.equal(readStore(dir).version, 2, "a store with nothing only format 3 can say is format 2");
  const restore = promoteWithoutPayloads(plane, 2, [disable("support.reply")]);
  await first.syncNow();
  assert.deepEqual(first.status().disabled.slots, ["support.reply"]);
  const kept = readStore(dir);
  assert.equal(kept.version, 3);
  assert.equal(kept.refusedDisables?.manifest.payload.generation, 2, "the signed manifest is kept");
  await first.stop();

  // The control plane is unreachable at the restart: the disable stands from the store alone.
  const events: Record<string, unknown>[] = [];
  const offline = await start(plane, dir, { fetch: noNetwork, logger: (event) => void events.push(event) });
  try {
    assert.equal(offline.generation, 1, "serving the last verified release");
    assert.deepEqual(offline.status().disabled.slots, ["support.reply"], "the restart keeps the disable");
    assert.ok(isDisabled(offline, "support.reply"));
    assert.equal(offline.prompt("support.triage").render({}).text, "Triage v1.");
    assert.ok(events.some((event) => event.event === "refused_disables_restored" && event.generation === 2), JSON.stringify(events));
  } finally {
    await offline.stop();
  }

  // Back online with the payloads: generation 2 activates, its own directives govern, the record goes, format 2 again.
  restore();
  const online = await start(plane, dir);
  try {
    await online.syncNow();
    assert.equal(online.generation, 2);
    assert.deepEqual(online.status().disabled.slots, ["support.reply"], "generation 2's own disable");
    assert.equal(readStore(dir).refusedDisables, undefined);
    assert.equal(readStore(dir).version, 2);
  } finally {
    await online.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("persisted: a tampered record is rejected at start with the reason logged; the release in hand serves, and the store is format 2 again", async () => {
  const plane = new FakeControlPlane(scope);
  plane.promote(release(plane, 1));
  const dir = tempDir();
  const first = await start(plane, dir);
  promoteWithoutPayloads(plane, 2, [disable("support.reply")]);
  await first.syncNow();
  await first.stop();

  // Someone with write access to the host moves the disable to another slot: the signature no longer covers it.
  const file = readStore(dir);
  file.refusedDisables!.manifest.payload.directives = [disable("support.triage")];
  writeFileSync(storeFile(dir), JSON.stringify(file, null, 2));
  const events: Record<string, unknown>[] = [];
  const ap = await start(plane, dir, { fetch: noNetwork, logger: (event) => void events.push(event) });
  try {
    assert.equal(ap.generation, 1);
    assert.deepEqual(ap.status().disabled.slots, [], "nothing from a record that does not verify");
    assert.equal(ap.prompt("support.triage").render({}).text, "Triage v1.");
    assert.equal(ap.prompt("support.reply").render({}).text, "Reply v1.");
    const rejected = events.find((event) => event.event === "refused_disables_rejected");
    assert.ok(rejected, JSON.stringify(events));
    assert.equal(rejected.reason, "signature_invalid");
    assert.equal(rejected.generation, 2);
    assert.equal(readStore(dir).refusedDisables, undefined, "dropped");
    assert.equal(readStore(dir).version, 2);
  } finally {
    await ap.stop();
  }

  // A record for another agent (signed, but not for this scope) is rejected as such.
  const otherScope = { ...scope, agentId: "agt_other" };
  const other = new FakeControlPlane(otherScope, plane.apiKey, { rootKey: plane.rootKey, signingKey: plane.signingKey });
  const foreign = other.promote([other.slot({ tag: "support.reply", text: "x" })], { directives: [disable("support.reply")], generation: 7 });
  const store = readStore(dir) as Record<string, unknown>;
  writeFileSync(storeFile(dir), JSON.stringify({ ...store, version: 3, refusedDisables: { manifest: foreign, recordedAt: "2026-11-30T10:00:00Z" } }, null, 2));
  const again: Record<string, unknown>[] = [];
  const ap2 = await start(plane, dir, { fetch: noNetwork, logger: (event) => void again.push(event) });
  try {
    assert.deepEqual(ap2.status().disabled.slots, []);
    const reason = again.find((event) => event.event === "refused_disables_rejected")?.reason;
    assert.equal(reason, "scope_mismatch", JSON.stringify(again));
  } finally {
    await ap2.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("persisted by default (AIR-2631): with no option a refused release's disable is kept and a restart during the outage keeps it", async () => {
  const plane = new FakeControlPlane(scope);
  plane.promote(release(plane, 1));
  const dir = tempDir();
  try {
    const first = await start(plane, dir);
    promoteWithoutPayloads(plane, 2, [disable("support.reply")]);
    await first.syncNow();
    await first.stop();
    assert.equal(readStore(dir).version, 3, "the default writes the record");
    assert.equal(readStore(dir).refusedDisables?.manifest.payload.generation, 2);
    const events: Record<string, unknown>[] = [];
    const offline = await start(plane, dir, { fetch: noNetwork, logger: (event) => void events.push(event) });
    try {
      assert.equal(offline.generation, 1);
      assert.deepEqual(offline.status().disabled.slots, ["support.reply"], "the restart keeps the disable with no option set");
      assert.ok(events.some((event) => event.event === "refused_disables_restored" && event.generation === 2), JSON.stringify(events));
    } finally {
      await offline.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("persisted: with persistRefusedDisables false nothing is written (format 2), and a record a writer left is still honoured", async () => {
  const plane = new FakeControlPlane(scope);
  plane.promote(release(plane, 1));
  const dir = tempDir();
  const withRecord = tempDir();
  try {
    const ap = await start(plane, dir, { persistRefusedDisables: false });
    promoteWithoutPayloads(plane, 2, [disable("support.reply")]);
    await ap.syncNow();
    assert.deepEqual(ap.status().disabled.slots, ["support.reply"]);
    assert.equal(readStore(dir).version, 2);
    assert.equal(readStore(dir).refusedDisables, undefined);
    await ap.stop();

    // Generation 2 is still promoted without its payloads: a host on the default records its disable.
    const recorder = await start(plane, withRecord);
    await recorder.syncNow();
    await recorder.stop();
    assert.equal(readStore(withRecord).version, 3);
    const reader = await start(plane, withRecord, { fetch: noNetwork, persistRefusedDisables: false });
    assert.deepEqual(reader.status().disabled.slots, ["support.reply"], "a reader honours the record whatever its own option: a setting never lifts a Freeze");
    await reader.stop();
    assert.equal(readStore(withRecord).version, 3, "turning the option off does not drop a kept record");

    // Online with `false`: a sync pass that sees the same refused generation 2 again leaves the record alone.
    const online = await start(plane, withRecord, { persistRefusedDisables: false });
    await online.syncNow();
    assert.notEqual(online.generation, 2, "generation 2 is still refused");
    await online.stop();
    assert.equal(readStore(withRecord).version, 3, "the same refused release seen again keeps the record");
    assert.equal(readStore(withRecord).refusedDisables?.manifest.payload.generation, 2);
    const offlineAgain = await start(plane, withRecord, { fetch: noNetwork, persistRefusedDisables: false });
    assert.deepEqual(offlineAgain.status().disabled.slots, ["support.reply"], "an offline restart after that sync keeps the Freeze");
    await offlineAgain.stop();

    // A newer refused release with a disable replaces the record under `false` (documented): it is cleared, not rewritten.
    promoteWithoutPayloads(plane, 3, [disable("support.triage")]);
    const newer = await start(plane, withRecord, { persistRefusedDisables: false });
    await newer.syncNow();
    assert.deepEqual(newer.status().disabled.slots, ["support.triage"], "generation 3's disable stands in memory");
    await newer.stop();
    assert.equal(readStore(withRecord).version, 2, "a newer release clears the kept record under false");
    assert.equal(readStore(withRecord).refusedDisables, undefined);
    const afterNewer = await start(plane, withRecord, { fetch: noNetwork, persistRefusedDisables: false });
    assert.deepEqual(afterNewer.status().disabled.slots, [], "with false, nothing of generation 3 is kept across an offline restart");
    await afterNewer.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(withRecord, { recursive: true, force: true });
  }
});

test("bundle path: a bundle refused at the stage contributes its disables and never its lift; the next bundle that stages lifts", async () => {
  const plane = new FakeControlPlane(scope);
  plane.promote(release(plane, 1), { directives: [disable("support.reply")] });
  const fleetKey = generateX25519KeyPair();
  const distributionKey = { privateKey: fleetKey.privateKey, publicRaw: fleetKey.publicRaw };
  const client = new SyncClient({ baseUrl: "https://api.test", agentId: scope.agentId, target: scope.target, apiKey: plane.apiKey, fetch: plane.fetch() });
  const trustedRoot = trustedRootFromPinnedKey({ purpose: "platform", environment: "prod", pinnedRoot: publicJwkOf(plane.rootKey) });
  const fetchRoot = async () => JSON.parse(await (await plane.fetch()("https://edge.test/roots/prod/root.json", {})).text());
  const pull = async () => {
    const result = await pullBundle({ client, scope, trustedRoot, fetchRoot, now: () => new Date().toISOString(), distributionPublicKey: fleetKey.publicRaw });
    assert.equal(result.status, "ok");
    return JSON.stringify((result as { bundle: unknown }).bundle);
  };
  const first = await pull();
  const dir = tempDir();
  const ap = await AirPrompterAgent.start({ ...scope, stateDir: dir, root: { pinned: publicJwkOf(plane.rootKey) }, fetch: noNetwork, distributionKey, vendoredBundle: { bundle: JSON.parse(first) } });
  try {
    assert.deepEqual(ap.status().disabled.slots, ["support.reply"]);
    const store = (ap as unknown as { store: { stage: SlotStore["stage"] } }).store;
    const stage = store.stage.bind(store);
    store.stage = () => {
      throw new Error("ENOSPC: no space left on device");
    };
    // Generation 2 lifts support.reply and disables support.triage; the disk refuses the stage.
    plane.promote(release(plane, 2), { directives: [disable("support.triage")] });
    const second = await pull();
    const refused = await ap.applyBundle(second);
    assert.equal(refused.outcome, "refused");
    assert.equal(ap.generation, 1, "serving generation 1 throughout");
    assert.deepEqual(ap.status().disabled.slots, ["support.reply", "support.triage"], "the new disable lands; the lift does not");
    assert.ok(isDisabled(ap, "support.reply"));

    store.stage = stage;
    const applied = await ap.applyBundle(second);
    assert.equal(applied.outcome, "activated");
    assert.equal(ap.generation, 2);
    assert.deepEqual(ap.status().disabled.slots, ["support.triage"], "staged: the lift lands with it");
    assert.equal(ap.prompt("support.reply").render({}).text, "Reply v2.");
  } finally {
    await ap.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
