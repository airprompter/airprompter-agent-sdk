"""``airprompter-datastore-gcs`` — the release datastore's ``KvStore`` over a Google Cloud Storage bucket
(``protocol/datastore-format.md``), with Cloud Storage's own conditional writes: ``ifGenerationMatch=0`` for
``if_absent``, ``ifGenerationMatch=<generation>`` for ``if_version``; the version is the object's generation, as a
string, and a ``412 Precondition Failed`` is a lost race, answered ``False``. The same object names as
``@airprompter/datastore-gcs``. Pass your own configured ``Bucket`` of the synchronous client (google-cloud-storage 2.10.0
or later); the bucket must already exist, and a missing one is raised. Check an emulator with ``check_kv_store``.
Nothing of the client library is imported.

A value is written in one request, which the client library does up to 8 MiB; a larger value is refused before any
request (it would be a resumable upload, several requests).

Example::

    from google.cloud import storage
    from airprompter_agent.sync import kv_release_datastore
    from airprompter_datastore_gcs import gcs_kv_store

    kv = gcs_kv_store(bucket=storage.Client().bucket("acme-airprompter-releases"))
    releases = kv_release_datastore(kv)
"""

from __future__ import annotations

import re
from typing import Any, Optional

from airprompter_agent.sync import KvEntry

__all__ = [
    "GcsKvStore",
    "gcs_kv_store",
]

#: A generation this adapter can have issued: a positive integer. ``0`` means "absent" to the service, so it is never one.
_GENERATION = re.compile(r"[1-9][0-9]*")
#: A 404 that says the bucket is not there: "The specified bucket does not exist." from the service, "Bucket <name>
#: does not exist." from Google's storage-testbench. The JSON error gives ``notFound`` as the reason for a bucket and for
#: an object alike, so the message is the only thing that tells them apart.
_NO_BUCKET = re.compile(r"bucket( \S+)? does not exist", re.IGNORECASE)
#: The largest upload google-cloud-storage sends as one multipart request; past it the upload is resumable.
_SINGLE_REQUEST_BYTES = 8 * 1024 * 1024


def _check_condition(if_absent: bool, if_version: Optional[str]) -> None:
    """Exactly one condition, always: an unconditional write is not part of the ``KvStore`` contract. ``if_absent`` is
    ``True`` or left out, ``if_version`` is a string or left out; anything else is refused before any request."""
    if not ((if_absent is True and if_version is None) or (if_absent is False and isinstance(if_version, str))):
        raise ValueError("put takes exactly one condition: if_absent=True or if_version=<the version read>")


def _status(error: BaseException) -> Optional[int]:
    """The HTTP status of a google-api-core error without importing it: the library puts it in ``code``; the response
    is read too, for an error it did not dress. ``None`` for anything else."""
    for status in (getattr(error, "code", None), getattr(getattr(error, "response", None), "status_code", None)):
        if isinstance(status, int) and not isinstance(status, bool):
            return int(status)
    return None


def _missing(error: BaseException) -> bool:
    """The object is not there. A 404 whose message says the bucket does not exist is a setup error and is raised; a 404
    this adapter does not recognise is read as a missing object. No request is made to find out."""
    if _status(error) != 404:
        return False
    text = f"{getattr(error, 'message', '')} {error}"
    return "No such object" in text or not _NO_BUCKET.search(text)


def _lost_race(error: BaseException) -> bool:
    """A conditional write that lost: the object exists, or its generation moved."""
    return _status(error) == 412


class GcsKvStore:
    def __init__(self, *, bucket: Any, key_prefix: str = "") -> None:
        if isinstance(bucket, str):
            raise TypeError("bucket is a configured google.cloud.storage Bucket, not a bucket name: pass storage.Client().bucket(name)")
        self._bucket = bucket
        self._prefix = key_prefix

    def get(self, key: str) -> Optional[KvEntry]:
        # A new handle each time, with no chunk size: the download is one media request. The service names the
        # generation it served in the ``x-goog-generation`` header of that same response and the client library sets
        # ``blob.generation`` from it, so the bytes and the generation come from one request and a write between two
        # calls cannot split them. No metadata call is made.
        blob = self._bucket.blob(self._prefix + key)
        try:
            body = blob.download_as_bytes()
        except Exception as error:  # noqa: BLE001 — a missing object is None; anything else is the caller's
            if _missing(error):
                return None
            raise
        generation = getattr(blob, "generation", None)
        if generation is None or not _GENERATION.fullmatch(str(generation)):
            raise RuntimeError(f"Cloud Storage answered {self._prefix + key} without a generation; conditional writes need one")
        return KvEntry(body.decode("utf-8"), str(generation))

    def put(self, key: str, value: str, *, if_absent: bool = False, if_version: Optional[str] = None) -> bool:
        _check_condition(if_absent, if_version)
        # Only a generation this adapter issued: ``0`` would turn ``if_version`` into ``if_absent``.
        if if_version is not None and not _GENERATION.fullmatch(if_version):
            return False
        body = value.encode("utf-8")
        if len(body) > _SINGLE_REQUEST_BYTES:
            raise ValueError(f"{self._prefix + key} is {len(body)} bytes; this adapter writes a value in one request, at most {_SINGLE_REQUEST_BYTES} bytes")
        try:
            # One multipart request at this size, so the precondition applies to the write itself.
            self._bucket.blob(self._prefix + key).upload_from_string(body, content_type="application/json; charset=utf-8", if_generation_match=0 if if_version is None else int(if_version))
            return True
        except Exception as error:  # noqa: BLE001
            # ``if_version`` on an object that is gone is 404 on some stores: a lost race too.
            if _lost_race(error) or (not if_absent and _missing(error)):
                return False
            raise

    def list(self, prefix: str) -> list[str]:
        keys: list[str] = []
        full = self._prefix + prefix
        # The iterator follows the page token through every page.
        for blob in self._bucket.list_blobs(prefix=full):
            name = getattr(blob, "name", None) or ""
            if name.startswith(full):
                keys.append(name[len(self._prefix):])
        return keys

    def delete(self, key: str) -> None:
        try:
            self._bucket.blob(self._prefix + key).delete()
        except Exception as error:  # noqa: BLE001
            if not _missing(error):
                raise


def gcs_kv_store(*, bucket: Any, key_prefix: str = "") -> GcsKvStore:
    return GcsKvStore(bucket=bucket, key_prefix=key_prefix)
