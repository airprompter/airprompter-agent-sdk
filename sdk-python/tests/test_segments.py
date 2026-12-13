"""Sealed segments (protocol 0.4.8, AIR-2694): parity with ``sdk-typescript/test/segments.test.ts``.

The shared vectors (``vectors/segments.json``), the digest, and a run end to end: the resolver reads the served
release's block from the same tag snapshot as the variant, the ids ride ``audienceIds`` on the reference and the window
row, and no tag value or label leaves the process.
"""

from __future__ import annotations

import json
import pathlib
import re
import shutil
import tempfile
import time
from typing import Any, Optional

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
    """``ap.run``: AIR-2683's prompt handle reads the pin, so the facade's path and ``place`` both keep ``segments``."""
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


# ----------------------------------------------------------------------------- AIR-2683: served_segments, segments, by_segment

from airprompter_agent import core  # noqa: E402
from airprompter_agent.core.protocol.segments import SEGMENT_KEY_INVALID, by_segment, segment_attribute_index, segment_key_ids  # noqa: E402
from airprompter_agent.testing import testing  # noqa: E402

V_BLOCK = VECTORS["bySegment"][0]["block"]
ENT, PRO, PLAN_UNKNOWN = "aud_PePY79gn1tb8BuqgSHUzuA", "aud_Pps6DHY_IvnUOAcvdEMQGA", "aud_Pui8f4dGH3HtRkJp4L_aJA"
SMALL, LARGE = "aud_SaZzHQZ6v7aJTMau72lDgA", "aud_ScKwx2LyMPIdsv2jDeCkEA"
RETIRED = "aud_Pxn56mXOMSGDduEImRbkBA"


#: The refusal message: the rule broken, never the caller's key text.
REFUSAL = re.compile(r"segment_key_invalid: [a-z _]+")


def refused(rule: Optional[str] = None) -> Any:
    """``pytest.raises`` for a ``segment_key_invalid`` refusal; the message is checked after the block."""
    return pytest.raises(TypeError, match=rf"^segment_key_invalid: {re.escape(rule)}$" if rule else r"^segment_key_invalid: [a-z _]+$")


def test_by_segment_vectors_every_case_through_the_key_form():
    assert len(VECTORS["bySegment"]) >= 58
    for c in VECTORS["bySegment"]:
        branches = [{"ids": segment_key_ids(branch["key"]), "value": branch["value"]} for branch in c["branches"]]
        try:
            value, reasons = by_segment(c.get("segments"), segment_attribute_index(read_segments(c.get("block"))), branches, c["default"])
        except TypeError as error:
            assert c["expected"] == {"refused": getattr(error, "code", None)}, c["name"]
            assert REFUSAL.fullmatch(str(error)), c["name"]
            continue
        assert "refused" not in c["expected"], c["name"]
        assert value == c["expected"]["value"] and type(value) is type(c["expected"]["value"]), c["name"]
        assert reasons == c["expected"].get("reasons", reasons), c["name"]


def test_the_helpers_are_internal_not_promised():
    for name in ("SEGMENT_KEY_INVALID", "SegmentIndexEntry", "by_segment", "segment_attribute_index", "segment_key_ids", "segment_key_invalid"):
        assert name not in core.__all__, name
        assert getattr(core, name) is not None, f"{name}: imported for the layers above"


def test_the_attribute_index_is_none_only_without_a_block_and_holds_only_what_is_read():
    assert segment_attribute_index(read_segments(None)) is None
    assert segment_attribute_index(read_segments({"attributes": []})) is None
    whole = segment_attribute_index(read_segments({"attributes": "plan"}))
    assert whole is not None and dict(whole) == {}, "unreadable as a whole: a block, holding no id"
    index = segment_attribute_index(read_segments(V_BLOCK))
    assert index is not None and index[ENT] == ("plan", False) and index[PLAN_UNKNOWN] == ("plan", True) and index[LARGE] == ("company_size", False)
    assert index[ENT].key == "plan" and index[PLAN_UNKNOWN].unknown, "Unknown marked, so by_segment can set it aside"
    with pytest.raises(TypeError):
        index[ENT] = ("x", False)  # type: ignore[index]


class Fixture:
    def __init__(self) -> None:
        self.plane = FakeControlPlane(SCOPE)
        self.dirs: list[str] = []
        self.agents: list[AirPrompterAgent] = []
        self.events: list[dict[str, Any]] = []

    def start(self, **extra: Any) -> AirPrompterAgent:
        state_dir = tempfile.mkdtemp(prefix="ap-segments-")
        self.dirs.append(state_dir)
        agent = AirPrompterAgent.start(
            organization_id=SCOPE["organizationId"], agent_id=SCOPE["agentId"], target=SCOPE["target"], api_key=self.plane.api_key, base_url="https://api.test",
            state_dir=state_dir, root={"pinned": public_jwk_of(self.plane.root_key)},
            sync={"mode": "resident", "poll_seconds": 3600, "root_url": "https://edge.test/roots/prod/root.json"},
            transport=self.plane.transport(), telemetry={"sink": "memory"}, logger=self.events.append, **extra,
        )
        self.agents.append(agent)
        return agent

    def promote(self, *, segments: Any = V_BLOCK, variant: bool = True, rules: Optional[list[dict[str, Any]]] = None) -> None:
        """``support.reply`` ver_1, and with ``variant`` the Enterprise segment's rule serving ver_7 (``rules``: these
        instead, each ``{variantId, segments, when}``). Beside a block every rule names its combination in ``segments``;
        without one, no rule does."""
        base = self.plane.slot(tag="support.reply", text="Reply {{tone}}.", version_id="ver_1", variables=[{"name": "tone", "required": True, "trust": "operator"}])
        enterprise = self.plane.slot(tag="support.reply", text="Reply to the enterprise account {{tone}}.", version_id="ver_7", variables=[{"name": "tone", "required": True, "trust": "operator"}])
        written = rules if rules is not None else [{"variantId": "enterprise", "segments": [ENT], "when": {"key": "plan", "in": ["enterprise"]}}]
        variants = [{**rule, "pin": enterprise} if segments is not None else {**{k: v for k, v in rule.items() if k != "segments"}, "pin": enterprise} for rule in written]
        slot = {**base, "variants": variants} if variant else base
        self.plane.promote([slot], required_capabilities=(["segment_rules", "variant_rules"] if segments is not None else ["variant_rules"]) if variant else None, segments=segments)

    def ignored(self) -> list[dict[str, Any]]:
        host = {"sdk", "agentId", "target"}
        return [{name: value for name, value in event.items() if name not in host} for event in self.events if event.get("event") == "by_segment_ignored"]


@pytest.fixture
def fx():
    fixture = Fixture()
    yield fixture
    for agent in fixture.agents:
        try:
            agent.stop()
        except Exception:  # noqa: BLE001 — a test that stopped it already
            pass
    for path in fixture.dirs:
        shutil.rmtree(path, ignore_errors=True)


def test_the_prompt_handle_names_its_served_segments_and_segments_and_picks_a_value(fx):
    fx.promote()
    ap = fx.start()
    handle = ap.prompt("support.reply", tags={"plan": "enterprise", "company_size": "5000"})
    assert handle.served_segments == (ENT,), "the served rule's combination"
    assert handle.segments == tuple(sorted([ENT, LARGE]))
    assert handle.by_segment({ENT: "formal", PRO: "casual"}, default="kind") == "formal"
    assert handle.by_segment({f"{LARGE}&{ENT}": "large", f"{PRO}&{LARGE}": "mid"}, default="small") == "large", "AND, ids in any order"
    assert handle.by_segment({f"{PRO}&{LARGE}": "mid"}, default="small") == "small", "a partial match is no match"
    assert handle.by_segment({ENT: None}, default="kind") is None, "a value is returned as given"
    assert handle.by_segment({ENT: 0}, default="kind") == 0 and handle.by_segment({ENT: False}, default="kind") is False
    assert handle.by_segment({}, default="kind") == "kind", "no branches: the default"
    for bad, rule in (
        ({"Enterprise": "x"}, "a part is not a canonical aud_ id"),
        ({f"{ENT}&": "x"}, "a part is not a canonical aud_ id"),
        ({f"{ENT}&{ENT}": "x"}, "a branch names an id twice"),
        ({ENT: "x", f"{PRO}&{LARGE}": "y"}, "branches name different numbers of ids"),
        ({f"{ENT}&{LARGE}": "x", f"{LARGE}&{ENT}": "y"}, "two branches name the same ids"),
        ({"": "x"}, "a part is not a canonical aud_ id"),
        ({7: "x"}, "a key is not a string"),
    ):
        with refused(rule) as raised:
            handle.by_segment(bad, default="kind")  # type: ignore[arg-type]
        assert raised.value.code == SEGMENT_KEY_INVALID  # type: ignore[attr-defined]
        assert not any(isinstance(key, str) and key and key in str(raised.value) for key in bad), "the message never echoes a key"
    for not_a_mapping in ([(ENT, "x")], {ENT}, "x", None):
        with refused("values are not a mapping"):
            handle.by_segment(not_a_mapping, default="kind")  # type: ignore[arg-type]
    with pytest.raises(TypeError):
        handle.by_segment({ENT: "formal"})  # type: ignore[call-arg] — the default is required
    # A value outside the prompt: the model the call site sends the rendered text to.
    assert handle.by_segment({ENT: "large-model", PRO: "medium-model"}, default="small-model") == "large-model"
    rendered = handle.render(tone="formally")
    assert rendered.text == "Reply to the enterprise account formally."
    assert not hasattr(rendered, "served_segments") and not hasattr(rendered, "segments"), "the handle's alone"
    assert fx.ignored() == []


def test_the_slot_s_own_pin_has_no_served_segments_and_a_key_naming_unknown_never_matches(fx):
    fx.promote()
    ap = fx.start()
    generation = fx.plane.manifest["payload"]["generation"]
    handle = ap.prompt("support.reply", tags={"plan": "free"})
    assert (handle.served_segments, handle.segments) == ((), tuple(sorted([PLAN_UNKNOWN, "aud_Sue9W1nDllq1e9PLvbCWNA"])))
    assert handle.by_segment({ENT: "formal", PLAN_UNKNOWN: "plain"}, default="kind") == "kind", "Unknown always falls to the default"
    assert fx.ignored() == [{"event": "by_segment_ignored", "tag": "support.reply", "generation": generation, "keys": sorted([ENT, PLAN_UNKNOWN]), "reasons": ["unknown_segment"]}]


def test_what_the_deploy_sets_aside_never_raises_and_is_logged_once_per_generation_tag_and_keys(fx):
    fx.promote()
    ap = fx.start()
    generation = fx.plane.manifest["payload"]["generation"]
    handle = ap.prompt("support.reply", tags={"plan": "enterprise", "company_size": "5000"})
    assert handle.by_segment({RETIRED: "old", ENT: "formal"}, default="kind") == "formal", "the rest still answer"
    assert handle.by_segment({ENT: "formal", RETIRED: "other value"}, default="kind") == "formal"
    assert handle.by_segment({f"{ENT}&{PRO}": "x", f"{LARGE}&{SMALL}": "y"}, default="kind") == "kind"
    assert handle.by_segment({ENT: "x", LARGE: "y"}, default="kind") == "kind", "different attribute sets: all set aside"
    assert fx.ignored() == [
        {"event": "by_segment_ignored", "tag": "support.reply", "generation": generation, "keys": sorted([ENT, RETIRED]), "reasons": ["id_not_in_block"]},
        {"event": "by_segment_ignored", "tag": "support.reply", "generation": generation, "keys": sorted([f"{ENT}&{PRO}", f"{SMALL}&{LARGE}" if SMALL < LARGE else f"{LARGE}&{SMALL}"]), "reasons": ["attribute_repeated"]},
        {"event": "by_segment_ignored", "tag": "support.reply", "generation": generation, "keys": sorted([ENT, LARGE]), "reasons": ["attribute_sets_differ"]},
    ], "once per (generation, tag, keys), whatever the values; ids only"
    assert "other value" not in json.dumps(fx.events) and "enterprise" not in json.dumps(fx.ignored())


def test_no_block_gives_the_default_and_logs_nothing_and_a_rule_without_segments_reports_none(fx):
    fx.promote(segments=None)
    ap = fx.start()
    handle = ap.prompt("support.reply", tags={"plan": "enterprise"})
    assert handle.render(tone="x").text == "Reply to the enterprise account x.", "the rule serves by its when"
    assert (handle.served_segments, handle.segments) == ((), ()), "a rule of 0.4.4, written as a condition: no served segments"
    assert handle.by_segment({ENT: "formal", RETIRED: "old"}, default="kind") == "kind"
    assert fx.ignored() == []
    with refused("a part is not a canonical aud_ id"):
        handle.by_segment({"plan:enterprise": "x"}, default="kind")


def test_a_block_unreadable_as_a_whole_holds_no_id_so_every_branch_is_set_aside(fx):
    fx.promote(segments={"attributes": "plan"})
    ap = fx.start()
    handle = ap.prompt("support.reply", tags={"plan": "enterprise"})
    assert (handle.served_segments, handle.segments) == ((ENT,), ()), "served by its when; the reader never checks the ids"
    assert handle.by_segment({ENT: "formal"}, default="kind") == "kind"
    assert [event["reasons"] for event in fx.ignored()] == [["id_not_in_block"]]


def test_inside_a_run_they_read_the_run_s_pin_and_a_later_release_never_moves_it(fx):
    fx.promote()
    ap = fx.start()
    generation = fx.plane.manifest["payload"]["generation"]
    with ap.run(subject="ann", tags={"plan": "enterprise", "company_size": "5000"}) as run:
        first = ap.prompt("support.reply")
        assert (first.served_segments, first.segments) == ((ENT,), tuple(sorted([ENT, LARGE])))
        later = ap.prompt("support.reply", tags={"plan": "pro"})
        assert (later.served_segments, later.segments) == ((ENT,), tuple(sorted([ENT, LARGE]))), "placed once: never measured again"
        assert run._resolved["support.reply"]._generation == generation
        # A release that drops the company-size attribute: the placed pin keeps its own block's index and generation.
        fx.promote(segments={"attributes": [V_BLOCK["attributes"][1]]})
        ap.sync_now()
        assert later.by_segment({ENT: "formal", PRO: "casual"}, default="kind") == "formal"
        assert later.by_segment({LARGE: "big"}, default="kind") == "big", "the pin's block still holds company size"
        assert later.render(tone="formally").text == "Reply to the enterprise account formally."
    fresh = ap.prompt("support.reply", tags={"plan": "enterprise", "company_size": "5000"})
    assert (fresh.served_segments, fresh.segments) == ((ENT,), (ENT,)), "the block no longer measures company size"
    assert fresh.by_segment({LARGE: "big", SMALL: "small"}, default="kind") == "kind"
    assert fx.ignored() == [{"event": "by_segment_ignored", "tag": "support.reply", "generation": generation + 1, "keys": sorted([LARGE, SMALL]), "reasons": ["id_not_in_block"]}]


def test_a_forced_run_is_in_no_segment(fx):
    """Forced to the Enterprise segment's own version: served by no rule and measured in no segment, so no served
    segments, no segments, and ``by_segment`` answers the default."""
    fx.promote()
    ap = fx.start()

    def read():
        handle = ap.prompt("support.reply", tags={"plan": "enterprise"})
        return handle.render(tone="x").text, handle.served_segments, handle.segments, handle.by_segment({ENT: "formal"}, default="kind")

    assert testing(ap).run({"support.reply": "ver_7"}, read) == ("Reply to the enterprise account x.", (), (), "kind")
    assert testing(ap).run({"support.reply": "ver_1"}, read)[1:] == ((), (), "kind")
    assert fx.ignored() == []


def test_a_disabled_slot_raises_from_served_segments_segments_and_by_segment_as_render_does(fx):
    """Parity with the TypeScript test "throws from the getters as variables() does"."""
    fx.promote()
    ap = fx.start()
    fx.plane.promote([fx.plane.slot(tag="support.reply", text="x", version_id="ver_1", variables=[])], directives=[{"kind": "disable", "scope": "slot", "tag": "support.reply", "issuedAt": iso_ms(now_ms())}])
    ap.sync_now()
    handle = ap.prompt("support.reply", tags={"plan": "enterprise"})
    with pytest.raises(Exception) as rendered:
        handle.render()
    assert type(rendered.value).__name__ == "RenderRefusedError" and "(disabled)" in str(rendered.value)
    for read in (lambda: handle.served_segments, lambda: handle.segments, lambda: handle.by_segment({ENT: "x"}, default="y")):
        with pytest.raises(type(rendered.value)) as raised:
            read()
        assert str(raised.value) == str(rendered.value)


def test_a_key_the_code_shows_wrong_raises_before_the_slot_is_placed(fx):
    fx.promote()
    ap = fx.start()
    with ap.run(subject="ann", tags={"plan": "enterprise"}) as run:
        with refused("a part is not a canonical aud_ id"):
            ap.prompt("support.reply").by_segment({"enterprise": "x"}, default="kind")
        assert "support.reply" not in run._resolved


def test_the_ignored_lines_are_remembered_in_a_once_log_that_forgets_past_its_cap(fx):
    fx.promote()
    ap = fx.start()
    generation = fx.plane.manifest["payload"]["generation"]
    handle = ap.prompt("support.reply", tags={"plan": "enterprise"})
    handle.by_segment({RETIRED: "old"}, default="kind")
    handle.by_segment({RETIRED: "old"}, default="kind")
    assert len(fx.ignored()) == 1, "once per distinct line"
    assert ap._by_segment_logged.first((generation, "support.reply", (RETIRED,))) is False, "keyed (generation, tag, keys)"
    for n in range(1024):
        ap._by_segment_logged.first((0, "x", (str(n),)))
    handle.by_segment({RETIRED: "old"}, default="kind")
    assert len(fx.ignored()) == 2, "the cap cleared the memory: said again"


SMALL_ENTERPRISE = {"variantId": "small-enterprise", "segments": [ENT, SMALL], "when": {"all": [{"key": "plan", "in": ["enterprise"]}, {"key": "company_size", "range": {"gte": 1, "lt": 11}}]}}


def test_a_two_segment_rule_s_served_segments_through_the_facade_and_place_and_a_tuple_copy(fx):
    fx.promote(rules=[SMALL_ENTERPRISE])
    ap = fx.start()
    tags = {"plan": "enterprise", "company_size": "7"}
    with ap.run(subject="ann", tags=tags) as run:
        run.place("support.reply")
        via_place = (run._resolved["support.reply"].served_segments, ap.prompt("support.reply").served_segments)
    with ap.run(subject="ann", tags=tags) as run:
        handle = ap.prompt("support.reply")
        via_facade = (handle.served_segments, run._resolved["support.reply"].served_segments)
    assert via_place == via_facade == ((ENT, SMALL), (ENT, SMALL))
    assert isinstance(handle.served_segments, tuple), "a caller cannot change the pin"
    unknown_size = ap.prompt("support.reply", tags={"plan": "enterprise"})
    assert unknown_size.served_segments == () and unknown_size.render(tone="x").text == "Reply x.", "Unknown in one attribute: the slot's own pin"


def test_overlapping_rules_serve_the_slot_s_own_pin_with_no_served_segments(fx):
    fx.promote(rules=[{"variantId": "enterprise", "segments": [ENT], "when": {"key": "plan", "in": ["enterprise"]}}, SMALL_ENTERPRISE])
    ap = fx.start()
    handle = ap.prompt("support.reply", tags={"plan": "enterprise", "company_size": "7"})
    assert handle.served_segments == ()
    assert handle.render(tone="x").text == "Reply x."
