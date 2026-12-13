"""Golden sets (T34, 5-D): known inputs with the properties a right answer has,
run against the pinned model on the customer's own key before a staged
release activates (``protocol/golden-sets.md``).

The set is a payload the manifest slot references (``goldenSet.contentHash``),
encrypted at rest like the prompt it exercises. Each case is a set of variable
values, optionally the user's message (``input``, 0.4.7), and a list of
expectations in the output-check grammar (checks.md), so the same evaluator
the runtime already runs inside ``observe()`` decides a case. A set may ask for
each case to run ``repeats`` times (0.4.7): the case passes only when every
repeat passes (pass^k). The customer supplies the model call (``invoke``);
nothing here talks to a provider. Only counts leave the host: ``goldenPass`` on
the arm's window, one per case, and the apply decision.

Example::

    golden_set = parse_golden_set(payloads[slot["goldenSet"]["contentHash"]], slot["goldenSet"])   # the slot's reference pins setId, case count and repeats
    report = run_golden_set(slot=slot, arm="none", text=prompt_text, golden_set=golden_set,
                            invoke=lambda call: my_model(call.text, model=call.model))           # the customer's call; returns the output text
    report.meets_threshold          # pass_bps >= the set's minPassBps, counting a case only when every repeat passed
    golden_reports_meet([report])   # the apply decision over every staged slot
"""

from __future__ import annotations

import re
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any, Callable, Mapping, Optional, Sequence, TypeVar, Union

from .._util import parse_json
from ..checks import estimate_tokens, evaluate_checks
from ..protocol.assignment import servable_pins
from ..render.template import Delimiters, render_template

GOLDEN_SET_FORMAT = "airprompter-golden-set"
GOLDEN_SET_VERSION = 1
GOLDEN_MAX_CASES = 50
GOLDEN_MAX_EXPECTATIONS = 8
#: 0.4.7: a case runs at most this many times; a writer omits ``repeats`` for once.
GOLDEN_MAX_REPEATS = 5
#: 0.4.7: a case's ``input`` is bounded like a variable value.
GOLDEN_MAX_INPUT = 4096
#: Cases run this many at a time by default; the customer's rate limits are the real bound.
GOLDEN_DEFAULT_CONCURRENCY = 4

_CASE_ID = re.compile(r"^[a-z0-9]+(?:[._-][a-z0-9]+)*$")
_VARIABLE_NAME = re.compile(r"^[a-zA-Z0-9_.-]{1,64}$")

T = TypeVar("T")


class GoldenSetError(Exception):
    """The payload is not a golden set: ``reason`` is one of not_json, not_a_golden_set, case_invalid, reference_mismatch."""

    def __init__(self, reason: str, message: str):
        super().__init__(message)
        self.reason = reason


def _whole(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def golden_repeats_of(golden: Mapping[str, Any]) -> Any:
    """How many times each case of a set (or the pin naming it) runs: ``repeats``, else once. A malformed pin value comes
    back as it is, so it never equals the payload's (``reference_mismatch``), as in the TypeScript twin."""
    repeats = golden.get("repeats")
    return 1 if repeats is None else repeats


def _same_repeats(a: Any, b: Any) -> bool:
    return type(a) is type(b) and a == b


def parse_golden_set(data: bytes, reference: Optional[Mapping[str, Any]] = None) -> dict[str, Any]:
    """The payload's bytes as a set: shape only (the checks themselves are validated when evaluated)."""
    try:
        doc = parse_json(data.decode("utf-8"))
    except (ValueError, UnicodeDecodeError) as error:
        raise GoldenSetError("not_json", "golden set payload is not JSON") from error
    if not isinstance(doc, dict) or doc.get("format") != GOLDEN_SET_FORMAT or doc.get("version") != GOLDEN_SET_VERSION or not isinstance(doc.get("setId"), str) or not isinstance(doc.get("cases"), list):
        raise GoldenSetError("not_a_golden_set", "golden set payload has the wrong shape")
    floor = doc.get("minPassBps")
    if not _whole(floor) or floor < 0 or floor > 10000:
        raise GoldenSetError("not_a_golden_set", "minPassBps is not in 0…10000")
    if "repeats" in doc and (not _whole(doc["repeats"]) or doc["repeats"] < 2 or doc["repeats"] > GOLDEN_MAX_REPEATS):
        raise GoldenSetError("not_a_golden_set", f"repeats is not in 2…{GOLDEN_MAX_REPEATS} (omit it for once)")
    cases = doc["cases"]
    if len(cases) < 1 or len(cases) > GOLDEN_MAX_CASES:
        raise GoldenSetError("not_a_golden_set", f"a golden set carries 1…{GOLDEN_MAX_CASES} cases")
    seen: set[str] = set()
    for entry in cases:
        case_id = entry.get("caseId") if isinstance(entry, dict) else None
        if not isinstance(case_id, str) or not _CASE_ID.match(case_id) or case_id in seen:
            raise GoldenSetError("case_invalid", "a case id is missing, malformed or repeated")
        seen.add(case_id)
        variables = entry.get("variables")
        if not isinstance(variables, dict):
            raise GoldenSetError("case_invalid", f"{case_id}: variables is not an object")
        for name, value in variables.items():
            if not isinstance(name, str) or not _VARIABLE_NAME.match(name) or not isinstance(value, str):
                raise GoldenSetError("case_invalid", f"{case_id}: variable {name} is not a named string")
        if "input" in entry:
            text = entry["input"]
            # Characters (code points), as the schema and the TypeScript twin count them.
            if not isinstance(text, str) or not 1 <= len(text) <= GOLDEN_MAX_INPUT:
                raise GoldenSetError("case_invalid", f"{case_id}: input is not a string of 1…{GOLDEN_MAX_INPUT} characters")
        expect = entry.get("expect")
        if not isinstance(expect, list) or len(expect) < 1 or len(expect) > GOLDEN_MAX_EXPECTATIONS:
            raise GoldenSetError("case_invalid", f"{case_id}: 1…{GOLDEN_MAX_EXPECTATIONS} expectations")
        names: set[str] = set()
        for check in expect:
            name = check.get("name") if isinstance(check, dict) else None
            if not isinstance(name, str) or not isinstance(check.get("kind"), str) or name in names:
                raise GoldenSetError("case_invalid", f"{case_id}: an expectation is missing its kind or name, or repeats a name")
            names.add(name)
    if reference is not None and (reference.get("setId") != doc["setId"] or reference.get("cases") != len(cases)):
        raise GoldenSetError("reference_mismatch", f"the manifest names {reference.get('setId')} with {reference.get('cases')} cases; the payload is {doc['setId']} with {len(cases)}")
    # 0.4.7: the pin's repeats and the payload's are one number; absent on both is once.
    if reference is not None and not _same_repeats(golden_repeats_of(reference), golden_repeats_of(doc)):
        raise GoldenSetError("reference_mismatch", f"the manifest runs {reference.get('setId')} {golden_repeats_of(reference)} time(s); the payload says {golden_repeats_of(doc)}")
    return doc


#: How a runner opens a run forced to the version under test for one repeat of a case: ``(case_id, variables, repeat, fn)``.
GoldenRunOpener = Callable[[str, Mapping[str, str], int, Callable[[], Any]], Any]


def _call_fn(_case_id: str, _variables: Mapping[str, str], _repeat: int, fn: Callable[[], Any]) -> Any:
    return fn()


@dataclass(frozen=True)
class GoldenInvocation:
    """What the customer's model call receives: the rendered prompt and the facts around it. Never stored by the SDK."""

    tag: str
    case_id: str
    #: The slot's text rendered with the case's variables — the prompt the pinned model is asked.
    text: str
    model: str
    arm: str
    variables: Mapping[str, str]
    #: The slot's inference settings — the call is made as production makes it, or the gate measures something else.
    inference: Optional[Mapping[str, Any]] = None
    #: 0.4.7: the case's user message, when it carries one: an agent whose prompt is its system message answers this.
    input: Optional[str] = None
    #: 0.4.7: the version under test for this slot (the pin from the release under test, staged or active).
    version_id: str = ""
    #: 0.4.7: which run of the case this is, 1-based, up to the set's ``repeats``.
    repeat: int = 1
    _open_run: GoldenRunOpener = field(default=_call_fn, repr=False, compare=False)

    def run(self, fn: Callable[[], T]) -> T:
        """0.4.7: run the whole agent on the version under test. Opens a run forced to ``version_id`` for this slot, with
        the case's variables; inside ``fn``, framework middleware calling ``session.place(tag)`` gets that version, staged
        or active. The run ends when ``fn`` returns and writes no run row: a golden run is not a run. Tools run for real
        unless the agent ``fn`` calls was built with stand-ins. Optional to use: ``invoke`` as one model call keeps working."""
        return self._open_run(self.case_id, self.variables, self.repeat, fn)


#: The customer's model call: the output text, or ``{"text": …, "output_tokens": …}`` (a length band uses the count).
GoldenInvoke = Callable[[GoldenInvocation], Union[str, Mapping[str, Any]]]


@dataclass
class GoldenCaseResult:
    case_id: str
    #: Every repeat passed.
    ok: bool
    #: The expectations that failed, by name — never the output.
    failed: list[str] = field(default_factory=list)
    #: Set when the case could not be rendered or the model call raised; counted as a failure.
    error: Optional[str] = None
    #: 0.4.7: the repeat that failed (1-based), when the set repeats; a runner stops a case at its first failed repeat.
    failed_repeat: Optional[int] = None


@dataclass
class GoldenReport:
    tag: str
    arm: str
    set_id: str
    model: str
    cases: int
    #: Cases that passed every repeat.
    passed: int
    failed: int
    #: floor(passed / cases × 10000).
    pass_bps: int
    min_pass_bps: int
    #: pass_bps ≥ min_pass_bps.
    meets_threshold: bool
    results: list[GoldenCaseResult] = field(default_factory=list)
    #: 0.4.7: how many times each case ran (at most; a case stops at its first failed repeat).
    repeats: int = 1

    def summary(self) -> dict[str, Any]:
        return {"tag": self.tag, "arm": self.arm, "cases": self.cases, "passed": self.passed, "minPassBps": self.min_pass_bps, "repeats": self.repeats}


def pass_bps_of(passed: int, cases: int) -> int:
    return (passed * 10000) // cases if cases > 0 else 0


def run_golden_set(
    *,
    slot: Mapping[str, Any],
    arm: str,
    text: str,
    golden_set: Mapping[str, Any],
    invoke: GoldenInvoke,
    concurrency: Optional[int] = None,
    delimiters: Optional[Delimiters] = None,
    on_case: Optional[Callable[[GoldenCaseResult], None]] = None,
    open_run: Optional[GoldenRunOpener] = None,
) -> GoldenReport:
    """Run every case ``repeats`` times: render the slot's text with the case's variables (the same fencing as
    ``prompt().render()``), ask the customer's model, evaluate the case's expectations on the answer. A case passes only
    when every repeat passes; its remaining repeats are skipped after the first failure. A repeat whose render or call
    raises fails with the error's class (never its text). Cases run ``concurrency`` at a time; a case's repeats run one
    after another. ``open_run`` (the facade's) is what ``invocation.run`` opens: a run forced to the version under test."""
    cases: Sequence[Mapping[str, Any]] = golden_set["cases"]
    repeats = golden_repeats_of(golden_set)
    if not isinstance(slot.get("versionId"), str) or not slot["versionId"]:
        raise ValueError("run_golden_set: the slot names no versionId (the version under test)")
    opener = open_run or _call_fn

    def once(entry: Mapping[str, Any], repeat: int) -> tuple[list[str], Optional[str]]:
        try:
            rendered = render_template(tag=slot["tag"], text=text, variables=slot.get("variables", []), values=entry["variables"], delimiters=delimiters)
            answer = invoke(GoldenInvocation(tag=slot["tag"], case_id=entry["caseId"], text=rendered, model=slot["model"], arm=arm, variables=entry["variables"], inference=slot.get("inference"), input=entry.get("input"), version_id=slot["versionId"], repeat=repeat, _open_run=opener))
            if isinstance(answer, str):
                output_text, output_tokens = answer, None
            else:
                output_text = str(answer.get("text", ""))
                tokens = answer.get("output_tokens", answer.get("outputTokens"))
                output_tokens = tokens if _whole(tokens) else None
            outcome = evaluate_checks(entry["expect"], output_text, output_tokens if output_tokens is not None else estimate_tokens(output_text))
            return [r["name"] for r in outcome["results"] if r["verdict"] == "fail"], None
        except Exception as error:  # noqa: BLE001 — a class of failure is reported, never the text
            return [], type(error).__name__

    def one(entry: Mapping[str, Any]) -> GoldenCaseResult:
        result = GoldenCaseResult(case_id=entry["caseId"], ok=True)
        for repeat in range(1, repeats + 1):
            failed, error = once(entry, repeat)
            if error is None and not failed:
                continue
            # pass^k: one failed repeat fails the case, so the rest would not change it.
            result = GoldenCaseResult(case_id=entry["caseId"], ok=False, failed=failed, error=error, failed_repeat=repeat if repeats > 1 else None)
            break
        if on_case:
            on_case(result)
        return result

    width = max(1, min(concurrency or GOLDEN_DEFAULT_CONCURRENCY, len(cases)))
    if width == 1:
        results = [one(entry) for entry in cases]
    else:
        with ThreadPoolExecutor(max_workers=width) as pool:
            results = list(pool.map(one, cases))
    passed = sum(1 for r in results if r.ok)
    bps = pass_bps_of(passed, len(results))
    return GoldenReport(
        tag=slot["tag"],
        arm=arm,
        set_id=golden_set["setId"],
        model=slot["model"],
        cases=len(results),
        passed=passed,
        failed=len(results) - passed,
        pass_bps=bps,
        min_pass_bps=golden_set["minPassBps"],
        meets_threshold=bps >= golden_set["minPassBps"],
        results=results,
        repeats=repeats,
    )


def golden_reports_meet(reports: Sequence[GoldenReport]) -> bool:
    """The runtime's decision over every report of a staged release: all thresholds met. No reports meets."""
    return all(report.meets_threshold for report in reports)


def manifest_has_golden(manifest: Mapping[str, Any]) -> bool:
    """T34: whether any slot (its variant pins, or an arm override) of a manifest carries a golden set."""
    return any(pin.get("goldenSet") for pin, _arm in servable_pins(manifest["payload"]))
