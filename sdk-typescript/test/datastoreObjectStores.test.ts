/**
 * The Azure Blob Storage and Google Cloud Storage adapters. Each runs the `KvStore` contract (`checkKvStore`:
 * conditional writes, exact prefixes, racing writers) and the fleet over an in-memory fake of its client that keeps
 * the service's rules: the condition is checked with the write, a listing comes in pages, and a refusal has the
 * shape the client library throws. The error mapping and the write conditions are then checked case by case. A
 * fake write with no condition overwrites, as the services do, so a put that lost its condition fails here. The same
 * suites through the real client libraries are in `datastoreObjectStoresLive.test.ts`.
 */

import assert from "node:assert/strict";
import { PassThrough, Readable } from "node:stream";
import test from "node:test";

import { azureBlobKvStore } from "../packages/datastore-azure-blob/src/index.js";
import { gcsKvStore } from "../packages/datastore-gcs/src/index.js";
import { checkKvStore } from "../packages/sdk/src/sync/store/kvStore.js";
import { fleetOver } from "./helpers/datastoreFleet.js";

const CONTENT_TYPE = "application/json; charset=utf-8";

// ----------------------------------------------------------------------------- Azure Blob Storage, faked

/** What `@azure/storage-blob` throws for a refused request (a `RestError`), as Azurite and the service answer it. */
const restError = (code: string, statusCode: number) => Object.assign(new Error(code), { name: "RestError", code, statusCode, details: { errorCode: code } });

/** One container in memory. A write checks its condition and stores in one step, as the service does. */
class FakeContainer {
  readonly blobs = new Map<string, { body: Buffer; etag: string; contentType: string | undefined }>();
  readonly calls: Array<{ op: string; name: string; conditions?: unknown; length?: number }> = [];
  listPages = 0;
  private writes = 0;
  constructor(private readonly pageSize = 2) {}

  getBlockBlobClient(name: string) {
    return {
      download: async () => {
        this.calls.push({ op: "download", name });
        const blob = this.blobs.get(name);
        if (!blob) throw restError("BlobNotFound", 404);
        // Two chunks, cut mid-way: a multi-byte character may straddle them.
        const cut = Math.floor(blob.body.byteLength / 2);
        return { etag: blob.etag, contentType: blob.contentType, readableStreamBody: Readable.from([blob.body.subarray(0, cut), blob.body.subarray(cut)]) };
      },
      upload: async (body: Buffer, length: number, options: { blobHTTPHeaders?: { blobContentType?: string }; conditions?: { ifNoneMatch?: string; ifMatch?: string } } = {}) => {
        this.calls.push({ op: "upload", name, conditions: options.conditions, length });
        const current = this.blobs.get(name);
        const { ifNoneMatch, ifMatch } = options.conditions ?? {};
        if (ifNoneMatch === "*" && current) throw restError("BlobAlreadyExists", 409);
        if (ifMatch !== undefined && !(current && (ifMatch === "*" || ifMatch === current.etag))) throw restError("ConditionNotMet", 412);
        assert.equal(length, body.byteLength, "the content length is the byte length");
        this.writes += 1;
        const etag = `"0x${(0x8dc0000000000 + this.writes).toString(16).toUpperCase()}"`;
        this.blobs.set(name, { body: Buffer.from(body), etag, contentType: options.blobHTTPHeaders?.blobContentType });
        return { etag };
      },
      delete: async () => {
        this.calls.push({ op: "delete", name });
        if (!this.blobs.delete(name)) throw restError("BlobNotFound", 404);
        return {};
      },
    };
  }

  /** A paged listing: names in order, `pageSize` to a page, a marker to the next one. */
  listBlobsFlat(options: { prefix?: string } = {}) {
    const page = (marker: string | undefined) => {
      this.listPages += 1;
      const names = [...this.blobs.keys()].filter((name) => name.startsWith(options.prefix ?? "") && (marker === undefined || name > marker)).sort();
      const items = names.slice(0, this.pageSize);
      return { segment: { blobItems: items.map((name) => ({ name })) }, continuationToken: names.length > this.pageSize ? items.at(-1)! : "" };
    };
    const pages = async function* (start?: string) {
      let marker = start;
      do {
        const next = page(marker);
        yield next;
        marker = next.continuationToken || undefined;
      } while (marker);
    };
    const items = async function* () {
      for await (const next of pages()) yield* next.segment.blobItems;
    };
    const iterator = items();
    return { next: () => iterator.next(), [Symbol.asyncIterator]: () => items(), byPage: (settings: { continuationToken?: string } = {}) => pages(settings.continuationToken) };
  }
}

test("azure blob: the KvStore contract and the fleet, on a container that checks each condition with the write", async () => {
  const container = new FakeContainer();
  const kv = azureBlobKvStore({ containerClient: container as never, keyPrefix: "teams/acme/" });
  const report = await checkKvStore(kv, { racers: 12 });
  assert.deepEqual(report.failures, []);
  assert.ok(report.passed.length > 10, "the suite ran");
  assert.ok(container.listPages > 3, "listings came in several pages");
  assert.equal(container.blobs.size, 0, "the suite removed what it wrote");
  const uploads = container.calls.filter((call) => call.op === "upload");
  assert.ok(uploads.every((call) => call.name.startsWith("teams/acme/")), "every blob is under the key prefix");
  assert.ok(uploads.every((call) => call.conditions !== undefined), "no write goes without a condition");

  await fleetOver(kv, "fleet/");
  assert.equal(container.blobs.size, 0);
});

test("azure blob: the key prefix, the conditions sent, the content type, and a value read back whole with its ETag", async () => {
  const container = new FakeContainer();
  const kv = azureBlobKvStore({ containerClient: container as never, keyPrefix: "p/" });
  assert.equal(await kv.put("a/1.json", '{"a":"é€"}', { ifAbsent: true }), true);
  const stored = container.blobs.get("p/a/1.json")!;
  assert.equal(stored.contentType, CONTENT_TYPE);
  assert.deepEqual(container.calls.at(-1), { op: "upload", name: "p/a/1.json", conditions: { ifNoneMatch: "*" }, length: Buffer.byteLength('{"a":"é€"}') });
  const entry = await kv.get("a/1.json");
  assert.deepEqual(entry, { value: '{"a":"é€"}', version: stored.etag }, "one download carries both");
  assert.equal(container.calls.filter((call) => call.op === "download").length, 1);
  assert.equal(await kv.put("a/1.json", "{}", { ifVersion: entry!.version }), true);
  assert.deepEqual(container.calls.at(-1)!.conditions, { ifMatch: entry!.version });
  assert.equal(await kv.put("a/1.json", "[]", { ifVersion: entry!.version }), false, "the ETag moved");
  assert.equal(await kv.put("a/1.json", "[]", { ifVersion: "*" }), false, "If-Match: * is no version");
  assert.equal(container.blobs.get("p/a/1.json")!.body.toString(), "{}");
  for (const name of ["a/2.json", "a/3.json", "ab.json"]) await kv.put(name, "{}", { ifAbsent: true });
  container.blobs.set("other/a/9.json", { body: Buffer.from("{}"), etag: '"x"', contentType: undefined });
  container.listPages = 0;
  assert.deepEqual((await kv.list("a/")).sort(), ["a/1.json", "a/2.json", "a/3.json"], "keys come back without the prefix, and only under it");
  assert.equal(container.listPages, 2, "every page is read");
  await kv.delete("a/1.json");
  await kv.delete("a/1.json"); // gone already: not an error
  assert.equal(await kv.get("a/1.json"), null);
});

test("azure blob: a lost conditional write is false, a missing blob is null, anything else is thrown", async () => {
  const answers: unknown[] = [];
  const blob = {
    download: async () => next(),
    upload: async () => next(),
    delete: async () => next(),
  };
  const next = () => {
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const listed = { [Symbol.asyncIterator]: () => ({ next: async () => next() as IteratorResult<{ name: string }> }) };
  const kv = azureBlobKvStore({ containerClient: { getBlockBlobClient: () => blob, listBlobsFlat: () => listed } as never });

  answers.push(restError("BlobAlreadyExists", 409));
  assert.equal(await kv.put("k", "v", { ifAbsent: true }), false);
  answers.push(restError("ConditionNotMet", 412));
  assert.equal(await kv.put("k", "v", { ifVersion: '"e1"' }), false);
  answers.push(restError("BlobNotFound", 404));
  assert.equal(await kv.put("k", "v", { ifVersion: '"e1"' }), false, "the blob is gone: a lost race");
  // An error with a status and no code (a proxy, another store) is read by its status.
  answers.push(Object.assign(new Error("precondition"), { statusCode: 412 }), Object.assign(new Error("conflict"), { statusCode: 409 }), Object.assign(new Error("gone"), { statusCode: 404 }));
  assert.equal(await kv.put("k", "v", { ifVersion: '"e1"' }), false);
  assert.equal(await kv.put("k", "v", { ifAbsent: true }), false);
  assert.equal(await kv.get("k"), null);

  answers.push(restError("BlobNotFound", 404));
  await assert.rejects(kv.put("k", "v", { ifAbsent: true }), /BlobNotFound/, "404 on ifAbsent is no lost race");
  answers.push(restError("LeaseIdMissing", 412));
  await assert.rejects(kv.put("k", "v", { ifVersion: '"e1"' }), /LeaseIdMissing/, "a 412 that is no failed condition is thrown");
  answers.push(restError("BlobImmutableDueToPolicy", 409));
  await assert.rejects(kv.put("k", "v", { ifAbsent: true }), /BlobImmutableDueToPolicy/, "a 409 that is no existing blob is thrown");
  answers.push(restError("AuthorizationFailure", 403));
  await assert.rejects(kv.put("k", "v", { ifAbsent: true }), /AuthorizationFailure/);

  answers.push(restError("BlobNotFound", 404));
  assert.equal(await kv.get("k"), null);
  answers.push(restError("ContainerNotFound", 404));
  await assert.rejects(kv.get("k"), /ContainerNotFound/, "a missing container is a setup error, never an empty store");
  answers.push(restError("AuthorizationFailure", 403));
  await assert.rejects(kv.get("k"), /AuthorizationFailure/);
  answers.push({ readableStreamBody: Readable.from([Buffer.from("{}")]) });
  await assert.rejects(kv.get("k"), /without an ETag/);

  answers.push(restError("BlobNotFound", 404));
  await kv.delete("k");
  answers.push(restError("ContainerNotFound", 404));
  await assert.rejects(kv.delete("k"), /ContainerNotFound/);
  answers.push(restError("AuthorizationFailure", 403));
  await assert.rejects(kv.delete("k"), /AuthorizationFailure/);
  answers.push(restError("AuthorizationFailure", 403));
  await assert.rejects(kv.list("a/"), /AuthorizationFailure/);
  assert.equal(answers.length, 0);
});

test("azure blob: a put takes exactly one condition, and a version that is no ETag is refused without a request", async () => {
  const container = new FakeContainer();
  const kv = azureBlobKvStore({ containerClient: container as never });
  assert.equal(await kv.put("k", "kept", { ifAbsent: true }), true);
  const etag = container.blobs.get("k")!.etag;
  const before = container.calls.length;
  // No condition would be an unconditional overwrite (the fake, like the service, would take it).
  for (const condition of [undefined, null, {}, { ifVersion: undefined }, { ifVersion: null }, { ifVersion: 7 }, { ifAbsent: false }, { ifAbsent: "yes" }, { ifAbsent: true, ifVersion: etag }]) {
    await assert.rejects(kv.put("k", "lost", condition as never), TypeError, `${JSON.stringify(condition)} is not one condition`);
  }
  for (const version of ["*", "", " *", "W/*", "abc", etag.slice(1, -1), ` ${etag}`, `${etag} `, `${etag}, "other"`]) {
    assert.equal(await kv.put("k", "lost", { ifVersion: version }), false, `${JSON.stringify(version)} is no ETag`);
  }
  assert.equal(container.calls.length, before, "none reached the container");
  assert.equal(container.blobs.get("k")!.body.toString(), "kept");
  assert.equal(await kv.put("k", "lost", { ifVersion: 'W/"0x1"' }), false, "a weak ETag is an ETag: sent, and refused by the container");
  assert.deepEqual(container.calls.at(-1)!.conditions, { ifMatch: 'W/"0x1"' });
  assert.equal(await kv.put("k", "next", { ifVersion: etag }), true);
});

test("azure blob: a container name, or nothing, where the ContainerClient goes is a TypeError that says what to pass", () => {
  assert.throws(() => azureBlobKvStore({ containerClient: "acme-releases" as never }), (error: Error) => error instanceof TypeError && /must be a ContainerClient \(blobServiceClient\.getContainerClient\(name\)\), not a container name/.test(error.message));
  assert.throws(() => azureBlobKvStore({} as never), TypeError);
  assert.throws(() => azureBlobKvStore(undefined as never), TypeError);
  assert.throws(() => azureBlobKvStore({ containerClient: { getBlockBlobClient: () => ({}) } as never }), /not object/);
});

// ----------------------------------------------------------------------------- Google Cloud Storage, faked

/** What `@google-cloud/storage` throws for a refused request: the HTTP status in `code`, the API's reasons in `errors`. */
const apiError = (code: number, reason: string, message = reason) => Object.assign(new Error(message), { code, errors: [{ reason, message }] });

/** One bucket in memory. An upload checks `ifGenerationMatch` and stores in one step, as the service does. */
class FakeBucket {
  readonly objects = new Map<string, { body: Buffer; generation: string; contentType: string | undefined }>();
  readonly calls: Array<{ op: string; name: string; options?: unknown }> = [];
  listPages = 0;
  /** How the next download reports its headers: fetch `Headers` (client 9), a plain object (earlier clients), or none. */
  headers: "fetch" | "plain" | "none" = "fetch";
  private generation = 1_798_000_000_000_000n;
  constructor(private readonly pageSize = 2) {}

  file(name: string) {
    return {
      name,
      createReadStream: () => {
        this.calls.push({ op: "download", name });
        const stream = new PassThrough();
        setImmediate(() => {
          const object = this.objects.get(name);
          if (!object) return void stream.destroy(apiError(404, "notFound"));
          const values = { "x-goog-generation": object.generation, "x-goog-stored-content-encoding": "identity" };
          stream.emit("response", this.headers === "none" ? { headers: new Headers() } : { headers: this.headers === "fetch" ? new Headers(values) : values });
          // Two chunks, cut mid-way: a multi-byte character may straddle them.
          const cut = Math.floor(object.body.byteLength / 2);
          stream.write(object.body.subarray(0, cut));
          stream.end(object.body.subarray(cut));
        });
        return stream;
      },
      save: async (data: string, options: { resumable?: boolean; validation?: boolean; contentType?: string; preconditionOpts?: { ifGenerationMatch?: number | string } } = {}) => {
        this.calls.push({ op: "save", name, options });
        // A resumable upload is several requests; only a single-request upload is modelled, and asked for.
        assert.equal(options.resumable, false, "the upload is one request");
        // With validation on, the client deletes the object, unconditionally, when its hash check fails.
        assert.equal(options.validation, false, "the client's delete-on-mismatch is off");
        const current = this.objects.get(name);
        const expected = options.preconditionOpts?.ifGenerationMatch;
        if (expected !== undefined && String(expected) !== (current?.generation ?? "0")) throw apiError(412, "conditionNotMet");
        this.generation += 1n;
        this.objects.set(name, { body: Buffer.from(data, "utf-8"), generation: String(this.generation), contentType: options.contentType });
      },
      delete: async () => {
        this.calls.push({ op: "delete", name });
        if (!this.objects.delete(name)) throw apiError(404, "notFound");
        return [{}];
      },
    };
  }

  /** A paged listing with `autoPaginate: false`: names in order, the next page's query second, absent on the last page. */
  async getFiles(query: { prefix?: string; pageToken?: string; autoPaginate?: boolean } = {}) {
    assert.equal(query.autoPaginate, false, "the adapter pages by hand");
    this.listPages += 1;
    const names = [...this.objects.keys()].filter((name) => name.startsWith(query.prefix ?? "") && (query.pageToken === undefined || name > query.pageToken)).sort();
    const items = names.slice(0, this.pageSize);
    return [items.map((name) => ({ name })), names.length > this.pageSize ? { ...query, pageToken: items.at(-1)! } : null, {}];
  }
}

test("gcs: the KvStore contract and the fleet, on a bucket that checks each precondition with the write", async () => {
  const bucket = new FakeBucket();
  const kv = gcsKvStore({ bucket: bucket as never, keyPrefix: "teams/acme/" });
  const report = await checkKvStore(kv, { racers: 12 });
  assert.deepEqual(report.failures, []);
  assert.ok(report.passed.length > 10, "the suite ran");
  assert.ok(bucket.listPages > 3, "listings came in several pages");
  assert.equal(bucket.objects.size, 0, "the suite removed what it wrote");
  const saves = bucket.calls.filter((call) => call.op === "save");
  assert.ok(saves.every((call) => call.name.startsWith("teams/acme/")), "every object is under the key prefix");
  assert.ok(saves.every((call) => (call.options as { preconditionOpts?: { ifGenerationMatch?: unknown } }).preconditionOpts?.ifGenerationMatch !== undefined), "no write goes without a precondition");

  await fleetOver(kv, "fleet/");
  assert.equal(bucket.objects.size, 0);
});

test("gcs: the key prefix, the preconditions sent, the content type, and a value read back whole with its generation", async () => {
  const bucket = new FakeBucket();
  const kv = gcsKvStore({ bucket: bucket as never, keyPrefix: "p/" });
  assert.equal(await kv.put("a/1.json", '{"a":"é€"}', { ifAbsent: true }), true);
  const stored = bucket.objects.get("p/a/1.json")!;
  assert.deepEqual(bucket.calls.at(-1), { op: "save", name: "p/a/1.json", options: { resumable: false, validation: false, contentType: CONTENT_TYPE, preconditionOpts: { ifGenerationMatch: 0 } } });
  for (const headers of ["fetch", "plain"] as const) {
    bucket.headers = headers;
    assert.deepEqual(await kv.get("a/1.json"), { value: '{"a":"é€"}', version: stored.generation }, `one download carries both (${headers} headers)`);
  }
  assert.equal(bucket.calls.filter((call) => call.op === "download").length, 2, "one request to a read");
  assert.match(stored.generation, /^[1-9]\d*$/);
  assert.equal(await kv.put("a/1.json", "{}", { ifVersion: stored.generation }), true);
  assert.deepEqual((bucket.calls.at(-1)!.options as { preconditionOpts: unknown }).preconditionOpts, { ifGenerationMatch: stored.generation }, "the generation goes as the string it was read as");
  assert.equal(await kv.put("a/1.json", "[]", { ifVersion: stored.generation }), false, "the generation moved");
  const before = bucket.calls.length;
  assert.equal(await kv.put("a/1.json", "[]", { ifVersion: "0" }), false, "generation 0 means absent: never a version");
  assert.equal(await kv.put("a/1.json", "[]", { ifVersion: '"etag"' }), false, "not a generation");
  assert.equal(bucket.calls.length, before, "neither reached the bucket");
  assert.equal(bucket.objects.get("p/a/1.json")!.body.toString(), "{}");
  for (const name of ["a/2.json", "a/3.json", "ab.json"]) await kv.put(name, "{}", { ifAbsent: true });
  bucket.objects.set("other/a/9.json", { body: Buffer.from("{}"), generation: "7", contentType: undefined });
  bucket.listPages = 0;
  assert.deepEqual((await kv.list("a/")).sort(), ["a/1.json", "a/2.json", "a/3.json"], "keys come back without the prefix, and only under it");
  assert.equal(bucket.listPages, 2, "every page is read");
  await kv.delete("a/1.json");
  await kv.delete("a/1.json"); // gone already: not an error
  assert.equal(await kv.get("a/1.json"), null);
  await kv.put("a/1.json", "{}", { ifAbsent: true });
  bucket.headers = "none";
  await assert.rejects(kv.get("a/1.json"), /without a generation/);
});

test("gcs: a lost conditional write is false, a missing object is null, anything else is thrown", async () => {
  const answers: unknown[] = [];
  const next = () => {
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const file = {
    createReadStream: () => {
      const stream = new PassThrough();
      setImmediate(() => {
        try {
          next();
        } catch (error) {
          stream.destroy(error as Error);
        }
      });
      return stream;
    },
    save: async () => next(),
    delete: async () => next(),
  };
  const kv = gcsKvStore({ bucket: { file: () => file, getFiles: async () => next() } as never });

  answers.push(apiError(412, "conditionNotMet"));
  assert.equal(await kv.put("k", "v", { ifAbsent: true }), false);
  answers.push(apiError(412, "conditionNotMet"));
  assert.equal(await kv.put("k", "v", { ifVersion: "17" }), false);
  answers.push(apiError(404, "notFound"));
  assert.equal(await kv.put("k", "v", { ifVersion: "17" }), false, "the object is gone: a lost race");
  // The status wherever a client version leaves it: the response, `status`, or a string `code`.
  answers.push(Object.assign(new Error("precondition"), { response: { status: 412 } }), Object.assign(new Error("precondition"), { status: 412 }), Object.assign(new Error("precondition"), { code: "412" }));
  for (let i = 0; i < 3; i++) assert.equal(await kv.put("k", "v", { ifAbsent: true }), false);

  answers.push(apiError(404, "notFound"));
  await assert.rejects(kv.put("k", "v", { ifAbsent: true }), /notFound/, "404 on ifAbsent is no lost race");
  for (const [code, reason] of [[403, "forbidden"], [409, "conflict"], [429, "rateLimitExceeded"], [503, "backendError"]] as const) {
    answers.push(apiError(code, reason));
    await assert.rejects(kv.put("k", "v", { ifAbsent: true }), new RegExp(reason));
  }
  answers.push(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }));
  await assert.rejects(kv.put("k", "v", { ifVersion: "17" }), /socket hang up/);

  answers.push(apiError(404, "notFound"));
  assert.equal(await kv.get("k"), null);
  answers.push(apiError(403, "forbidden"));
  await assert.rejects(kv.get("k"), /forbidden/);

  answers.push(apiError(404, "notFound"));
  await kv.delete("k");
  answers.push(apiError(403, "forbidden"));
  await assert.rejects(kv.delete("k"), /forbidden/);
  answers.push(apiError(403, "forbidden"));
  await assert.rejects(kv.list("a/"), /forbidden/);
  assert.equal(answers.length, 0);
});

test("gcs: a missing bucket is thrown from get, put and delete; only a missing object is missing", async () => {
  const answers: Error[] = [];
  const fail = async () => {
    throw answers.shift()!;
  };
  const file = {
    createReadStream: () => {
      const stream = new PassThrough();
      setImmediate(() => stream.destroy(answers.shift()!));
      return stream;
    },
    save: fail,
    delete: fail,
  };
  const kv = gcsKvStore({ bucket: { file: () => file, getFiles: fail } as never });
  // The same status and reason as a missing object; the message is the only difference. As read off the service
  // (JSON, and the plain text of a media download) and off Google's testbench (the raw body left in the message).
  const missingBucket = [
    () => apiError(404, "notFound", "The specified bucket does not exist."),
    () => Object.assign(new Error("The specified bucket does not exist."), { code: 404 }),
    () => Object.assign(new Error('{"error": {"errors": [{"domain": "global", "message": "Bucket acme-releases does not exist."}]}}'), { code: 404 }),
    () => Object.assign(new Error('{"error":{"code":404,"message":"{\\"error\\": {\\"errors\\": [{\\"domain\\": \\"global\\", \\"message\\": \\"Bucket acme-releases does not exist.\\"}]}}"}}\n'), { code: 404, response: { status: 404 } }),
  ];
  for (const make of missingBucket) {
    answers.push(make(), make(), make(), make(), make());
    await assert.rejects(kv.get("k"), /does not exist/, "get: never an empty store");
    await assert.rejects(kv.put("k", "v", { ifAbsent: true }), /does not exist/);
    await assert.rejects(kv.put("k", "v", { ifVersion: "17" }), /does not exist/, "put ifVersion: never a lost race");
    await assert.rejects(kv.delete("k"), /does not exist/);
    await assert.rejects(kv.list("a/"), /does not exist/);
  }
  const missingObject = [
    () => apiError(404, "notFound", "No such object: acme-releases/k"),
    () => Object.assign(new Error("No such object: acme-releases/k"), { code: 404 }),
    () => Object.assign(new Error('{"error": {"errors": [{"domain": "global", "message": "Live version of object acme-releases/k does not exist."}]}}'), { code: 404 }),
    // An object whose own name holds the bucket sentence is still an object.
    () => apiError(404, "notFound", "No such object: acme-releases/The specified bucket does not exist."),
    // A 404 that says neither is read as a missing object.
    () => Object.assign(new Error("Not Found"), { code: 404 }),
  ];
  for (const make of missingObject) {
    answers.push(make(), make(), make());
    assert.equal(await kv.get("k"), null);
    assert.equal(await kv.put("k", "v", { ifVersion: "17" }), false);
    await kv.delete("k");
  }
  assert.equal(answers.length, 0);
});

test("gcs: a put takes exactly one condition, and a version that is no generation is refused without a request", async () => {
  const bucket = new FakeBucket();
  const kv = gcsKvStore({ bucket: bucket as never });
  assert.equal(await kv.put("k", "kept", { ifAbsent: true }), true);
  const generation = bucket.objects.get("k")!.generation;
  const before = bucket.calls.length;
  // No condition would be an unconditional overwrite (the fake, like the service, would take it).
  for (const condition of [undefined, null, {}, { ifVersion: undefined }, { ifVersion: null }, { ifVersion: Number(generation) }, { ifAbsent: false }, { ifAbsent: "yes" }, { ifAbsent: true, ifVersion: generation }]) {
    await assert.rejects(kv.put("k", "lost", condition as never), TypeError, `${JSON.stringify(condition)} is not one condition`);
  }
  for (const version of ["*", "", " *", "0", "00", "abc", "-1", "1.5", ` ${generation}`, `${generation} `, `"${generation}"`, `0${generation}`]) {
    assert.equal(await kv.put("k", "lost", { ifVersion: version }), false, `${JSON.stringify(version)} is no generation`);
  }
  assert.equal(bucket.calls.length, before, "none reached the bucket");
  assert.equal(bucket.objects.get("k")!.body.toString(), "kept");
  assert.equal(await kv.put("k", "next", { ifVersion: generation }), true);
});

test("gcs: a bucket name, or nothing, where the Bucket goes is a TypeError that says what to pass", () => {
  assert.throws(() => gcsKvStore({ bucket: "acme-releases" as never }), (error: Error) => error instanceof TypeError && /must be a Bucket \(new Storage\(\)\.bucket\(name\)\), not a bucket name/.test(error.message));
  assert.throws(() => gcsKvStore({} as never), TypeError);
  assert.throws(() => gcsKvStore(undefined as never), TypeError);
  assert.throws(() => gcsKvStore({ bucket: { file: () => ({}) } as never }), /not object/);
});
