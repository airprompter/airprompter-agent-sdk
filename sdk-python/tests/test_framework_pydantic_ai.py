"""The Pydantic AI capability (``frameworks/pydantic_ai``) on a REAL ``Agent`` over Pydantic AI's own ``FunctionModel``,
which records what the model received: the rendered instructions, any system prompt in the history, the settings. No fake
of the agent graph. Pydantic AI is not a dependency of this SDK: the suite skips when it is absent, and ``WRAP_LIVE=1``
turns the skip into a failure.

    pip install 'airprompter-agent[pydantic-ai]' && WRAP_LIVE=1 python -m pytest tests/test_framework_pydantic_ai.py
"""

from __future__ import annotations

import asyncio
import os
import subprocess
import sys
from typing import Any

import pytest

os.environ.setdefault("PYDANTIC_AI_NO_BANNER", "1")
if os.environ.get("WRAP_LIVE") != "1":
    pytest.importorskip("pydantic_ai")

from pydantic import BaseModel
from pydantic_ai import Agent, DeferredToolRequests, DeferredToolResults, ModelRetry, RunContext
from pydantic_ai.capabilities import ModelFallback
from pydantic_ai.exceptions import ModelHTTPError
from pydantic_ai.messages import ModelRequest, ModelResponse, SystemPromptPart, TextPart, ToolCallPart
from pydantic_ai.models.function import AgentInfo, DeltaToolCall, FunctionModel
from pydantic_ai.toolsets import FunctionToolset
from pydantic_ai.usage import RequestUsage

try:  # the provider SDKs' own HTTP stack
    import httpx2 as httpx  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover
    import httpx

from airprompter_agent import RunInput
from airprompter_agent.frameworks.pydantic_ai import RUN_REF_KEY, AirPrompter

from .test_run_session import Fixture, MINUTE

TAG = "support-reply"
TEXT = "Approved text."


class Script:
    """A model whose answers are the turns, in order; ``seen`` is what each request carried."""

    def __init__(self, turns: list[dict]):
        self.turns, self.seen = turns, []

    def _take(self, messages: list, info: AgentInfo) -> dict:
        system = [p.content for m in messages if isinstance(m, ModelRequest) for p in m.parts if isinstance(p, SystemPromptPart)]
        self.seen.append({"instructions": info.instructions, "system": system, "settings": dict(info.model_settings or {})})
        turn = self.turns[min(len(self.seen) - 1, len(self.turns) - 1)]
        if turn.get("fail"):
            raise ModelHTTPError(turn["fail"], "gpt-5")
        return turn

    def answer(self, messages: list, info: AgentInfo) -> ModelResponse:
        turn = self._take(messages, info)
        parts: list = [ToolCallPart(name, {}) for name in turn.get("tools", [])] or [TextPart(turn.get("content", "done"))]
        return ModelResponse(parts=parts, usage=RequestUsage(input_tokens=turn.get("input", 10), output_tokens=turn.get("output", 2)))

    async def stream(self, messages: list, info: AgentInfo) -> Any:
        turn = self._take(messages, info)
        if turn.get("tools"):
            yield {i: DeltaToolCall(name=name, json_args="{}") for i, name in enumerate(turn["tools"])}
        else:
            for piece in (turn.get("content", "done"), " more"):
                yield piece

    def model(self, name: str = "gpt-5") -> FunctionModel:
        return FunctionModel(self.answer, stream_function=self.stream, model_name=name)

    def texts(self) -> list:
        return [(s["instructions"], s["system"]) for s in self.seen]


@pytest.fixture
def fx():
    fixture = Fixture()
    yield fixture
    for agent in fixture.agents:
        try:
            agent.stop()
        except Exception:  # noqa: BLE001
            pass


def promoted(fx: Fixture, text: str = TEXT, model: str = "gpt-5", **extra: Any):
    fx.plane.promote([{**fx.plane.slot(tag=extra.pop("tag", TAG), text=text, version_id="ver_a", model=model, variables=extra.pop("variables", [])), **extra}])
    return fx.start()


def rows(fx: Fixture, ap: Any) -> list[dict]:
    ap.stop()
    return [row for row in ap.drain_memory_sink() if row.get("type") == "window" and row.get("count", 0) > 0]


def subject(_ctx: Any) -> RunInput:
    return RunInput(subject="user-1")


def lookup() -> str:
    """the lookup tool"""
    return "found it"


FIVE = [{"tools": ["lookup"], "input": 100 + 10 * i} for i in range(4)] + [{"content": "All done.", "input": 140, "output": 20}]


@pytest.mark.parametrize("mode", ["run", "run_sync", "run_stream", "iter"])
def test_five_model_calls_and_four_tools_are_one_run_on_the_approved_text(fx, mode):
    ap = promoted(fx)
    script = Script(FIVE)
    agent = Agent(script.model(), name="support", instructions="own literal", system_prompt="own system", tools=[lookup], capabilities=[AirPrompter(ap, slots=TAG, input=subject)])

    @agent.instructions
    def own_function() -> str:
        return "own function"

    async def go() -> Any:
        if mode == "run":
            return (await agent.run("hi", instructions="own run")).response
        if mode == "run_stream":
            # run_stream's final response is the stream's own, with no metadata: the reference is read inside ap.run.
            with ap.run(subject="user-1") as run:
                async with agent.run_stream("hi") as stream:
                    await stream.get_output()
                assert stream.all_messages()[-1].metadata is None
                return ModelResponse(parts=[], metadata={RUN_REF_KEY: run.run_ref})
        async with agent.iter("hi") as run:
            async for _node in run:
                pass
        return run.result.response

    response = agent.run_sync("hi").response if mode == "run_sync" else asyncio.run(go())
    assert script.texts() == [(TEXT, [])] * 5, "only the approved text: no literal, function, run or system_prompt text"
    ref = response.metadata[RUN_REF_KEY]
    assert len(ap.explain(ref)) == 1
    [row] = rows(fx, ap)
    assert (row["count"], row["agentRun"], row["modelCalls"], row["tools"], row["status"]) == (1, 1, 5, {"calls": 4, "errors": 0}, "ok")
    if mode != "run_stream":  # a FunctionModel stream estimates its usage
        assert row["tokens"]["input"] == 600 and row["tokens"]["output"] == 28


def test_toolset_instructions_with_an_id_still_reach_the_model(fx):
    ap = promoted(fx)
    script = Script([{"content": "hi"}])
    tools = FunctionToolset([lookup], id="lookups", instructions="Use lookup for orders.")
    Agent(script.model(), instructions="own", toolsets=[tools], capabilities=[AirPrompter(ap, slots=TAG)]).run_sync("hi")
    assert set(script.seen[0]["instructions"].split("\n\n")) == {TEXT, "Use lookup for orders."}, "the agent's own text replaced, the toolset's kept"


def test_two_parallel_runs_on_one_agent_are_two_runs(fx):
    ap = promoted(fx)
    agent = Agent(Script([{"tools": ["lookup"]}, {"content": "hi"}]).model(), tools=[lookup], capabilities=[AirPrompter(ap, slots=TAG)])

    async def both() -> list:
        return await asyncio.gather(*(agent.run("hi") for _ in range(2)))

    refs = [result.response.metadata[RUN_REF_KEY] for result in asyncio.run(both())]
    assert len(set(refs)) == 2
    assert sum(row["count"] for row in rows(fx, ap)) == 2, "two runs: per-run state lives on each run's copy"


def test_structured_output_counts_and_keeps_the_ref(fx):
    ap = promoted(fx)

    class Answer(BaseModel):
        reply: str

    def answer(messages: list, info: AgentInfo) -> ModelResponse:
        return ModelResponse(parts=[ToolCallPart(info.output_tools[0].name, {"reply": "ok"})], usage=RequestUsage(input_tokens=30, output_tokens=5))

    result = Agent(FunctionModel(answer, model_name="gpt-5"), output_type=Answer, capabilities=[AirPrompter(ap, slots=TAG)]).run_sync("hi")
    assert result.output == Answer(reply="ok") and RUN_REF_KEY in result.response.metadata
    [row] = rows(fx, ap)
    assert (row["tokens"]["input"], row["tokens"]["output"], row["tools"]["calls"], row["status"]) == (30, 5, 0, "ok")


def test_a_model_retry_from_a_tool_and_a_tool_that_raises_count_as_failed_calls(fx):
    ap = promoted(fx)

    def soft() -> str:
        """asks the model to try again"""
        raise ModelRetry("try again")

    def broken() -> str:
        """fails"""
        raise ValueError("boom")

    agent = Agent(Script([{"tools": ["soft"]}, {"tools": ["broken"]}]).model(), tools=[soft, broken], retries=3, capabilities=[AirPrompter(ap, slots=TAG)])
    with pytest.raises(ValueError, match="boom"):
        agent.run_sync("hi")
    [row] = rows(fx, ap)
    assert (row["tools"], row["status"], row["modelCalls"]) == ({"calls": 2, "errors": 2}, "error", 2)


def test_a_thrown_model_error_reaches_the_row_with_its_class(fx):
    ap = promoted(fx)
    with pytest.raises(ModelHTTPError):
        Agent(Script([{"fail": 500}]).model(), capabilities=[AirPrompter(ap, slots=TAG)]).run_sync("hi")
    [row] = rows(fx, ap)
    assert (row["status"], row["modelCalls"], row["errorClass"]) == ("error", 1, "provider_error")


def test_a_fallback_model_never_receives_the_approved_text(fx):
    ap = promoted(fx)
    primary, fallback = Script([{"fail": 503}]), Script([{"content": "fine"}])
    result = Agent(primary.model(), capabilities=[AirPrompter(ap, slots=TAG), ModelFallback(fallback.model("gpt-4.1-mini"))], instructions="own", system_prompt="own system").run_sync("hi")
    assert primary.texts() == [(TEXT, [])]
    assert fallback.texts() == [("own", ["own system"])], "the caller's own request, on the model the caller chose"
    [row] = rows(fx, ap)
    assert (row["count"], row["modelCalls"], row["status"], row["errorClass"]) == (1, 1, "error", "provider_error"), "the failed attempt keeps its class; the fallback is not measured"
    assert RUN_REF_KEY in result.response.metadata


def test_a_sticky_fallback_records_no_call_the_pinned_model_never_sent(fx):
    ap = promoted(fx)
    primary, fallback = Script([{"fail": 503}]), Script([{"content": "fine"}])
    agent = Agent(primary.model(), capabilities=[AirPrompter(ap, slots=TAG), ModelFallback(fallback.model("gpt-4.1-mini"), sticky=True)])
    first = agent.run_sync("hi")
    agent.run_sync("again", message_history=first.all_messages())  # sticky: this conversation stays on the fallback
    assert len(primary.seen) == 1 and len(fallback.seen) == 2
    assert sorted(row["modelCalls"] for row in rows(fx, ap)) == [0, 1], "the second run sent nothing on the pinned model"


def test_a_model_another_capability_wraps_after_it_is_still_measured(fx):
    from pydantic_ai.capabilities import AbstractCapability
    from pydantic_ai.models.wrapper import WrapperModel

    class Wrapping(AbstractCapability[Any]):  # listed after AirPrompter: Pydantic AI asks it to wrap first
        def get_wrapper_model(self, model: Any) -> Any:
            return WrapperModel(model)

    ap = promoted(fx)
    script = Script([{"content": "hi", "input": 30, "output": 5}])
    Agent(script.model(), capabilities=[AirPrompter(ap, slots=TAG), Wrapping()]).run_sync("hi")
    assert script.texts() == [(TEXT, [])]
    [row] = rows(fx, ap)
    assert (row["modelCalls"], row["tokens"]["input"]) == (1, 30)


def test_a_system_prompt_reinjected_per_run_still_never_reaches_the_model(fx):
    from pydantic_ai.capabilities import ReinjectSystemPrompt

    ap = promoted(fx)
    script = Script([{"content": "hi"}])
    agent = Agent(script.model(), system_prompt="own system", capabilities=[AirPrompter(ap, slots=TAG)])
    agent.run_sync("hi", capabilities=[ReinjectSystemPrompt(replace_existing=True, id=None)])  # as Pydantic AI's UI adapters add it
    assert script.texts() == [(TEXT, [])]


def test_a_caller_that_stops_a_stream_early_still_ends_the_run(fx):
    ap = promoted(fx)
    agent = Agent(Script([{"content": "a long answer"}]).model(), capabilities=[AirPrompter(ap, slots=TAG)])

    async def go() -> None:
        async with agent.run_stream("hi") as stream:
            async for _text in stream.stream_text(delta=True):
                break

    asyncio.run(go())
    [row] = rows(fx, ap)
    assert (row["count"], row["modelCalls"]) == (1, 1)


@pytest.mark.parametrize("runner", ["run_sync", "run"])
def test_a_coroutine_variable_source_fills_under_run_sync_too(fx, runner):
    ap = promoted(fx, text="Hello {{name}}", variables=[{"name": "name", "required": True, "trust": "operator"}])

    async def name(_context: Any) -> str:
        return "Ann"

    ap.variables.provide("name", {"resolve": name, "trust": "operator"})
    script = Script([{"content": "hi"}])
    agent = Agent(script.model(), capabilities=[AirPrompter(ap, slots=TAG)])
    agent.run_sync("hi") if runner == "run_sync" else asyncio.run(agent.run("hi"))
    assert script.texts() == [("Hello Ann", [])], "every hook is async, even under run_sync"


def test_late_tags_from_input_reach_a_slot_not_yet_placed(fx):
    ap = promoted(fx)  # the variant a late tag selects is the conformance fixture's (late-tag-py.json)
    seen_tags: list = []

    def tags(ctx: RunContext) -> RunInput:
        seen_tags.append(dict(ctx.deps))
        return RunInput(subject="ann", tags=dict(ctx.deps))

    def classify(ctx: RunContext[dict]) -> str:
        """classifies"""
        ctx.deps["intent"] = "billing"
        return "billing"

    Agent(Script([{"tools": ["classify"]}, {"content": "done"}]).model(), deps_type=dict, tools=[classify], capabilities=[AirPrompter(ap, slots=TAG, input=tags)]).run_sync("hi", deps={})
    assert seen_tags[0] == {} and seen_tags[-1] == {"intent": "billing"}, "input is read again before each model call"


def test_a_nested_agent_in_a_tool_joins_the_run_and_does_not_end_it(fx):
    fx.plane.promote([fx.plane.slot(tag="outer", text="Outer.", version_id="ver_o", model="gpt-5"), fx.plane.slot(tag="inner", text="Inner.", version_id="ver_i", model="gpt-5")])
    ap = fx.start()
    script = Script([{"tools": ["ask_inner"]}, {"content": "inner done"}, {"content": "done"}])
    capability = AirPrompter(ap, slots={"outer": "outer", "inner": "inner"})
    inner = Agent(script.model(), name="inner", capabilities=[capability])

    async def ask_inner() -> str:
        """asks the inner agent"""
        return (await inner.run("x")).output

    result = Agent(script.model(), name="outer", tools=[ask_inner], capabilities=[capability]).run_sync("hi")
    assert [s["instructions"] for s in script.seen] == ["Outer.", "Inner.", "Outer."]
    assert len(ap.explain(result.response.metadata[RUN_REF_KEY])) == 2
    by_tag = {row["tag"]: row for row in rows(fx, ap)}
    assert (by_tag["outer"]["count"], by_tag["outer"]["agentRun"], by_tag["outer"]["modelCalls"], by_tag["inner"]["modelCalls"], by_tag["inner"]["agentRun"]) == (1, 1, 2, 1, 0)


def test_inside_ap_run_the_agent_joins_it_and_leaves_ending_to_the_caller(fx):
    ap = promoted(fx)
    agent = Agent(Script([{"content": "a"}, {"content": "b"}]).model(), capabilities=[AirPrompter(ap, slots=TAG)])
    with ap.run(subject="user-1") as run:
        agent.run_sync("one")
        agent.run_sync("two")
        ref = run.run_ref
    assert len(ap.explain(ref)) == 1
    [row] = rows(fx, ap)
    assert (row["count"], row["modelCalls"]) == (1, 2), "two agent runs inside one ap.run are one run"


def test_deferred_tools_park_the_run_and_the_continuing_run_is_the_same_run(fx):
    ap = promoted(fx)

    def refund() -> str:
        """refunds"""
        return "refunded"

    script = Script([{"tools": ["refund"]}, {"content": "Refund sent."}])
    agent = Agent(script.model(), output_type=[str, DeferredToolRequests], capabilities=[AirPrompter(ap, slots=TAG, input=subject)])
    agent.tool_plain(requires_approval=True)(refund)
    first = agent.run_sync("hi")
    assert isinstance(first.output, DeferredToolRequests)
    assert RUN_REF_KEY in first.response.metadata, "the reference the continuing run resumes"
    approvals = DeferredToolResults(approvals={call.tool_call_id: True for call in first.output.approvals})
    second = agent.run_sync(message_history=first.all_messages(), deferred_tool_results=approvals)
    assert second.output == "Refund sent."
    [row] = rows(fx, ap)
    assert (row["count"], row["modelCalls"], row["tools"]["calls"], row["status"]) == (1, 2, 1, "ok")


def test_a_new_turn_on_the_same_history_is_a_new_run(fx):
    ap = promoted(fx)
    agent = Agent(Script([{"content": "hi"}]).model(), capabilities=[AirPrompter(ap, slots=TAG)])
    first = agent.run_sync("hi")
    agent.run_sync("again", message_history=first.all_messages())
    assert sum(row["count"] for row in rows(fx, ap)) == 2


def test_the_history_keeps_the_reference_and_the_rendered_text_is_the_frameworks(fx):
    ap = promoted(fx)
    result = Agent(Script([{"tools": ["lookup"]}, {"content": "done"}]).model(), tools=[lookup], capabilities=[AirPrompter(ap, slots=TAG)]).run_sync("hi")
    metadata = [m.metadata for m in result.all_messages() if isinstance(m, ModelResponse)]
    assert all(set(m) == {RUN_REF_KEY} for m in metadata), "the reference and nothing else"
    assert TEXT not in repr(metadata)


def test_sealed_settings_go_on_the_request_over_the_callers(fx):
    ap = promoted(fx, inference={"temperatureMilli": 200, "maxOutputTokens": 64, "stopSequences": ["END"]})
    script = Script([{"content": "hi"}])
    Agent(script.model(), model_settings={"temperature": 1.0, "seed": 7}, capabilities=[AirPrompter(ap, slots=TAG)]).run_sync("hi")
    settings = script.seen[0]["settings"]
    assert (settings["temperature"], settings["max_tokens"], settings["stop_sequences"], settings["seed"]) == (0.2, 64, ["END"], 7)
    assert [e["parameters"] for e in fx.named("adapter_inference_overridden")] == [["temperature"]]


class OpenAIWire:
    """The OpenAI Chat Completions wire for the real ``OpenAIChatModel``: each request body and its headers, kept."""

    def __init__(self) -> None:
        self.requests: list = []

    def handle(self, request: Any) -> Any:
        import json

        self.requests.append({**json.loads(request.content), "headers": dict(request.headers)})
        return httpx.Response(200, json={"id": "c", "object": "chat.completion", "created": 1, "model": "gpt-5", "choices": [{"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": "hi"}}], "usage": {"prompt_tokens": 5, "completion_tokens": 1, "total_tokens": 6}})

    def model(self, name: str, **settings: Any) -> Any:
        import openai
        from pydantic_ai.models.openai import OpenAIChatModel
        from pydantic_ai.providers.openai import OpenAIProvider

        client = openai.AsyncOpenAI(api_key="test-only", max_retries=0, http_client=httpx.AsyncClient(transport=httpx.MockTransport(self.handle)))
        return OpenAIChatModel(name, provider=OpenAIProvider(openai_client=client), settings=settings or None)


def test_the_release_model_is_built_on_the_callers_provider_with_its_model_level_settings(fx):
    pytest.importorskip("openai")
    ap = promoted(fx, model="gpt-5")
    wire = OpenAIWire()
    Agent(wire.model("gpt-4.1", extra_headers={"x-gateway": "acme"}), capabilities=[AirPrompter(ap, slots=TAG)]).run_sync("hi")
    [request] = wire.requests
    assert (request["model"], request["headers"].get("x-gateway")) == ("gpt-5", "acme"), "the caller's transport and settings carried the call"


def test_a_sampling_setting_a_reasoning_model_drops_is_logged_with_reason_thinking(fx):
    pytest.importorskip("openai")
    ap = promoted(fx, inference={"temperatureMilli": 200, "reasoningEffort": "low"})
    wire = OpenAIWire()
    Agent(wire.model("gpt-5"), capabilities=[AirPrompter(ap, slots=TAG)]).run_sync("hi")
    assert "temperature" not in wire.requests[0] and wire.requests[0]["reasoning_effort"] == "low"
    [event] = fx.named("adapter_inference_unsupported")
    assert event["settings"] == [{"setting": "temperatureMilli", "reason": "thinking"}]


def test_a_provider_specific_effort_the_caller_set_gives_way_to_the_sealed_one(fx):
    ap = promoted(fx, inference={"reasoningEffort": "low"})
    seen: list = []

    class Effortful(FunctionModel):
        def _settings_overriding_thinking(self, settings: Any) -> tuple:
            return ("openai_reasoning_effort",) if "openai_reasoning_effort" in settings else ()

    def answer(messages: list, info: AgentInfo) -> ModelResponse:
        seen.append(dict(info.model_settings or {}))
        return ModelResponse(parts=[TextPart("hi")])

    Agent(Effortful(answer, model_name="gpt-5"), model_settings={"openai_reasoning_effort": "high"}, capabilities=[AirPrompter(ap, slots=TAG)]).run_sync("hi")
    assert "openai_reasoning_effort" not in seen[0]
    assert [e["parameters"] for e in fx.named("adapter_inference_overridden")] == [["openai_reasoning_effort"]]


def test_the_pydantic_ai_hooks_the_left_off_log_reads_still_exist():
    from pydantic_ai.models import Model

    # Read inside suppress(): if a release renames one, settings left off stop being logged, so this fails instead.
    assert all(callable(getattr(Model, name, None)) for name in ("_unsupported_settings", "_thinking_applies", "_settings_overriding_thinking"))


def test_a_setting_the_model_will_not_send_is_logged_as_left_off(fx):
    ap = promoted(fx, inference={"temperatureMilli": 200, "reasoningEffort": "low"})
    Agent(Script([{"content": "hi"}]).model(), capabilities=[AirPrompter(ap, slots=TAG)]).run_sync("hi")
    [event] = fx.named("adapter_inference_unsupported")
    assert event["adapter"] == "pydantic-ai" and {"setting": "reasoningEffort", "reason": "client"} in event["settings"], "FunctionModel's profile takes no thinking"


def test_an_unresolved_release_model_leaves_the_request_untouched_and_says_so_once(fx):
    ap = promoted(fx, model="claude-sonnet-5")  # no provider prefix, and not the caller's model
    script = Script([{"content": "hi"}])
    agent = Agent(script.model("gpt-4.1"), instructions="own", capabilities=[AirPrompter(ap, slots=TAG)])
    for _ in range(2):
        agent.run_sync("hi")
    assert script.texts() == [("own", [])] * 2
    assert len(fx.named("model_unresolved")) == 1
    assert [(row["count"], row["status"], row["errorClass"]) for row in rows(fx, ap)] == [(2, "error", "model_unresolved")]


def test_model_for_serves_the_release_on_the_model_it_answers(fx):
    ap = promoted(fx, model="gpt-5")
    served = Script([{"content": "hi"}])
    caller = Script([{"content": "hi"}])
    Agent(caller.model("gpt-4.1"), capabilities=[AirPrompter(ap, slots=TAG, model_for=lambda release, _caller: served.model(release))]).run_sync("hi")
    assert (caller.seen, served.texts()) == ([], [(TEXT, [])])


def test_with_a_durability_capability_the_agent_runs_on_its_own_prompt_and_says_so_once(fx):
    from pydantic_ai.durable_exec import BaseDurabilityCapability

    ap = promoted(fx)
    found = BaseDurabilityCapability.from_agent
    script = Script([{"content": "hi"}])
    try:
        BaseDurabilityCapability.from_agent = classmethod(lambda cls, agent: object())  # type: ignore[method-assign]
        agent = Agent(script.model(), instructions="own", capabilities=[AirPrompter(ap, slots=TAG)])
    finally:
        BaseDurabilityCapability.from_agent = found  # type: ignore[method-assign]
    agent.run_sync("hi")
    agent.run_sync("hi")
    assert script.texts() == [("own", [])] * 2
    assert len(fx.named("durable_execution_unsupported")) == 1
    assert rows(fx, ap) == []


def test_without_pydantic_ai_the_import_names_the_extra_to_install():
    code = "import sys\nfor name in ('pydantic_ai',): sys.modules[name] = None\ntry:\n    import airprompter_agent.frameworks.pydantic_ai\nexcept ImportError as e:\n    print(e)\n"
    out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, check=True).stdout
    assert "pip install 'airprompter-agent[pydantic-ai]'" in out
    plain = subprocess.run([sys.executable, "-c", "import sys; sys.modules['pydantic_ai'] = None; import airprompter_agent; print('ok')"], capture_output=True, text=True, check=True).stdout
    assert plain.strip() == "ok"


def test_the_idle_sweep_ends_a_parked_run_nobody_continued(fx):
    ap = promoted(fx)
    agent = Agent(Script([{"tools": ["refund"]}]).model(), output_type=[str, DeferredToolRequests], capabilities=[AirPrompter(ap, slots=TAG)])

    def refund() -> str:
        """refunds"""
        return "refunded"

    agent.tool_plain(requires_approval=True)(refund)
    agent.run_sync("hi")
    fx.advance(16 * MINUTE)
    ap.open_run()  # every open runs the idle sweep first
    [row] = rows(fx, ap)
    assert row["count"] == 1
