"""AIR-2002: ``protocol/vectors/no-stranding.json`` through the Python SDK, on the same driver the conformance adapter
answers ``serveAfter`` with (``tests/no_stranding.py``). A host that verified a release keeps rendering it through every
event AirPrompter can cause, and what healthz reports (``degraded``) never comes with a refused render. Parity with
``sdk-typescript/test/noStranding.test.ts``."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from .no_stranding import serve_after

VECTOR = json.loads((Path(__file__).resolve().parents[2] / "protocol" / "vectors" / "no-stranding.json").read_text("utf-8"))


def test_the_vector_has_every_kind_of_event_the_cold_start_and_combined_sequences():
    kinds = {event["kind"] for case in VECTOR["cases"] for event in case["events"]}
    for kind in ("key_revoked", "control_plane", "payload_missing", "next_manifest_protocol", "next_manifest_capability", "lease_lapsed", "root_rotated", "root_expired", "restart"):
        assert kind in kinds, kind
    assert len(VECTOR["cases"]) >= 12
    assert any(case["verified"] is None for case in VECTOR["cases"])
    assert len([case for case in VECTOR["cases"] if len(case["events"]) >= 3]) >= 3


@pytest.mark.parametrize("case", VECTOR["cases"], ids=[case["name"] for case in VECTOR["cases"]])
def test_no_stranding(case):
    got = serve_after({"slot": VECTOR["slot"], "verified": case["verified"], "events": case["events"]})
    if case.get("open"):
        # Still missed, as recorded, and only that way (the host started, healthz answered); once met, ``open`` goes.
        assert got["started"] is True
        assert got["healthz"] in ("ok", "degraded")
        assert got != case["expected"], "this SDK now gives the expected answer: remove `open` from the case"
        return
    assert got == case["expected"]
    # The guarantee itself, whatever the vector says: a host that verified a release renders; healthz never refuses. A
    # new host from a forged fleet copy verified nothing (AIR-2673); past D39's grace a host stops serving by design.
    if case["verified"] and not case.get("pastGrace") and not any(str(event["kind"]).startswith("fleet_copy_") for event in case["events"]):
        assert got["renders"] is True
    assert got["started"] is True
    assert got["healthz"] in ("ok", "degraded")
