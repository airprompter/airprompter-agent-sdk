"""Sealed segments (protocol 4.8.0, AIR-2694): parity with ``sdk-typescript/test/segments.test.ts``.

The shared vectors (``vectors/segments.json``), the digest, and a run end to end: the resolver reads the served
release's block from the same tag snapshot as the variant, the ids ride ``audienceIds`` on the reference and the window
row, and no tag value or label leaves the process.
"""

from __future__ import annotations

import json
import pathlib
import shutil
import tempfile
import time
from typing import Any

import pytest

from airprompter_agent.agent import AirPrompterAgent
from airprompter_agent.core._util import b64url_encode, iso_ms, now_ms
from airprompter_agent.core.bundle.apbundle import create_plaintext_bundle
from airprompter_agent.core.protocol.assignment import measure_segments, read_segments, run_audience_ids, valid_audience_manifest
from airprompter_agent.core.protocol.canonical_json import canonical_json, sha256_prefixed
from airprompter_agent.core.protocol.capabilities import SUPPORTED_CAPABILITIES
from airprompter_agent.core.protocol.trust import public_jwk_of, release_digest, release_digest_input, trusted_root_from_pinned_key
from airprompter_agent.core.release.bundle_release import BundleRelease
from airprompter_agent.core.render.run_ref import parse_run_ref, run_ref_key_from
from airprompter_agent.runtime.release.resolver import ReleaseResolver

from .control_plane import FakeControlPlane

PROTOCOL = pathlib.Path(__file__).resolve().parents[2] / "protocol"
VECTORS = json.loads((PROTOCOL / "vectors" / "segments.json").read_text(encoding="utf-8"))
SCOPE = {"organizationId": "org_1", "agentId": "agt_segments", "target": "prod"}


def seg(label: str) -> str:
    return "aud_" + label.ljust(22, "0")


BLOCK = {
    "attributes": [
        {"key": "company_size", "match": "range", "unknownId": seg("Su"), "buckets": [{"id": seg("Sa"), "range": {"gte": 1, "lt": 11}}, {"id": seg("Sb"), "range": {"gte": 11}}]},
        {"key": "plan", "match": "values", "unknownId": seg("Pu"), "buckets": [{"id": seg("Pe"), "values": ["business", "enterprise"]}, {"id": seg("Pp"), "values": ["pro", "team"]}]},
    ]
}


def as_json(memberships: Any) -> dict[str, Any]:
    return {key: {"id": m.id, "unknown": m.unknown} for key, m in memberships.items()}


def test_segments_vectors_each_run_bucket_per_attribute_and_its_audience_ids_by_hand():
    assert len(VECTORS["cases"]) >= 60
    for c in VECTORS["cases"]:
        sealed = read_segments(c.get("segments"))
        assert (sealed is None or sealed.whole) == c["expected"]["readable"], f"{c['name']}: readable"
        memberships = measure_segments(sealed, c["tags"])
        assert as_json(memberships) == c["expected"]["segments"], f"{c['name']}: segments"
        assert list(run_audience_ids([m.id for m in memberships.values()], c.get("observationIds") or [])) == c["expected"]["audienceIds"], f"{c['name']}: audienceIds"


def test_the_digest_input_is_segments_and_slots_with_the_block_as_carried_and_without_a_block_the_bare_pins():
    plane = FakeControlPlane(SCOPE)
    slot = plane.slot(tag="support.reply", text="Hello", version_id="ver_1")
    assert isinstance(release_digest_input([slot]), list)
    assert release_digest([slot], None) == release_digest([slot])
    assert release_digest_input([slot], BLOCK) == {"segments": BLOCK, "slots": release_digest_input([slot])}
    assert release_digest([slot], BLOCK) == sha256_prefixed(canonical_json({"segments": BLOCK, "slots": release_digest_input([slot])}).encode("utf-8"))
    assert release_digest([slot], BLOCK) != release_digest([slot]), "a segment-only change is a new release"


def test_valid_audience_manifest_never_reads_the_block_segments_a_reader_cannot_read_are_not_measured_never_refused():
    plane = FakeControlPlane(SCOPE)
    payload = plane.promote([plane.slot(tag="support.reply", text="Hello", version_id="ver_1")], segments=BLOCK)["payload"]
    assert valid_audience_manifest(payload) is True
    assert valid_audience_manifest({**payload, "segments": {"attributes": []}}) is True, "an empty list is no block"
    assert valid_audience_manifest({**payload, "segments": None}) is True, "null is no block"
    assert valid_audience_manifest({**payload, "segments": {"attributes": [{**BLOCK["attributes"][1], "buckets": [{"id": seg("Pe"), "values": ["pro"]}, {"id": seg("Pp"), "values": ["pro"]}]}]}}) is True, "an overlap is not measured, never refused"
    assert valid_audience_manifest({**payload, "segments": "plan"}) is True, "nor is a block of the wrong shape"
    assert valid_audience_manifest({**payload, "segments": {"attributes": [{"key": "plan", "match": "later_match", "unknownId": seg("Pu"), "buckets": [{"id": seg("Pp"), "later_match": "p"}]}]}}) is True
    assert "segments" in SUPPORTED_CAPABILITIES, "advisory: reported on the heartbeat, never asked for"


def loaded_release(plane: FakeControlPlane):
    bundle = create_plaintext_bundle({"createdAt": iso_ms(now_ms()), "notAfter": "2027-12-01T00:00:00Z", "manifest": plane.manifest, "keySet": plane.root, "payloads": [{"contentHash": h, "byteLength": len(b), "bytes": b64url_encode(b)} for h, b in plane.payloads.items()]})
    root = trusted_root_from_pinned_key(purpose="platform", environment="prod", pinned_root=public_jwk_of(plane.root_key))
    return BundleRelease.load(bundle=bundle, root=root, scope=SCOPE, now=iso_ms(now_ms())).current()


def test_the_resolver_exposes_ids_per_attribute_from_the_served_block_and_audience_ids_join_the_observations():
    plane = FakeControlPlane(SCOPE)
    slot = plane.slot(tag="support.reply", text="Reply", version_id="ver_1")
    observed = {"audienceId": seg("oa"), "selector": {"mode": "when", "when": {"key": "region", "is": "eu"}}, "tag": slot["tag"], "observeFrom": "2026-01-01T00:00:00Z"}
    plane.promote([slot], segments=BLOCK, observations=[observed])
    tags: dict[str, str] = {"plan": "team", "company_size": "250", "region": "eu"}
    resolver = ReleaseResolver(release=loaded_release(plane), tags=lambda: tags, run_ref_key=b"\x07" * 32, agent_id=SCOPE["agentId"], target="prod", instance_id="host-1", now_ms=now_ms)
    outcome = resolver.resolve(slot["tag"])
    assert outcome.ok and outcome.slot is not None
    assert as_json(outcome.slot.segments) == {"company_size": {"id": seg("Sb"), "unknown": False}, "plan": {"id": seg("Pp"), "unknown": False}}
    assert outcome.slot.audience_ids == (seg("Pp"), seg("Sb"), seg("oa"))
    assert "team" not in repr(outcome.slot.segments), "ids only: no tag value"
    tags = {"plan": "free"}
    unknown = resolver.resolve(slot["tag"])
    assert unknown.slot is not None and as_json(unknown.slot.segments) == {"company_size": {"id": seg("Su"), "unknown": True}, "plan": {"id": seg("Pu"), "unknown": True}}
    assert unknown.slot.audience_ids == (seg("Pu"), seg("Su"))
    # The tags a call passes are the snapshot the variant reads, so they are the one the segments read too.
    passed = resolver.resolve(slot["tag"], None, {"plan": "enterprise", "company_size": "3"})
    assert passed.slot is not None and passed.slot.audience_ids == (seg("Pe"), seg("Sa"))
    rendered = resolver.render(passed.slot)
    facts = parse_run_ref(rendered.run_ref, b"\x07" * 32)
    assert facts is not None and facts.entries[0]["audienceIds"] == [seg("Pe"), seg("Sa")], "the reference carries the ids"


@pytest.mark.parametrize(
    "segments",
    [
        None,
        {"attributes": []},
        {"attributes": [BLOCK["attributes"][1], {"key": "tier", "match": "values", "unknownId": seg("Tu"), "buckets": [{"id": seg("Pe"), "values": ["gold"]}]}]},
        {"attributes": [{**BLOCK["attributes"][1], "match": "later_match"}]},
    ],
    ids=["no block", "an empty attributes list", "a block unreadable as a whole", "a block whose every attribute is skipped"],
)
def test_a_release_that_measures_nothing_exposes_no_segments_and_no_audience_ids(segments: Any):
    plane = FakeControlPlane(SCOPE)
    slot = plane.slot(tag="support.reply", text="Reply", version_id="ver_1")
    plane.promote([slot], segments=segments)
    outcome = ReleaseResolver(release=loaded_release(plane), run_ref_key=b"\x07" * 32, agent_id=SCOPE["agentId"], target="prod", instance_id="host-1", now_ms=now_ms).resolve(slot["tag"], None, {"plan": "team"})
    assert outcome.slot is not None and outcome.slot.segments is None and outcome.slot.audience_ids is None


def test_an_agent_on_a_sealed_block_ids_ride_the_reference_and_the_window_row_and_the_heartbeat_lists_segments_and_no_tag_value():
    plane = FakeControlPlane(SCOPE)
    slot = plane.slot(tag="support.reply", text="Reply", version_id="ver_1")
    plane.promote([slot], segments=BLOCK)
    state_dir = tempfile.mkdtemp(prefix="ap-segments-")
    ap = AirPrompterAgent.start(
        organization_id=SCOPE["organizationId"], agent_id=SCOPE["agentId"], target=SCOPE["target"], api_key=plane.api_key, base_url="https://api.test",
        state_dir=state_dir, root={"pinned": public_jwk_of(plane.root_key)},
        sync={"mode": "resident", "poll_seconds": 3600, "root_url": "https://edge.test/roots/prod/root.json"},
        transport=plane.transport(), telemetry={"sink": "memory"}, tags={"plan": "enterprise", "company_size": "7"},
    )
    try:
        rendered = ap.prompt(slot["tag"]).render({})
        assert rendered.audience_ids == (seg("Pe"), seg("Sa"))
        assert ap.prompt(slot["tag"], tags={"company_size": "many"}).render({}).audience_ids == (seg("Pe"), seg("Su")), "call tags override process tags"
        facts = parse_run_ref(rendered.run_ref, run_ref_key_from(plane.api_key, SCOPE["agentId"], SCOPE["target"]))
        assert facts is not None and facts.entries[0]["audienceIds"] == [seg("Pe"), seg("Sa")]
        with ap.run(subject="ann") as run:
            run.place(slot["tag"])
            run.record_model_call(slot["tag"], model=slot["model"], latency_ms=1, usage={"input_tokens": 1, "output_tokens": 1})
        ap.spool.close_windows(ap._now_ms() + 120_000)
        rows = [row for row in ap.drain_memory_sink() if row.get("type") == "window" and row.get("tag") == slot["tag"] and row.get("count", 0) > 0]
        assert [(row["v"], row.get("audienceIds")) for row in rows] == [(5, [seg("Pe"), seg("Sa")])], "telemetry reuses audienceIds; the row stays v5"
        heartbeat = ap.heartbeat_body()
        assert "segments" in heartbeat["capabilities"]
        text = json.dumps(heartbeat)
        assert "enterprise" not in text and '"7"' not in text, "no tag value"
    finally:
        ap.stop()
        shutil.rmtree(state_dir, ignore_errors=True)


def test_a_block_this_host_cannot_read_is_served_the_readable_part_is_measured_and_segments_unreadable_is_logged_once_per_activation():
    plane = FakeControlPlane(SCOPE)
    slot = plane.slot(tag="support.reply", text="Reply", version_id="ver_1")
    # ``plan`` carries a bucket with both members, so it goes unread; ``company_size`` is still measured.
    partly = {"attributes": [BLOCK["attributes"][0], {**BLOCK["attributes"][1], "buckets": [{"id": seg("Pe"), "values": ["enterprise"], "range": {"gte": 1}}]}]}
    plane.promote([slot], segments=partly)
    events: list[dict[str, Any]] = []
    state_dir = tempfile.mkdtemp(prefix="ap-segments-")
    ap = AirPrompterAgent.start(
        organization_id=SCOPE["organizationId"], agent_id=SCOPE["agentId"], target=SCOPE["target"], api_key=plane.api_key, base_url="https://api.test",
        state_dir=state_dir, root={"pinned": public_jwk_of(plane.root_key)},
        sync={"mode": "resident", "poll_seconds": 3600, "root_url": "https://edge.test/roots/prod/root.json"},
        transport=plane.transport(), telemetry={"sink": "memory"}, tags={"plan": "enterprise", "company_size": "7"}, logger=events.append,
    )
    try:
        assert ap.prompt(slot["tag"]).render({}).audience_ids == (seg("Sa"),)
        assert ap.prompt(slot["tag"]).render({}).audience_ids == (seg("Sa"),)
        # The line says nothing but the release (the host's own fields aside): no ``unreadable`` member.
        host = {"sdk", "agentId", "target"}
        assert [{name: value for name, value in event.items() if name not in host} for event in events if event.get("event") == "segments_unreadable"] == [{"event": "segments_unreadable", "generation": plane.manifest["payload"]["generation"]}]
    finally:
        ap.stop()
        shutil.rmtree(state_dir, ignore_errors=True)


def test_the_pin_a_run_holds_carries_the_slots_segments_as_the_resolver_measured_them():
    """``ap.run``: AIR-2683 reads ``run.segment`` from the pin, so the facade's path and ``place`` both keep ``segments``."""
    plane = FakeControlPlane(SCOPE)
    slot = plane.slot(tag="support.reply", text="Reply", version_id="ver_1")
    plane.promote([slot], segments=BLOCK)
    state_dir = tempfile.mkdtemp(prefix="ap-segments-")
    ap = AirPrompterAgent.start(
        organization_id=SCOPE["organizationId"], agent_id=SCOPE["agentId"], target=SCOPE["target"], api_key=plane.api_key, base_url="https://api.test",
        state_dir=state_dir, root={"pinned": public_jwk_of(plane.root_key)},
        sync={"mode": "resident", "poll_seconds": 3600, "root_url": "https://edge.test/roots/prod/root.json"},
        transport=plane.transport(), telemetry={"sink": "memory"}, tags={"plan": "enterprise", "company_size": "7"},
    )
    expected = {"company_size": {"id": seg("Su"), "unknown": True}, "plan": {"id": seg("Pe"), "unknown": False}}
    try:
        with ap.run(subject="ann", tags={"company_size": "many"}) as run:
            ap.prompt(slot["tag"]).render({})
            via_facade = run._resolved[slot["tag"]].segments
        with ap.run(subject="ann", tags={"company_size": "many"}) as run:
            run.place(slot["tag"])
            via_place = run._resolved[slot["tag"]].segments
        assert as_json(via_facade) == expected, "the run's merged tags, read once at the first place"
        assert as_json(via_place) == expected
    finally:
        ap.stop()
        shutil.rmtree(state_dir, ignore_errors=True)


def minute_aligned_clock():
    """The agent's clock: wall time moved forward to the start of the next minute, so a test's runs land in one spool
    minute. Window rows are per minute (spool-format.md): on wall time, runs either side of a boundary split one row."""
    shift = 60_000 - (time.time() * 1000) % 60_000
    return lambda: time.time() * 1000 + shift


@pytest.mark.parametrize("label,segments,expected", [
    ("no block", None, None),
    ("a block none of which is readable", {"attributes": [BLOCK["attributes"][0], {**BLOCK["attributes"][1], "unknownId": BLOCK["attributes"][0]["unknownId"]}]}, None),
    ("a block", BLOCK, [seg("Pe"), seg("Sa")]),
])
def test_every_run_is_collected_and_segments_attach_only_when_measured(label: str, segments: Any, expected: Any):
    """With no block, or a block none of which is readable, every run's window row still goes out, with no ``audienceIds``."""
    plane = FakeControlPlane(SCOPE)
    clock = minute_aligned_clock()
    slot = plane.slot(tag="support.reply", text="Reply", version_id="ver_1")
    plane.promote([slot], **({"segments": segments} if segments is not None else {}))
    state_dir = tempfile.mkdtemp(prefix="ap-segments-")
    ap = AirPrompterAgent.start(
        organization_id=SCOPE["organizationId"], agent_id=SCOPE["agentId"], target=SCOPE["target"], api_key=plane.api_key, base_url="https://api.test",
        state_dir=state_dir, root={"pinned": public_jwk_of(plane.root_key)},
        sync={"mode": "resident", "poll_seconds": 3600, "root_url": "https://edge.test/roots/prod/root.json"},
        transport=plane.transport(), telemetry={"sink": "memory"}, tags={"plan": "enterprise", "company_size": "7"}, now=clock,
    )
    try:
        for subject in ("ann", "bob"):
            with ap.run(subject=subject) as run:
                run.place(slot["tag"])
                run.record_model_call(slot["tag"], model=slot["model"], latency_ms=1, usage={"input_tokens": 1, "output_tokens": 1})
        ap.spool.close_windows(ap._now_ms() + 120_000)
        rows = [row for row in ap.drain_memory_sink() if row.get("type") == "window" and row.get("tag") == slot["tag"] and row.get("count", 0) > 0]
        assert sum(row["count"] for row in rows) == 2, f"{label}: both runs counted"
        assert [row.get("audienceIds") for row in rows] == [expected], f"{label}: audienceIds only when measured"
    finally:
        ap.stop()
        shutil.rmtree(state_dir, ignore_errors=True)
