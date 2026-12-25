"""The Azure Blob Storage and Google Cloud Storage adapters through the real client libraries, against a live endpoint:
each keeps the ``KvStore`` contract (``check_kv_store``) and carries a release from the puller to a runtime that
hydrates from it and rolls back through it. The TypeScript suite reads the same variables. Skipped, and saying so,
without:

- ``AIRPROMPTER_TEST_AZURE_BLOB_CONNECTION_STRING``: an account or an emulator (Azurite). The test creates a container
  and deletes it.
- ``AIRPROMPTER_TEST_GCS_ENDPOINT``: an emulator (Google's storage-testbench), reached with an anonymous client. The
  test creates a bucket and deletes it, unless ``AIRPROMPTER_TEST_GCS_BUCKET`` names one that exists.
- ``AIRPROMPTER_TEST_GCS_BUCKET`` alone: an existing bucket on the real service, with the default credentials. The
  bucket is never created or deleted; the test writes under a prefix of its own and removes it.

Kept out of ``test_datastore_adapters.py``, whose CI step fails on a skip."""

from __future__ import annotations

import os
import time

import pytest

from airprompter_agent.sync import check_kv_store
from airprompter_datastore_azure_blob import azure_blob_kv_store
from airprompter_datastore_gcs import gcs_kv_store

from .test_datastore_adapters import _fleet_over

RUN = f"py-live-{int(time.time() * 1000):x}-{os.getpid()}"
AZURE = os.environ.get("AIRPROMPTER_TEST_AZURE_BLOB_CONNECTION_STRING")
GCS_ENDPOINT = os.environ.get("AIRPROMPTER_TEST_GCS_ENDPOINT")
GCS_BUCKET = os.environ.get("AIRPROMPTER_TEST_GCS_BUCKET")


def _contract_and_fleet(kv) -> None:
    report = check_kv_store(kv, racers=8)
    assert report.failures == []
    _fleet_over(kv, "fleet/")
    assert kv.list("") == [], "nothing is left under the run's prefix"


@pytest.mark.skipif(not AZURE, reason="AIRPROMPTER_TEST_AZURE_BLOB_CONNECTION_STRING is not set")
def test_azure_blob_contract_and_fleet_on_a_live_container():
    from azure.storage.blob import ContainerClient

    container = ContainerClient.from_connection_string(AZURE, f"ap-kv-{RUN}")
    container.create_container()
    try:
        _contract_and_fleet(azure_blob_kv_store(container_client=container, key_prefix=f"{RUN}/"))
        # A container that is not there is an error, never an empty store.
        nowhere = azure_blob_kv_store(container_client=ContainerClient.from_connection_string(AZURE, f"ap-kv-none-{RUN}"))
        for call in (lambda: nowhere.get("k"), lambda: nowhere.put("k", "v", if_absent=True), lambda: nowhere.put("k", "v", if_version='"0x1"'), lambda: nowhere.list(""), lambda: nowhere.delete("k")):
            with pytest.raises(Exception, match="ContainerNotFound"):
                call()
    finally:
        container.delete_container()
    with pytest.raises(Exception, match="ContainerNotFound"):  # the test removed its container
        container.get_container_properties()


@pytest.mark.skipif(not (GCS_ENDPOINT or GCS_BUCKET), reason="AIRPROMPTER_TEST_GCS_ENDPOINT and AIRPROMPTER_TEST_GCS_BUCKET are not set")
def test_gcs_contract_and_fleet_on_a_live_bucket():
    from google.cloud import storage

    if GCS_ENDPOINT:
        from google.auth.credentials import AnonymousCredentials

        client = storage.Client(project="airprompter-test", credentials=AnonymousCredentials(), client_options={"api_endpoint": GCS_ENDPOINT})
    else:
        client = storage.Client()
    # Only a bucket this test made is this test's to delete.
    created = None if GCS_BUCKET else client.create_bucket(f"ap-kv-{RUN}")
    bucket = client.bucket(GCS_BUCKET or f"ap-kv-{RUN}")
    kv = gcs_kv_store(bucket=bucket, key_prefix=f"{RUN}/")
    try:
        _contract_and_fleet(kv)
        if GCS_ENDPOINT:
            # A bucket that is not there is an error, never an empty store. On an emulator only: on the real service a
            # name that is not yours may be someone else's bucket.
            nowhere = gcs_kv_store(bucket=client.bucket(f"ap-kv-none-{RUN}"))
            for call in (lambda: nowhere.get("k"), lambda: nowhere.put("k", "v", if_absent=True), lambda: nowhere.put("k", "v", if_version="5"), lambda: nowhere.list(""), lambda: nowhere.delete("k")):
                with pytest.raises(Exception, match="does not exist"):
                    call()
    finally:
        for name in kv.list(""):
            kv.delete(name)
        if created is not None:
            created.delete()
    if created is not None:
        assert not client.bucket(created.name).exists(), "the test removed its bucket"
