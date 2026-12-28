# @airprompter/datastore-gcs

The AirPrompter release datastore over a Google Cloud Storage bucket: a
`KvStore` for `kvReleaseDatastore` (`@airprompter/agent-sdk/sync`), with Cloud
Storage's own conditional writes. The puller writes sealed releases through
it; every runtime hydrates from it
([docs/datastore.md](https://github.com/airprompter/airprompter-agent-sdk/blob/main/docs/datastore.md)).

## Install

```bash
npm install --save-exact @airprompter/agent-sdk@0.4.10 @airprompter/datastore-gcs@0.4.10 @google-cloud/storage
```

The SDK is a peer (exactly this version on a 0.x version or a release
candidate, this version or later within the major from 1.0.0), so one copy resolves.


## Use

```ts
import { Storage } from "@google-cloud/storage";
import { kvReleaseDatastore } from "@airprompter/agent-sdk/sync";
import { gcsKvStore } from "@airprompter/datastore-gcs";

const kv = gcsKvStore({ bucket: new Storage().bucket("acme-airprompter-releases") });
const datastore = kvReleaseDatastore(kv);
```

- **Peer dependency:** `@google-cloud/storage` 7.0.0 or later; pass your own
  configured `Bucket` (the object from `storage.bucket(name)`, not the name).
- **The bucket must already exist.** A missing bucket is an error, never an
  empty store.
- **Conditional writes:** `ifGenerationMatch: 0` (`ifAbsent`) and
  `ifGenerationMatch: <generation>` (`ifVersion`); a `412` is a lost race.
  The version is the object's generation. Each write is one request
  (`resumable: false`), so the condition applies to the write itself. A put
  with no condition, or a version that is not a generation, never reaches
  the bucket.
- **Reads** take the value and its generation from one download (the
  `x-goog-generation` response header).
- **`keyPrefix`** (optional) is put before every object name, verbatim
  (`teams/acme/`).
- **Access, on the bucket:** the puller needs `storage.objects.get`,
  `storage.objects.list`, `storage.objects.create` and
  `storage.objects.delete` (replacing an object needs both create and
  delete; pruning deletes): the predefined role `roles/storage.objectUser`
  holds them. Runtimes need `storage.objects.get` and
  `storage.objects.list` only: `roles/storage.objectViewer`. The rows are
  already ciphertext to the fleet's distribution key.
- **Tested with** `@google-cloud/storage` 7.0.0, 7.22.0, 8.0.0, 8.4.0, 9.0.0
  and 9.1.0 against Google's storage-testbench emulator (0.45.0); not yet
  run against the live service. Prove your own store:
  `await checkKvStore(kv)` → `{ ok, failures }`.
