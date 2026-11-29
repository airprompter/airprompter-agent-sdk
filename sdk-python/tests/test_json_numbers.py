"""A JSON number with a zero fraction is that integer, as in TypeScript (AIR-2611).

JavaScript has one number type, so ``JSON.parse`` reads ``5.0`` as ``5`` and the TypeScript SDK cannot tell them
apart; JSON Schema 2020-12 calls ``5.0`` an integer too. Python's ``json`` reads it as a float. Before AIR-2611 the
Python SDK refused a release whose ``weightBps`` was spelt ``5000.0`` (``protocol_unsupported``), refused a selector
bound ``1.0`` against its observation's ``1``, and failed an output check's ``const: 1`` on a model's ``1.0``. Each
document Python reads now goes through ``parse_json`` (or ``js_numbers`` for one already parsed). The shared cases are
``protocol/vectors/audiences.json`` (``manifestText``) and ``protocol/vectors/checks.json``.
"""

from __future__ import annotations

import json
import shutil
import tempfile

import pytest

from airprompter_agent.core._util import js_number, js_numbers, parse_json
from airprompter_agent.core.bundle.apbundle import open_bundle
from airprompter_agent.core.checks import evaluate_checks
from airprompter_agent.core.protocol.trust import release_digest
from airprompter_agent.sync.store.datastore_records import decode_datastore_record

from .control_plane import FakeControlPlane
from .test_agent import SCOPE, start


def floatify(value):
    """Every integer spelt with a zero fraction, as a writer in another language might."""
    if isinstance(value, bool):
        return value
    if isinstance(value, int):
        return float(value)
    if isinstance(value, dict):
        return {key: floatify(item) for key, item in value.items()}
    if isinstance(value, list):
        return [floatify(item) for item in value]
    return value


@pytest.fixture
def state_dir():
    path = tempfile.mkdtemp(prefix="ap-json-numbers-")
    yield path
    shutil.rmtree(path, ignore_errors=True)


def test_parse_json_reads_numbers_as_javascript_does():
    assert parse_json('{"a": 5.0, "b": 1e3, "c": -0.0, "d": 1.5, "e": 7}') == {"a": 5, "b": 1000, "c": 0, "d": 1.5, "e": 7}
    assert [type(value) for value in parse_json("[5.0, 1e3, 1.5, 7]")] == [int, int, float, int]
    assert js_number("2.50") == 2.5 and type(js_number("2.0")) is int
    assert parse_json(b'{"n": 3.0}') == {"n": 3}


def test_js_numbers_normalises_a_parsed_value_and_keeps_one_that_needs_nothing():
    parsed = json.loads('{"w": [5000.0, {"x": 1.0}], "s": "1.0", "t": true, "f": 0.25}')
    assert js_numbers(parsed) == {"w": [5000, {"x": 1}], "s": "1.0", "t": True, "f": 0.25}
    assert type(js_numbers(parsed)["w"][0]) is int
    clean = {"w": [5000, {"x": 1}], "s": "1.0"}
    assert js_numbers(clean) is clean, "nothing to change: the same object back, no copy"


def test_a_release_spelt_with_zero_fractions_activates_and_splits_like_typescript(state_dir):
    """Every integer in the manifest written N.0 on the wire: Python used to refuse it (weightBps), TypeScript never did."""
    plane = FakeControlPlane(SCOPE)
    control = plane.slot(tag="support.reply", text="control", version_id="ver_c")
    candidate = plane.slot(tag="support.reply", text="candidate", version_id="ver_x")
    manifest = plane.promote([control], experiments=[{"tag": control["tag"], "experimentId": "exp_1", "salt": "AAECAwQFBgcICQoLDA0ODw", "subjectKey": "request", "arms": [{"arm": "control", "weightBps": 5000, "releaseDigest": release_digest([control]), "overrides": []}, {"arm": "candidate", "weightBps": 5000, "releaseDigest": release_digest([candidate]), "overrides": [candidate]}]}])
    # The signature covers the canonical payload, where 5000.0 is 5000 (canonical-json.md rule 4): it still verifies.
    spelt = json.dumps({**manifest, "payload": floatify(manifest["payload"])})
    assert '"weightBps": 5000.0' in spelt and '"generation": 1.0' in spelt
    plane._current["bytes"] = spelt.encode("utf-8")
    events: list[dict] = []
    ap = start(plane, state_dir, logger=events.append)
    try:
        assert not [e for e in events if e.get("event") == "sync_refused"], events
        assert ap.generation == 1 and type(ap.generation) is int
        arms = {ap.prompt("support.reply", subject=f"user-{i}").render().arm for i in range(16)}
        assert arms == {"control", "candidate"}
    finally:
        ap.stop()
    assert all(type(beat["generation"]["active"]) is int for beat in plane.heartbeats), "a heartbeat never says 1.0"


def test_a_bundle_parsed_with_json_loads_opens_with_integers():
    contents = {"manifest": {"payload": {"agentId": "agt_1", "target": "prod", "generation": 3.0, "leaseSeconds": 3600.0}}, "payloads": []}
    bundle = {"format": "apbundle", "version": 1.0, "protocol": "4.3.0", "encryption": {"scheme": "none", "contents": contents}}
    opened = open_bundle(bundle, {"agentId": "agt_1", "target": "prod"})
    assert opened["manifest"]["payload"]["generation"] == 3 and type(opened["manifest"]["payload"]["generation"]) is int


def test_a_datastore_record_with_a_zero_fraction_decodes():
    record = decode_datastore_record('{"format": 1.0, "kind": "latest", "generation": 4.0}', "latest")
    assert record["generation"] == 4 and type(record["generation"]) is int


def test_an_output_check_reads_the_model_s_1_0_as_1():
    checks = [{"kind": "json_schema", "name": "n", "enabled": True, "schema": {"type": "object", "properties": {"n": {"type": "integer", "const": 1}, "m": {"enum": [2]}}}}]
    assert evaluate_checks(checks, '{"n": 1.0, "m": 2.0}')["failed"] == 0
    # A schema handed over parsed by json.loads compares the same way.
    assert evaluate_checks(json.loads(json.dumps(floatify(checks))), '{"n": 1, "m": 2}')["failed"] == 0


# Where the SDK may still call json.load/json.loads, how many times, and why; every other parse is parse_json. A new
# parse of an outside document fails here, in these files too, until it reads numbers the way TypeScript does.
_PLAIN_JSON_ALLOWED = {
    "agent.py": (3, "a vendored bundle file, a bundle string and a datastore row's bundle, each handed to open_bundle, which normalises"),
    "core/_util.py": (1, "parse_json itself"),
    "core/judge/__init__.py": (1, "a judge model's verdict list, read through int()"),
    "sync/store/release_datastore.py": (1, "a bundle on its way into a canonical record, where 5.0 is written 5"),
    "sync/store/slot_store.py": (2, "the store's own files"),
    "telemetry/spool/manifest.py": (3, "the spool's own manifest files"),
}


def test_documents_from_outside_are_parsed_with_parse_json():
    import pathlib
    import re

    root = pathlib.Path(__file__).resolve().parent.parent / "packages" / "agent" / "src" / "airprompter_agent"
    calls = re.compile(r"\bjson\.loads?\(")
    found = {}
    for path in root.rglob("*.py"):
        text = path.read_text(encoding="utf-8")
        name = path.relative_to(root).as_posix()
        assert not re.search(r"^\s*(from json import|import json as)", text, re.M), f"{name}: call json.loads by that name, so this test sees it"
        if calls.search(text):
            found[name] = len(calls.findall(text))
    assert found == {name: count for name, (count, _) in _PLAIN_JSON_ALLOWED.items()}, "parse with airprompter_agent.core._util.parse_json, or say here why not"
