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
from typing import Any, Optional

import pytest

from airprompter_agent.agent import AirPrompterAgent
from airprompter_agent.core.protocol.assignment import resolve_variant, servable_pins
from airprompter_agent.core.protocol.trust import optional_payloads, public_jwk_of, referenced_payloads, release_digest, verify_manifest
from airprompter_agent.runtime.run import Approved
from airprompter_agent.sync.sync.loop import required_models_missing

from .control_plane import FakeControlPlane

PROTOCOL = pathlib.Path(__file__).resolve().parents[2] / "protocol"
SCOPE = {"organizationId": "org_1", "agentId": "agt_variants", "target": "prod"}
TAG = "support.reply"
OTHER = "support.classify"
CAPS = ["variant_rules"]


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
        assert {"variantId": chosen.variant_id, "versionId": chosen.pin.get("versionId")} == case["expect"], case["name"]


def test_the_digest_variants_enter_only_when_present_in_rule_order(fx):
    base = fx.slot_of(TAG, "Reply", "ver_1")
    rules = [rule("enterprise", {"key": "plan", "is": "enterprise"}, fx.slot_of(TAG, "Reply for enterprise", "ver_7")), rule("young", {"key": "age_band", "range": {"gte": 18, "lt": 25}}, fx.slot_of(TAG, "Reply for the young", "ver_9"))]
    assert release_digest([{**base, "variants": rules}]) != release_digest([base])
    assert release_digest([{**base, "variants": rules}]) != release_digest([{**base, "variants": list(reversed(rules))}]), "order is the rule"
    digests = json.loads((PROTOCOL / "vectors" / "manifest-verify.json").read_text(encoding="utf-8"))["digests"]
    with_variants = [case for case in digests if any("variants" in slot for slot in case["slots"])]
    assert with_variants
    for case in with_variants:
        assert release_digest(case["slots"]) == case["releaseDigest"], case["name"]


def test_the_manifest_checks_malformed_rules_refuse_and_an_unreadable_when_does_not(fx):
    base = fx.slot_of(TAG, "Reply", "ver_1")
    v7 = fx.slot_of(TAG, "Reply for enterprise", "ver_7")
    when = {"key": "plan", "is": "enterprise"}

    def reason(slot: dict, **extra: Any) -> str:
        manifest = fx.plane.promote([slot], required_capabilities=CAPS, **extra)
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
    assert reason({**base, "variants": [{**rule("a", when, v7), "weight": 1}]}) == "protocol_unsupported", "a rule has three members"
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
