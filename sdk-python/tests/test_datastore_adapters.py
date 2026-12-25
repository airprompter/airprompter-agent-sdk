"""T40: the five Python datastore adapters. Parity with ``sdk-typescript/test/datastoreAdapters.test.ts``. Against live
backends — Postgres (``AIRPROMPTER_TEST_POSTGRES_URL``, through psycopg 3 and psycopg2), Redis
(``AIRPROMPTER_TEST_REDIS_URL``) and S3 (``AIRPROMPTER_TEST_S3_ENDPOINT``, e.g. MinIO or moto) — each keeps the
``KvStore`` contract (``check_kv_store``) and carries a release from the puller to a runtime that hydrates from it and
rolls back through it. Without a backend configured those tests skip and say so; the unit tests with fake clients
(SQL shape, error mapping, key layout) always run. Azure Blob Storage and Google Cloud Storage have no live test here:
their adapters run the same contract and the same release over fakes that honour the conditions
(``fake_blob_stores.py``)."""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone

import httpx
import pytest

from airprompter_agent.agent import AirPrompterAgent
from airprompter_agent.core.bundle.apbundle import DistributionKey
from airprompter_agent.core.bundle.hpke import generate_x25519_key_pair
from airprompter_agent.core.control.client import SyncClient
from airprompter_agent.core.protocol.trust import public_jwk_of, trusted_root_from_pinned_key
from airprompter_agent.sync import ReleaseKey, check_kv_store, datastore_keys, decode_datastore_record, kv_release_datastore, pull_to_datastore, rollback_datastore
from airprompter_datastore_azure_blob import azure_blob_kv_store
from airprompter_datastore_gcs import gcs_kv_store
from airprompter_datastore_postgres import postgres_kv_schema, postgres_kv_store
from airprompter_datastore_redis import redis_kv_store
from airprompter_datastore_s3 import s3_kv_store

from .control_plane import FakeControlPlane, transport_of
from .fake_blob_stores import MAX_MULTIPART_SIZE, AzureError, FakeBucket, FakeContainerClient, GoogleError, MatchConditions, StorageErrorCode, install_azure_names

SCOPE = {"organizationId": "org_1", "agentId": "agt_1", "target": "prod"}
KW = {"organization_id": "org_1", "agent_id": "agt_1", "target": "prod"}
RUN = f"py-run-{int(time.time() * 1000):x}-{os.getpid()}"


def _no_network(request: httpx.Request) -> httpx.Response:
    raise httpx.ConnectError("offline", request=request)


def _fleet_over(kv, prefix: str) -> None:
    datastore = kv_release_datastore(kv, prefix=prefix)
    plane = FakeControlPlane(SCOPE)
    fleet = generate_x25519_key_pair()
    client = SyncClient(base_url="https://api.test", agent_id=SCOPE["agentId"], target=SCOPE["target"], api_key=plane.api_key, transport=plane.transport())
    root = trusted_root_from_pinned_key(purpose="platform", environment="prod", pinned_root=public_jwk_of(plane.root_key))
    edge = httpx.Client(transport=plane.httpx_transport())
    for text in ("v1", "v2", "v3"):
        plane.promote([plane.slot(tag="support.reply", text=text, version_id=f"ver_{text}")])
        pulled = pull_to_datastore(datastore=datastore, client=client, scope=SCOPE, trusted_root=root, fetch_root=lambda: edge.get("https://edge.test/roots/prod/root.json").json(), now=lambda: datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"), distribution_public_key=fleet.public_raw)
        assert pulled.status == "ok", pulled
    key = ReleaseKey("org_1", "agt_1", "prod", None)
    keys = datastore_keys(prefix, key)
    assert decode_datastore_record(kv.get(keys.latest).value, "latest")["generation"] == 3
    state_dir = tempfile.mkdtemp(prefix="ap-py-adapter-")
    try:
        ap = AirPrompterAgent.start(**KW, state_dir=state_dir, root={"pinned": public_jwk_of(plane.root_key)}, transport=transport_of(_no_network), distribution_key=DistributionKey(fleet.private_key, fleet.public_raw), datastore={"store": datastore})
        assert ap.generation == 3
        assert rollback_datastore(datastore=datastore, key=key, reason="adapter test").ok
        assert ap.hydrate() == {"outcome": "rolled_back", "generation": 2, "heldBackBelow": 3}
        assert ap.prompt("support.reply").render().text == "v2"
        ap.stop()
    finally:
        shutil.rmtree(state_dir, ignore_errors=True)
    for name in kv.list(prefix):
        kv.delete(name)


POSTGRES_URL = os.environ.get("AIRPROMPTER_TEST_POSTGRES_URL")


@pytest.mark.skipif(not POSTGRES_URL, reason="AIRPROMPTER_TEST_POSTGRES_URL is not set")
def test_postgres_contract_and_fleet_on_a_live_database_through_psycopg_and_psycopg2():
    import psycopg
    import psycopg2

    table = f"ap_kv_pytest_{os.getpid()}"
    with psycopg.connect(POSTGRES_URL, autocommit=True) as conn:
        kv = postgres_kv_store(connection=conn, table=table)
        kv.ensure_schema()
        kv.ensure_schema()
        report = check_kv_store(kv, racers=12)
        assert report.failures == []
        _fleet_over(kv, f"{RUN}/")
    legacy = psycopg2.connect(POSTGRES_URL)  # not autocommit: the adapter commits
    try:
        kv2 = postgres_kv_store(connection=legacy, table=table)
        assert check_kv_store(kv2, racers=6).failures == []
        cur = legacy.cursor()
        cur.execute(f'DROP TABLE "{table}"')
        legacy.commit()
    finally:
        legacy.close()


REDIS_URL = os.environ.get("AIRPROMPTER_TEST_REDIS_URL")


@pytest.mark.skipif(not REDIS_URL, reason="AIRPROMPTER_TEST_REDIS_URL is not set")
def test_redis_contract_and_fleet_on_a_live_server_with_bytes_and_decoded_replies():
    import redis

    for decode in (False, True):
        client = redis.Redis.from_url(REDIS_URL, decode_responses=decode)
        kv = redis_kv_store(client=client, namespace=f"ap-pytest-{decode}-{os.getpid()}", list_batch=3)
        report = check_kv_store(kv, racers=12)
        assert report.failures == [], decode
        _fleet_over(kv, f"{RUN}-{decode}/")
        client.close()


S3_ENDPOINT = os.environ.get("AIRPROMPTER_TEST_S3_ENDPOINT")


@pytest.mark.skipif(not S3_ENDPOINT, reason="AIRPROMPTER_TEST_S3_ENDPOINT is not set")
def test_s3_contract_and_fleet_on_a_live_endpoint_with_conditional_writes():
    import boto3

    client = boto3.client("s3", endpoint_url=S3_ENDPOINT, region_name=os.environ.get("AWS_REGION", "us-east-1"), aws_access_key_id=os.environ.get("AWS_ACCESS_KEY_ID", "test"), aws_secret_access_key=os.environ.get("AWS_SECRET_ACCESS_KEY", "test"))
    bucket = os.environ.get("AIRPROMPTER_TEST_S3_BUCKET", f"ap-kv-pytest-{os.getpid()}")
    try:
        client.create_bucket(Bucket=bucket)
    except Exception:  # noqa: BLE001 — it may exist already
        pass
    kv = s3_kv_store(client=client, bucket=bucket, key_prefix=f"{RUN}/")
    assert check_kv_store(kv, racers=8).failures == []
    _fleet_over(kv, "fleet/")


# ----------------------------------------------------------------------------- always: no backend needed


class _Cursor:
    def __init__(self, log, rowcount=0):
        self.log, self.rowcount, self.description = log, rowcount, None

    def execute(self, sql, params):
        self.log.append((sql, params))

    def fetchall(self):
        return []

    def close(self):
        pass


class _Conn:
    autocommit = True

    def __init__(self):
        self.log = []

    def cursor(self):
        return _Cursor(self.log)


def test_postgres_sql_is_parameterised_like_escapes_and_names_are_checked():
    conn = _Conn()
    kv = postgres_kv_store(connection=conn, table="ops.releases")
    kv.list("a_b%c\\/")
    sql, params = conn.log[0]
    assert 'FROM "ops"."releases" WHERE key LIKE %s ESCAPE \'\\\'' in sql
    assert params == ("a\\_b\\%c\\\\/%",)
    assert kv.put("k", "v", if_version="1; DROP TABLE x") is False
    assert len(conn.log) == 1, "a version this adapter never issued never reaches SQL"
    with pytest.raises(ValueError, match="not a table name"):
        postgres_kv_store(connection=conn, table='x"; DROP TABLE y; --')
    with pytest.raises(ValueError, match="exactly one condition"):
        kv.put("k", "v")
    assert "text_pattern_ops" in postgres_kv_schema()[1]


class _ClientError(Exception):
    def __init__(self, code, status):
        super().__init__(code)
        self.response = {"Error": {"Code": code}, "ResponseMetadata": {"HTTPStatusCode": status}}


def test_s3_lost_race_is_false_missing_is_none_anything_else_raises():
    calls = []
    answers = []

    class Client:
        def __getattr__(self, name):
            def call(**kwargs):
                calls.append((name, kwargs))
                answer = answers.pop(0)
                if isinstance(answer, Exception):
                    raise answer
                return answer

            return call

    kv = s3_kv_store(client=Client(), bucket="b", key_prefix="p/")
    answers.append(_ClientError("PreconditionFailed", 412))
    assert kv.put("k", "v", if_absent=True) is False
    assert calls[0][1]["IfNoneMatch"] == "*" and calls[0][1]["Key"] == "p/k"
    answers.append(_ClientError("ConditionalRequestConflict", 409))
    assert kv.put("k", "v", if_version='"e1"') is False
    assert calls[1][1]["IfMatch"] == '"e1"'
    answers.append(_ClientError("NoSuchKey", 404))
    assert kv.get("k") is None
    answers.append(_ClientError("AccessDenied", 403))
    with pytest.raises(_ClientError):
        kv.get("k")
    answers.extend([{"Contents": [{"Key": "p/a/1"}], "IsTruncated": True, "NextContinuationToken": "t"}, {"Contents": [{"Key": "p/a/2"}], "IsTruncated": False}])
    assert kv.list("a/") == ["a/1", "a/2"]
    assert calls[-1][1]["ContinuationToken"] == "t"


def test_redis_keys_carry_one_hash_tag_the_same_as_the_typescript_adapter():
    sent = []

    class Client:
        def execute_command(self, *args):
            sent.append(args)
            return [None, None] if args[0] == "HMGET" else 1

    kv = redis_kv_store(client=Client(), namespace="acme")
    kv.get("x/y.json")
    kv.put("x/y.json", "{}", if_absent=True)
    assert sent[0][1] == "{acme}:v:x/y.json"
    assert sent[1][3:5] == ("{acme}:v:x/y.json", "{acme}:index")
    with pytest.raises(ValueError, match="not a namespace"):
        redis_kv_store(client=Client(), namespace="a b")


# ----------------------------------------------------------------------------- Azure Blob Storage and Google Cloud Storage: fakes that honour the conditions


@pytest.fixture
def azure_names(monkeypatch):
    install_azure_names(monkeypatch)


def test_azure_blob_keeps_the_contract_and_carries_a_fleet_under_a_key_prefix(azure_names):
    container = FakeContainerClient()
    kv = azure_blob_kv_store(container_client=container, key_prefix="team/")
    assert check_kv_store(kv, racers=8).failures == []
    assert container.most_pages > 1, "a listing followed the marker past its first page"
    assert container.entries == {}, "the suite removed what it wrote"
    _fleet_over(kv, "fleet/")
    written = [arguments["name"] for name, arguments in container.calls if name == "upload_blob"]
    assert written and all(name.startswith("team/") for name in written), "every blob name carries the prefix"
    # The prefix is prepended on the way in and removed on the way out; a neighbour outside it is never listed.
    container.entries["teammate/x.json"] = {"data": b"{}", "etag": '"0x1"', "content_settings": None}
    assert kv.put("a/1.json", "{}", if_absent=True) is True
    assert list(container.entries) == ["teammate/x.json", "team/a/1.json"]
    assert kv.list("") == ["a/1.json"] and kv.list("a/") == ["a/1.json"]
    assert container.entries["team/a/1.json"]["content_settings"].content_type == "application/json; charset=utf-8"


def test_azure_blob_sends_one_condition_a_lost_race_is_false_and_anything_else_raises(azure_names):
    container = FakeContainerClient()
    kv = azure_blob_kv_store(container_client=container, key_prefix="p/")
    assert kv.put("k", "v", if_absent=True) is True
    sent = container.calls[-1][1]
    assert sent["name"] == "p/k" and sent["data"] == b"v" and sent["overwrite"] is True
    assert sent["match_condition"] is MatchConditions.IfMissing and "etag" not in sent, "If-None-Match: *"
    first = kv.get("k")
    assert first.value == "v" and first.version == container.entries["p/k"]["etag"]
    assert [name for name, _ in container.calls[-1:]] == ["download_blob"], "one download carries the value and its ETag"
    assert kv.put("k", "w", if_version=first.version) is True
    sent = container.calls[-1][1]
    assert sent["match_condition"] is MatchConditions.IfNotModified and sent["etag"] == first.version, "If-Match: <etag>"
    # The service's own answers: 409 BlobAlreadyExists, 412 ConditionNotMet (a stale ETag, and a blob that is gone).
    assert kv.put("k", "x", if_absent=True) is False
    assert kv.put("k", "x", if_version=first.version) is False
    assert kv.put("gone", "x", if_version=first.version) is False and kv.get("gone") is None
    assert kv.get("k").value == "w"
    kv.delete("gone")  # a missing blob is not an error
    # Never an ETag this service issued (quoted, untrimmed): answered False and nothing is sent. The fake would take a
    # put with no condition as an overwrite, so a guard that let one through shows as a changed value.
    before = len(container.calls)
    for never in ("*", "", " *", "0x8DD2F", first.version.strip('"'), " " + first.version, first.version + " ", first.version + "\n", 'W/"a"b"', '"a", "b"'):
        assert kv.put("k", "x", if_version=never) is False, never
    # Exactly one condition, or nothing is sent at all.
    for arguments in ({}, {"if_version": None}, {"if_absent": False}, {"if_absent": None}, {"if_absent": False, "if_version": None}, {"if_absent": 1}, {"if_absent": "yes"}, {"if_version": 7}, {"if_version": b'"e"'}, {"if_absent": True, "if_version": first.version}, {"if_absent": True, "if_version": "*"}):
        with pytest.raises(ValueError, match="exactly one condition"):
            kv.put("k", "x", **arguments)
    assert len(container.calls) == before and container.entries["p/k"]["data"] == b"w"
    # A weak ETag is one the service can have written: it is sent, and loses here.
    assert kv.put("k", "x", if_version='W/"0x1"') is False and container.calls[-1][1]["etag"] == 'W/"0x1"'
    container.upload_blob("p/open", b"one", overwrite=True)
    container.upload_blob("p/open", b"two", overwrite=True)
    assert container.entries["p/open"]["data"] == b"two", "the fake overwrites when no condition is sent"
    kv.delete("open")
    # A store that answers 404 for If-Match on a blob that is gone: a lost race for if_version only.
    container.fail_next.append(AzureError(404, StorageErrorCode.blob_not_found))
    assert kv.put("k", "x", if_version=first.version) is False
    container.fail_next.append(AzureError(404, StorageErrorCode.blob_not_found))
    with pytest.raises(AzureError):
        kv.put("new", "x", if_absent=True)
    # An answer with no error code is read by its status.
    container.fail_next.extend([AzureError(409), AzureError(412), AzureError(404), AzureError(404)])
    assert kv.put("k", "x", if_absent=True) is False and kv.put("k", "x", if_version=first.version) is False
    assert kv.get("k") is None
    kv.delete("k")
    # Everything else is the caller's: a missing container, a lease (412, but no lost race), a refusal, any other error.
    calls = (lambda: kv.get("k"), lambda: kv.put("k", "x", if_absent=True), lambda: kv.put("k", "x", if_version=first.version), lambda: kv.list(""), lambda: kv.delete("k"))
    for error in (AzureError(404, StorageErrorCode.container_not_found), AzureError(412, StorageErrorCode.lease_id_missing), AzureError(403, StorageErrorCode.authorization_failure), AzureError(500), OSError("connection reset")):
        for call in calls:
            container.fail_next.append(error)
            with pytest.raises(type(error)):
                call()
    assert container.fail_next == [] and kv.get("k").value == "w"


def test_azure_blob_refuses_an_answer_without_an_etag(azure_names):
    container = FakeContainerClient(etag_header=False)
    kv = azure_blob_kv_store(container_client=container)
    assert kv.put("k", "v", if_absent=True) is True
    with pytest.raises(RuntimeError, match="without an ETag"):
        kv.get("k")


def test_azure_blob_imports_nothing_of_the_client_library_until_a_put():
    code = "import sys, airprompter_datastore_azure_blob as a; kv = a.azure_blob_kv_store(container_client=object()); assert not [m for m in sys.modules if m == 'azure' or m.startswith('azure.')], 'imported with the module'"
    result = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True)
    assert result.returncode == 0, result.stderr


def test_gcs_keeps_the_contract_and_carries_a_fleet_under_a_key_prefix():
    bucket = FakeBucket()
    kv = gcs_kv_store(bucket=bucket, key_prefix="team/")
    assert check_kv_store(kv, racers=8).failures == []
    assert bucket.most_pages > 1, "a listing followed the page token past its first page"
    assert bucket.entries == {}, "the suite removed what it wrote"
    _fleet_over(kv, "fleet/")
    uploads = [arguments for name, arguments in bucket.calls if name == "upload_from_string"]
    assert uploads and all(arguments["name"].startswith("team/") for arguments in uploads), "every object name carries the prefix"
    assert {arguments["upload"] for arguments in uploads} == {"multipart"}, "every write was one request"
    bucket.entries["teammate/x.json"] = {"data": b"{}", "generation": 1, "content_type": "application/json"}
    assert kv.put("a/1.json", "{}", if_absent=True) is True
    assert list(bucket.entries) == ["teammate/x.json", "team/a/1.json"]
    assert kv.list("") == ["a/1.json"] and kv.list("a/") == ["a/1.json"]
    assert bucket.entries["team/a/1.json"]["content_type"] == "application/json; charset=utf-8"


def test_gcs_sends_one_precondition_a_lost_race_is_false_and_anything_else_raises():
    bucket = FakeBucket()
    kv = gcs_kv_store(bucket=bucket, key_prefix="p/")
    assert kv.put("k", "v", if_absent=True) is True
    sent = bucket.calls[-1][1]
    assert sent["name"] == "p/k" and sent["data"] == b"v" and sent["if_generation_match"] == 0
    first = kv.get("k")
    assert first.value == "v" and first.version == str(bucket.entries["p/k"]["generation"])
    assert [name for name, _ in bucket.calls[-1:]] == ["download_as_bytes"], "one download carries the value and its generation"
    assert kv.put("k", "w", if_version=first.version) is True
    assert bucket.calls[-1][1]["if_generation_match"] == int(first.version)
    # The service's own answer, 412: the object is there, its generation moved, or it is gone.
    assert kv.put("k", "x", if_absent=True) is False
    assert kv.put("k", "x", if_version=first.version) is False
    assert kv.put("gone", "x", if_version=first.version) is False and kv.get("gone") is None
    assert kv.get("k").value == "w"
    kv.delete("gone")  # a missing object is not an error
    # Never a generation this adapter issued (0 would mean "only when absent"): answered False and nothing is sent. The
    # fake would take a put with no precondition as an overwrite, so a guard that let one through shows as a new value.
    before = len(bucket.calls)
    for never in ("0", "", "*", " *", "abc", "-1", "1.0", "007", "１２", " " + first.version, first.version + " ", first.version + "\n"):
        assert kv.put("fresh", "x", if_version=never) is False and kv.put("k", "x", if_version=never) is False, never
    # Exactly one condition, or nothing is sent at all.
    for arguments in ({}, {"if_version": None}, {"if_absent": False}, {"if_absent": None}, {"if_absent": False, "if_version": None}, {"if_absent": 1}, {"if_absent": "yes"}, {"if_version": 7}, {"if_version": b"1"}, {"if_absent": True, "if_version": first.version}, {"if_absent": True, "if_version": "*"}):
        with pytest.raises(ValueError, match="exactly one condition"):
            kv.put("k", "x", **arguments)
    assert len(bucket.calls) == before and "p/fresh" not in bucket.entries and bucket.entries["p/k"]["data"] == b"w"
    bucket.blob("p/open").upload_from_string(b"one")
    bucket.blob("p/open").upload_from_string(b"two")
    assert bucket.entries["p/open"]["data"] == b"two", "the fake overwrites when no precondition is sent"
    kv.delete("open")
    # One request holds 8 MiB; a larger value would be a resumable upload and is refused before any request.
    assert kv.put("full", "x" * MAX_MULTIPART_SIZE, if_absent=True) is True and bucket.calls[-1][1]["upload"] == "multipart"
    before = len(bucket.calls)
    with pytest.raises(ValueError, match="one request"):
        kv.put("over", "x" * (MAX_MULTIPART_SIZE + 1), if_absent=True)
    assert len(bucket.calls) == before
    # A store that answers 404 for a generation on an object that is gone: a lost race for if_version only.
    bucket.fail_next.append(GoogleError(404))
    assert kv.put("k", "x", if_version=first.version) is False
    bucket.fail_next.append(GoogleError(404))
    with pytest.raises(GoogleError):
        kv.put("new", "x", if_absent=True)
    bucket.fail_next.extend([GoogleError(412), GoogleError(412), GoogleError(404), GoogleError(404)])
    assert kv.put("k", "x", if_absent=True) is False and kv.put("k", "x", if_version=first.version) is False
    assert kv.get("k") is None
    kv.delete("k")
    # Everything else is the caller's.
    calls = (lambda: kv.get("k"), lambda: kv.put("k", "x", if_absent=True), lambda: kv.put("k", "x", if_version=first.version), lambda: kv.list(""), lambda: kv.delete("k"))
    for error in (GoogleError(403), GoogleError(409), GoogleError(500), OSError("connection reset")):
        for call in calls:
            bucket.fail_next.append(error)
            with pytest.raises(type(error)):
                call()
    assert bucket.fail_next == [] and kv.get("k").value == "w"


def test_gcs_refuses_an_answer_without_a_generation():
    bucket = FakeBucket(generation_header=False)
    kv = gcs_kv_store(bucket=bucket)
    assert kv.put("k", "v", if_absent=True) is True
    with pytest.raises(RuntimeError, match="without a generation"):
        kv.get("k")


#: A 404 as the client library reports it, by what is missing: the service's wording, then storage-testbench's.
GCS_NO_OBJECT = ("GET https://storage.googleapis.com/download/storage/v1/b/acme/o/p%2Fk?alt=media: No such object: acme/p/k: ('Request failed with status code', 404, 'Expected one of', <HTTPStatus.OK: 200>, <HTTPStatus.PARTIAL_CONTENT: 206>)", 'DELETE http://127.0.0.1:9123/storage/v1/b/acme/o/p%2Fk?prettyPrint=false: {"error": {"errors": [{"domain": "global", "message": "Live version of object acme/p/k does not exist."}]}}')
GCS_NO_BUCKET = ("GET https://storage.googleapis.com/download/storage/v1/b/acme/o/p%2Fk?alt=media: The specified bucket does not exist.: ('Request failed with status code', 404, 'Expected one of', <HTTPStatus.OK: 200>, <HTTPStatus.PARTIAL_CONTENT: 206>)", 'POST http://127.0.0.1:9123/upload/storage/v1/b/acme/o?uploadType=multipart&ifGenerationMatch=5: {"error":{"code":404,"message":"{\\"error\\": {\\"errors\\": [{\\"domain\\": \\"global\\", \\"message\\": \\"Bucket acme does not exist.\\"}]}}"}}')


def test_gcs_a_missing_bucket_is_raised_and_only_a_missing_object_is_missing():
    bucket = FakeBucket()
    kv = gcs_kv_store(bucket=bucket, key_prefix="p/")
    assert kv.put("k", "v", if_absent=True) is True
    version = kv.get("k").version
    # A missing object, in either wording, and a 404 that says nothing: None, a lost race for if_version, a quiet delete.
    for message in (*GCS_NO_OBJECT, "", "Not Found"):
        bucket.fail_next.extend([GoogleError(404, message)] * 3)
        assert kv.get("k") is None and kv.put("k", "x", if_version=version) is False, message
        kv.delete("k")
    # A missing bucket is a setup error: never an empty store, never a lost race.
    for message in GCS_NO_BUCKET:
        for call in (lambda: kv.get("k"), lambda: kv.put("k", "x", if_absent=True), lambda: kv.put("k", "x", if_version=version), lambda: kv.list(""), lambda: kv.delete("k")):
            bucket.fail_next.append(GoogleError(404, message))
            with pytest.raises(GoogleError, match="does not exist"):
                call()
    # An object whose own name says so is still an object.
    bucket.fail_next.append(GoogleError(404, "No such object: acme/p/The specified bucket does not exist."))
    assert kv.get("The specified bucket does not exist.") is None
    assert bucket.fail_next == [] and kv.get("k").value == "v"
    before = len(bucket.calls)
    assert kv.get("absent") is None
    assert len(bucket.calls) == before + 1, "a missing object costs one request"


def test_azure_blob_and_gcs_refuse_a_name_where_the_client_object_goes():
    with pytest.raises(TypeError, match="ContainerClient"):
        azure_blob_kv_store(container_client="acme-airprompter-releases")
    with pytest.raises(TypeError, match=r"storage\.Client\(\)\.bucket\(name\)"):
        gcs_kv_store(bucket="acme-airprompter-releases")
