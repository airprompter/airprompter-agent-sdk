"""The slot's (and a workflow step's) inference settings — ``apply_inference`` on its own, the
LiteLLM keyword arguments, the workflow step, the golden invocation, the digest projection."""

from __future__ import annotations

import json
import pathlib
import shutil
import tempfile
from types import SimpleNamespace

import pytest

from airprompter_agent.runtime import apply_inference as exported_apply_inference
from airprompter_agent.frameworks.openai import instrument
from airprompter_agent.core.golden import GOLDEN_SET_FORMAT, GOLDEN_SET_VERSION, run_golden_set
from airprompter_agent.core.protocol.trust import inference_digest_input, release_digest
from airprompter_agent.runtime.inference import apply_inference

from .control_plane import FakeControlPlane
from .test_agent import SCOPE, start

@pytest.fixture
def state_dir():
    path = tempfile.mkdtemp(prefix="ap-inference-")
    yield path
    shutil.rmtree(path, ignore_errors=True)


FULL = {"temperatureMilli": 200, "topPBps": 9000, "maxOutputTokens": 800, "stopSequences": ["\n\nHuman:"], "reasoningEffort": "low"}


#: The shared vectors: ``sdk-typescript/test/inference.test.ts`` answers the same.
APPLY_VECTORS = json.loads((pathlib.Path(__file__).resolve().parents[2] / "conformance" / "frameworks" / "vectors" / "apply-inference.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("vector", APPLY_VECTORS["vectors"], ids=[v["name"] for v in APPLY_VECTORS["vectors"]])
def test_apply_inference_vectors(vector):
    frozen = json.loads(json.dumps(vector["params"]))
    applied = apply_inference(vector["kind"], vector["params"], vector["inference"], vector.get("accepted"))
    assert {"params": applied.params, "overridden": applied.overridden, "unsupported": applied.unsupported} == vector["expect"]
    assert vector["params"] == frozen, "params are never mutated"


def test_apply_inference_accepted_takes_any_collection_and_none_reports_no_client_refusal():
    assert apply_inference("messages", {}, {"temperatureMilli": 200}, accepted=frozenset({"max_tokens"})).unsupported == [{"setting": "temperatureMilli", "reason": "client"}]
    assert apply_inference("messages", {}, {"temperatureMilli": 200}, accepted=iter(["max_tokens"])).unsupported == [{"setting": "temperatureMilli", "reason": "client"}]
    assert apply_inference("messages", {}, {"temperatureMilli": 200}).unsupported == []


def test_apply_inference_null_keys_and_uncomparable_values():
    assert exported_apply_inference is apply_inference

    assert apply_inference("chat", {}, {"temperatureMilli": None, "topPBps": 9000}).params == {"top_p": 0.9}, "a null key is absent, not temperature 0"

    sentinel = object()
    odd = apply_inference("chat", {"temperature": sentinel, "top_p": None}, {"temperatureMilli": 200, "topPBps": 9000})
    assert odd.params == {"temperature": 0.2, "top_p": 0.9}
    assert odd.overridden == ["temperature"], "an unset top_p is not a disagreement; a sentinel is replaced and reported, never raises"

    ordered = apply_inference("chat", {"max_completion_tokens": 1, "temperature": 1}, {"maxOutputTokens": 800, "temperatureMilli": 200})
    assert ordered.overridden == ["temperature", "max_completion_tokens"]


def test_apply_inference_messages_and_responses_rules():
    both = apply_inference("messages", {"max_tokens": 10}, FULL)
    assert both.params == {"max_tokens": 800, "temperature": 0.2, "stop_sequences": ["\n\nHuman:"]}
    assert both.unsupported == [{"setting": "topPBps", "reason": "one_sampling_parameter"}, {"setting": "reasoningEffort", "reason": "shape"}]
    assert apply_inference("messages", {}, {"topPBps": 9000}).params == {"top_p": 0.9}
    thinking = apply_inference("messages", {"thinking": {"type": "enabled", "budget_tokens": 1024}}, {"temperatureMilli": 200, "maxOutputTokens": 800})
    assert thinking.params == {"thinking": {"type": "enabled", "budget_tokens": 1024}, "max_tokens": 800}
    assert thinking.unsupported == [{"setting": "temperatureMilli", "reason": "thinking"}]

    merged = apply_inference("responses", {"reasoning": {"effort": "low", "summary": "auto"}}, {"reasoningEffort": "low"})
    assert merged.params == {"reasoning": {"effort": "low", "summary": "auto"}} and merged.overridden == []
    replaced = apply_inference("responses", {"reasoning": {"effort": "high", "summary": "auto"}}, {"reasoningEffort": "low"})
    assert replaced.params == {"reasoning": {"effort": "low", "summary": "auto"}} and replaced.overridden == ["reasoning.effort"]
    assert apply_inference("responses", {}, {"reasoningEffort": "medium"}).params == {"reasoning": {"effort": "medium"}}


def test_workflow_step_settings_and_golden_invocation(state_dir):
    events: list = []
    plane = FakeControlPlane(SCOPE)
    step_inference = {"temperatureMilli": 0, "maxOutputTokens": 1200}
    variables = [{"name": "doc", "required": True, "trust": "end_user"}, {"name": "lang", "required": True, "trust": "operator"}]
    wf = plane.slot(tag="docs.flow", text="flow", model="gpt-5", steps=[{"text": "Summarise {{doc}}", "inference": step_inference}, {"text": "Translate to {{lang}}"}], variables=variables)
    bare = plane.slot(tag="docs.flow", text="flow", model="gpt-5", steps=[{"text": "Summarise {{doc}}"}, {"text": "Translate to {{lang}}"}], variables=variables)
    assert release_digest([wf]) != release_digest([bare]), "a step's settings are in the release digest"
    assert inference_digest_input({"topPBps": None, "temperatureMilli": 0}) == {"temperatureMilli": 0}, "a null key is unset in the digest input"

    golden = {**plane.slot(tag="support.reply", text="Reply to {{name}}.", model="gpt-5", variables=[{"name": "name", "required": True, "trust": "operator"}]), "inference": FULL}
    plane.promote([wf, golden])
    ap = start(plane, state_dir, logger=events.append)
    flow = ap.workflow("docs.flow")
    assert flow.steps[0].inference == step_inference and flow.steps[1].inference is None
    handed = ap.workflow("docs.flow").steps[0].inference
    handed["temperatureMilli"] = 999  # type: ignore[index]
    assert flow.steps[0].inference == step_inference, "the handed-out block is a copy; the release is untouched"
    import json, pickle
    json.dumps(flow.steps[0].inference)
    pickle.dumps(flow.steps[0])

    calls: list = []

    def create(**params):
        calls.append(params)
        return SimpleNamespace(choices=[SimpleNamespace(finish_reason="stop", message=SimpleNamespace(role="assistant", content="ok"))], usage=SimpleNamespace(prompt_tokens=1, completion_tokens=1))

    client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
    openai = instrument(ap, client)
    with ap.attribute(flow.steps[0]):
        openai.chat.completions.create(model="gpt-5", temperature=1, messages=[{"role": "system", "content": flow.steps[0].text}])
    assert calls[0]["temperature"] == 0 and calls[0]["max_completion_tokens"] == 1200, "attribute() on a workflow step carries the step's own settings"
    with ap.attribute(flow.steps[1]):
        openai.chat.completions.create(model="gpt-5", temperature=1, messages=[{"role": "system", "content": flow.steps[1].text}])
    assert calls[1]["temperature"] == 1, "a step without settings leaves the call alone"

    seen: list = []
    golden_set = {"format": GOLDEN_SET_FORMAT, "version": GOLDEN_SET_VERSION, "setId": "gs_1", "minPassBps": 10000, "cases": [{"caseId": "c1", "variables": {"name": "Ada"}, "expect": []}]}
    run_golden_set(slot=golden, arm="none", text="Reply to {{name}}.", golden_set=golden_set, invoke=lambda inv: (seen.append(inv.inference), "Reply to Ada.")[1])
    assert seen == [FULL]
    ap.stop()


def test_an_api_version_from_2026_10_21_refuses_every_sampling_parameter_and_narrows_what_the_client_takes():
    from airprompter_agent.runtime.inference import accepted_without, refused_at_api_version

    assert refused_at_api_version("2026-10-21") == {"temperature", "top_p", "top_k"}
    assert refused_at_api_version(" 2027-01-01 ") == {"temperature", "top_p", "top_k"}
    for version in ("2026-10-20", "2023-06-01", "bedrock-2023-05-31", "", None, 20261021):
        assert refused_at_api_version(version) == frozenset(), version
    assert accepted_without(None, (), "messages", {"model": "m"}) is None, "nothing refused: a client that takes anything still does"
    assert accepted_without({"model", "temperature"}, {"temperature"}, "messages", {}) == {"model"}
    narrowed = accepted_without(None, refused_at_api_version("2026-10-21"), "messages", {"model": "m", "metadata": {}})
    assert {"model", "metadata", "max_tokens", "stop_sequences"} <= narrowed and not narrowed & {"temperature", "top_p"}
    applied = apply_inference("messages", {"model": "m", "max_tokens": 10}, {"topPBps": 9000, "maxOutputTokens": 50}, narrowed)
    assert (applied.params, applied.unsupported) == ({"model": "m", "max_tokens": 50}, [{"setting": "topPBps", "reason": "client"}])
