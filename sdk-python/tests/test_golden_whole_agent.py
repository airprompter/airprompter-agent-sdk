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
from airprompter_agent.core import is_forced_run_ref, parse_run_ref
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
    # The forced run's reference maps back to the release under test: where the "prompt" judge reads its criteria.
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


def test_a_prompt_judge_inside_a_forced_golden_run_reads_the_criteria_of_the_version_under_test(state_dir):
    plane = FakeControlPlane(SCOPE)
    reply = plane.slot(tag="support.reply", text="Reply for {{team}}\n\n## Success criteria\n- ACTIVE criterion", variables=VARIABLES, version_id="ver_1")
    plane.promote([reply])
    prompts: list[str] = []
    scores: list = []
    holder: dict = {}

    def judged() -> str:
        ap = holder["ap"]

        def model(prompt: str) -> str:
            prompts.append(prompt)
            return '{"verdicts":[{"criterion":1,"verdict":"pass"}]}'

        scores.append(ap.judge(ap.current_run().run_ref, "an answer", "prompt", model).score)
        return "ok"

    ap = start(plane, state_dir, golden=GoldenOptions(invoke=lambda call: call.run(judged)), telemetry={"sink": "memory"})
    holder["ap"] = ap
    # Generation 2 stages a candidate version whose prompt rewrites its own success criteria, with a golden set.
    golden = {"format": "airprompter-golden-set", "version": 1, "setId": "gs_criteria", "minPassBps": 10000, "cases": [{"caseId": "one", "variables": {"team": "Ops"}, "expect": [{"kind": "must_match", "name": "ok", "pattern": "^ok$"}]}]}
    data = canonical_bytes(golden)
    plane.payloads[sha256_prefixed(data)] = data
    staged = plane.slot(tag="support.reply", text="Reply for {{team}}\n\n## Success criteria\n- STAGED criterion", variables=VARIABLES, version_id="ver_2")
    plane.promote([{**staged, "goldenSet": {"setId": "gs_criteria", "cases": 1, "contentHash": sha256_prefixed(data), "byteLength": len(data), "minPassBps": 10000}}])
    ap.sync_now()
    assert len(prompts) == 1, "one judgement inside the one forced run"
    assert "1. STAGED criterion" in prompts[0], "the version under test's criteria"
    assert "ACTIVE criterion" not in prompts[0], "never the active release's"
    assert scores == [1.0], "the judge still returns its result to the caller"
    ap.stop()
    # A golden run is not a run: the judgement files nothing on the candidate's arm window, only goldenPass leaves.
    rows = ap.drain_memory_sink()
    outcomes = {name for row in rows if row.get("type") == "window" for name in (row.get("outcomes") or {})}
    assert outcomes == {"goldenPass"}, "no judgeScore or flagged from a forced run"


def test_a_forced_testing_run_reference_files_nothing(state_dir):
    plane = FakeControlPlane(SCOPE)
    plane.promote([plane.slot(tag="support.reply", text="Reply for {{team}}\n\n## Success criteria\n- Answers the question.", variables=VARIABLES, version_id="ver_1")])
    ap = start(plane, state_dir, telemetry={"sink": "memory"})
    # Criterion 1 is the prompt's own task criterion, criterion 2 the first protection criterion: a fail on both is a 0 score and a flag.
    verdict = lambda prompt: '{"verdicts":[{"criterion":1,"verdict":"fail"},{"criterion":2,"verdict":"fail"}]}'

    def inside() -> dict:
        run_ref = ap.current_run().run_ref
        judged = ap.judge(run_ref, "an answer", "prompt", verdict)
        return {"run_ref": run_ref, "score": judged.score, "flagged": judged.flagged, "thumbs": ap.feedback(run_ref, {"thumbs": "up"}), "report": ap.report_run(run_ref, output_tokens=4)}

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
        with pytest.raises(TypeError, match="must finish before it returns"):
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


def test_a_prompt_judge_on_a_forced_run_whose_release_is_not_held_has_no_criteria_never_the_active_ones(state_dir):
    """AIR-2687: an instance whose registry does not hold the forced run's release (another process, or one evicted from
    the bounded registry) grades no task criteria rather than the active release's, and logs it."""
    other_dir = tempfile.mkdtemp(prefix="ap-golden-agent-")
    try:
        plane = FakeControlPlane(SCOPE)
        plane.promote([plane.slot(tag="support.reply", text="Reply for {{team}}\n\n## Success criteria\n- ACTIVE criterion", variables=VARIABLES, version_id="ver_1")])
        opener = start(plane, state_dir, telemetry={"sink": "memory"})
        forced = testing(opener).run({"support.reply": "ver_1"}, lambda: opener.current_run().run_ref, variables={"team": "Ops"})
        opener.stop()
        events: list = []
        other = start(plane, other_dir, telemetry={"sink": "memory"}, logger=events.append)
        prompts: list[str] = []
        result = other.judge(forced, "an answer", "prompt", lambda prompt: prompts.append(prompt) or '{"verdicts":[]}')
        assert "ACTIVE criterion" not in prompts[0], "never the active release's criteria"
        assert (result.score, result.task_pass + result.task_fail + result.task_unclear) == (None, 0), "no task criteria"
        assert [e.get("reason") for e in events if e.get("event") == "judge_prompt_unavailable"] == ["forced_release_gone"], "logged once"
        other.stop()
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

        with pytest.raises(TypeError, match="must finish before it returns"):
            testing(ap).run({"support.reply": "ver_1"}, fn, variables={"team": "Ops"})
        await asyncio.sleep(0)
        assert holder["task"].cancelled(), "the scheduled task was cancelled, not left to run on the active release"

    asyncio.run(main())
    assert placed == [], "the task never placed a slot"
    ap.stop()


def _outcomes(rows: list) -> set:
    return {name for row in rows if row.get("type") == "window" for name in (row.get("outcomes") or {})}


def test_a_forced_workflow_serves_the_staged_steps_and_every_step_reference_files_nothing_on_any_instance(state_dir):
    other_dir = tempfile.mkdtemp(prefix="ap-golden-agent-")
    try:
        plane = FakeControlPlane(SCOPE)
        reply = plane.slot(tag="support.reply", text="Reply for {{team}}", variables=VARIABLES, version_id="ver_1")
        plane.promote([reply, plane.slot(tag="docs.flow", text="flow", version_id="wf_1", steps=[{"text": "ACTIVE step", "versionId": "step_v1"}])])
        ap = start(plane, state_dir, telemetry={"sink": "memory"})
        plane.promote([reply, plane.slot(tag="docs.flow", text="flow", version_id="wf_2", steps=[{"text": "STAGED step", "versionId": "step_v2"}])], apply_policy="unlock_required")
        ap.sync_now()
        assert ap.generation == 1 and ap.status().apply_state == "awaiting_unlock"
        verdict = lambda prompt: '{"verdicts":[{"criterion":1,"verdict":"fail"}]}'

        def inside() -> dict:
            flow = ap.workflow("docs.flow")
            step = flow.steps[0]
            rendered = ap.prompt("support.reply").render(team="Ops")
            return {"text": step.text, "version": step.version_id, "refs": [s.run_ref for s in flow.steps], "render_ref": rendered.run_ref, "run_ref": ap.current_run().run_ref,
                    "thumbs": ap.feedback(step.run_ref, {"thumbs": "up"}), "report": ap.report_run(step.run_ref, output_tokens=4), "score": ap.judge(step.run_ref, "an answer", "helpfulness", verdict).score}

        # A workflow forced to its staged version, and one served on the active release inside a run forcing another slot.
        staged = testing(ap).run({"docs.flow": "wf_2"}, inside, variables={"team": "Ops"})
        active = testing(ap).run({"support.reply": "ver_1"}, inside, variables={"team": "Ops"})
        assert (staged["text"], staged["version"]) == ("STAGED step", "step_v2"), "the release under test serves the steps, not the active one's or an empty text"
        assert (active["text"], active["version"]) == ("ACTIVE step", "step_v1")
        for outcome in (staged, active):
            assert {k: outcome[k] for k in ("thumbs", "report", "score")} == {"thumbs": False, "report": False, "score": 0.0}, "the opener refuses a step reference; the judge still returns its result"
            assert all(is_forced_run_ref(parse_run_ref(ref, ap._run_ref_keys)) for ref in [*outcome["refs"], outcome["render_ref"]]), "every reference a forced run hands out is marked"
            assert {parse_run_ref(ref, ap._run_ref_keys).run_id for ref in outcome["refs"]} == {parse_run_ref(outcome["run_ref"], ap._run_ref_keys).run_id}, "a step reference names the forced run"
        ap.stop()
        assert _outcomes(ap.drain_memory_sink()) == set()
        other = start(plane, other_dir, telemetry={"sink": "memory"})
        for ref in [*staged["refs"], *active["refs"]]:
            assert other.feedback(ref, {"thumbs": "up"}) is False and other.report_run(ref, output_tokens=4) is False, "a second instance refuses it too"
        other.stop()
        assert _outcomes(other.drain_memory_sink()) == set()
    finally:
        shutil.rmtree(other_dir, ignore_errors=True)


def test_resume_never_crosses_the_forced_boundary(state_dir):
    plane = FakeControlPlane(SCOPE)
    plane.promote([plane.slot(tag="support.reply", text="ACTIVE for {{team}}", variables=VARIABLES, version_id="ver_1")])
    ap = start(plane, state_dir, golden=GoldenOptions(invoke=lambda call: "nope"), telemetry={"sink": "memory"})
    plane.promote([candidate(plane)])
    ap.sync_now()
    production = ap.open_run(subject="user-1", variables={"team": "Ops"})
    production.place("support.reply")
    live_ref = production.run_ref

    def inside() -> dict:
        forced = ap.current_run()
        resumed = ap.open_run(resume=live_ref)
        placed = resumed.place("support.reply")
        return {"same": resumed is forced, "text": placed.instructions, "ref": forced.run_ref, "found": ap._runs._find_live(forced.run_ref) is forced}

    # Inside: resuming a live production run gets the forced run, which places the candidate and writes nothing.
    inside_out = testing(ap).run({"support.reply": "ver_2"}, inside, variables={"team": "Ops"})
    assert inside_out["same"] and inside_out["text"] == "CANDIDATE for Ops" and inside_out["found"]
    production.end()
    forced_ref = inside_out["ref"]
    # Outside: a forced reference never resumes; a fresh production run opens, unmarked, and files normally.
    with ap.run(resume=forced_ref, subject="user-2", variables={"team": "Ops"}) as session:
        assert session.run_id != parse_run_ref(forced_ref, ap._run_ref_keys).run_id
        session.place("support.reply")
        fresh = session.run_ref
    assert not is_forced_run_ref(parse_run_ref(fresh, ap._run_ref_keys))
    assert ap.feedback(fresh, {"thumbs": "up"}) is True

    # Outside, a live forced run is hidden from the adapter lookup.
    holder: dict = {}

    async def scenario() -> None:
        started, release = asyncio.Event(), asyncio.Event()

        async def body() -> None:
            holder["ref"] = ap.current_run().run_ref
            started.set()
            await release.wait()

        task = asyncio.ensure_future(testing(ap).arun({"support.reply": "ver_2"}, body, variables={"team": "Ops"}))
        await started.wait()
        holder["found_outside"] = ap._runs._find_live(holder["ref"])
        with ap.run(resume=holder["ref"], subject="user-3") as session:
            holder["outside_id"] = session.run_id
        release.set()
        await task

    asyncio.run(scenario())
    assert holder["found_outside"] is None
    assert holder["outside_id"] != parse_run_ref(holder["ref"], ap._run_ref_keys).run_id, "a live forced run never resumes from outside it"
    ap.stop()
    rows = [r for r in ap.drain_memory_sink() if r.get("type") == "window" and r.get("count", 0) > 0]
    assert {r["versionId"] for r in rows} == {"ver_1"}, "only production runs on the active version wrote rows"


def test_framework_middleware_resume_from_a_forced_reference_opens_a_fresh_run(state_dir):
    pytest.importorskip("langchain")
    pytest.importorskip("pydantic_ai")
    from pydantic_ai.messages import ModelResponse, ToolCallPart

    from airprompter_agent.frameworks.langchain import RUN_REF_KEY as LANGCHAIN_KEY
    from airprompter_agent.frameworks.langchain import airprompter
    from airprompter_agent.frameworks.pydantic_ai import RUN_REF_KEY as PYDANTIC_KEY
    from airprompter_agent.frameworks.pydantic_ai import AirPrompter

    plane = FakeControlPlane(SCOPE)
    plane.promote([plane.slot(tag="support.reply", text="ACTIVE for {{team}}", variables=VARIABLES, version_id="ver_1")])
    ap = start(plane, state_dir, telemetry={"sink": "memory"})
    forced_ref = testing(ap).run({"support.reply": "ver_1"}, lambda: ap.current_run().run_ref, variables={"team": "Ops"})
    forced_id = parse_run_ref(forced_ref, ap._run_ref_keys).run_id

    middleware = airprompter(ap, slots="support.reply")
    opened = middleware._open({LANGCHAIN_KEY: forced_ref}, None)
    assert opened.run_id != forced_id, "LangChain: a checkpoint holding a forced reference resumes nothing"
    opened.end()
    inside = testing(ap).run({"support.reply": "ver_1"}, lambda: (middleware._open({LANGCHAIN_KEY: forced_ref}, None), ap.current_run()), variables={"team": "Ops"})
    assert inside[0] is inside[1], "LangChain: inside a forced run the hook gets the forced run"

    capability = AirPrompter(ap, slots="support.reply")
    held = ModelResponse(parts=[ToolCallPart(tool_name="lookup", args={})], metadata={PYDANTIC_KEY: forced_ref})
    seen: dict = {}

    async def handler():
        seen["run_id"] = ap.current_run().run_id
        return "ok"

    from types import SimpleNamespace

    asyncio.run(capability.wrap_run(SimpleNamespace(messages=[held]), handler=handler))
    assert seen["run_id"] != forced_id, "pydantic-ai: a history holding a forced reference resumes nothing"
    ap.stop()


def test_a_forced_runs_render_observed_outside_the_run_is_never_counted(state_dir):
    from concurrent.futures import ThreadPoolExecutor

    plane = FakeControlPlane(SCOPE)
    checks = [{"kind": "must_not_match", "name": "no-guarantee", "pattern": "guaranteed", "flags": "i"}]
    plane.promote([{**plane.slot(tag="support.reply", text="ACTIVE for {{team}}", variables=VARIABLES, version_id="ver_1"), "outputChecks": checks}, plane.slot(tag="docs.flow", text="flow", version_id="wf_1", steps=[{"text": "Step for {{doc}}", "versionId": "step_v1"}], variables=[{"name": "doc", "required": True, "trust": "operator"}])])
    ap = start(plane, state_dir, golden=GoldenOptions(invoke=lambda call: "nope"), telemetry={"sink": "memory"})
    plane.promote([{**candidate(plane), "outputChecks": checks}, plane.slot(tag="docs.flow", text="flow", version_id="wf_1", steps=[{"text": "Step for {{doc}}", "versionId": "step_v1"}], variables=[{"name": "doc", "required": True, "trust": "operator"}])])
    ap.sync_now()
    response = lambda: {"choices": [{"message": {"content": "refund guaranteed"}, "finish_reason": "stop"}], "usage": {"prompt_tokens": 5, "completion_tokens": 6}}
    from types import SimpleNamespace

    from airprompter_agent.frameworks.openai import instrument

    reply = lambda **params: SimpleNamespace(choices=[SimpleNamespace(finish_reason="stop", message=SimpleNamespace(role="assistant", content="refund guaranteed"))], usage=SimpleNamespace(prompt_tokens=1, completion_tokens=1))
    openai = instrument(ap, SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=reply))))

    def inside() -> tuple:
        rendered = ap.prompt("support.reply").render(team="Ops")
        with ThreadPoolExecutor(1) as pool:  # a pool thread does not carry the run's context
            pool.submit(lambda: ap.observe(rendered, response)).result()
        return rendered, ap.workflow("docs.flow")

    for version in ("ver_2", "ver_1"):  # a staged candidate, and the active version
        rendered, flow = testing(ap).run({"support.reply": version}, inside, variables={"team": "Ops"})
        assert is_forced_run_ref(parse_run_ref(rendered.run_ref, ap._run_ref_keys))
        ap.observe(rendered, response)  # after the forced run ended
        assert ap.checks(rendered, "refund guaranteed")["failed"] == 1, "the checks still run for the caller"
        with pytest.raises(Exception):
            flow.render_step(flow.steps[0].step_id, {})  # a missing variable after the run ended
        with ap.attribute(rendered):  # a real instrumented client's call, attributed to the forced render after the run
            attribution = ap.current_attribution()
            assert attribution.forced is True
            openai.chat.completions.create(model="claude-sonnet-5", messages=[])
            ap.observe(attribution, response)
            ap.checks(attribution, "refund guaranteed")
            with ap.attribute(attribution):  # nested, from the attribution itself
                openai.chat.completions.create(model="claude-sonnet-5", messages=[])
        with ap.attribute(flow.steps[0]):
            openai.chat.completions.create(model="claude-sonnet-5", messages=[])
    # Control: a production render on the same agent still writes its run row, once.
    production = ap.prompt("support.reply").render(team="Ops")
    with ap.attribute(production):
        openai.chat.completions.create(model="claude-sonnet-5", messages=[])
    ap.stop()
    rows = [r for r in ap.drain_memory_sink() if r.get("type") == "window"]
    assert [(r["versionId"], r.get("count")) for r in rows if r.get("count") or r.get("errorClass")] == [("ver_1", 1)], "only the production call: no run or error row from a forced run's render"
    assert all(not r.get("checks") or r.get("count") for r in rows), "no check counts from a forced run's render"


def test_a_forced_render_observed_inside_a_production_run_is_never_folded_into_its_row(state_dir):
    import datetime as dt
    from types import SimpleNamespace

    from airprompter_agent.frameworks.litellm import AirPrompterLiteLLMCallback, litellm_metadata
    from airprompter_agent.frameworks.openai import instrument

    flow_slot = lambda: plane.slot(tag="docs.flow", text="flow", version_id="wf_1", steps=[{"text": "Step for {{doc}}", "versionId": "step_v1"}], variables=[{"name": "doc", "required": True, "trust": "operator"}])
    plane = FakeControlPlane(SCOPE)
    plane.promote([plane.slot(tag="support.reply", text="ACTIVE for {{team}}", variables=VARIABLES, version_id="ver_1"), flow_slot()])
    ap = start(plane, state_dir, golden=GoldenOptions(invoke=lambda call: "nope"), telemetry={"sink": "memory"})
    plane.promote([candidate(plane), flow_slot()])
    ap.sync_now()
    big = lambda **_: SimpleNamespace(choices=[SimpleNamespace(finish_reason="stop", message=SimpleNamespace(role="assistant", content="x"))], usage=SimpleNamespace(prompt_tokens=1000, completion_tokens=7))
    small = {"choices": [{"message": {"content": "x"}, "finish_reason": "stop"}], "usage": {"prompt_tokens": 5, "completion_tokens": 6}}
    openai = instrument(ap, SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=big))))
    forced, forced_flow = testing(ap).run({"support.reply": "ver_2"}, lambda: (ap.prompt("support.reply").render(team="Ops"), ap.workflow("docs.flow")), variables={"team": "Ops"})
    callback = AirPrompterLiteLLMCallback(ap)
    start_at = dt.datetime(2026, 9, 12, 14, 3, 10)
    with ap.run(subject="user-1", variables={"team": "Ops"}):
        production = ap.prompt("support.reply").render(team="Ops")
        ap.observe(production, lambda: small)
        ap.observe(forced, lambda: big())  # a forced render cached from a golden or testing run, used in a production request
        with ap.attribute(forced):
            openai.chat.completions.create(model="claude-sonnet-5", messages=[])
        step = ap.workflow("docs.flow").steps[0]
        callback.log_success_event({"model": step.model, "litellm_params": {"metadata": litellm_metadata(step)}}, {"usage": {"prompt_tokens": 5, "completion_tokens": 6}}, start_at, start_at + dt.timedelta(milliseconds=5))
        callback.log_success_event({"model": forced_flow.steps[0].model, "litellm_params": {"metadata": litellm_metadata(forced_flow.steps[0])}}, {"usage": {"prompt_tokens": 1000, "completion_tokens": 7}}, start_at, start_at + dt.timedelta(milliseconds=5))
    ap.stop()
    rows = [r for r in ap.drain_memory_sink() if r.get("type") == "window" and r.get("count")]
    assert sorted((r["tag"], r["versionId"], r["count"], r.get("modelCalls"), r["tokens"]["input"]) for r in rows) == [("docs.flow", "wf_1", 1, 1, 5), ("support.reply", "ver_1", 1, 1, 5)], "the production run's rows hold only its own calls"
