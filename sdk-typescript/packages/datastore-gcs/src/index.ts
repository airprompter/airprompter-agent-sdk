/**
 * `@airprompter/datastore-gcs` — the release datastore's `KvStore` over a Google
 * Cloud Storage bucket (T40, `protocol/datastore-format.md`), with Cloud
 * Storage's own conditional writes: `ifGenerationMatch: 0` for `ifAbsent`,
 * `ifGenerationMatch: <generation>` for `ifVersion`; the version is the
 * object's generation, as a string. A `412 Precondition Failed` is a lost
 * race, answered `false`. `@google-cloud/storage` (7.0.0 or later) is a peer
 * dependency: pass your own configured `Bucket`. Check an emulator with
 * `checkKvStore`.
 *
 * @example
 * ```ts
 * import { Storage } from "@google-cloud/storage";
 * import { kvReleaseDatastore } from "@airprompter/agent-sdk/sync";
 * import { gcsKvStore } from "@airprompter/datastore-gcs";
 *
 * const kv = gcsKvStore({ bucket: new Storage().bucket("acme-airprompter-releases") });
 * const datastore = kvReleaseDatastore(kv, { prefix: "prod/" });
 * ```
 */

import type { Bucket } from "@google-cloud/storage";
import type { KvEntry, KvPutCondition, KvStore } from "@airprompter/agent-sdk/sync";

export interface GcsKvStoreOptions {
  /** A configured bucket (`new Storage(…).bucket(name)`: credentials, project, endpoint). The bucket must exist. */
  bucket: Pick<Bucket, "file" | "getFiles">;
  /** Prepended to every key, verbatim (`teams/acme/`). Empty unless told otherwise. */
  keyPrefix?: string;
}

interface GcsErrorLike {
  code?: number | string;
  status?: number;
  response?: { status?: number; statusCode?: number };
}

/** The HTTP status: the client library puts it in `code`; the response is read too, for an error it did not dress. */
function statusOf(error: unknown): number | undefined {
  const like = error as GcsErrorLike | null;
  const status = like?.response?.status ?? like?.response?.statusCode ?? like?.status ?? like?.code;
  return typeof status === "number" ? status : typeof status === "string" && /^\d{3}$/.test(status) ? Number(status) : undefined;
}

/** Everything the error says: its message and the API's own messages. Some client versions leave the raw body in the message. */
function textOf(error: unknown): string {
  const like = error as { message?: unknown; errors?: unknown } | null;
  const parts = Array.isArray(like?.errors) ? like.errors.map((item) => (item as { message?: unknown } | null)?.message) : [];
  return [like?.message, ...parts].filter((part) => typeof part === "string").join("\n");
}

/**
 * A 404 because the BUCKET is not there: a setup error, thrown, never an empty store. The service gives a missing
 * bucket and a missing object the same status and the same reason (`notFound`); only the message tells them apart:
 * "The specified bucket does not exist." (the service) or "Bucket <name> does not exist." (Google's testbench),
 * against "No such object: …" or "… version of object … does not exist." A 404 that says neither is read as a
 * missing object.
 */
function isMissingBucket(error: unknown): boolean {
  if (statusOf(error) !== 404) return false;
  const text = textOf(error);
  return /The specified bucket does not exist|Bucket \S+ does not exist/i.test(text) && !/No such object|version of object/i.test(text);
}

const isMissing = (error: unknown): boolean => statusOf(error) === 404 && !isMissingBucket(error);
/** A conditional write that lost: the object exists, or its generation moved. */
const isLostRace = (error: unknown): boolean => statusOf(error) === 412;

/** A response header by name, from fetch `Headers` (client 9) or a plain lower-case object (earlier clients). */
function headerOf(response: unknown, name: string): string | undefined {
  const headers = (response as { headers?: unknown } | null)?.headers as { get?: unknown } | Record<string, unknown> | undefined;
  if (!headers) return undefined;
  const value = typeof headers.get === "function" ? (headers as { get(name: string): unknown }).get(name) : (headers as Record<string, unknown>)[name];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * The one condition of a put: `null` for `ifAbsent`, else the version. Exactly one, or a TypeError: a write with no
 * condition would replace whatever is there.
 */
function versionOf(condition: KvPutCondition): string | null {
  const given = condition as { ifAbsent?: unknown; ifVersion?: unknown } | null | undefined;
  const absent = given?.ifAbsent === true;
  const version = typeof given?.ifVersion === "string";
  if (absent === version) throw new TypeError("put takes exactly one condition: { ifAbsent: true } or { ifVersion: <the version last read> }");
  return absent ? null : (given!.ifVersion as string);
}

/** A generation this adapter can have issued: a positive integer. `0` means "absent" to the service, so it is never one. */
const GENERATION = /^[1-9]\d*$/;

export function gcsKvStore(options: GcsKvStoreOptions): KvStore {
  const bucket = options?.bucket;
  if (typeof bucket?.file !== "function" || typeof bucket.getFiles !== "function") {
    throw new TypeError(`gcsKvStore: bucket must be a Bucket (new Storage().bucket(name)), not ${typeof bucket === "string" ? "a bucket name" : typeof bucket}`);
  }
  const keyPrefix = options.keyPrefix ?? "";
  const objectName = (key: string) => `${keyPrefix}${key}`;
  /**
   * One media download. The service names the generation it served in the `x-goog-generation` header of that same
   * response, and the client hands the response over in the stream's `response` event: the bytes and the generation
   * come from one request, so a write between two calls cannot split them.
   */
  const read = (name: string): Promise<KvEntry> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let generation: string | undefined;
      bucket
        .file(name)
        .createReadStream()
        .on("response", (response: unknown) => {
          generation = headerOf(response, "x-goog-generation");
        })
        .on("data", (chunk: Buffer | string) => chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf-8") : chunk))
        .on("error", reject)
        .on("end", () => {
          if (!generation || !GENERATION.test(generation)) reject(new Error(`Cloud Storage answered ${name} without a generation; conditional writes need one`));
          else resolve({ value: Buffer.concat(chunks).toString("utf-8"), version: generation });
        });
    });
  return {
    async get(key: string): Promise<KvEntry | null> {
      try {
        return await read(objectName(key));
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    },
    async put(key: string, value: string, condition: KvPutCondition): Promise<boolean> {
      const version = versionOf(condition);
      // Only a generation this adapter issued: `0` would turn `ifVersion` into `ifAbsent`.
      if (version !== null && !GENERATION.test(version)) return false;
      try {
        // `resumable: false` is one multipart request, so the precondition applies to the write itself.
        // `validation: false`: with it on, the client compares hashes after the upload and, on a mismatch, DELETES
        // the object with no precondition, which could remove another writer's `latest.json`. The rows are signed
        // and every reader verifies them, so a damaged upload is refused when it is read.
        await bucket.file(objectName(key)).save(value, {
          resumable: false,
          validation: false,
          contentType: "application/json; charset=utf-8",
          preconditionOpts: { ifGenerationMatch: version === null ? 0 : version },
        });
        return true;
      } catch (error) {
        // `ifVersion` on an object that is gone is 404 on some stores: a lost race too.
        if (isLostRace(error) || (version !== null && isMissing(error))) return false;
        throw error;
      }
    },
    async list(prefix: string): Promise<string[]> {
      const keys: string[] = [];
      let query: { prefix: string; autoPaginate: false; pageToken?: string } | undefined = { prefix: objectName(prefix), autoPaginate: false };
      while (query) {
        // With `autoPaginate: false` the second item is the query for the next page, absent on the last one.
        const [files, next] = (await bucket.getFiles(query)) as [Array<{ name: string }>, { pageToken?: string } | null | undefined, ...unknown[]];
        for (const file of files) if (file.name.startsWith(objectName(prefix))) keys.push(file.name.slice(keyPrefix.length));
        query = next?.pageToken ? { ...query, pageToken: next.pageToken } : undefined;
      }
      return keys;
    },
    async delete(key: string): Promise<void> {
      try {
        await bucket.file(objectName(key)).delete();
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    },
  };
}
