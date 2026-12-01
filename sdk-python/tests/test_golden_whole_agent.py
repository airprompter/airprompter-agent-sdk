"""AIR-2227: whole-agent scenarios, the Python twin of test/goldenWholeAgent.test.ts. A golden case can carry the user's
message (``input``) and run the whole agent through ``invocation.run(fn)``: a run forced to the version under test
(staged or active, from the release the golden runner was handed), so framework middleware calling ``place`` inside gets
the candidate, not the active release. A forced run writes no run row. ``testing(ap).run`` does the same in CI and lives
only in ``airprompter_agent.testing``: the root package never loads it."""

from __future__ import annotations

import asyncio
import json
import shutil
import subprocess
import sys
import tempfile

import pytest

from airprompter_agent import GoldenOptions
from airprompter_agent.core.protocol.canonical_json import canonical_bytes, sha256_prefixed
from airprompter_agent.testing import ForceVersionUnknownError, testing

from .control_plane import FakeControlPlane
from .test_agent import SCOPE, start

VARIABLES = [{"name": "team", "required": True, "trust": "operator"}]
SET = {
    "format": "airprompter-golden-set",
    "version": 1,
    "setId": "gs_agent",
    "minPassBps": 10000,
    "cases": [
        {"caseId": "refund", "variables": {"team": "Billing"}, "input": "I was charged twice", "expect": [{"kind": "must_match", "name": "candidate", "pattern": "^CANDIDATE"}, {"kind": "must_match", "name": "looked-up", "pattern": "order 77"}]},
        {"caseId": "late", "variables": {"team": "Shipping"}, "input": "Where is my parcel?", "expect": [{"kind": "must_match", "name": "candidate", "pattern": "^CANDIDATE"}]},
    ],
}


@pytest.fixture
def state_dir():
    path = tempfile.mkdtemp(prefix="ap-golden-agent-")
    yield path
    shutil.rmtree(path, ignore_errors=True)


def candidate(plane: FakeControlPlane) -> dict:
    plain = plane.slot(tag="support.reply", text="CANDIDATE for {{team}}", variables=VARIABLES, version_id="ver_2")
    data = canonical_bytes(SET)
    plane.payloads[sha256_prefixed(data)] = data
    return {**plain, "goldenSet": {"setId": SET["setId"], "cases": len(SET["cases"]), "contentHash": sha256_prefixed(data), "byteLength": len(data), "minPassBps": SET["minPassBps"]}}


def fake_agent(ap, message: str, seen: list[str]) -> str:
    """A framework's agent with a tool loop, its tools stubbed: it opens its own run, places, calls the model, runs a tool."""
    with ap.run(subject="user-1") as session:
        placed = session.place("support.reply")
        instructions = placed.instructions if placed.kind == "approved" else "PASSTHROUGH"
        seen.append(instructions)
        session.record_model_call("support.reply", step="agent", model="gpt-5", latency_ms=5, usage={"input": 10, "cached_input": 0, "output": 4, "source": "reported"})
        lookup = "order 77"  # the stubbed tool: nothing real runs
        session.record_tool_call("support.reply", step="tools", ok=True)
        session.record_model_call("support.reply", step="agent", model="gpt-5", latency_ms=5, usage={"input": 12, "cached_input": 0, "output": 6, "source": "reported"})
        return f'{instructions} answered "{message}" after {lookup}'


def test_a_golden_invoke_running_the_whole_agent_gets_the_staged_candidate_and_writes_no_run_row(state_dir):
    plane = FakeControlPlane(SCOPE)
    plane.promote([plane.slot(tag="support.reply", text="ACTIVE for {{team}}", variables=VARIABLES, version_id="ver_1")])
    seen: list[str] = []
    invocations: list[tuple] = []
    refs: list[str] = []
    holder: dict = {}

    def invoke(call):
        invocations.append((call.input, call.version_id, call.repeat))

        def whole_agent():
            refs.append(holder["ap"].current_run().run_ref)
            return fake_agent(holder["ap"], call.input or "", seen)

        return call.run(whole_agent)

    ap = start(plane, state_dir, golden=GoldenOptions(invoke=invoke, concurrency=1), telemetry={"sink": "memory"})
    holder["ap"] = ap
    assert ap.generation == 1
    plane.promote([candidate(plane)])
    ap.sync_now()
    assert seen == ["CANDIDATE for Billing", "CANDIDATE for Shipping"], "place inside run() served the staged candidate with the case's variables"
    assert invocations == [("I was charged twice", "ver_2", 1), ("Where is my parcel?", "ver_2", 1)]
    assert ap.generation == 2
    assert ap.status().golden == {"generation": 2, "met": True, "reports": [{"tag": "support.reply", "arm": "none", "cases": 2, "passed": 2, "minPassBps": 10000, "repeats": 1}]}
    # The forced run's reference maps back to the release under test: what a sealed judge grades it against.
    assert [ap._forced_release_of(ref).generation for ref in refs] == [2, 2]
    assert ap.current_run() is None
    ap.stop()
    rows = ap.drain_memory_sink()
    assert [r for r in rows if r["type"] == "window" and r.get("count", 0) > 0] == [], "a forced run writes no run row"
    assert [r for r in rows if r["type"] == "step"] == []
    golden = [(r["versionId"], r["outcomes"]["goldenPass"]) for r in rows if r["type"] == "window" and r.get("outcomes", {}).get("goldenPass")]
    assert golden == [("ver_2", {"n": 2, "sum": 2, "sumSq": 2})]
    assert "CANDIDATE" not in json.dumps(rows)


def test_testing_run_forces_a_staged_or_active_version_and_refuses_an_unknown_one(state_dir):
    plane = FakeControlPlane(SCOPE)
    plane.promote([plane.slot(tag="support.reply", text="ACTIVE for {{team}}", variables=VARIABLES, version_id="ver_1")])
    ap = start(plane, state_dir, golden=GoldenOptions(invoke=lambda call: "nope"), telemetry={"sink": "memory"})
    plane.promote([candidate(plane)])
    ap.sync_now()
    assert ap.generation == 1 and ap.status().apply_state == "awaiting_unlock"

    seen: list[str] = []
    answer = testing(ap).run({"support.reply": "ver_2"}, lambda: fake_agent(ap, "hi", seen), variables={"team": "Billing"})
    assert answer == 'CANDIDATE for Billing answered "hi" after order 77'
    direct = testing(ap).run({"support.reply": "ver_2"}, lambda: ap.prompt("support.reply").render(team="Ops").text)
    assert direct == "CANDIDATE for Ops", "the direct path inside a forced run renders the forced version too"
    testing(ap).run({"support.reply": "ver_1"}, lambda: fake_agent(ap, "hi", seen), variables={"team": "Billing"})
    assert seen == ["CANDIDATE for Billing", "ACTIVE for Billing"]

    async def async_agent():
        await asyncio.sleep(0)
        with ap.run(subject="user-3") as session:
            placed = session.place("support.reply")
            return placed.instructions if placed.kind == "approved" else placed.reason

    assert asyncio.run(testing(ap).arun({"support.reply": "ver_2"}, async_agent, variables={"team": "Async"})) == "CANDIDATE for Async"
    with ap.run(subject="user-2", variables={"team": "Ops"}) as session:
        outside = session.place("support.reply")
    assert outside.instructions == "ACTIVE for Ops", "outside a forced run, place serves the active release"

    with pytest.raises(ForceVersionUnknownError) as unknown:
        testing(ap).run({"support.reply": "ver_9"}, lambda: 1)
    assert (unknown.value.code, unknown.value.slot, unknown.value.version_id) == ("force_version_unknown", "support.reply", "ver_9")
    with pytest.raises(ForceVersionUnknownError):
        testing(ap).run({"support.other": "ver_2"}, lambda: 1)
    with pytest.raises(TypeError):
        testing(object())  # type: ignore[arg-type]
    ap.stop()


def test_the_root_package_never_loads_testing():
    code = "import sys, airprompter_agent; from airprompter_agent import AirPrompterAgent; assert 'airprompter_agent.testing' not in sys.modules, 'loaded'; assert not hasattr(AirPrompterAgent, 'testing'); assert 'testing' not in airprompter_agent.__all__"
    result = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True)
    assert result.returncode == 0, result.stderr


def rubric_slot(plane: FakeControlPlane, applies_to: str, text: str) -> dict:
    """A rubric slot for ``applies_to`` (AIR-2177), its payload served by the fake plane."""
    data = canonical_bytes({"appliesTo": applies_to, "rubricId": "agent-judge-criteria@2", "criteria": [{"id": "c1", "text": text}]})
    plane.payloads[sha256_prefixed(data)] = data
    return {"tag": f"{applies_to}.rubric", "kind": "rubric", "requires": ["rubric_slots"], "contentHash": sha256_prefixed(data), "byteLength": len(data)}


def test_a_sealed_judge_inside_a_forced_golden_run_reads_the_staged_rubric(state_dir):
    plane = FakeControlPlane(SCOPE)
    reply = plane.slot(tag="support.reply", text="Reply for {{team}}", variables=VARIABLES, version_id="ver_1")
    plane.promote([reply, rubric_slot(plane, "support.reply", "ACTIVE criterion")])
    prompts: list[str] = []
    holder: dict = {}

    def judged() -> str:
        ap = holder["ap"]

        def model(prompt: str) -> str:
            prompts.append(prompt)
            return '{"verdicts":[{"criterion":1,"verdict":"pass"}]}'

        ap.judge(ap.current_run().run_ref, "an answer", "sealed", model)
        return "ok"

    ap = start(plane, state_dir, golden=GoldenOptions(invoke=lambda call: call.run(judged)), telemetry={"sink": "memory"})
    holder["ap"] = ap
    # Generation 2 keeps the same version of the slot (so the version alone cannot tell the releases apart), adds a golden set and seals a new rubric.
    golden = {"format": "airprompter-golden-set", "version": 1, "setId": "gs_rubric", "minPassBps": 10000, "cases": [{"caseId": "one", "variables": {"team": "Ops"}, "expect": [{"kind": "must_match", "name": "ok", "pattern": "^ok$"}]}]}
    data = canonical_bytes(golden)
    plane.payloads[sha256_prefixed(data)] = data
    plane.promote([{**reply, "goldenSet": {"setId": "gs_rubric", "cases": 1, "contentHash": sha256_prefixed(data), "byteLength": len(data), "minPassBps": 10000}}, rubric_slot(plane, "support.reply", "STAGED criterion")])
    ap.sync_now()
    assert len(prompts) == 1, "one judgement inside the one forced run"
    assert "1. STAGED criterion" in prompts[0], "the release under test's rubric"
    assert "ACTIVE criterion" not in prompts[0], "never the active release's"
    ap.stop()
