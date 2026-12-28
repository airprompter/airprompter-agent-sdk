# airprompter-datastore-gcs

The AirPrompter release datastore over a Google Cloud Storage bucket: a
`KvStore` for `kv_release_datastore` (`airprompter_agent.sync`), with Cloud
Storage's own generation preconditions ([docs/datastore.md](https://github.com/airprompter/airprompter-agent-sdk/blob/main/docs/datastore.md)).
Object names match `@airprompter/datastore-gcs`, so Python and TypeScript share a bucket.

## Install

```bash
pip install "airprompter-agent==0.4.10" "airprompter-datastore-gcs==0.4.10" google-cloud-storage
```

It depends on `airprompter-agent` (exactly this version on a 0.x version or a
release candidate, this version or later within the major from 1.0.0), so one copy resolves.


## Use

```python
from google.cloud import storage
from airprompter_agent.sync import kv_release_datastore
from airprompter_datastore_gcs import gcs_kv_store

releases = kv_release_datastore(gcs_kv_store(bucket=storage.Client().bucket("acme-airprompter-releases")))
```

- `ifGenerationMatch=0` (`if_absent`) and `ifGenerationMatch=<generation>`
  (`if_version`); a `412` is a lost race. The version is the object's
  generation, read from the response that carries the value.
- The bucket must already exist; a missing one is raised, never read as
  empty. Pass the synchronous client's `Bucket`; an async client is not
  supported.
- A value is written in one request, at most 8 MiB; a larger one is refused.
- Least privilege, on the bucket: the puller needs `storage.objects.get`,
  `storage.objects.create`, `storage.objects.list` and
  `storage.objects.delete` (replacing an object, and pruning), which the
  `Storage Object User` role (`roles/storage.objectUser`) holds; runtimes need
  `storage.objects.get` and `storage.objects.list`, the
  `Storage Object Viewer` role (`roles/storage.objectViewer`).
- Tested with google-cloud-storage 2.10.0 and 3.18.2 on Python 3.13, against
  Google's storage-testbench emulator (0.45.0); not yet run against the live
  service. `check_kv_store(kv)` proves yours.
