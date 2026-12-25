/**
 * `@airprompter/datastore-azure-blob` — the release datastore's `KvStore` over an
 * Azure Blob Storage container (T40, `protocol/datastore-format.md`), with Blob
 * Storage's own conditional writes: `If-None-Match: *` for `ifAbsent`,
 * `If-Match: <ETag>` for `ifVersion`; the version is the blob's ETag. A
 * `409 BlobAlreadyExists` or `412 ConditionNotMet` is a lost race, answered
 * `false`. `@azure/storage-blob` (12.0.0 or later) is a peer dependency: pass
 * your own configured `ContainerClient`. Azurite honours both headers; check
 * another emulator or a compatible store with `checkKvStore`.
 *
 * @example
 * ```ts
 * import { BlobServiceClient } from "@azure/storage-blob";
 * import { kvReleaseDatastore } from "@airprompter/agent-sdk/sync";
 * import { azureBlobKvStore } from "@airprompter/datastore-azure-blob";
 *
 * const containerClient = BlobServiceClient.fromConnectionString(process.env.AZURE_STORAGE_CONNECTION_STRING!).getContainerClient("acme-airprompter-releases");
 * const kv = azureBlobKvStore({ containerClient });
 * const datastore = kvReleaseDatastore(kv, { prefix: "prod/" });
 * ```
 */

import type { ContainerClient } from "@azure/storage-blob";
import type { KvEntry, KvPutCondition, KvStore } from "@airprompter/agent-sdk/sync";

export interface AzureBlobKvStoreOptions {
  /** A configured client for one container (credentials, endpoint). The container must exist. */
  containerClient: Pick<ContainerClient, "getBlockBlobClient" | "listBlobsFlat">;
  /** Prepended to every key, verbatim (`teams/acme/`). Empty unless told otherwise. */
  keyPrefix?: string;
}

interface AzureErrorLike {
  code?: string;
  statusCode?: number;
  details?: { errorCode?: string };
}

const statusOf = (error: unknown): number | undefined => (error as AzureErrorLike | null)?.statusCode;
const codeOf = (error: unknown): string | undefined => (error as AzureErrorLike | null)?.details?.errorCode ?? (error as AzureErrorLike | null)?.code;

/** The blob is not there. A missing container (`ContainerNotFound`, also 404) is a setup error and is thrown. */
function isMissing(error: unknown): boolean {
  const code = codeOf(error);
  return code === undefined ? statusOf(error) === 404 : code === "BlobNotFound";
}

/** A conditional write that lost: the blob exists, or its ETag moved. Any other 409 or 412 (a lease, a policy) is thrown. */
function isLostRace(error: unknown): boolean {
  const code = codeOf(error);
  return code === undefined ? statusOf(error) === 412 || statusOf(error) === 409 : code === "BlobAlreadyExists" || code === "ConditionNotMet";
}

/** An ETag as the service writes it: quoted, weak or strong. Anything else is not a version this adapter issued. */
const ETAG = /^(W\/)?"[^"]*"$/;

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

async function textOf(stream: AsyncIterable<unknown>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf-8") : Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString("utf-8");
}

export function azureBlobKvStore(options: AzureBlobKvStoreOptions): KvStore {
  const containerClient = options?.containerClient;
  if (typeof containerClient?.getBlockBlobClient !== "function" || typeof containerClient.listBlobsFlat !== "function") {
    throw new TypeError(`azureBlobKvStore: containerClient must be a ContainerClient (blobServiceClient.getContainerClient(name)), not ${typeof containerClient === "string" ? "a container name" : typeof containerClient}`);
  }
  const keyPrefix = options.keyPrefix ?? "";
  const blobName = (key: string) => `${keyPrefix}${key}`;
  return {
    async get(key: string): Promise<KvEntry | null> {
      try {
        // One download: the ETag is a header of the response that carries the bytes, so the two belong together.
        const result = await containerClient.getBlockBlobClient(blobName(key)).download();
        const value = result.readableStreamBody ? await textOf(result.readableStreamBody) : "";
        if (!result.etag) throw new Error(`Azure Blob Storage answered ${blobName(key)} without an ETag; conditional writes need one`);
        return { value, version: result.etag };
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    },
    async put(key: string, value: string, condition: KvPutCondition): Promise<boolean> {
      const version = versionOf(condition);
      // Only an ETag goes out as `If-Match`: `*` means "any blob", and an empty one may not be sent at all.
      if (version !== null && !ETAG.test(version)) return false;
      const body = Buffer.from(value, "utf-8");
      try {
        // One Put Blob request, so the condition applies to the write itself.
        await containerClient.getBlockBlobClient(blobName(key)).upload(body, body.byteLength, {
          blobHTTPHeaders: { blobContentType: "application/json; charset=utf-8" },
          conditions: version === null ? { ifNoneMatch: "*" } : { ifMatch: version },
        });
        return true;
      } catch (error) {
        // `ifVersion` on a blob that is gone is 404 on some stores: a lost race too.
        if (isLostRace(error) || (version !== null && isMissing(error))) return false;
        throw error;
      }
    },
    async list(prefix: string): Promise<string[]> {
      const keys: string[] = [];
      // The iterator follows the continuation marker through every page.
      for await (const blob of containerClient.listBlobsFlat({ prefix: blobName(prefix) })) if (blob.name.startsWith(blobName(prefix))) keys.push(blob.name.slice(keyPrefix.length));
      return keys;
    },
    async delete(key: string): Promise<void> {
      try {
        await containerClient.getBlockBlobClient(blobName(key)).delete();
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    },
  };
}
