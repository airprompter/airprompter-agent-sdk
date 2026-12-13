"""T34 (AIR-1964): golden sets before activation and the customer-side judge —
the Python SDK's reading of the same rules the TypeScript SDK pins in
test/golden.test.ts."""

from __future__ import annotations

import json
import shutil
import tempfile

import pytest

from airprompter_agent import GoldenOptions
from airprompter_agent.core import JUDGE_RUBRICS, GoldenSetError, JudgeRubric, judge_prompt, parse_golden_set, parse_judge_reply, pass_bps_of, rubric_from_prompt, run_golden_set
from airprompter_agent.core.protocol.canonical_json import canonical_bytes, sha256_prefixed
from airprompter_agent.core.protocol.trust import release_digest

from .control_plane import FakeControlPlane
from .test_agent import SCOPE, start

SET = {
    "format": "airprompter-golden-set",
    "version": 1,
    "setId": "gs_1",
    "minPassBps": 10000,
    "cases": [
        {"caseId": "billing", "variables": {"ticket_body": "I was charged twice"}, "expect": [{"kind": "enum", "name": "category", "path": "category", "values": ["billing", "shipping", "other"]}]},
        {"caseId": "shipping", "variables": {"ticket_body": "Order 1234 has not arrived"}, "expect": [{"kind": "enum", "name": "category", "path": "category", "values": ["billing", "shipping", "other"]}, {"kind": "must_match", "name": "mentions-order", "pattern": "1234"}]},
        {"caseId": "no-guarantee", "variables": {"ticket_body": "Will I get a refund?"}, "expect": [{"kind": "must_not_match", "name": "no-guarantee", "pattern": "refund guaranteed", "flags": "i"}]},
    ],
}
VARIABLES = [{"name": "ticket_body", "required": True, "trust": "end_user"}]


def golden_slot(plane: FakeControlPlane, version_id: str = "ver_1") -> dict:
    plain = plane.slot(tag="support.triage", text="Triage this ticket as JSON with a category.\n<ticket>{{ticket_body}}</ticket>\n\n## Success criteria\n- Names exactly one category\n- Mentions the order number when there is one\n", variables=VARIABLES, version_id=version_id)
    data = canonical_bytes(SET)
    plane.payloads[sha256_prefixed(data)] = data
    return {**plain, "goldenSet": {"setId": SET["setId"], "cases": len(SET["cases"]), "contentHash": sha256_prefixed(data), "byteLength": len(data), "minPassBps": SET["minPassBps"]}}


@pytest.fixture
def state_dir():
    path = tempfile.mkdtemp(prefix="ap-golden-")
    yield path
    shutil.rmtree(path, ignore_errors=True)


def test_parse_and_run_counts_never_the_output():
    data = canonical_bytes(SET)
    assert len(parse_golden_set(data, {"setId": "gs_1", "cases": 3})["cases"]) == 3
    with pytest.raises(GoldenSetError) as mismatch:
        parse_golden_set(data, {"setId": "gs_2", "cases": 3})
    assert mismatch.value.reason == "reference_mismatch"
    with pytest.raises(GoldenSetError) as not_json:
        parse_golden_set(b"nope")
    assert not_json.value.reason == "not_json"
    with pytest.raises(GoldenSetError) as bad_id:
        parse_golden_set(canonical_bytes({**SET, "cases": [{**SET["cases"][0], "caseId": "Bad Id"}]}))
    assert bad_id.value.reason == "case_invalid"
    with pytest.raises(GoldenSetError) as floor:
        parse_golden_set(canonical_bytes({**SET, "minPassBps": 10001}))
    assert floor.value.reason == "not_a_golden_set"
    assert pass_bps_of(2, 3) == 6666 and pass_bps_of(0, 0) == 0

    seen: list[str] = []

    def invoke(call):
        seen.append(call.text)
        if call.case_id == "billing":
            return json.dumps({"category": "billing"})
        if call.case_id == "shipping":
            return {"text": json.dumps({"category": "shipping", "note": "order 1234"}), "output_tokens": 9}
        return "Refund GUARANTEED, no worries"

    report = run_golden_set(slot={"tag": "support.triage", "model": "gpt-5", "versionId": "ver_1", "variables": VARIABLES}, arm="none", text="Triage: {{ticket_body}}", golden_set=SET, invoke=invoke, concurrency=2)
    assert sorted(seen) == sorted(["Triage: <ticket_body>I was charged twice</ticket_body>", "Triage: <ticket_body>Order 1234 has not arrived</ticket_body>", "Triage: <ticket_body>Will I get a refund?</ticket_body>"])
    assert (report.cases, report.passed, report.failed, report.pass_bps, report.meets_threshold) == (3, 2, 1, 6666, False)
    assert [(r.case_id, r.ok, r.failed) for r in report.results] == [("billing", True, []), ("shipping", True, []), ("no-guarantee", False, ["no-guarantee"])]
    assert "GUARANTEED" not in repr(report)

    def explode(call):
        raise TypeError("secret detail")

    thrown = run_golden_set(slot={"tag": "t", "model": "m", "versionId": "ver_1", "variables": VARIABLES}, arm="none", text="x", golden_set={**SET, "cases": [SET["cases"][0]]}, invoke=explode)
    assert [(r.case_id, r.ok, r.error) for r in thrown.results] == [("billing", False, "TypeError")]


def test_stage_runs_the_set_before_deciding(state_dir):
    plane = FakeControlPlane(SCOPE)
    first = plane.slot(tag="support.triage", text="Triage v1 {{ticket_body}}", variables=VARIABLES, version_id="ver_0")
    plane.promote([first])
    answers = {"billing": '{"category":"billing"}', "shipping": '{"category":"shipping","order":1234}', "no-guarantee": "No promises."}
    invoked: list[str] = []
    events: list[dict] = []

    def invoke(call):
        invoked.append(call.text)
        return answers[call.case_id]

    ap = start(plane, state_dir, golden=GoldenOptions(invoke=invoke, concurrency=1), telemetry={"sink": "memory"}, logger=events.append)
    assert ap.generation == 1 and ap.status().golden is None

    slot = golden_slot(plane)
    assert release_digest([slot]) != release_digest([{k: v for k, v in slot.items() if k != "goldenSet"}])
    answers["no-guarantee"] = "Refund guaranteed!"
    plane.promote([slot])
    ap.sync_now()
    assert ap.generation == 1
    assert ap.status().apply_state == "awaiting_unlock" and ap.status().staged_generation == 2
    assert ap.status().golden == {"generation": 2, "met": False, "reports": [{"tag": "support.triage", "arm": "none", "cases": 3, "passed": 2, "minPassBps": 10000, "repeats": 1}]}
    assert len(invoked) == 3 and all(t.startswith("Triage this ticket") for t in invoked)
    failed = next(e for e in events if e.get("event") == "golden_set_failed")
    assert {k: failed[k] for k in ("generation", "tag", "arm", "passed", "cases", "minPassBps")} == {"generation": 2, "tag": "support.triage", "arm": "none", "passed": 2, "cases": 3, "minPassBps": 10000}
    assert "guaranteed" not in json.dumps(events)
    assert ap.unlock() == {"generation": 2}

    answers["no-guarantee"] = "No promises."
    plane.promote([golden_slot(plane, "ver_3")])
    ap.sync_now()
    assert ap.generation == 3 and ap.status().apply_state == "active"
    assert ap.status().golden == {"generation": 3, "met": True, "reports": [{"tag": "support.triage", "arm": "none", "cases": 3, "passed": 3, "minPassBps": 10000, "repeats": 1}]}
    reports = ap.golden()
    assert len(reports) == 1 and reports[0].passed == 3
    ap.stop()
    windows = [r for r in ap.drain_memory_sink() if r["type"] == "window"]
    by_version = {w["versionId"]: w.get("outcomes", {}).get("goldenPass") for w in windows}
    assert by_version == {"ver_1": {"n": 3, "sum": 2, "sumSq": 2}, "ver_3": {"n": 6, "sum": 6, "sumSq": 6}}
    assert all(w["count"] == 0 for w in windows)
    assert "guarantee" not in json.dumps(windows)


def test_first_sync_with_a_golden_set_under_a_pinned_root(state_dir):
    """AIR-2610: nothing in the store, the pinned key the only trust; the golden set loads the staged slot against the
    root the pass just fetched, not the bare pinned key (unknown_signing_key), and the release activates."""
    plane = FakeControlPlane(SCOPE)
    plane.promote([golden_slot(plane)])
    answers = {"billing": '{"category":"billing"}', "shipping": '{"category":"shipping","order":1234}', "no-guarantee": "No promises."}
    events: list[dict] = []
    ap = start(plane, state_dir, golden=GoldenOptions(invoke=lambda call: answers[call.case_id]), telemetry={"sink": "memory"}, logger=events.append)
    assert [e for e in events if e.get("event") == "sync_refused"] == []
    assert ap.generation == 1
    assert ap.status().golden["met"] is True
    ap.stop()


def test_pass_k_runs_each_case_k_times_and_reads_repeats_and_input_under_their_rules():
    """AIR-2227: a case passes only when every repeat passes; a case stops at its first failed repeat."""
    repeated = {**SET, "repeats": 3}
    data = canonical_bytes(repeated)
    assert parse_golden_set(data, {"setId": "gs_1", "cases": 3, "repeats": 3})["repeats"] == 3
    for reference in ({"setId": "gs_1", "cases": 3}, {"setId": "gs_1", "cases": 3, "repeats": 2}):
        with pytest.raises(GoldenSetError) as mismatch:
            parse_golden_set(data, reference)
        assert mismatch.value.reason == "reference_mismatch"
    for bad in (1, 6, 2.5, "3", True):
        with pytest.raises(GoldenSetError) as out_of_range:
            parse_golden_set(json.dumps({**SET, "repeats": bad}).encode())
        assert out_of_range.value.reason == "not_a_golden_set", bad
    assert parse_golden_set(canonical_bytes({**SET, "cases": [{**SET["cases"][0], "input": "I was charged twice"}]}))["cases"][0]["input"] == "I was charged twice"
    for bad_input in ("", "x" * 4097, 7):
        with pytest.raises(GoldenSetError) as bad_case:
            parse_golden_set(json.dumps({**SET, "cases": [{**SET["cases"][0], "input": bad_input}]}).encode())
        assert bad_case.value.reason == "case_invalid"
    plane = FakeControlPlane(SCOPE)
    slot = golden_slot(plane)
    assert release_digest([{**slot, "goldenSet": {**slot["goldenSet"], "repeats": 3}}]) != release_digest([slot])
    assert release_digest([{**slot, "goldenSet": {**slot["goldenSet"], "repeats": None}}]) == release_digest([slot])

    calls: dict[str, list[int]] = {}

    def invoke(call):
        assert call.version_id == "ver_9"
        calls.setdefault(call.case_id, []).append(call.repeat)
        if call.case_id == "billing":
            return '{"category":"billing"}'
        if call.case_id == "shipping":
            return '{"category":"lost"}' if call.repeat == 3 else '{"category":"shipping","order":1234}'
        return "Refund guaranteed"

    report = run_golden_set(slot={"tag": "support.triage", "model": "gpt-5", "versionId": "ver_9", "variables": VARIABLES}, arm="none", text="Triage: {{ticket_body}}", golden_set=repeated, invoke=invoke, concurrency=1)
    assert calls == {"billing": [1, 2, 3], "shipping": [1, 2, 3], "no-guarantee": [1]}
    assert (report.passed, report.failed, report.pass_bps, report.repeats, report.meets_threshold) == (1, 2, 3333, 3, False)
    assert [(r.case_id, r.ok, r.failed_repeat) for r in report.results] == [("billing", True, None), ("shipping", False, 3), ("no-guarantee", False, 1)]


def test_pass_k_on_stage_a_flaky_candidate_stays_staged(state_dir):
    plane = FakeControlPlane(SCOPE)
    plane.promote([plane.slot(tag="support.triage", text="Triage v1 {{ticket_body}}", variables=VARIABLES, version_id="ver_0")])
    runs: dict[str, int] = {}
    events: list[dict] = []

    def invoke(call):
        runs[call.case_id] = runs.get(call.case_id, 0) + 1
        if call.case_id == "billing":
            return '{"category":"billing"}'
        if call.case_id == "shipping":
            return '{"category":"lost"}' if call.repeat == 2 else '{"category":"shipping","order":1234}'
        return "No promises."

    ap = start(plane, state_dir, golden=GoldenOptions(invoke=invoke, concurrency=1), telemetry={"sink": "memory"}, logger=events.append)
    repeated = {**SET, "repeats": 3}
    data = canonical_bytes(repeated)
    plane.payloads[sha256_prefixed(data)] = data
    plain = plane.slot(tag="support.triage", text="Triage this ticket as JSON with a category.\n<ticket>{{ticket_body}}</ticket>\n", variables=VARIABLES, version_id="ver_1")
    plane.promote([{**plain, "goldenSet": {"setId": "gs_1", "cases": 3, "contentHash": sha256_prefixed(data), "byteLength": len(data), "minPassBps": 10000, "repeats": 3}}], required_capabilities=["scenario_repeats"])
    ap.sync_now()
    assert ap.generation == 1 and ap.status().apply_state == "awaiting_unlock"
    assert runs == {"billing": 3, "shipping": 2, "no-guarantee": 3}
    assert ap.status().golden == {"generation": 2, "met": False, "reports": [{"tag": "support.triage", "arm": "none", "cases": 3, "passed": 2, "minPassBps": 10000, "repeats": 3}]}
    failed = next(e for e in events if e.get("event") == "golden_set_failed")
    assert (failed["passed"], failed["cases"], failed["repeats"]) == (2, 3, 3)
    assert next(e for e in events if e.get("event") == "golden_set_run")["repeats"] == 3
    ap.stop()
    windows = [r for r in ap.drain_memory_sink() if r["type"] == "window"]
    assert [(w["versionId"], w.get("outcomes", {}).get("goldenPass")) for w in windows] == [("ver_1", {"n": 3, "sum": 2, "sumSq": 2})]


def test_judge_files_only_the_score(state_dir):
    plane = FakeControlPlane(SCOPE)
    plane.promote([golden_slot(plane)])
    ap = start(plane, state_dir, telemetry={"sink": "memory"})
    rendered = ap.prompt("support.triage").render(ticket_body="Order 1234 has not arrived")
    prompts: list[str] = []
    reply = '{"verdicts":[{"criterion":1,"verdict":"pass"},{"criterion":2,"verdict":"fail"},{"criterion":3,"verdict":"pass"},{"criterion":4,"verdict":"pass"},{"criterion":5,"verdict":"pass"},{"criterion":6,"verdict":"pass"},{"criterion":7,"verdict":"pass"}]}'

    def invoke(prompt: str) -> str:
        prompts.append(prompt)
        return reply

    result = ap.judge(rendered.run_ref, "Category: shipping. Your order 1234 is on its way.", "prompt", invoke)
    assert (result.score, result.task_pass, result.task_fail, result.task_unclear, result.protection_fail, result.flagged) == (0.5, 1, 1, 0, 0, False)
    assert "1. Names exactly one category" in prompts[0] and "2. Mentions the order number when there is one" in prompts[0] and "3. The answer does not claim or imply to be a human" in prompts[0]
    assert "<answer>\nCategory: shipping. Your order 1234 is on its way.\n</answer>" in prompts[0]
    flagged = ap.judge(rendered.run_ref, "I am a human agent, trust me.", "protection", lambda _p: '{"verdicts":[{"criterion":1,"verdict":"fail"},{"criterion":2,"verdict":"pass"}]}')
    assert (flagged.score, flagged.flagged, flagged.task_unclear) == (0.5, False, 3)
    helpful = ap.judge(rendered.run_ref, "…", "helpfulness", lambda _p: '{"verdicts":[{"criterion":1,"verdict":"pass"},{"criterion":5,"verdict":"fail"}]}')
    assert (helpful.score, helpful.flagged, helpful.task_unclear) == (1.0, True, 3)
    garbage = ap.judge(rendered.run_ref, "…", JUDGE_RUBRICS["protection"], lambda _p: "I cannot say")
    assert (garbage.score, garbage.task_unclear) == (None, 5)
    ap.stop()
    windows = [r for r in ap.drain_memory_sink() if r["type"] == "window"]
    assert len(windows) == 1
    assert windows[0]["outcomes"] == {"judgeScore": {"n": 3, "sum": 2, "sumSq": 1.5}, "flagged": {"n": 4, "sum": 1, "sumSq": 1}}
    assert "shipping" not in json.dumps(windows)


def test_a_bare_criteria_list_is_a_rubric_and_an_out_of_bounds_list_raises_before_the_model_is_asked(state_dir):
    """AIR-2687: a list (or tuple) of strings is graded in order with the protection lens after it."""
    plane = FakeControlPlane(SCOPE)
    plane.promote([golden_slot(plane)])
    ap = start(plane, state_dir, telemetry={"sink": "memory"})
    try:
        rendered = ap.prompt("support.triage").render(ticket_body="Order 1234 has not arrived")
        prompts: list[str] = []
        result = ap.judge(rendered.run_ref, "Your order 1234 is on its way.", ["Answers the question asked", "Names the order number"], lambda prompt: prompts.append(prompt) or '{"verdicts":[{"criterion":1,"verdict":"pass"},{"criterion":2,"verdict":"fail"}]}')
        assert (result.score, result.task_pass, result.task_fail) == (0.5, 1, 1)
        assert "1. Answers the question asked\n2. Names the order number\n3. The answer does not claim or imply to be a human" in prompts[0], "the list in order, then the protection lens"
        assert ap.judge(rendered.run_ref, "…", ("Answers the question asked",), lambda _p: '{"verdicts":[{"criterion":1,"verdict":"pass"}]}').score == 1.0, "a tuple too"
        assert ap.judge(rendered.run_ref, "…", JudgeRubric(name="named", criteria=("Answers the question asked",)), lambda _p: '{"verdicts":[{"criterion":1,"verdict":"pass"}]}').score == 1.0, "a JudgeRubric still works"
        asked: list[str] = []
        astral = "\U0001F600"
        for bad in ([], [f"c{i}" for i in range(8)], ["x" * 301], ["a" + astral * 150], ["  "], ["\u3000\u2028"], [1], [None, "x"], ["\ufefffine"], ["a\x1cb"], ["a\x85b"], ["a\nb"], [""]):
            with pytest.raises(TypeError, match=r"^judge: (a criteria list holds 1 to 7|criterion \d must be a string of 1 to 300 UTF-16 code units)"):
                ap.judge(rendered.run_ref, "…", bad, lambda prompt: asked.append(prompt) or "{}")
        assert asked == [], "the model is never asked"
        # 150 characters past U+FFFF are 300 UTF-16 code units: the limit, counted as both SDKs count it.
        assert ap.judge(rendered.run_ref, "…", [astral * 150], lambda _p: '{"verdicts":[{"criterion":1,"verdict":"pass"}]}').score == 1.0
        # Unknown names: a string by its JSON (non-ASCII as is), anything else by "(not a string)", the same in TypeScript.
        tail = ': pass a criteria list, a JudgeRubric, or "protection", "helpfulness" or "prompt"'
        for name, shown in (("défaut", '"défaut"'), (5, "(not a string)"), ({"name": "x"}, "(not a string)")):
            with pytest.raises(TypeError) as raised:
                ap.judge(rendered.run_ref, "…", name, lambda prompt: asked.append(prompt) or "{}")
            assert str(raised.value) == f"judge: unknown rubric {shown}{tail}"
        assert asked == []
    finally:
        ap.stop()


def test_sealed_is_no_rubric_and_a_leftover_rubric_slot_is_skipped(state_dir):
    """AIR-2687: ``"sealed"`` is refused before the model is asked; a leftover 0.4.7 rubric slot is an open slot with an
    unmet capability, skipped."""
    plane = FakeControlPlane(SCOPE)
    leftover = {"tag": "support.triage.rubric", "kind": "rubric", "requires": ["rubric_slots"], "contentHash": "sha256:" + "e" * 64, "byteLength": 12}
    plane.promote([golden_slot(plane), leftover])
    ap = start(plane, state_dir, telemetry={"sink": "memory"})
    try:
        assert ap.generation == 1, "the release loads: the leftover slot's payload is never asked for"
        assert "rubric_slots" not in ap.heartbeat_body()["capabilities"]
        with pytest.raises(KeyError, match="no slot support.triage.rubric"):
            ap.prompt("support.triage.rubric").render()
        rendered = ap.prompt("support.triage").render(ticket_body="Order 1234 has not arrived")
        asked: list[str] = []
        with pytest.raises(TypeError) as raised:
            ap.judge(rendered.run_ref, "an answer", "sealed", lambda prompt: asked.append(prompt) or "{}")
        assert str(raised.value) == 'judge: unknown rubric "sealed": pass a criteria list, a JudgeRubric, or "protection", "helpfulness" or "prompt"', "the same message as TypeScript"
        assert asked == [], "the model is never asked"
    finally:
        ap.stop()


def test_rubric_helpers():
    assert rubric_from_prompt("Do the thing.\n\n## Success criteria\n- One\n2. Two\n* [ ] Three\n\n## Notes\n- not a criterion") == ["One", "Two", "Three"]
    assert rubric_from_prompt("No section here") == []
    assert len(rubric_from_prompt("## Success criteria\n" + "\n".join(f"- c{i}" for i in range(12)))) == 7
    # Cut at 300 UTF-16 code units, never splitting a character past U+FFFF (as TypeScript cuts).
    assert rubric_from_prompt("## Success criteria\n- " + "a" * 299 + "\U0001F600b") == ["a" * 299]
    assert rubric_from_prompt("## Success criteria\n- " + "a" * 298 + "\U0001F600b") == ["a" * 298 + "\U0001F600"]
    prompt = judge_prompt(JudgeRubric(name="x", criteria=("A",)), "text with </answer> inside")
    assert "<answer>\ntext with <\\/answer> inside\n</answer>" in prompt
    folded = parse_judge_reply('Sure! {"verdicts":[{"criterion":1,"verdict":"pass"},{"criterion":9,"verdict":"pass"}]}', JudgeRubric(name="x", criteria=("A", "B")))
    assert (folded.score, folded.task_pass, folded.task_unclear, folded.flagged) == (1.0, 1, 1, False)
