/**
 * The fleet over one `KvStore`, shared by the datastore adapter tests: the puller writes three releases through it, a
 * runtime hydrates from the rows and rolls back through them, and the raw records are read as any other SDK would.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { KvStore } from "../../packages/sdk/src/sync/store/kvStore.js";
import { kvReleaseDatastore, rollbackDatastore, type ReleaseKey } from "../../packages/sdk/src/sync/store/releaseDatastore.js";
import { datastoreKeys, decodeDatastoreRecord } from "../../packages/sdk/src/sync/store/datastoreRecords.js";
import { pullToDatastore } from "../../packages/sdk/src/sync/sync/pullToDatastore.js";
import { AirPrompterAgent } from "../../packages/sdk/src/agent.js";
import { generateX25519KeyPair } from "../../packages/sdk/src/core/bundle/hpke.js";
import { SyncClient } from "../../packages/sdk/src/core/control/client.js";
import { publicJwkOf, trustedRootFromPinnedKey } from "../../packages/sdk/src/core/protocol/trust.js";
import { FakeControlPlane } from "./controlPlane.js";

export const scope: { organizationId: string; agentId: string; target: "dev" | "staging" | "prod" } = { organizationId: "org_1", agentId: "agt_1", target: "prod" };

/** The fleet over one KvStore: pull three releases, boot a runtime on the rows, roll the fleet back, and read the raw records. */
export async function fleetOver(kv: KvStore, prefix: string): Promise<void> {
  const datastore = kvReleaseDatastore(kv, { prefix });
  const plane = new FakeControlPlane(scope);
  const fleet = generateX25519KeyPair();
  const client = new SyncClient({ baseUrl: "https://api.test", agentId: scope.agentId, target: scope.target, apiKey: plane.apiKey, fetch: plane.fetch() });
  const trustedRoot = trustedRootFromPinnedKey({ purpose: "platform", environment: "prod", pinnedRoot: publicJwkOf(plane.rootKey) });
  const fetchRoot = async () => JSON.parse(await (await plane.fetch()("https://edge.test/roots/prod/root.json", {})).text());
  for (const text of ["v1", "v2", "v3"]) {
    plane.promote([plane.slot({ tag: "support.reply", text, versionId: `ver_${text}` })]);
    const pulled = await pullToDatastore({ datastore, client, scope, trustedRoot, fetchRoot, now: () => new Date().toISOString(), distributionPublicKey: fleet.publicRaw });
    assert.equal(pulled.status, "ok", JSON.stringify(pulled));
  }
  const key: ReleaseKey = { ...scope, region: null };
  const keys = datastoreKeys(prefix, key);
  // The shared records, as any other SDK would read them.
  assert.equal(decodeDatastoreRecord((await kv.get(keys.latest))!.value, "latest").generation, 3);
  assert.equal(decodeDatastoreRecord((await kv.get(keys.release(2)))!.value, "release", 2).generation, 2);
  assert.ok(decodeDatastoreRecord((await kv.get(keys.edge))!.value, "edge").lastOriginAt);

  const dir = mkdtempSync(join(tmpdir(), "ap-adapter-"));
  try {
    const ap = await AirPrompterAgent.start({ ...scope, stateDir: dir, root: { pinned: publicJwkOf(plane.rootKey) }, fetch: async () => { throw new Error("offline"); }, distributionKey: { privateKey: fleet.privateKey, publicRaw: fleet.publicRaw }, datastore: { store: datastore } });
    assert.equal(ap.generation, 3);
    assert.equal((await rollbackDatastore({ datastore, key, reason: "adapter test" })).ok, true);
    assert.deepEqual(await ap.hydrate(), { outcome: "rolled_back", generation: 2, heldBackBelow: 3 });
    assert.equal(ap.prompt("support.reply").render({}).text, "v2");
    await ap.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const name of await kv.list(prefix)) await kv.delete(name);
}
