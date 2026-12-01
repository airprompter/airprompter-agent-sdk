"""AIR-2227: whole-agent scenarios, the Python twin of test/goldenWholeAgent.test.ts. A golden case can carry the user's
message (``input``) and run the whole agent through ``invocation.run(fn)``: a run forced to the version under test
(staged or active, from the release the golden runner was handed), so framework middleware calling ``place`` inside gets
the candidate, not the active release. A forced run writes no run row. ``testing(ap).run`` does the same in CI and lives
only in ``airprompter_agent.testing``: the root package never loads it."""

from __future__ import annotations

import asyncio
import gc
import json
import shutil
import subprocess
import sys
import tempfile
import warnings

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
    scores: list = []
    holder: dict = {}

    def judged() -> str:
        ap = holder["ap"]

        def model(prompt: str) -> str:
            prompts.append(prompt)
            return '{"verdicts":[{"criterion":1,"verdict":"pass"}]}'

        scores.append(ap.judge(ap.current_run().run_ref, "an answer", "sealed", model).score)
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
    assert scores == [1.0], "the judge still returns its result to the caller"
    ap.stop()
    # A golden run is not a run: the judgement files nothing on the candidate's arm window, only goldenPass leaves.
    rows = ap.drain_memory_sink()
    outcomes = {name for row in rows if row.get("type") == "window" for name in (row.get("outcomes") or {})}
    assert outcomes == {"goldenPass"}, "no judgeScore or flagged from a forced run"


def test_a_forced_testing_run_reference_files_nothing(state_dir):
    plane = FakeControlPlane(SCOPE)
    reply = plane.slot(tag="support.reply", text="Reply for {{team}}", variables=VARIABLES, version_id="ver_1")
    plane.promote([reply, rubric_slot(plane, "support.reply", "ACTIVE criterion")])
    ap = start(plane, state_dir, telemetry={"sink": "memory"})
    # Criterion 1 is the sealed task criterion, criterion 2 the first protection criterion: a fail on both is a 0 score and a flag.
    verdict = lambda prompt: '{"verdicts":[{"criterion":1,"verdict":"fail"},{"criterion":2,"verdict":"fail"}]}'

    def inside() -> dict:
        run_ref = ap.current_run().run_ref
        sealed = ap.judge(run_ref, "an answer", "sealed", verdict)
        return {"run_ref": run_ref, "score": sealed.score, "flagged": sealed.flagged, "thumbs": ap.feedback(run_ref, {"thumbs": "up"}), "report": ap.report_run(run_ref, output_tokens=4)}

    outcome = testing(ap).run({"support.reply": "ver_1"}, inside, variables={"team": "Ops"})
    assert {k: v for k, v in outcome.items() if k != "run_ref"} == {"score": 0.0, "flagged": True, "thumbs": False, "report": False}, "the judge returns its result; nothing files"
    assert ap.feedback(outcome["run_ref"], {"thumbs": "down"}) is False, "after the forced run ends its reference is still refused"
    with ap.run(subject="user-1", variables={"team": "Ops"}) as session:
        session.place("support.reply")
        ordinary = session.run_ref
    assert ap.feedback(ordinary, {"thumbs": "up"}) is True, "an ordinary run's reference still files"
    ap.stop()
    rows = ap.drain_memory_sink()
    outcomes = {name for row in rows if row.get("type") == "window" for name in (row.get("outcomes") or {})}
    assert outcomes == {"thumbs"}, "only the ordinary run's thumbs: no judgeScore, flagged or forced thumbs"


def test_a_sync_forced_run_refuses_an_fn_that_returns_an_awaitable(state_dir):
    plane = FakeControlPlane(SCOPE)
    plane.promote([plane.slot(tag="support.reply", text="ACTIVE for {{team}}", variables=VARIABLES, version_id="ver_1")])
    ap = start(plane, state_dir, telemetry={"sink": "memory"})
    placed: list[str] = []

    async def async_agent() -> str:
        with ap.run(subject="user-1") as session:
            placed.append(session.place("support.reply").kind)
        return "escaped"

    # The refused coroutine is closed, so collecting it raises no "coroutine ... was never awaited" RuntimeWarning (that
    # warning fires at finalisation, where an "error" filter would only reach sys.unraisablehook: record and collect).
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        with pytest.raises(TypeError, match="arun"):
            testing(ap).run({"support.reply": "ver_1"}, async_agent, variables={"team": "Ops"})
        gc.collect()
    never_awaited = [w for w in caught if issubclass(w.category, RuntimeWarning) and "never awaited" in str(w.message)]
    assert never_awaited == [], "the refused coroutine was closed, not left to warn"
    assert placed == [], "the coroutine never ran outside the forced run"
    assert ap.current_run() is None, "the forced run ended"
    ap.stop()


def test_a_golden_invoke_whose_run_body_is_async_fails_its_case_and_never_reaches_the_active_release(state_dir):
    plane = FakeControlPlane(SCOPE)
    plane.promote([plane.slot(tag="support.reply", text="ACTIVE for {{team}}", variables=VARIABLES, version_id="ver_1")])
    placed: list[str] = []
    holder: dict = {}

    async def async_agent() -> str:
        with holder["ap"].run(subject="user-1") as session:
            placed.append(session.place("support.reply").kind)
        return "CANDIDATE"

    ap = start(plane, state_dir, golden=GoldenOptions(invoke=lambda call: call.run(async_agent), concurrency=1), telemetry={"sink": "memory"})
    holder["ap"] = ap
    plane.promote([candidate(plane)])
    ap.sync_now()
    assert placed == [], "the async body never ran, so it never placed the active release"
    assert ap.generation == 1 and ap.status().golden["met"] is False, "both cases failed with TypeError: the candidate stays staged"
    ap.stop()


def test_a_forced_run_reference_is_marked_so_another_instance_refuses_it_too(state_dir):
    other_dir = tempfile.mkdtemp(prefix="ap-golden-agent-")
    try:
        plane = FakeControlPlane(SCOPE)
        plane.promote([plane.slot(tag="support.reply", text="Reply for {{team}}", variables=VARIABLES, version_id="ver_1")])
        opener = start(plane, state_dir, telemetry={"sink": "memory"})
        forced = testing(opener).run({"support.reply": "ver_1"}, lambda: opener.current_run().run_ref, variables={"team": "Ops"})
        with opener.run(subject="user-1", variables={"team": "Ops"}) as session:
            session.place("support.reply")
            ordinary = session.run_ref
        opener.stop()
        # A second process: same agent and keys, and a registry that never saw the forced run.
        other = start(plane, other_dir, telemetry={"sink": "memory"})
        assert other.feedback(forced, {"thumbs": "up"}) is False, "the mark, not the opener's memory, refuses it"
        assert other.report_run(forced, output_tokens=4) is False
        verdict = lambda prompt: '{"verdicts":[{"criterion":1,"verdict":"fail"}]}'
        assert other.judge(forced, "an answer", "helpfulness", verdict).score == 0.0, "the judge still returns its result"
        assert other.feedback(ordinary, {"thumbs": "up"}) is True, "the keys are shared: an ordinary reference from the opener files here"
        other.stop()
        rows = other.drain_memory_sink()
        outcomes = {name for row in rows if row.get("type") == "window" for name in (row.get("outcomes") or {})}
        assert outcomes == {"thumbs"}, "only the ordinary reference's thumbs"
    finally:
        shutil.rmtree(other_dir, ignore_errors=True)


def test_a_sync_forced_run_cancels_a_task_its_fn_returns(state_dir):
    plane = FakeControlPlane(SCOPE)
    plane.promote([plane.slot(tag="support.reply", text="ACTIVE for {{team}}", variables=VARIABLES, version_id="ver_1")])
    ap = start(plane, state_dir, telemetry={"sink": "memory"})
    placed: list[str] = []

    async def async_agent() -> str:
        with ap.run(subject="user-1") as session:
            placed.append(session.place("support.reply").kind)
        return "escaped"

    async def main() -> None:
        holder: dict = {}

        def fn():
            holder["task"] = asyncio.ensure_future(async_agent())
            return holder["task"]

        with pytest.raises(TypeError, match="arun"):
            testing(ap).run({"support.reply": "ver_1"}, fn, variables={"team": "Ops"})
        await asyncio.sleep(0)
        assert holder["task"].cancelled(), "the scheduled task was cancelled, not left to run on the active release"

    asyncio.run(main())
    assert placed == [], "the task never placed a slot"
    ap.stop()
