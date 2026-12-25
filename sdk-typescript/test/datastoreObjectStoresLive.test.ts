/**
 * The Azure Blob Storage and Google Cloud Storage adapters through the real client libraries, against a live
 * endpoint. Each runs the `KvStore` contract (`checkKvStore`) and the fleet (pull, hydrate, roll back), shows that a
 * missing container or bucket is an error, and removes what it created. Without an endpoint a test skips and says so;
 * this file is apart from `datastoreAdapters.test.ts`, whose CI step fails on a skip.
 *
 *   AIRPROMPTER_TEST_AZURE_BLOB_CONNECTION_STRING   Azurite, or an account. The test makes and deletes its own container.
 *   AIRPROMPTER_TEST_GCS_ENDPOINT                   an emulator; no credentials are sent. The test makes its bucket
 *                                                   (AIRPROMPTER_TEST_GCS_BUCKET, or a name of its own) when it is
 *                                                   not there, and deletes the one it made.
 *   AIRPROMPTER_TEST_GCS_BUCKET, no endpoint        the real service, with default credentials, in a bucket that
 *                                                   exists; the test never creates or deletes it.
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";

import { BlobServiceClient } from "@azure/storage-blob";
import { Storage } from "@google-cloud/storage";
import { PassThroughClient } from "google-auth-library";

import { azureBlobKvStore } from "../packages/datastore-azure-blob/src/index.js";
import { gcsKvStore } from "../packages/datastore-gcs/src/index.js";
import { checkKvStore } from "../packages/sdk/src/sync/store/kvStore.js";
import { fleetOver } from "./helpers/datastoreFleet.js";

const run = `run-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;

const azureConnection = process.env.AIRPROMPTER_TEST_AZURE_BLOB_CONNECTION_STRING;
test("azure blob: the KvStore contract and the fleet, on a live endpoint through @azure/storage-blob", { skip: azureConnection ? false : "AIRPROMPTER_TEST_AZURE_BLOB_CONNECTION_STRING is not set" }, async () => {
  const service = BlobServiceClient.fromConnectionString(azureConnection!);
  const containerClient = service.getContainerClient(`ap-kv-test-${run}`);
  await containerClient.create();
  try {
    const kv = azureBlobKvStore({ containerClient, keyPrefix: "teams/acme/" });
    const report = await checkKvStore(kv, { racers: 8 });
    assert.deepEqual(report.failures, []);
    await fleetOver(kv, "fleet/");
    assert.deepEqual(await kv.list(""), [], "nothing is left in the container");
    const absent = azureBlobKvStore({ containerClient: service.getContainerClient(`ap-kv-absent-${run}`) });
    const missing = (error: { code?: string; details?: { errorCode?: string } }) => (error.details?.errorCode ?? error.code) === "ContainerNotFound";
    await assert.rejects(absent.get("k"), missing, "a missing container is an error, never an empty store");
    await assert.rejects(absent.put("k", "v", { ifAbsent: true }), missing);
  } finally {
    await containerClient.delete();
  }
});

const gcsEndpoint = process.env.AIRPROMPTER_TEST_GCS_ENDPOINT;
const gcsBucket = process.env.AIRPROMPTER_TEST_GCS_BUCKET;
test("gcs: the KvStore contract and the fleet, on a live endpoint through @google-cloud/storage", { skip: gcsEndpoint || gcsBucket ? false : "neither AIRPROMPTER_TEST_GCS_ENDPOINT nor AIRPROMPTER_TEST_GCS_BUCKET is set" }, async () => {
  // An emulator takes no credentials: the pass-through client sends none and looks for none. The real service gets
  // the default ones.
  const storage = gcsEndpoint ? new Storage({ apiEndpoint: gcsEndpoint, projectId: process.env.AIRPROMPTER_TEST_GCS_PROJECT ?? "test", authClient: new PassThroughClient() }) : new Storage();
  const bucket = storage.bucket(gcsBucket ?? `ap-kv-test-${run}`);
  // Only on an emulator, and only when it is not there: a real bucket is the operator's.
  let created = false;
  if (gcsEndpoint && !(await bucket.exists())[0]) {
    await bucket.create();
    created = true;
  }
  try {
    const kv = gcsKvStore({ bucket, keyPrefix: `${run}/` });
    const report = await checkKvStore(kv, { racers: 8 });
    assert.deepEqual(report.failures, []);
    await fleetOver(kv, "fleet/");
    assert.deepEqual(await kv.list(""), [], "nothing is left under the run's prefix");
    // On an emulator only: on the real service a made-up name may be someone else's bucket, which answers 403.
    if (gcsEndpoint) {
      const absent = gcsKvStore({ bucket: storage.bucket(`ap-kv-absent-${run}`) });
      await assert.rejects(absent.get("k"), /does not exist/, "a missing bucket is an error, never an empty store");
      await assert.rejects(absent.put("k", "v", { ifAbsent: true }), /does not exist/);
      await assert.rejects(absent.put("k", "v", { ifVersion: "17" }), /does not exist/);
      await assert.rejects(absent.delete("k"), /does not exist/);
    }
  } finally {
    if (created) await bucket.delete();
  }
});
