/**
 * AIR-2632: the shared disable record in the customer's own datastore. The puller writes `disables.json` (the signed
 * manifest of a release it verified and could not carry), forward only; every runtime re-verifies it against its own
 * pinned root and scope and applies its disables only, above what it has staged; the record is never deleted to lift.
 * A datastore that cannot be read leaves the last verified release serving; `requireAtBoot` is the opt-in to refuse.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AgentStartError, AirPrompterAgent, RenderRefusedError } from "../packages/sdk/src/agent.js";
import { generateX25519KeyPair } from "../packages/sdk/src/core/bundle/hpke.js";
import { SyncClient } from "../packages/sdk/src/core/control/client.js";
import type { Directive, Manifest } from "../packages/sdk/src/core/index.js";
import { publicJwkOf, trustedRootFromPinnedKey } from "../packages/sdk/src/core/protocol/trust.js";
import { datastoreKeys } from "../packages/sdk/src/sync/store/datastoreRecords.js";
import { MemoryReleaseDatastore, resolveHydration, type ReleaseKey } from "../packages/sdk/src/sync/store/releaseDatastore.js";
import { pullToDatastore } from "../packages/sdk/src/sync/sync/pullToDatastore.js";
import { FakeControlPlane } from "./helpers/controlPlane.js";

const scope: { organizationId: string; agentId: string; target: "prod" } = { organizationId: "org_1", agentId: "agt_shared", target: "prod" };
const key: ReleaseKey = { ...scope, region: null };
const tempDir = () => mkdtempSync(join(tmpdir(), "ap-shared-disables-"));
const noNetwork = async (): Promise<Response> => {
  throw new Error("runtimes never reach the control plane");
};
const disable = (tag: string): Directive => ({ kind: "disable", scope: "slot", tag, issuedAt: "2026-11-30T10:00:00Z" }) as Directive;

function setup() {
  const plane = new FakeControlPlane(scope);
  const fleetKey = generateX25519KeyPair();
  const datastore = new MemoryReleaseDatastore();
  const client = new SyncClient({ baseUrl: "https://api.test", agentId: scope.agentId, target: scope.target, apiKey: plane.apiKey, fetch: plane.fetch() });
  const trustedRoot = trustedRootFromPinnedKey({ purpose: "platform", environment: "prod", pinnedRoot: publicJwkOf(plane.rootKey) });
  const fetchRoot = async () => JSON.parse(await (await plane.fetch()("https://edge.test/roots/prod/root.json", {})).text());
  const pull = () => pullToDatastore({ datastore, region: null, client, scope, trustedRoot, fetchRoot, now: () => new Date().toISOString(), distributionPublicKey: fleetKey.publicRaw });
  return { plane, datastore, pull, distributionKey: { privateKey: fleetKey.privateKey, publicRaw: fleetKey.publicRaw } };
}

function release(plane: FakeControlPlane, version: number) {
  return [plane.slot({ tag: "support.reply", text: `Reply v${version}.`, versionId: `ver_r${version}` }), plane.slot({ tag: "support.triage", text: `Triage v${version}.`, versionId: `ver_t${version}` })];
}

/** Promote a release whose payloads the plane will not serve (the puller refuses it, payload_missing); returns a restore. */
function promoteWithoutPayloads(plane: FakeControlPlane, version: number, directives: Directive[]) {
  const slots = release(plane, version);
  const held = new Map(slots.map((slot) => [slot.contentHash, plane.payloads.get(slot.contentHash)!]));
  for (const slot of slots) plane.payloads.delete(slot.contentHash);
  plane.promote(slots, { directives });
  return () => {
    for (const [hash, bytes] of held) plane.payloads.set(hash, bytes);
  };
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

test("a release the puller cannot carry disables fleet-wide: a fresh host with no network reads disables.json; staging past it ignores it; it is never deleted", async () => {
  const { plane, datastore, pull, distributionKey } = setup();
  plane.promote(release(plane, 1));
  assert.equal((await pull()).status, "ok");
  const restore = promoteWithoutPayloads(plane, 2, [disable("support.reply")]);
  const refused = await pull();
  assert.equal(refused.status, "refused");
  assert.equal("disablesShared" in refused && refused.disablesShared, true);
  assert.equal((await datastore.disables(key))!.generation, 2);
  assert.deepEqual(await datastore.generations(key), [1], "no row for a release that could not be carried");

  const dir = tempDir();
  const events: Record<string, unknown>[] = [];
  const ap = await AirPrompterAgent.start({ ...scope, stateDir: dir, root: { pinned: publicJwkOf(plane.rootKey) }, fetch: noNetwork, distributionKey, datastore: { store: datastore }, logger: (event) => void events.push(event) });
  try {
    assert.equal(ap.generation, 1, "the last verified release serves");
    assert.ok(isDisabled(ap, "support.reply"), "the shared disable reached a host that never saw generation 2");
    assert.equal(ap.prompt("support.triage").render({}).text, "Triage v1.", "the rest serves");
    assert.ok(events.some((event) => event.event === "datastore_disables_applied" && event.generation === 2), JSON.stringify(events));

    // The payloads come back: generation 2 is carried and staged; the record is at or below it and ignored.
    restore();
    assert.equal((await pull()).status, "ok");
    await ap.hydrate();
    assert.equal(ap.generation, 2);
    assert.ok(isDisabled(ap, "support.reply"), "generation 2's own disable");
    // Generation 3 lifts it and is carried: the lift lands when it is staged, with the record still in the datastore.
    plane.promote(release(plane, 3), { directives: [] });
    assert.equal((await pull()).status, "ok");
    await ap.hydrate();
    assert.equal(ap.generation, 3);
    assert.equal(ap.prompt("support.reply").render({}).text, "Reply v3.");
    assert.equal((await datastore.disables(key))!.generation, 2, "never deleted to lift");
  } finally {
    await ap.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only a refused manifest with a disable is shared, and the record only moves forward", async () => {
  const { plane, datastore, pull } = setup();
  plane.promote(release(plane, 1));
  await pull();
  promoteWithoutPayloads(plane, 2, []);
  const refused = await pull();
  assert.equal(refused.status, "refused");
  assert.equal(await datastore.disables(key), null, "nothing to disable, nothing written");

  promoteWithoutPayloads(plane, 3, [disable("support.reply")]);
  await pull();
  const three = (await datastore.disables(key))!;
  assert.equal(three.generation, 3);
  // An older puller's (or a replayed) write never moves it back.
  await datastore.putDisables(key, { ...three, generation: 2, manifest: { ...three.manifest, payload: { ...three.manifest.payload, generation: 2 } } as Manifest });
  assert.equal((await datastore.disables(key))!.generation, 3);
  // A record a newer writer wrote in a format this one cannot read is left alone.
  const path = datastoreKeys("airprompter/", key).disables;
  assert.equal(await datastore.kv.put(path, '{"format":2,"generation":9,"kind":"disables"}', { ifVersion: (await datastore.kv.get(path))!.version }), true);
  await datastore.putDisables(key, { ...three, generation: 4, manifest: { ...three.manifest, payload: { ...three.manifest.payload, generation: 4 } } as Manifest });
  assert.equal((await datastore.kv.get(path))!.value, '{"format":2,"generation":9,"kind":"disables"}');
  // And a reader that cannot read it still serves the rows, reporting why.
  const plan = await resolveHydration(datastore, key);
  assert.equal(plan.row!.generation, 1);
  assert.equal(plan.disables, null);
  assert.match(plan.disablesUnreadable ?? "", /format 2/);
});

test("a record that does not verify against this host's root and scope is ignored and logged; the release in hand serves", async () => {
  const { plane, datastore, pull, distributionKey } = setup();
  plane.promote(release(plane, 1));
  await pull();
  promoteWithoutPayloads(plane, 2, [disable("support.reply")]);
  await pull();
  const record = (await datastore.disables(key))!;
  // Tampered: a disable added after signing.
  const tampered = { ...record.manifest, payload: { ...record.manifest.payload, directives: [disable("support.reply"), disable("support.triage")] } } as Manifest;
  await datastore.kv.delete(datastoreKeys("airprompter/", key).disables);
  await datastore.putDisables(key, { ...record, manifest: tampered });

  const dir = tempDir();
  const events: Record<string, unknown>[] = [];
  const ap = await AirPrompterAgent.start({ ...scope, stateDir: dir, root: { pinned: publicJwkOf(plane.rootKey) }, fetch: noNetwork, distributionKey, datastore: { store: datastore }, logger: (event) => void events.push(event) });
  try {
    assert.equal(ap.generation, 1);
    assert.equal(ap.prompt("support.reply").render({}).text, "Reply v1.");
    assert.equal(ap.prompt("support.triage").render({}).text, "Triage v1.");
    assert.ok(events.some((event) => event.event === "datastore_disables_rejected" && event.generation === 2), JSON.stringify(events));
  } finally {
    await ap.stop();
    rmSync(dir, { recursive: true, force: true });
  }

  // Another agent's manifest, signed by the same root, under this key: the scope does not match, so it is ignored too.
  const otherPlane = new FakeControlPlane({ ...scope, agentId: "agt_other" }, plane.apiKey, { rootKey: plane.rootKey, signingKey: plane.signingKey });
  const foreign = otherPlane.promote(release(otherPlane, 1), { directives: [disable("support.reply")], generation: 5 });
  await datastore.putDisables(key, { generation: 5, manifest: foreign, recordedAt: new Date().toISOString() });
  const dir2 = tempDir();
  const events2: Record<string, unknown>[] = [];
  const ap2 = await AirPrompterAgent.start({ ...scope, stateDir: dir2, root: { pinned: publicJwkOf(plane.rootKey) }, fetch: noNetwork, distributionKey, datastore: { store: datastore }, logger: (event) => void events2.push(event) });
  try {
    assert.equal(ap2.prompt("support.reply").render({}).text, "Reply v1.");
    assert.ok(events2.some((event) => event.event === "datastore_disables_rejected" && event.generation === 5), JSON.stringify(events2));
  } finally {
    await ap2.stop();
    rmSync(dir2, { recursive: true, force: true });
  }
});

test("a datastore down at start: the host serves what it holds and reports unavailable; requireAtBoot refuses to start instead", async () => {
  const { plane, datastore, pull, distributionKey } = setup();
  plane.promote(release(plane, 1));
  await pull();
  const dir = tempDir();
  const first = await AirPrompterAgent.start({ ...scope, stateDir: dir, root: { pinned: publicJwkOf(plane.rootKey) }, fetch: noNetwork, distributionKey, datastore: { store: datastore } });
  await first.stop();
  const down = new Proxy(datastore, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? () => Promise.reject(new Error("connection refused")) : value;
    },
  });
  const again = await AirPrompterAgent.start({ ...scope, stateDir: dir, root: { pinned: publicJwkOf(plane.rootKey) }, fetch: noNetwork, distributionKey, datastore: { store: down } });
  try {
    assert.equal(again.generation, 1);
    assert.equal(again.status().datastore!.lastOutcome, "unavailable");
  } finally {
    await again.stop();
  }
  await assert.rejects(
    AirPrompterAgent.start({ ...scope, stateDir: dir, root: { pinned: publicJwkOf(plane.rootKey) }, fetch: noNetwork, distributionKey, datastore: { store: down, requireAtBoot: true } }),
    (error: unknown) => error instanceof AgentStartError && error.code === "datastore_unavailable",
  );
  rmSync(dir, { recursive: true, force: true });
});

test("requireAtBoot also refuses when disables.json cannot be read; with persistRefusedDisables a shared disable survives a restart during a double outage", async () => {
  const { plane, datastore, pull, distributionKey } = setup();
  plane.promote(release(plane, 1));
  await pull();
  promoteWithoutPayloads(plane, 2, [disable("support.reply")]);
  await pull();
  const path = datastoreKeys("airprompter/", key).disables;
  const unreadable = new Proxy(datastore, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop === "disables") return () => Promise.reject(new Error(`access denied: ${path}`));
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const dir = tempDir();
  try {
    await assert.rejects(
      AirPrompterAgent.start({ ...scope, stateDir: dir, root: { pinned: publicJwkOf(plane.rootKey) }, fetch: noNetwork, distributionKey, datastore: { store: unreadable, requireAtBoot: true } }),
      (error: unknown) => error instanceof AgentStartError && error.code === "datastore_unavailable" && /access denied/.test(error.message),
    );
    // Without the opt-in the rows serve and the unread record is reported.
    const events: Record<string, unknown>[] = [];
    const lenient = await AirPrompterAgent.start({ ...scope, stateDir: dir, root: { pinned: publicJwkOf(plane.rootKey) }, fetch: noNetwork, distributionKey, datastore: { store: unreadable }, logger: (event) => void events.push(event) });
    assert.equal(lenient.generation, 1);
    assert.ok(events.some((event) => event.event === "datastore_disables_unreadable"));
    await lenient.stop();

    // A host that read the record keeps it in store.json; restarted while the datastore and the control plane are down, it still disables.
    const first = await AirPrompterAgent.start({ ...scope, stateDir: dir, root: { pinned: publicJwkOf(plane.rootKey) }, fetch: noNetwork, distributionKey, datastore: { store: datastore }, persistRefusedDisables: true });
    assert.ok(isDisabled(first, "support.reply"));
    await first.stop();
    const down = new Proxy(datastore, { get: (target, prop, receiver) => (typeof Reflect.get(target, prop, receiver) === "function" ? () => Promise.reject(new Error("connection refused")) : Reflect.get(target, prop, receiver)) });
    const again = await AirPrompterAgent.start({ ...scope, stateDir: dir, root: { pinned: publicJwkOf(plane.rootKey) }, fetch: noNetwork, distributionKey, datastore: { store: down }, persistRefusedDisables: true });
    assert.equal(again.generation, 1);
    assert.equal(again.status().datastore!.lastOutcome, "unavailable");
    assert.ok(isDisabled(again, "support.reply"), "the shared disable held across the restart");
    await again.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
