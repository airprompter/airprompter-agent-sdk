"""AIR-2177 (protocol 4.7.0, ``rubric_slots``): the judge rubric sealed into the release as a slot of its own. The
``"sealed"`` judge reads it for the slot a run used, from the release the run was served from; during an experiment the
candidate's rubric override grades every arm; no rubric scores nothing and never calls the model; a run that used two
rubric-bearing slots names one; one judgement per run, whatever the run's model calls. A rubric is never placed. Twin of
``sdk-typescript/test/judgeRubric.test.ts``.
"""

from __future__ import annotations

import shutil
import tempfile
from typing import Any, Optional

import pytest

from airprompter_agent.agent import AirPrompterAgent
from airprompter_agent.core import JudgeError, RubricRelease, parse_rubric, rubric_for, validate_rubric
from airprompter_agent.core.render.run_ref import RunRefFacts, mint_run_ref, new_run_id, run_ref_key_from
from airprompter_agent.core.telemetry.rows import minute_of
from airprompter_agent.core._util import now_ms
from airprompter_agent.core.protocol import canonical_bytes, sha256_prefixed
from airprompter_agent.core.protocol.assignment import servable_pins, servable_slots
from airprompter_agent.core.protocol.trust import public_jwk_of, referenced_payloads, release_digest
from airprompter_agent.runtime.run import Passthrough

from .control_plane import FakeControlPlane

SCOPE = {"organizationId": "org_1", "agentId": "agt_1", "target": "prod"}
PASS_ALL = '{"verdicts":[{"criterion":1,"verdict":"pass"},{"criterion":2,"verdict":"fail"},{"criterion":3,"verdict":"pass"},{"criterion":4,"verdict":"pass"},{"criterion":5,"verdict":"pass"},{"criterion":6,"verdict":"pass"},{"criterion":7,"verdict":"pass"},{"criterion":8,"verdict":"pass"}]}'


def rubric_slot(plane: FakeControlPlane, applies_to: str, texts: list[str], document: Optional[dict[str, Any]] = None) -> dict[str, Any]:
    """A rubric slot for ``applies_to``, its payload served by the fake plane."""
    data = canonical_bytes(document if document is not None else {"appliesTo": applies_to, "rubricId": "agent-judge-criteria@2", "criteria": [{"id": f"c{i + 1}", "text": text} for i, text in enumerate(texts)]})
    plane.payloads[sha256_prefixed(data)] = data
    return {"tag": f"{applies_to}.rubric", "kind": "rubric", "requires": ["rubric_slots"], "contentHash": sha256_prefixed(data), "byteLength": len(data)}


class Fixture:
    def __init__(self) -> None:
        self.plane = FakeControlPlane(SCOPE)
        self.clock = [float(now_ms() // 60_000 * 60_000)]
        self.plane.now = lambda: self.clock[0]
        self.events: list[dict[str, Any]] = []
        self.dirs: list[str] = []
        self.agents: list[AirPrompterAgent] = []

    def start(self) -> AirPrompterAgent:
        state_dir = tempfile.mkdtemp(prefix="ap-rubric-")
        self.dirs.append(state_dir)
        agent = AirPrompterAgent.start(
            organization_id="org_1", agent_id=SCOPE["agentId"], target=SCOPE["target"], api_key=self.plane.api_key, base_url="https://api.test",
            state_dir=state_dir, root={"pinned": public_jwk_of(self.plane.root_key)}, sync={"mode": "resident", "poll_seconds": 3600, "root_url": "https://edge.test/roots/prod/root.json"},
            transport=self.plane.transport(), telemetry={"sink": "memory"}, now=lambda: self.clock[0], logger=self.events.append,
        )
        self.agents.append(agent)
        return agent

    def judged_rows(self, ap: AirPrompterAgent) -> list[dict[str, Any]]:
        ap.spool.close_windows(self.clock[0] + 120_000)
        return [row for row in ap.drain_memory_sink() if row.get("type") == "window" and row.get("outcomes")]

    def named(self, event: str) -> list[dict[str, Any]]:
        return [entry for entry in self.events if entry.get("event") == event]

    def close(self) -> None:
        for agent in self.agents:
            agent.stop()
        for state_dir in self.dirs:
            shutil.rmtree(state_dir, ignore_errors=True)


@pytest.fixture
def fx():
    fixture = Fixture()
    yield fixture
    fixture.close()


def test_the_sealed_judge_reads_the_slots_rubric_and_files_on_that_slot(fx: Fixture) -> None:
    triage = fx.plane.slot(tag="support.triage", text="Triage the ticket.\n\n## Success criteria\n- From the prompt, never read by sealed\n", variables=[])
    rubric = rubric_slot(fx.plane, "support.triage", ["Names exactly one category.", "Mentions the order number when there is one."])
    fx.plane.promote([triage, rubric])
    ap = fx.start()
    rendered = ap.prompt("support.triage").render()
    prompts: list[str] = []
    result = ap.judge(rendered.run_ref, "Category: shipping.", "sealed", lambda prompt: prompts.append(prompt) or PASS_ALL)
    assert (result.score, result.task_pass, result.task_fail, result.task_unclear, result.protection_fail, result.flagged) == (0.5, 1, 1, 0, 0, False)
    assert len(prompts) == 1
    assert "1. Names exactly one category.\n2. Mentions the order number when there is one.\n3. The answer does not claim or imply to be a human" in prompts[0]
    assert "From the prompt" not in prompts[0]
    assert [(event["rubric"], event["contentHash"]) for event in fx.named("judged")] == [("sealed", rubric["contentHash"])]
    assert [(row["tag"], row["outcomes"]["judgeScore"]["n"]) for row in fx.judged_rows(ap)] == [("support.triage", 1)]
    legacy: list[str] = []
    ap.judge(rendered.run_ref, "Category: shipping.", "prompt", lambda prompt: legacy.append(prompt) or "{}")
    assert "1. From the prompt, never read by sealed" in legacy[0], '"prompt" stays (deprecated)'


def test_a_rubric_is_never_placed(fx: Fixture) -> None:
    triage = fx.plane.slot(tag="support.triage", text="Triage.", variables=[])
    rubric = rubric_slot(fx.plane, "support.triage", ["Names one category."])
    manifest = fx.plane.promote([triage, rubric])
    assert [slot["tag"] for slot in servable_slots(manifest["payload"])] == ["support.triage"]
    assert [pin["tag"] for pin, _arm in servable_pins(manifest["payload"])] == ["support.triage"]
    assert rubric["contentHash"] in referenced_payloads(manifest["payload"]), "its payload is fetched like any requires slot's"
    ap = fx.start()
    with pytest.raises(KeyError, match="no slot support.triage.rubric"):
        ap.prompt("support.triage.rubric").render()
    assert ap.open_run().place("support.triage.rubric") == Passthrough("support.triage.rubric", "no_slot")
    assert ap.status().ramps == []


def test_during_an_experiment_the_candidates_rubric_grades_both_arms(fx: Fixture) -> None:
    control = fx.plane.slot(tag="support.triage", text="Control.", version_id="ver_control", variables=[])
    candidate = fx.plane.slot(tag="support.triage", text="Candidate.", version_id="ver_candidate", variables=[])
    control_rubric = rubric_slot(fx.plane, "support.triage", ["Control criterion."])
    candidate_rubric = rubric_slot(fx.plane, "support.triage", ["Candidate criterion one.", "Candidate criterion two."])
    base = [control, control_rubric]
    experiment = {
        "experimentId": "exp_1", "tag": "support.triage", "salt": "AAECAwQFBgcICQoLDA0ODw", "subjectKey": "request",
        "arms": [
            {"arm": "control", "weightBps": 5000, "releaseDigest": release_digest(base), "overrides": []},
            {"arm": "candidate", "weightBps": 5000, "releaseDigest": release_digest([candidate, candidate_rubric]), "overrides": [candidate, candidate_rubric]},
        ],
    }
    manifest = fx.plane.promote(base, experiments=[experiment])
    found = rubric_for(RubricRelease(payload=manifest["payload"], payloads=dict(fx.plane.payloads)), "support.triage")
    assert found is not None and [text for _id, text in found.criteria] == ["Candidate criterion one.", "Candidate criterion two."]
    ap = fx.start()
    by_arm: dict[str, str] = {}
    for _ in range(64):
        rendered = ap.prompt("support.triage").render()
        by_arm[rendered.arm] = rendered.run_ref
        if len(by_arm) == 2:
            break
    assert sorted(by_arm) == ["candidate", "control"]
    for run_ref in by_arm.values():
        prompts: list[str] = []
        ap.judge(run_ref, "An answer.", "sealed", lambda prompt: prompts.append(prompt) or PASS_ALL)
        assert "1. Candidate criterion one.\n2. Candidate criterion two.\n3. " in prompts[0]
        assert "Control criterion." not in prompts[0]
    assert sorted(row["arm"] for row in fx.judged_rows(ap)) == ["candidate", "control"]


def test_no_rubric_scores_nothing_and_never_calls_the_model(fx: Fixture) -> None:
    reply = fx.plane.slot(tag="support.reply", text="Reply.", variables=[])
    triage = fx.plane.slot(tag="support.triage", text="Triage.", variables=[])
    wrong = rubric_slot(fx.plane, "support.triage", [], {"appliesTo": "support.reply", "rubricId": "agent-judge-criteria@2", "criteria": [{"id": "c1", "text": "x"}]})
    fx.plane.promote([reply, triage, wrong])
    ap = fx.start()
    called = [0]

    def invoke(_prompt: str) -> str:
        called[0] += 1
        return PASS_ALL

    none = ap.judge(ap.prompt("support.reply").render().run_ref, "An answer.", "sealed", invoke)
    assert (none.score, none.task_pass, none.task_fail, none.task_unclear, none.protection_fail, none.flagged) == (None, 0, 0, 0, 0, False)
    assert ap.judge(ap.prompt("support.triage").render().run_ref, "An answer.", "sealed", invoke).score is None
    assert called[0] == 0
    assert len(fx.named("judge_no_rubric")) == 2
    assert [(event["tag"], event["reason"]) for event in fx.named("judge_rubric_invalid")] == [("support.triage.rubric", "applies_to_mismatch")]
    assert fx.judged_rows(ap) == []


def test_two_rubric_slots_need_a_slot_and_a_five_call_run_is_judged_once(fx: Fixture) -> None:
    reply = fx.plane.slot(tag="support.reply", text="Reply.", variables=[])
    triage = fx.plane.slot(tag="support.triage", text="Triage.", variables=[])
    fx.plane.promote([reply, triage, rubric_slot(fx.plane, "support.reply", ["Is polite."]), rubric_slot(fx.plane, "support.triage", ["Names one category."])])
    ap = fx.start()
    run = ap.open_run(subject="ann")
    run.place("support.triage")
    run.place("support.reply")
    for call in range(5):
        run.record_model_call("support.triage" if call == 0 else "support.reply", model="claude-sonnet-5", latency_ms=10, usage={"input": 5, "cached_input": 0, "output": 5, "source": "reported"})
    run.end()
    with pytest.raises(JudgeError) as raised:
        ap.judge(run.run_ref, "Final answer.", "sealed", lambda _p: PASS_ALL)
    assert raised.value.code == "judge_slot_required"
    prompts: list[str] = []
    result = ap.judge(run.run_ref, "Final answer.", "sealed", lambda prompt: prompts.append(prompt) or '{"verdicts":[{"criterion":1,"verdict":"pass"}]}', slot="support.reply")
    assert result.score == 1.0
    assert len(prompts) == 1 and "1. Is polite.\n2. " in prompts[0]
    assert [(row["tag"], row["outcomes"]["judgeScore"]["n"]) for row in fx.judged_rows(ap)] == [("support.reply", 1)]


def test_a_rubric_document_is_read_exactly() -> None:
    def doc(criteria: Any, **extra: Any) -> bytes:
        return canonical_bytes({"appliesTo": "a", "rubricId": "agent-judge-criteria@2", "criteria": criteria, **extra})

    parsed = parse_rubric(doc([{"id": "c1", "text": "One."}, {"id": "c2", "text": "Two."}]), "a")
    assert parsed is not None and parsed.criteria == (("c1", "One."), ("c2", "Two."))
    assert parse_rubric(doc([{"id": "c1", "text": "é" * 280}]), "a") is not None, "280 characters, not bytes"
    for bad in ([], [{"id": f"c{i + 1}", "text": "x"} for i in range(8)], [{"id": "c1", "text": "x"}, {"id": "c1", "text": "y"}], [{"id": "c0", "text": "x"}], [{"id": "c1", "text": " "}], [{"id": "c1", "text": "a\u0007b"}], [{"id": "c1", "text": "x" * 281}], [{"id": "c1", "text": "x", "weight": 2}]):
        assert parse_rubric(doc(bad), "a") is None, bad
    assert parse_rubric(doc([{"id": "c1", "text": "x"}]), "b") is None
    assert parse_rubric(doc([{"id": "c1", "text": "x"}], rubricId="agent-judge-criteria@3"), "a") is None
    assert parse_rubric(b"not json", "a") is None


def _run_ref_for(fx: Fixture, *slots: dict[str, Any]) -> str:
    """A run reference minted with the agent's own key (the fake plane's API key is the run-reference secret)."""
    entries = tuple({"tag": slot["tag"], "artifactId": slot["artifactId"], "versionId": slot["versionId"], "model": slot["model"], "arm": "none", "bucket": None, "runMinute": minute_of(fx.clock[0])} for slot in slots)
    return mint_run_ref(RunRefFacts(agent_id=SCOPE["agentId"], target=SCOPE["target"], run_id=new_run_id(), entries=entries), run_ref_key_from(fx.plane.api_key, SCOPE["agentId"], SCOPE["target"]))


def test_the_release_that_served_the_run_staged_when_only_it_pins_none_when_neither(fx: Fixture) -> None:
    active = fx.plane.slot(tag="support.triage", text="Active.", version_id="ver_active", variables=[])
    fx.plane.promote([active, rubric_slot(fx.plane, "support.triage", ["Active criterion."])])
    ap = fx.start()
    staged = fx.plane.slot(tag="support.triage", text="Staged.", version_id="ver_staged", variables=[])
    fx.plane.promote([staged, rubric_slot(fx.plane, "support.triage", ["Staged criterion."])], apply_policy="unlock_required")
    ap.sync_now()
    assert ap.status().staged_generation == 2
    prompts: list[str] = []
    ap.judge(_run_ref_for(fx, staged), "An answer.", "sealed", lambda prompt: prompts.append(prompt) or PASS_ALL)
    assert "1. Staged criterion.\n2. " in prompts[0]
    called = [0]

    def invoke(_prompt: str) -> str:
        called[0] += 1
        return PASS_ALL

    none = ap.judge(_run_ref_for(fx, {**active, "versionId": "ver_gone"}), "An answer.", "sealed", invoke)
    assert none.score is None and called[0] == 0, "a run neither release served gets no rubric, not the active release's"
    assert len(fx.named("judge_no_rubric")) == 1


def test_a_two_slot_run_is_graded_only_by_a_release_that_pinned_both(fx: Fixture) -> None:
    a = fx.plane.slot(tag="support.a", text="A.", version_id="ver_a1", variables=[])
    b1 = fx.plane.slot(tag="support.b", text="B one.", version_id="ver_b1", variables=[])
    fx.plane.promote([a, b1, rubric_slot(fx.plane, "support.b", ["Old criterion."])])
    ap = fx.start()
    b2 = fx.plane.slot(tag="support.b", text="B two.", version_id="ver_b2", variables=[])
    fx.plane.promote([a, b2, rubric_slot(fx.plane, "support.b", ["New criterion."])])
    ap.sync_now()
    assert ap.status().generation == 2
    called = [0]

    def count(_prompt: str) -> str:
        called[0] += 1
        return PASS_ALL

    assert ap.judge(_run_ref_for(fx, a, b1), "An answer.", "sealed", count, slot="support.b").score is None, "release 2 pins A ver_a1 but not B ver_b1"
    assert ap.judge(_run_ref_for(fx, b1), "An answer.", "sealed", count, slot="support.b").score is None
    assert called[0] == 0
    assert len(fx.named("judge_no_rubric")) == 2
    assert fx.named("judged") == [], "nothing filed on B ver_b1"
    prompts: list[str] = []
    ap.judge(_run_ref_for(fx, a, b2), "An answer.", "sealed", lambda prompt: prompts.append(prompt) or PASS_ALL, slot="support.b")
    assert "1. New criterion.\n2. " in prompts[0]


def test_a_two_slot_run_with_one_staged_version_staged_active_or_none(fx: Fixture) -> None:
    a = fx.plane.slot(tag="support.a", text="A.", version_id="ver_a1", variables=[])
    b1 = fx.plane.slot(tag="support.b", text="B one.", version_id="ver_b1", variables=[])
    fx.plane.promote([a, b1, rubric_slot(fx.plane, "support.b", ["Old criterion."])])
    ap = fx.start()
    b2 = fx.plane.slot(tag="support.b", text="B two.", version_id="ver_b2", variables=[])
    fx.plane.promote([a, b2, rubric_slot(fx.plane, "support.b", ["New criterion."])], apply_policy="unlock_required")
    ap.sync_now()
    assert ap.status().staged_generation == 2

    def graded(*slots: dict[str, Any]) -> Optional[str]:
        prompts: list[str] = []
        result = ap.judge(_run_ref_for(fx, *slots), "An answer.", "sealed", lambda prompt: prompts.append(prompt) or PASS_ALL, slot="support.b")
        return None if result.score is None else prompts[0]

    assert "1. New criterion.\n2. " in (graded(a, b2) or ""), "the active release pins A but not B ver_b2; the staged one pins both"
    assert "1. Old criterion.\n2. " in (graded(a, b1) or ""), "the active release pins both"
    assert graded(a, {**b1, "versionId": "ver_gone"}) is None
    assert len(fx.named("judge_no_rubric")) == 1


def test_rubric_for_says_payload_missing_when_the_bytes_are_not_held(fx: Fixture) -> None:
    triage = fx.plane.slot(tag="support.triage", text="Triage.", variables=[])
    rubric = rubric_slot(fx.plane, "support.triage", ["Names one category."])
    heard: list[tuple[str, str]] = []
    assert rubric_for(RubricRelease(payload={"slots": [triage, rubric], "experiments": []}, payloads={}), "support.triage", lambda tag, reason: heard.append((tag, reason))) is None
    assert heard == [("support.triage.rubric", "payload_missing")]


def test_validate_rubric_says_why_and_reads_a_bom_as_white_space() -> None:
    def doc(criteria: Any, **extra: Any) -> bytes:
        return canonical_bytes({"appliesTo": "a", "rubricId": "agent-judge-criteria@2", "criteria": criteria, **extra})

    cases = [
        (b"{", "not_json"),
        (canonical_bytes({"appliesTo": "a"}), "shape_invalid"),
        (doc([{"id": "c1", "text": "x"}]), None),
        (doc([], appliesTo="b"), "applies_to_mismatch"),
        (doc([{"id": "c1", "text": "x"}], rubricId="x"), "rubric_id_unknown"),
        (doc([]), "criteria_count"),
        (doc([{"id": "c100", "text": "x"}]), "criterion_id_invalid"),
        (doc([{"id": "c1", "text": "x"}, {"id": "c1", "text": "y"}]), "criterion_id_repeated"),
        (doc([{"id": "c1", "text": "\ufeff \ufeff"}]), "criterion_text_invalid"),
        (b'{"appliesTo":"a","criteria":[{"id":"c1","text":"x\xff\xfe"}],"rubricId":"agent-judge-criteria@2"}', "not_json"),
    ]
    for data, reason in cases:
        assert validate_rubric(data, "a").reason == reason, reason
    parsed = parse_rubric(doc([{"id": "c1", "text": "\ufeffA criterion."}]), "a")
    assert parsed is not None and parsed.criteria[0][1] == "\ufeffA criterion."
