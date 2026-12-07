"""Signed per-slot variant rules (protocol 4.4.0, AIR-2223): parity with ``sdk-typescript/test/variants.test.ts``.

The shared vectors through ``resolve_variant``, the digest, the manifest checks, and the runtime end to end over the
fake control plane: a variant's payload is fetched and served through the real store, a run reads its tags once per
slot and keeps the variant, late tags reach a later slot only, and process tags < ``RunInput.tags`` < ``set_tags``.
"""

from __future__ import annotations

import json
import pathlib
import shutil
import tempfile
import threading
from typing import Any, Optional

import pytest

from airprompter_agent.agent import AirPrompterAgent, RenderRefusedError
from airprompter_agent.core._util import OnceLog
from airprompter_agent.core.protocol.assignment import resolve_variant, servable_pins
from airprompter_agent.core.protocol.trust import optional_payloads, public_jwk_of, referenced_payloads, release_digest, verify_manifest
from airprompter_agent.runtime.run import Approved, Passthrough
from airprompter_agent.sync.sync.loop import required_models_missing

from .control_plane import FakeControlPlane

PROTOCOL = pathlib.Path(__file__).resolve().parents[2] / "protocol"
SCOPE = {"organizationId": "org_1", "agentId": "agt_variants", "target": "prod"}
TAG = "support.reply"
OTHER = "support.classify"
CAPS = ["segment_rules", "variant_rules"]


class Fixture:
    def __init__(self) -> None:
        self.plane = FakeControlPlane(SCOPE)
        self.dirs: list[str] = []
        self.agents: list[AirPrompterAgent] = []

    def start(self, **extra: Any) -> AirPrompterAgent:
        state_dir = tempfile.mkdtemp(prefix="ap-variants-")
        self.dirs.append(state_dir)
        agent = AirPrompterAgent.start(
            organization_id="org_1", agent_id=SCOPE["agentId"], target=SCOPE["target"], api_key=self.plane.api_key, base_url="https://api.test",
            state_dir=state_dir, root={"pinned": public_jwk_of(self.plane.root_key)},
            sync={"mode": "resident", "poll_seconds": 3600, "root_url": "https://edge.test/roots/prod/root.json"},
            transport=self.plane.transport(), telemetry={"sink": "memory"}, **extra,
        )
        self.agents.append(agent)
        return agent

    def slot_of(self, tag: str, text: str, version_id: str, **extra: Any) -> dict[str, Any]:
        return {**self.plane.slot(tag=tag, text=text, version_id=version_id), **extra}


def rule(variant_id: str, when: dict, pin: dict) -> dict[str, Any]:
    return {"variantId": variant_id, "when": when, "pin": pin}


def text_of(placed: Any) -> Optional[str]:
    return placed.instructions if isinstance(placed, Approved) else None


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


def test_variants_json_every_case_through_resolve_variant():
    cases = json.loads((PROTOCOL / "vectors" / "variants.json").read_text(encoding="utf-8"))["cases"]
    assert len(cases) >= 30
    for case in cases:
        chosen = resolve_variant(case["slot"], case["tags"], case.get("capabilities") or [])
        got = {"variantId": chosen.variant_id, "versionId": chosen.pin.get("versionId"), "segments": list(chosen.served_segments) if chosen.served_segments is not None else None, "overlap": chosen.overlap}
        assert got == case["expect"], case["name"]


def test_the_served_segments_are_a_tuple_copy_of_the_rules():
    segments = ["aud_Pe" + "0" * 20, "aud_Sa" + "0" * 20]
    pin = {"tag": TAG, "kind": "prompt", "versionId": "ver_7"}
    chosen = resolve_variant({"tag": TAG, "kind": "prompt", "versionId": "ver_1", "variants": [{"variantId": "ent-small", "segments": segments, "when": {"key": "plan", "is": "enterprise"}, "pin": pin}]}, {"plan": "enterprise"})
    assert chosen.served_segments == tuple(segments), "an immutable copy: a reader of the run cannot change the release"


def test_once_log_says_a_key_once_and_forgets_at_the_cap():
    once = OnceLog(2)
    assert [once.first((42, TAG)), once.first((42, TAG)), once.first((43, TAG)), once.first((42, TAG))] == [True, False, True, False]
    assert once.first((44, TAG)) is True, "a third key at the cap clears the memory"
    assert once.first((42, TAG)) is True, "so an earlier key is said again"
    # Runs on several threads share one: exactly one of them is first.
    shared, firsts = OnceLog(), []
    threads = [threading.Thread(target=lambda: firsts.append(shared.first((1, TAG)))) for _ in range(16)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert sorted(firsts) == [False] * 15 + [True]


def test_the_digest_variants_enter_only_when_present_as_carried_and_a_rules_segments_only_when_present(fx):
    base = fx.slot_of(TAG, "Reply", "ver_1")
    rules = [rule("enterprise", {"key": "plan", "is": "enterprise"}, fx.slot_of(TAG, "Reply for enterprise", "ver_7")), rule("young", {"key": "age_band", "range": {"gte": 18, "lt": 25}}, fx.slot_of(TAG, "Reply for the young", "ver_9"))]
    assert release_digest([{**base, "variants": rules}]) != release_digest([base])
    assert release_digest([{**base, "variants": rules}]) != release_digest([{**base, "variants": list(reversed(rules))}]), "the rules as carried: order means nothing, but a writer keeps one"
    named = [{**entry, "segments": ["aud_" + str(i).ljust(22, "0")]} for i, entry in enumerate(rules)]
    assert release_digest([{**base, "variants": named}]) != release_digest([{**base, "variants": rules}]), "a rule's segments are in the digest"
    digests = json.loads((PROTOCOL / "vectors" / "manifest-verify.json").read_text(encoding="utf-8"))["digests"]
    with_variants = [case for case in digests if any("variants" in slot for slot in case["slots"])]
    assert len(with_variants) >= 2
    assert any("segments" in entry for case in with_variants for slot in case["slots"] for entry in slot.get("variants", [])), "a digest case with segment rules"
    for case in with_variants:
        assert release_digest(case["slots"], case.get("segments")) == case["releaseDigest"], case["name"]


def test_the_manifest_checks_malformed_rules_refuse_and_an_unreadable_when_does_not(fx):
    base = fx.slot_of(TAG, "Reply", "ver_1")
    v7 = fx.slot_of(TAG, "Reply for enterprise", "ver_7")
    when = {"key": "plan", "is": "enterprise"}

    def reason(slot: dict, **extra: Any) -> str:
        manifest = fx.plane.promote([slot], **{"required_capabilities": CAPS, **extra})
        verdict = verify_manifest(manifest=manifest, root=fx.plane.root, now="2026-09-12T12:00:00Z", scope=SCOPE, stored_generation=0, payloads=None)
        return "ok" if verdict.ok else str(verdict.reason)

    assert reason({**base, "variants": [rule("enterprise", when, v7)]}) == "ok"
    assert reason({**base, "variants": [rule("later", {"key": "plan", "later": "x"}, v7)]}) == "ok", "a when this reader cannot read is not malformed"
    assert reason({**base, "variants": [rule("default", when, v7)]}) == "protocol_unsupported", "default is reserved"
    assert reason({**base, "variants": [rule("Upper", when, v7)]}) == "protocol_unsupported", "the id grammar"
    assert reason({**base, "variants": [rule("a", when, v7), rule("a", when, v7)]}) == "protocol_unsupported", "ids are unique"
    assert reason({**base, "variants": [rule("a", when, {**v7, "tag": OTHER})]}) == "protocol_unsupported", "the pin is the slot's tag"
    assert reason({**base, "variants": [rule("a", when, {**v7, "kind": "workflow"})]}) == "protocol_unsupported", "the pin is the slot's kind"
    assert reason({**base, "variants": [rule("a", when, {**v7, "variants": [rule("b", when, v7)]})]}) == "protocol_unsupported", "no nesting"
    assert reason({**base, "variants": []}) == "protocol_unsupported", "one rule at least"
    assert reason({**base, "variants": [rule(f"r{i}", when, v7) for i in range(17)]}) == "protocol_unsupported", "sixteen at most"
    assert reason({**base, "variants": [{**rule("a", when, v7), "weight": 1}]}) == "protocol_unsupported", "a rule has its listed members only"
    # 4.8.0: a rule's ``segments`` is checked for shape (1–8 sorted unique aud_ ids), never against the block.
    ent, eu = "aud_Pe" + "0" * 20, "aud_Re" + "0" * 20
    assert reason({**base, "variants": [{**rule("a", when, v7), "segments": [ent, eu]}]}) == "ok", "segments: sorted aud_ ids"
    assert reason({**base, "variants": [{**rule("a", when, v7), "segments": [ent]}]}) == "ok", "segments not in any block load: the writer keeps that"
    assert reason({**base, "variants": [{**rule("a", when, v7), "segments": [ent]}]}, required_capabilities=["variant_rules"]) == "protocol_unsupported", "segments without segment_rules"
    assert reason({**base, "variants": [rule("a", when, v7)]}, segments={"attributes": [{"key": "plan", "match": "values", "unknownId": "aud_Pu" + "0" * 20, "buckets": [{"id": ent, "values": ["enterprise"]}]}]}) == "ok", "a rule without segments beside a block: a reader does not check it"
    for segments, why in [([], "at least one"), ([eu, ent], "sorted"), ([ent, ent], "unique"), (["plan:enterprise"], "aud_ ids"), (None, "a list"), (["aud_" + str(i).ljust(22, "0") for i in range(9)], "eight at most")]:
        assert reason({**base, "variants": [{**rule("a", when, v7), "segments": segments}]}) == "protocol_unsupported", f"segments: {why}"
    experiment = {"experimentId": "exp_1", "tag": TAG, "salt": "AAECAwQFBgcICQoLDA0ODw", "subjectKey": "request", "arms": [{"arm": "control", "weightBps": 5000, "releaseDigest": release_digest([base]), "overrides": []}, {"arm": "candidate", "weightBps": 5000, "releaseDigest": release_digest([v7]), "overrides": [{**v7, "variants": [rule("a", when, v7)]}]}]}
    assert reason(base, experiments=[experiment]) == "protocol_unsupported", "never on an arm override"


def test_every_walker_visits_variant_pins(fx):
    base = fx.slot_of(TAG, "Reply", "ver_1")
    v7 = fx.slot_of(TAG, "Reply for enterprise", "ver_7", model="gpt-5", modelRequired=True)
    future = fx.slot_of(TAG, "Reply from the future", "ver_8", requires=["later_slots"])
    payload = fx.plane.promote([{**base, "variants": [rule("enterprise", {"key": "plan", "is": "enterprise"}, v7), rule("future", {"key": "plan", "is": "later"}, future)]}], required_capabilities=CAPS)["payload"]
    assert sorted(referenced_payloads(payload)) == sorted([base["contentHash"], v7["contentHash"]]), "a servable variant pin is referenced; one whose requires is unmet is not"
    assert optional_payloads(payload) == {future["contentHash"]}, "a variant pin with requires is a position"
    assert required_models_missing(payload, ["claude-sonnet-5"]) == ["gpt-5"]
    assert [f"{pin['versionId']}@{arm}" for pin, arm in servable_pins(payload)] == ["ver_1@none", "ver_7@none"]


def test_a_release_with_one_variant_is_pulled_through_the_store_and_the_variants_text_is_served(fx):
    base = fx.slot_of(TAG, "Reply politely.", "ver_1")
    v7 = fx.slot_of(TAG, "Reply as an enterprise account manager.", "ver_7")
    fx.plane.promote([{**base, "variants": [rule("enterprise", {"key": "plan", "in": ["enterprise", "business"]}, v7)]}], required_capabilities=CAPS)
    ap = fx.start()
    hex_digest = v7["contentHash"][len("sha256:"):]
    assert any(hex_digest in url for url in fx.plane.requests), "the variant's payload was fetched"
    assert ap.prompt(TAG, tags={"plan": "business"}).render({}).text == "Reply as an enterprise account manager."
    assert ap.prompt(TAG, tags={"plan": "free"}).render({}).text == "Reply politely."
    assert ap.prompt(TAG).render({}).text == "Reply politely.", "no tags: the slot's own pin"
    rendered = ap.prompt(TAG, tags={"plan": "enterprise"}).render({})
    assert (rendered.version_id, rendered.arm) == ("ver_7", "none")


def test_a_run_with_matching_run_input_tags_gets_the_variant_on_every_place(fx):
    base = fx.slot_of(TAG, "Reply politely.", "ver_1")
    v7 = fx.slot_of(TAG, "Reply as an enterprise account manager.", "ver_7")
    fx.plane.promote([{**base, "variants": [rule("enterprise", {"key": "plan", "is": "enterprise"}, v7)]}], required_capabilities=CAPS)
    ap = fx.start()
    with ap.run(subject="ann", tags={"plan": "enterprise"}) as run:
        assert text_of(run.place(TAG)) == "Reply as an enterprise account manager."
        run.set_tags({"plan": "free"})
        assert text_of(run.place(TAG)) == "Reply as an enterprise account manager.", "pinned for the run"
        assert ap.prompt(TAG).render({}).text == "Reply as an enterprise account manager.", "the direct path inside the run serves the run's pin"
    with ap.run(subject="ann", tags={"plan": "free"}) as run:
        assert text_of(run.place(TAG)) == "Reply politely.", "the next run reads its own tags"


def test_set_tags_before_a_second_slots_first_place_picks_its_variant_and_the_first_slot_does_not_move(fx):
    classify = fx.slot_of(OTHER, "Classify.", "ver_c1")
    classify_billing = fx.slot_of(OTHER, "Classify billing.", "ver_c2")
    reply = fx.slot_of(TAG, "Reply politely.", "ver_1")
    reply_billing = fx.slot_of(TAG, "Reply about the invoice.", "ver_7")
    billing = {"key": "intent", "is": "billing"}
    fx.plane.promote([{**classify, "variants": [rule("billing", billing, classify_billing)]}, {**reply, "variants": [rule("billing", billing, reply_billing)]}], required_capabilities=CAPS)
    ap = fx.start()
    with ap.run(subject="ann") as run:
        assert text_of(run.place(OTHER)) == "Classify.", "no intent yet"
        run.set_tags({"intent": "billing"})
        assert text_of(run.place(TAG)) == "Reply about the invoice.", "the late tag reaches the later slot's rule"
        assert text_of(run.place(OTHER)) == "Classify.", "the first slot's pin does not move"


def test_process_tags_then_run_input_tags_then_set_tags_the_later_wins(fx):
    base = fx.slot_of(TAG, "Base.", "ver_1")

    def plan(value: str) -> dict:
        return {"all": [{"key": "plan", "is": value}, {"key": "region", "is": "eu-west-1"}]}

    rules = [rule("enterprise", plan("enterprise"), fx.slot_of(TAG, "Enterprise.", "ver_4")), rule("business", plan("business"), fx.slot_of(TAG, "Business.", "ver_3")), rule("free", plan("free"), fx.slot_of(TAG, "Free.", "ver_2"))]
    fx.plane.promote([{**base, "variants": rules}], required_capabilities=CAPS)
    ap = fx.start(tags={"plan": "free", "region": "eu-west-1"})
    with ap.run() as run:
        assert text_of(run.place(TAG)) == "Free.", "process tags alone"
    with ap.run(tags={"plan": "business"}) as run:
        assert text_of(run.place(TAG)) == "Business.", "RunInput.tags over process tags; the process region still applies"
    with ap.run(tags={"plan": "business"}) as run:
        run.set_tags({"plan": "enterprise"})
        assert text_of(run.place(TAG)) == "Enterprise.", "set_tags over RunInput.tags"


def test_a_chosen_variant_takes_no_experiment_arm_and_with_no_match_the_experiment_applies(fx):
    base = fx.slot_of(TAG, "Control.", "ver_1")
    candidate = fx.slot_of(TAG, "Candidate.", "ver_2")
    slot = {**base, "variants": [rule("enterprise", {"key": "plan", "is": "enterprise"}, fx.slot_of(TAG, "Enterprise.", "ver_7"))]}
    experiment = {"experimentId": "exp_1", "tag": TAG, "salt": "AAECAwQFBgcICQoLDA0ODw", "subjectKey": "request", "arms": [{"arm": "control", "weightBps": 0, "releaseDigest": release_digest([slot]), "overrides": []}, {"arm": "candidate", "weightBps": 10_000, "releaseDigest": release_digest([candidate]), "overrides": [candidate]}]}
    fx.plane.promote([slot], required_capabilities=CAPS, experiments=[experiment])
    ap = fx.start()
    matched = ap.prompt(TAG, tags={"plan": "enterprise"}).render({})
    assert (matched.text, matched.arm) == ("Enterprise.", "none")
    unmatched = ap.prompt(TAG, tags={"plan": "free"}).render({})
    assert (unmatched.text, unmatched.arm) == ("Candidate.", "candidate")


def test_a_variant_pins_own_output_checks_run_on_its_output(fx):
    base = fx.slot_of(TAG, "Answer briefly.", "ver_1", outputChecks=[{"kind": "length", "name": "short", "maxTokens": 1}])
    v7 = fx.slot_of(TAG, "Answer at length.", "ver_7", outputChecks=[{"kind": "length", "name": "long", "minTokens": 1}])
    fx.plane.promote([{**base, "variants": [rule("enterprise", {"key": "plan", "is": "enterprise"}, v7)]}], required_capabilities=CAPS)
    ap = fx.start()
    rendered = ap.prompt(TAG, tags={"plan": "enterprise"}).render({})
    outcome = ap.checks(rendered, "A long and thorough answer.", output_tokens=6, record=False)
    assert [result["name"] for result in outcome["results"]] == ["long"]


def test_checks_follow_the_variant_chosen_not_its_version(fx):
    base = fx.slot_of(TAG, "Answer.", "ver_1", outputChecks=[{"kind": "length", "name": "short", "maxTokens": 1}])
    same_version = {**base, "model": "gpt-5", "outputChecks": [{"kind": "length", "name": "long", "minTokens": 1}]}
    same_version_too = {**base, "model": "gpt-5-mini", "outputChecks": [{"kind": "length", "name": "longer", "minTokens": 2}]}
    fx.plane.promote([{**base, "variants": [rule("first", {"key": "plan", "is": "pro"}, same_version), rule("second", {"key": "plan", "is": "enterprise"}, same_version_too)]}], required_capabilities=CAPS)
    ap = fx.start()

    def names(rendered: Any) -> list[str]:
        return [result["name"] for result in ap.checks(rendered, "A long answer.", output_tokens=3, record=False)["results"]]

    second = ap.prompt(TAG, tags={"plan": "enterprise"}).render({})
    assert (second.version_id, second.model, second.variant_id) == ("ver_1", "gpt-5-mini", "second")
    assert names(second) == ["longer"], "two variants sharing a version: the one served"
    assert names(ap.prompt(TAG, tags={"plan": "pro"}).render({})) == ["long"]
    assert names(ap.prompt(TAG, tags={"plan": "free"}).render({})) == ["short"], "no variant: the slot's own"
    with ap.run(subject="ann", tags={"plan": "enterprise"}) as run:
        run.place(TAG)
        run.record_model_call(TAG, model="gpt-5-mini", latency_ms=1, usage={"input_tokens": 1, "output_tokens": 3}, output_text="A long answer.")
    ap.spool.close_windows(ap._now_ms() + 120_000)
    rows = [row for row in ap.drain_memory_sink() if row.get("tag") == TAG and row.get("count", 0) > 0]
    assert [row.get("checks") for row in rows] == [{"passed": 1, "failed": 0}], "the run's row counts the variant's one check"


def test_a_run_served_by_a_variant_is_out_of_the_experiment_and_its_freeze(fx):
    base = fx.slot_of(TAG, "Control.", "ver_1")
    candidate = fx.slot_of(TAG, "Candidate.", "ver_2")
    slot = {**base, "variants": [rule("enterprise", {"key": "plan", "is": "enterprise"}, fx.slot_of(TAG, "Enterprise.", "ver_7"))]}
    experiment = {"experimentId": "exp_1", "tag": TAG, "salt": "AAECAwQFBgcICQoLDA0ODw", "subjectKey": "request", "arms": [{"arm": "control", "weightBps": 5000, "releaseDigest": release_digest([slot]), "overrides": []}, {"arm": "candidate", "weightBps": 5000, "releaseDigest": release_digest([candidate]), "overrides": [candidate]}]}
    freeze = [{"kind": "disable", "scope": "arm", "arm": arm, "experimentId": "exp_1", "issuedAt": "2026-09-12T10:00:00Z"} for arm in ("control", "candidate")]
    fx.plane.promote([slot], required_capabilities=CAPS, experiments=[experiment], directives=freeze)
    ap = fx.start()
    assert ap.prompt(TAG, tags={"plan": "enterprise"}).render({}).text == "Enterprise.", "the variant serves through the freeze"
    with pytest.raises(RenderRefusedError):
        ap.prompt(TAG, tags={"plan": "free"}).render({})
    with ap.run(tags={"plan": "enterprise"}) as run:
        assert text_of(run.place(TAG)) == "Enterprise."
    with ap.run(tags={"plan": "free"}) as run:
        assert isinstance(run.place(TAG), Passthrough)


def test_the_variables_report_merges_a_slots_and_its_variants_needs(fx):
    base = fx.slot_of(TAG, "Hello {{name}}", "ver_1", variables=[{"name": "name", "required": True, "trust": "operator"}])
    v7 = fx.slot_of(TAG, "Hello {{name}} at {{company}}", "ver_7", variables=[{"name": "company", "required": True, "trust": "operator"}, {"name": "name", "required": True, "trust": "operator"}])
    fx.plane.promote([{**base, "variants": [rule("enterprise", {"key": "plan", "is": "enterprise"}, v7)]}], required_capabilities=CAPS)
    ap = fx.start()
    assert ap.status().variables["unsourced"] == [{"tag": TAG, "arm": "none", "names": ["name", "company"]}], "the slot's own first, then what a variant adds"


def test_a_re_place_after_a_disabled_arm_reads_the_first_place_tags(fx):
    base = fx.slot_of(TAG, "Control.", "ver_1")
    candidate = fx.slot_of(TAG, "Candidate.", "ver_2")
    audience = {"audienceId": "aud_AAAAAAAAAAAAAAAAAAAAAA", "selector": {"mode": "when", "when": {"key": "plan", "is": "pro"}}}
    experiment = {"experimentId": "exp_1", "tag": TAG, "salt": "AAECAwQFBgcICQoLDA0ODw", "subjectKey": "request", "audience": audience, "arms": [{"arm": "control", "weightBps": 0, "releaseDigest": release_digest([base]), "overrides": []}, {"arm": "candidate", "weightBps": 10_000, "releaseDigest": release_digest([candidate]), "overrides": [candidate]}]}
    observations = [{**audience, "tag": TAG, "observeFrom": "2026-01-01T00:00:00Z"}]
    fx.plane.promote([base], experiments=[experiment], observations=observations)
    ap = fx.start()
    with ap.run(subject="ann", tags={"plan": "pro"}) as run:
        assert ap.prompt(TAG).render({}).arm == "candidate"
        run.set_tags({"plan": "free"})
        fx.plane.promote([base], experiments=[experiment], observations=observations, directives=[{"kind": "disable", "scope": "arm", "arm": "candidate", "experimentId": "exp_1", "issuedAt": "2026-09-12T10:00:00Z"}])
        ap.sync_now()
        # With the late tag the run would be outside the audience (arm none); with its first-place tags it re-places to control.
        assert ap.prompt(TAG).render({}).arm == "control"


def test_segment_rules_end_to_end_the_served_rules_segments_ride_the_pin_and_overlapping_rules_serve_the_slots_own_pin_and_log_once(fx):
    """Parity with the TypeScript test of the same name."""
    ent, small, large = "aud_Pe" + "0" * 20, "aud_Sa" + "0" * 20, "aud_Sc" + "0" * 20
    block = {"attributes": [
        {"key": "company_size", "match": "range", "unknownId": "aud_Su" + "0" * 20, "buckets": [{"id": small, "range": {"gte": 1, "lt": 11}}, {"id": large, "range": {"gte": 1001}}]},
        {"key": "plan", "match": "values", "unknownId": "aud_Pu" + "0" * 20, "buckets": [{"id": ent, "values": ["enterprise"]}]},
    ]}
    plan_ent = {"key": "plan", "in": ["enterprise"]}
    base = fx.slot_of(TAG, "Reply politely.", "ver_1")
    ent_large = fx.slot_of(TAG, "Reply to a large enterprise.", "ver_7")
    ent_small = fx.slot_of(TAG, "Reply to a small enterprise.", "ver_8")
    rules = [
        {"variantId": "ent-large", "segments": [ent, large], "when": {"all": [plan_ent, {"key": "company_size", "range": {"gte": 1001}}]}, "pin": ent_large},
        {"variantId": "ent-small", "segments": [ent, small], "when": {"all": [plan_ent, {"key": "company_size", "range": {"gte": 1, "lt": 11}}]}, "pin": ent_small},
    ]
    fx.plane.promote([{**base, "variants": rules}], required_capabilities=CAPS, segments=block)
    events: list[dict[str, Any]] = []
    ap = fx.start(logger=events.append)
    with ap.run(subject="ann", tags={"plan": "enterprise", "company_size": "5000"}) as run:
        assert text_of(run.place(TAG)) == "Reply to a large enterprise."
        pin = run._resolved[TAG]
        assert (pin.variant_id, pin.served_segments) == ("ent-large", (ent, large))
    with ap.run(subject="ann", tags={"plan": "enterprise", "company_size": "3"}) as run:
        ap.prompt(TAG).render({})
        assert run._resolved[TAG].served_segments == (ent, small), "the facade's path pins the same"
    with ap.run(subject="ann", tags={"plan": "enterprise"}) as run:
        assert text_of(run.place(TAG)) == "Reply politely.", "Unknown in one attribute: no rule, the slot's own pin"
        assert run._resolved[TAG].served_segments is None
    ap.stop()

    # A writer's bug: Enterprise, and a small company, both match a small enterprise. No winner.
    overlapping = [
        {"variantId": "ent", "segments": [ent], "when": plan_ent, "pin": ent_large},
        {"variantId": "small", "segments": [small], "when": {"key": "company_size", "range": {"gte": 1, "lt": 11}}, "pin": ent_small},
    ]
    fx.plane.promote([{**base, "variants": overlapping}], required_capabilities=CAPS, segments=block)
    generation = fx.plane.manifest["payload"]["generation"]
    again = fx.start(logger=events.append)
    both = {"plan": "enterprise", "company_size": "3"}
    assert again.prompt(TAG, tags=both).render({}).text == "Reply politely.", "two matching rules: the slot's own pin"
    assert again.prompt(TAG, tags=both).render({}).variant_id is None
    with again.run(subject="ann", tags=both) as run:
        assert text_of(run.place(TAG)) == "Reply politely."
    assert again.prompt(TAG, tags={"plan": "enterprise", "company_size": "5000"}).render({}).text == "Reply to a large enterprise.", "a run in one rule only is served it"
    host = {"sdk", "agentId", "target"}
    lines = [{name: value for name, value in event.items() if name not in host} for event in events if event.get("event") == "variant_rules_overlap"]
    assert lines == [{"event": "variant_rules_overlap", "tag": TAG, "generation": generation}], "once per distinct tag and generation, not once per run"
