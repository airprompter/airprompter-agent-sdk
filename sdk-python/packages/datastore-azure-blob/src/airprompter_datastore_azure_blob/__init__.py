"""``airprompter-datastore-azure-blob`` — the release datastore's ``KvStore`` over an Azure Blob Storage container
(``protocol/datastore-format.md``), with Blob Storage's own conditional writes: ``If-None-Match: *`` for ``if_absent``,
``If-Match: <ETag>`` for ``if_version``; the version is the blob's ETag, and a ``409 BlobAlreadyExists`` or ``412
ConditionNotMet`` is a lost race, answered ``False``. The same blob names as ``@airprompter/datastore-azure-blob``.
Pass your own configured, synchronous ``ContainerClient`` (azure-storage-blob 12.1.0 or later); the container must
already exist, and a missing one is raised. Check an emulator or a compatible store with ``check_kv_store``.

Nothing of the client library is imported with this module. A put imports two of its names, where it runs:
``azure.core.MatchConditions`` (the library takes the condition as that enum and nothing else) and
``azure.storage.blob.ContentSettings`` (the content type).

Example::

    from azure.storage.blob import ContainerClient
    from airprompter_agent.sync import kv_release_datastore
    from airprompter_datastore_azure_blob import azure_blob_kv_store

    container = ContainerClient.from_connection_string(os.environ["AZURE_STORAGE_CONNECTION_STRING"], "acme-airprompter-releases")
    kv = azure_blob_kv_store(container_client=container)
    releases = kv_release_datastore(kv)
"""

from __future__ import annotations

import re
from typing import Any, Optional

from airprompter_agent.sync import KvEntry

__all__ = [
    "AzureBlobKvStore",
    "azure_blob_kv_store",
]

#: An ETag as the service writes it, quotes included (weak or strong). Anything else is no version this adapter issued.
_ETAG = re.compile(r'(W/)?"[^"]*"')


def _check_condition(if_absent: bool, if_version: Optional[str]) -> None:
    """Exactly one condition, always: an unconditional write is not part of the ``KvStore`` contract. ``if_absent`` is
    ``True`` or left out, ``if_version`` is a string or left out; anything else is refused before any request."""
    if not ((if_absent is True and if_version is None) or (if_absent is False and isinstance(if_version, str))):
        raise ValueError("put takes exactly one condition: if_absent=True or if_version=<the version read>")


def _error(error: BaseException) -> tuple[Optional[str], Optional[int]]:
    """``(code, status)`` of an azure-core ``HttpResponseError`` without importing azure-core; ``(None, None)`` for
    anything else. The code is the service's ``x-ms-error-code``, which the client library holds as an enum of strings."""
    code = getattr(error, "error_code", None)
    code = getattr(code, "value", code)
    status = getattr(error, "status_code", None)
    return (str(code) if code is not None else None), (int(status) if isinstance(status, int) else None)


def _missing(error: BaseException) -> bool:
    """The blob is not there. A missing container (``ContainerNotFound``, also 404) is a setup error and is raised."""
    code, status = _error(error)
    return status == 404 if code is None else code == "BlobNotFound"


def _lost_race(error: BaseException) -> bool:
    """A conditional write that lost: the blob exists, or its ETag moved. Any other 409 or 412 (a lease, a policy) is raised."""
    code, status = _error(error)
    return status in (409, 412) if code is None else code in ("BlobAlreadyExists", "ConditionNotMet")


class AzureBlobKvStore:
    def __init__(self, *, container_client: Any, key_prefix: str = "") -> None:
        if isinstance(container_client, str):
            raise TypeError("container_client is a configured azure.storage.blob.ContainerClient, not a container name: pass ContainerClient(account_url, container_name, credential=...)")
        self._container = container_client
        self._prefix = key_prefix

    def get(self, key: str) -> Optional[KvEntry]:
        try:
            # One download: the ETag is a header of the response that carries the bytes, so the two belong together. A
            # blob too large for one request is read on with ``If-Match`` on that ETag, so a write in between is an error.
            download = self._container.download_blob(self._prefix + key)
            body = download.readall()
        except Exception as error:  # noqa: BLE001 — a missing blob is None; anything else is the caller's
            if _missing(error):
                return None
            raise
        etag = getattr(getattr(download, "properties", None), "etag", None)
        if not etag:
            raise RuntimeError(f"Azure Blob Storage answered {self._prefix + key} without an ETag; conditional writes need one")
        return KvEntry(body.decode("utf-8"), etag)

    def put(self, key: str, value: str, *, if_absent: bool = False, if_version: Optional[str] = None) -> bool:
        _check_condition(if_absent, if_version)
        # Only an ETag this service issued, untrimmed: ``*`` would mean "any blob" and an empty one no condition at all.
        if if_version is not None and not _ETAG.fullmatch(if_version):
            return False
        # Imported here, not with the module: the application's own azure-core and azure-storage-blob.
        from azure.core import MatchConditions
        from azure.storage.blob import ContentSettings

        # ``overwrite=True`` so the condition named here is the only one sent: IfMissing is ``If-None-Match: *``,
        # IfNotModified is ``If-Match: <etag>``.
        condition = {"match_condition": MatchConditions.IfMissing} if if_absent else {"etag": if_version, "match_condition": MatchConditions.IfNotModified}
        try:
            self._container.upload_blob(self._prefix + key, value.encode("utf-8"), overwrite=True, content_settings=ContentSettings(content_type="application/json; charset=utf-8"), **condition)
            return True
        except Exception as error:  # noqa: BLE001
            # ``If-Match`` on a blob that is gone is 404 on some stores: a lost race too.
            if _lost_race(error) or (not if_absent and _missing(error)):
                return False
            raise

    def list(self, prefix: str) -> list[str]:
        keys: list[str] = []
        full = self._prefix + prefix
        # The pager follows the continuation marker through every page as it is iterated.
        for blob in self._container.list_blobs(name_starts_with=full):
            name = getattr(blob, "name", None) or ""
            if name.startswith(full):
                keys.append(name[len(self._prefix):])
        return keys

    def delete(self, key: str) -> None:
        try:
            self._container.delete_blob(self._prefix + key)
        except Exception as error:  # noqa: BLE001
            if not _missing(error):
                raise


def azure_blob_kv_store(*, container_client: Any, key_prefix: str = "") -> AzureBlobKvStore:
    return AzureBlobKvStore(container_client=container_client, key_prefix=key_prefix)
