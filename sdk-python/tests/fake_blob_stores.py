"""In-memory stand-ins for an azure-storage-blob ``ContainerClient`` and a google-cloud-storage ``Bucket``: the methods
the datastore adapters call, with the conditions, the error shapes and the paged listings the client libraries show.
The answers follow runs through the real libraries against Azurite (azure-storage-blob 12.31.1) and Google's
storage-testbench (google-cloud-storage 3.18.2). Shared by ``test_datastore_adapters.py``; no client library is imported."""

from __future__ import annotations

import sys
import threading
import types
from enum import Enum
from http import HTTPStatus
from typing import Any, Iterator, Optional

# ----------------------------------------------------------------------------- Azure Blob Storage


class MatchConditions(Enum):
    """``azure.core.MatchConditions``, member for member."""

    Unconditionally = 1
    IfNotModified = 2
    IfModified = 3
    IfPresent = 4
    IfMissing = 5


class ContentSettings:
    """``azure.storage.blob.ContentSettings``: the six blob headers."""

    def __init__(self, content_type: Optional[str] = None, content_encoding: Optional[str] = None, content_language: Optional[str] = None, content_disposition: Optional[str] = None, cache_control: Optional[str] = None, content_md5: Optional[bytes] = None) -> None:
        self.content_type, self.content_encoding, self.content_language = content_type, content_encoding, content_language
        self.content_disposition, self.cache_control, self.content_md5 = content_disposition, cache_control, content_md5


def install_azure_names(monkeypatch: Any) -> None:
    """Puts ``azure.core.MatchConditions`` and ``azure.storage.blob.ContentSettings`` where the adapter imports them
    from at a put, so the tests run the same with and without the client library installed."""
    for name, names in (("azure", {}), ("azure.core", {"MatchConditions": MatchConditions}), ("azure.storage", {}), ("azure.storage.blob", {"ContentSettings": ContentSettings})):
        module = types.ModuleType(name)
        module.__path__ = []  # type: ignore[attr-defined]
        module.__dict__.update(names)
        monkeypatch.setitem(sys.modules, name, module)


class StorageErrorCode(str, Enum):
    """The codes used here of ``azure.storage.blob.StorageErrorCode``: an enum of strings, as the library holds them."""

    authorization_failure = "AuthorizationFailure"
    blob_already_exists = "BlobAlreadyExists"
    blob_not_found = "BlobNotFound"
    condition_not_met = "ConditionNotMet"
    container_not_found = "ContainerNotFound"
    lease_id_missing = "LeaseIdMissing"


class AzureError(Exception):
    """An ``azure.core.exceptions.HttpResponseError`` as azure-storage-blob raises it: ``status_code``, and the
    service's ``x-ms-error-code`` in ``error_code`` (``None`` when the answer carried none)."""

    def __init__(self, status_code: int, error_code: Optional[StorageErrorCode] = None) -> None:
        super().__init__(f"{status_code}\nErrorCode:{error_code.value if error_code else None}")
        self.status_code = status_code
        self.error_code = error_code


class _Downloader:
    """``StorageStreamDownloader``: the properties are those of the response that carried the bytes."""

    def __init__(self, data: bytes, properties: Any) -> None:
        self._data, self.properties = data, properties

    def readall(self) -> bytes:
        return self._data


class _Paged:
    """``azure.core.paging.ItemPaged`` / ``google.api_core.page_iterator.Iterator``: iterating it asks for one page
    after another, each from where the last one's marker ended."""

    def __init__(self, store: Any, prefix: str) -> None:
        self._store, self._prefix = store, prefix

    def by_page(self) -> Iterator[list[Any]]:
        marker: Optional[str] = None
        pages = 0
        while True:
            page, marker = self._store._page(self._prefix, marker)
            pages += 1
            self._store.most_pages = max(self._store.most_pages, pages)
            yield page
            if marker is None:
                return

    pages = property(by_page)

    def __iter__(self) -> Iterator[Any]:
        for page in self.by_page():
            yield from page


class _Store:
    """What both fakes share: named values under one lock, calls recorded, answers that can be scripted to fail."""

    def __init__(self, page_size: int) -> None:
        self.entries: dict[str, dict[str, Any]] = {}
        self.calls: list[tuple[str, dict[str, Any]]] = []
        #: Raised, first in first out, by the calls that follow instead of their answers.
        self.fail_next: list[Exception] = []
        #: The most pages one listing took.
        self.most_pages = 0
        self._page_size = page_size
        self._lock = threading.Lock()
        self._tick = 0

    def _called(self, call: str, /, **arguments: Any) -> None:
        self.calls.append((call, arguments))
        if self.fail_next:
            raise self.fail_next.pop(0)

    def _page(self, prefix: str, marker: Optional[str]) -> tuple[list[Any], Optional[str]]:
        with self._lock:
            self._called("list page", prefix=prefix, marker=marker)
            names = sorted(name for name in self.entries if name.startswith(prefix) and (marker is None or name > marker))
        page = names[: self._page_size]
        return [types.SimpleNamespace(name=name) for name in page], (page[-1] if len(names) > self._page_size else None)


class FakeContainerClient(_Store):
    """A ``ContainerClient`` over one container that exists. ``etag_header=False`` answers a download without an ETag."""

    def __init__(self, *, page_size: int = 2, etag_header: bool = True) -> None:
        super().__init__(page_size)
        self.etag_header = etag_header

    def download_blob(self, blob: str, offset: Optional[int] = None, length: Optional[int] = None, **kwargs: Any) -> _Downloader:
        with self._lock:
            self._called("download_blob", blob=blob, **kwargs)
            entry = self.entries.get(blob)
            if entry is None:
                raise AzureError(404, StorageErrorCode.blob_not_found)
            return _Downloader(entry["data"], types.SimpleNamespace(name=blob, etag=entry["etag"] if self.etag_header else None, content_settings=entry["content_settings"]))

    def upload_blob(self, name: str, data: bytes, blob_type: str = "BlockBlob", length: Optional[int] = None, metadata: Optional[dict[str, str]] = None, **kwargs: Any) -> None:
        recorded = dict(kwargs)
        overwrite, etag, match_condition = kwargs.pop("overwrite", False), kwargs.pop("etag", None), kwargs.pop("match_condition", None)
        # As the library turns the two keywords into headers (``azure.storage.blob._serialize._get_match_headers``).
        if_match = if_none_match = None
        if match_condition == MatchConditions.IfNotModified:
            if not etag:
                raise ValueError("'match_condition' specified without 'etag'.")
            if_match = etag
        elif match_condition == MatchConditions.IfPresent:
            if_match = "*"
        elif match_condition == MatchConditions.IfModified:
            if not etag:
                raise ValueError("'match_condition' specified without 'etag'.")
            if_none_match = etag
        elif match_condition == MatchConditions.IfMissing:
            if_none_match = "*"
        elif match_condition is None:
            if etag:
                raise ValueError("'etag' specified without 'match_condition'.")
        else:
            raise TypeError(f"Invalid match condition: {match_condition}")
        if not overwrite and if_match is None and if_none_match is None:
            if_none_match = "*"
        if not isinstance(data, bytes):
            raise TypeError("Blob data should be of type bytes.")
        with self._lock:
            self._called("upload_blob", name=name, data=data, **recorded)
            current = self.entries.get(name)
            if if_none_match == "*" and current is not None:
                raise AzureError(409, StorageErrorCode.blob_already_exists)
            if if_none_match not in (None, "*") and current is not None and current["etag"] == if_none_match:
                raise AzureError(412, StorageErrorCode.condition_not_met)
            # A blob that is not there meets no ``If-Match``: 412, the same as an ETag that moved.
            if if_match is not None and (current is None or if_match not in ("*", current["etag"])):
                raise AzureError(412, StorageErrorCode.condition_not_met)
            self._tick += 1
            self.entries[name] = {"data": data, "etag": f'"0x{0x8DD2F00000000 + self._tick:X}"', "content_settings": kwargs.get("content_settings")}

    def list_blobs(self, name_starts_with: Optional[str] = None, include: Any = None, **kwargs: Any) -> _Paged:
        self._called("list_blobs", name_starts_with=name_starts_with, **kwargs)
        return _Paged(self, name_starts_with or "")

    def delete_blob(self, blob: str, delete_snapshots: Optional[str] = None, **kwargs: Any) -> None:
        with self._lock:
            self._called("delete_blob", blob=blob, **kwargs)
            if self.entries.pop(blob, None) is None:
                raise AzureError(404, StorageErrorCode.blob_not_found)


# ----------------------------------------------------------------------------- Google Cloud Storage

#: ``google.cloud.storage.blob._MAX_MULTIPART_SIZE``: an upload past it is resumable (several requests).
MAX_MULTIPART_SIZE = 8 * 1024 * 1024


class GoogleError(Exception):
    """A ``google.api_core.exceptions.GoogleAPICallError``: the HTTP status is ``code``, an ``http.HTTPStatus``."""

    def __init__(self, code: int, message: str = "") -> None:
        super().__init__(f"{code} {message}")
        self.code = HTTPStatus(code)
        self.message = message
        self.response = None


class FakeBlob:
    """A ``Blob`` handle: it knows nothing of the object until a call tells it."""

    chunk_size = None

    def __init__(self, bucket: "FakeBucket", name: str) -> None:
        self.bucket, self.name = bucket, name
        self._properties: dict[str, Any] = {}

    @property
    def generation(self) -> Optional[int]:
        generation = self._properties.get("generation")
        return int(generation) if generation is not None else None

    def download_as_bytes(self, client: Any = None, start: Optional[int] = None, end: Optional[int] = None, raw_download: bool = False, **kwargs: Any) -> bytes:
        bucket = self.bucket
        with bucket._lock:
            bucket._called("download_as_bytes", name=self.name, **kwargs)
            entry = bucket.entries.get(self.name)
            if entry is None:
                raise GoogleError(404, f"No such object: {bucket.name}/{self.name}")
            # As ``Blob._extract_headers_from_download``: the generation of the response that carried the bytes, a string.
            self._properties["generation"] = str(entry["generation"]) if bucket.generation_header else None
            return entry["data"]

    def upload_from_string(self, data: Any, content_type: str = "text/plain", client: Any = None, predefined_acl: Any = None, if_generation_match: Optional[int] = None, **kwargs: Any) -> None:
        bucket = self.bucket
        body = data.encode("utf-8") if isinstance(data, str) else data
        with bucket._lock:
            bucket._called("upload_from_string", name=self.name, data=body, content_type=content_type, if_generation_match=if_generation_match, upload="multipart" if len(body) <= MAX_MULTIPART_SIZE else "resumable", **kwargs)
            current = bucket.entries.get(self.name)
            # An object that is not there has generation 0: ``ifGenerationMatch=0`` is "only when absent".
            if if_generation_match is not None and int(if_generation_match) != (current["generation"] if current else 0):
                raise GoogleError(412, "At least one of the pre-conditions you specified did not hold.")
            bucket._tick += 1
            generation = 1798185863877000 + bucket._tick
            bucket.entries[self.name] = {"data": body, "generation": generation, "content_type": content_type}
            self._properties["generation"] = str(generation)

    def delete(self, client: Any = None, **kwargs: Any) -> None:
        bucket = self.bucket
        with bucket._lock:
            bucket._called("delete", name=self.name, **kwargs)
            if bucket.entries.pop(self.name, None) is None:
                raise GoogleError(404, f"No such object: {bucket.name}/{self.name}")


class FakeBucket(_Store):
    """A ``Bucket`` that exists. ``generation_header=False`` answers a download without ``x-goog-generation``."""

    def __init__(self, name: str = "acme-airprompter-releases", *, page_size: int = 2, generation_header: bool = True) -> None:
        super().__init__(page_size)
        self.name = name
        self.generation_header = generation_header

    def blob(self, blob_name: str, chunk_size: Optional[int] = None, **kwargs: Any) -> FakeBlob:
        return FakeBlob(self, blob_name)

    def list_blobs(self, max_results: Optional[int] = None, page_token: Optional[str] = None, prefix: Optional[str] = None, **kwargs: Any) -> _Paged:
        self._called("list_blobs", prefix=prefix, **kwargs)
        return _Paged(self, prefix or "")
