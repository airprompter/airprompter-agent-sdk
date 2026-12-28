# airprompter-datastore-azure-blob

The AirPrompter release datastore over an Azure Blob Storage container: a
`KvStore` for `kv_release_datastore` (`airprompter_agent.sync`), with Blob
Storage's own conditional writes ([docs/datastore.md](https://github.com/airprompter/airprompter-agent-sdk/blob/main/docs/datastore.md)).
Blob names match `@airprompter/datastore-azure-blob`, so Python and TypeScript share a container.

## Install

```bash
pip install "airprompter-agent==0.4.10" "airprompter-datastore-azure-blob==0.4.10" azure-storage-blob azure-identity
```

It depends on `airprompter-agent` (exactly this version on a 0.x version or a
release candidate, this version or later within the major from 1.0.0), so one copy resolves.


## Use

```python
from azure.identity import DefaultAzureCredential
from azure.storage.blob import ContainerClient
from airprompter_agent.sync import kv_release_datastore
from airprompter_datastore_azure_blob import azure_blob_kv_store

container = ContainerClient("https://acme.blob.core.windows.net", "acme-airprompter-releases", credential=DefaultAzureCredential())
releases = kv_release_datastore(azure_blob_kv_store(container_client=container))
```

With a connection string, which holds the account key (leave out `azure-identity`):

```python
import os

container = ContainerClient.from_connection_string(os.environ["AZURE_STORAGE_CONNECTION_STRING"], "acme-airprompter-releases")
```

- `If-None-Match: *` (`if_absent`) and `If-Match: <ETag>` (`if_version`); a
  `409 BlobAlreadyExists` or `412 ConditionNotMet` is a lost race. Any other
  409 or 412 (a lease, an immutability policy) is raised.
- The container must already exist; a missing one is raised, never read as
  empty. Pass the synchronous client; the aio client is not supported.
- Least privilege, scoped to the container: the puller takes the
  `Storage Blob Data Contributor` role, or a SAS with `rwdl` (delete is
  pruning); runtimes take `Storage Blob Data Reader`, or a SAS with `rl`.
- Tested with azure-storage-blob 12.1.0 and 12.31.1 on Python 3.13, against
  the Azurite emulator (3.38.0); not yet run against the live service.
  Accounts with hierarchical namespace are not tested. `check_kv_store(kv)`
  proves yours.
- A put imports `MatchConditions` and `ContentSettings` from the client
  library; nothing of it is imported before.
