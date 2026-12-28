# @airprompter/datastore-azure-blob

The AirPrompter release datastore over an Azure Blob Storage container: a
`KvStore` for `kvReleaseDatastore` (`@airprompter/agent-sdk/sync`), with Blob
Storage's own conditional writes. The puller writes sealed releases through
it; every runtime hydrates from it
([docs/datastore.md](https://github.com/airprompter/airprompter-agent-sdk/blob/main/docs/datastore.md)).

## Install

```bash
npm install --save-exact @airprompter/agent-sdk@0.4.10 @airprompter/datastore-azure-blob@0.4.10 @azure/storage-blob
```

The SDK is a peer (exactly this version on a 0.x version or a release
candidate, this version or later within the major from 1.0.0), so one copy resolves.


## Use

```ts
import { DefaultAzureCredential } from "@azure/identity";
import { BlobServiceClient } from "@azure/storage-blob";
import { kvReleaseDatastore } from "@airprompter/agent-sdk/sync";
import { azureBlobKvStore } from "@airprompter/datastore-azure-blob";

// An identity (a managed identity, a workload identity, your own sign-in): no key in the configuration.
const service = new BlobServiceClient("https://acmereleases.blob.core.windows.net", new DefaultAzureCredential());
// Or a connection string. It holds the account key, which opens the whole account: keep it for emulators.
// const service = BlobServiceClient.fromConnectionString(process.env.AZURE_STORAGE_CONNECTION_STRING!);

const kv = azureBlobKvStore({ containerClient: service.getContainerClient("acme-airprompter-releases") });
const datastore = kvReleaseDatastore(kv);
```

- **Peer dependency:** `@azure/storage-blob` 12.0.0 or later; pass your own
  configured `ContainerClient` (the client object, not the container's name).
- **The container must already exist.** A missing container is an error,
  never an empty store.
- **Conditional writes:** `If-None-Match: *` (`ifAbsent`) and
  `If-Match: <ETag>` (`ifVersion`); a `409 BlobAlreadyExists` or a
  `412 ConditionNotMet` is a lost race. A put with no condition, or a
  version that is not an ETag, never reaches the container.
- **`keyPrefix`** (optional) is put before every blob name, verbatim
  (`teams/acme/`).
- **Access, scoped to the container:** the puller needs the built-in role
  `Storage Blob Data Contributor` (read, write, list, delete for pruning);
  runtimes need `Storage Blob Data Reader` only. With a SAS on the
  container: `rwdl` (read, write, delete, list) for the puller, `rl` for
  runtimes. The rows are already ciphertext to the fleet's distribution key.
- **Tested with** `@azure/storage-blob` 12.0.0, 12.17.0 and 12.34.0 against
  the Azurite emulator (3.38.0); not yet run against the live service.
  Accounts with hierarchical namespace are not tested. Prove your own
  store: `await checkKvStore(kv)` → `{ ok, failures }`.
