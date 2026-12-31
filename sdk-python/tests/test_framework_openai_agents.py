"""``frameworks/openai_agents`` on the real ``openai-agents`` ``Runner`` with a scripted ``Model`` behind a ``ModelProvider``,
so these tests read what each model call received and the rows that would upload. The handoff, approval and stream paths
are the Runner's own. The twin of ``sdk-typescript/test/frameworkOpenAiAgents.test.ts``. The package is not a dependency
of this SDK: the suite skips when it is absent, and ``WRAP_LIVE=1`` turns the skip into a failure.

    pip install openai-agents && WRAP_LIVE=1 python -m pytest tests/test_framework_openai_agents.py
"""

from __future__ import annotations

import asyncio
import base64
import gc
import importlib
import inspect
import json
import shutil
import tempfile
import threading
from typing import Any, Optional

import pytest

from airprompter_agent.agent import AirPrompterAgent
from airprompter_agent.core._util import now_ms
from airprompter_agent.core.protocol.trust import public_jwk_of
from airprompter_agent.frameworks.contract import classify_error
from airprompter_agent.frameworks.openai_agents import govern_agent, held_stream

from .control_plane import FakeControlPlane
from .test_frameworks_live import load

agents = load("agents")
from agents import Agent, AgentHooks, ModelResponse, ModelSettings, RunConfig, Runner, RunState, UserError, WebSearchTool, function_tool, handoff, set_trace_processors  # noqa: E402
from agents.mcp import MCPServer  # noqa: E402
from agents.models.interface import Model, ModelProvider  # noqa: E402
from agents.usage import Usage  # noqa: E402
from openai.types.responses import Response, ResponseCompletedEvent, ResponseCreatedEvent, ResponseFunctionToolCall, ResponseOutputMessage, ResponseOutputText, ResponseUsage  # noqa: E402
from openai.types.responses.response_usage import InputTokensDetails, OutputTokensDetails  # noqa: E402

SCOPE = {"organizationId": "org_1", "agentId": "agt_oa", "target": "prod"}
MINUTE = 60_000
set_trace_processors([])  # tracing stays on where a test asks, with nothing exported


class RateLimitError(Exception):
    """A provider's rate limit, by its class name."""


class Scripted:
    """One scripted model shared by every agent and model id: each turn is tool calls by name (``transfer_to_<agent>`` is
    a handoff), else text. It keeps what each call received and which id served it."""

    def __init__(self, turns: list[dict]):
        self.turns, self.seen, self.next = turns, [], 0
        script = self

        class Provider(ModelProvider):
            def get_model(self, model_name: Optional[str]) -> Model:
                return script.model(model_name or "default-model")

        self.provider = Provider()

    def respond(self, model_id: str, system: Any, input: Any, settings: Any, tools: Any, handoffs: Any, kwargs: dict) -> ModelResponse:
        self.seen.append({"id": model_id, "system": system, "input": input, "settings": settings, "tools": [getattr(t, "name", None) for t in tools], "types": [type(t).__name__ for t in tools], "handoffs": [h.tool_name for h in handoffs], **kwargs})
        turn = self.turns[min(self.next, len(self.turns) - 1)]
        self.next += 1
        n = self.next
        if turn.get("fail"):
            raise RateLimitError("rate limited")
        usage = turn.get("usage") or {}
        tokens = Usage(requests=1, input_tokens=usage.get("input", 10), output_tokens=usage.get("output", 2), total_tokens=0, input_tokens_details=InputTokensDetails.model_construct(cached_tokens=usage.get("cached", 0)), output_tokens_details=OutputTokensDetails.model_construct(reasoning_tokens=0))
        if turn.get("tools"):
            output: list = [ResponseFunctionToolCall(type="function_call", id=f"fc_{n}_{i}", call_id=f"call_{n}_{i}", name=name, arguments='{"input":"go"}' if name.endswith("_sub") else "{}", status="completed") for i, name in enumerate(turn["tools"])]
        else:
            output = [ResponseOutputMessage(type="message", id=f"msg_{n}", role="assistant", status="completed", content=[ResponseOutputText(type="output_text", text=turn.get("text", "done"), annotations=[])])]
        return ModelResponse(output=output, usage=tokens, response_id=f"resp_{n}")

    def model(self, model_id: str) -> Model:
        script = self

        class ScriptedModel(Model):
            async def get_response(self, system_instructions, input, model_settings, tools, output_schema, handoffs, tracing, *, previous_response_id=None, conversation_id=None, prompt=None):
                return script.respond(model_id, system_instructions, input, model_settings, tools, handoffs, {"tracing": tracing, "previous_response_id": previous_response_id, "conversation_id": conversation_id, "prompt": prompt})

            async def stream_response(self, system_instructions, input, model_settings, tools, output_schema, handoffs, tracing, *, previous_response_id=None, conversation_id=None, prompt=None):
                response = script.respond(model_id, system_instructions, input, model_settings, tools, handoffs, {"tracing": tracing, "previous_response_id": previous_response_id, "conversation_id": conversation_id, "prompt": prompt})
                # The OpenAI model's events carry the whole response, instructions included.
                yield ResponseCreatedEvent.model_construct(type="response.created", sequence_number=0, response=Response.model_construct(id=response.response_id, instructions=system_instructions, output=[], model=model_id))
                usage = ResponseUsage.model_construct(input_tokens=response.usage.input_tokens, output_tokens=response.usage.output_tokens, total_tokens=0, input_tokens_details=response.usage.input_tokens_details, output_tokens_details=OutputTokensDetails.model_construct(reasoning_tokens=0))
                yield ResponseCompletedEvent.model_construct(type="response.completed", sequence_number=1, response=Response.model_construct(id=response.response_id, instructions=system_instructions, output=response.output, usage=usage, model=model_id))

        return ScriptedModel()


class Fixture:
    def __init__(self) -> None:
        self.plane = FakeControlPlane(SCOPE)
        self.clock = [float(now_ms() // MINUTE * MINUTE)]
        self.plane.now = lambda: self.clock[0]
        self.events: list[dict] = []
        self.dirs: list[str] = []
        self.agents: list[AirPrompterAgent] = []

    def start(self, slots: Optional[list] = None, **extra: Any) -> AirPrompterAgent:
        if slots:
            self.plane.promote(slots)
        state_dir = tempfile.mkdtemp(prefix="ap-oa-")
        self.dirs.append(state_dir)
        ap = AirPrompterAgent.start(organization_id="org_1", agent_id=SCOPE["agentId"], target="prod", api_key=self.plane.api_key, base_url="https://api.test", state_dir=state_dir, root={"pinned": public_jwk_of(self.plane.root_key)}, sync={"mode": "resident", "poll_seconds": 3600, "root_url": "https://edge.test/roots/prod/root.json"}, transport=self.plane.transport(), telemetry={"sink": "memory"}, now=lambda: self.clock[0], logger=self.events.append, **extra)
        self.agents.append(ap)
        return ap

    def slot(self, tag: str, text: str, model: str = "gpt-a", **extra: Any) -> dict:
        return {**self.plane.slot(tag=tag, text=text, model=model, variables=extra.pop("variables", [])), **extra}

    def all(self, ap: AirPrompterAgent) -> list[dict]:
        ap.spool.close_windows(self.clock[0] + 120_000)
        return ap.drain_memory_sink()

    def rows(self, ap: AirPrompterAgent) -> list[dict]:
        return [row for row in self.all(ap) if row.get("type") == "window"]

    def named(self, event: str) -> list[dict]:
        return [entry for entry in self.events if entry.get("event") == event]


@pytest.fixture
def fx():
    fixture = Fixture()
    yield fixture
    for ap in fixture.agents:
        try:
            ap.stop()
        except Exception:  # noqa: BLE001
            pass
    for path in fixture.dirs:
        shutil.rmtree(path, ignore_errors=True)


def three(fx: Fixture) -> list:
    return [fx.slot("slot-a", "Approved A.", "gpt-a"), fx.slot("slot-b", "Approved B.", "gpt-b"), fx.slot("slot-c", "Approved C.", "gpt-c")]


def lookup_tool(name: str = "lookup", **options: Any) -> Any:
    def lookup() -> str:
        return "found it"

    return function_tool(lookup, name_override=name, **options)


def cycle() -> tuple:
    """``a`` hands off to ``b`` as a plain agent, ``b`` to ``c`` through ``handoff()``, ``c`` back to ``a``; ``a`` has one tool."""
    a = Agent(name="a", instructions="ORIG a", model="gpt-a", tools=[lookup_tool()])
    b = Agent(name="b", instructions="ORIG b", model="gpt-b")
    c = Agent(name="c", instructions="ORIG c", model="gpt-c")
    a.handoffs = [b]
    b.handoffs = [handoff(c)]
    c.handoffs = [a]
    return a, b, c


WALK = [{"tools": ["lookup"]}, {"tools": ["transfer_to_b"]}, {"tools": ["transfer_to_c"]}, {"tools": ["transfer_to_a"]}, {"text": "All done."}]


def run_id_of(run_ref: str) -> str:
    body = run_ref[: run_ref.rindex(".")]
    return json.loads(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)))[2]


def config(script: Scripted, **extra: Any) -> RunConfig:
    return RunConfig(model_provider=script.provider, **extra)


def test_the_three_agent_handoff_with_a_cycle_approved_text_on_every_call_only_clones_run_one_run_originals_unchanged(fx):
    ap = fx.start(three(fx))
    a, b, c = cycle()
    before = {agent.name: (agent.model, list(agent.handoffs), agent.handoffs) for agent in (a, b, c)}
    script = Scripted(WALK)
    governed = govern_agent(ap, a, slots={"a": "slot-a", "b": "slot-b", "c": "slot-c"}, model_provider=script.provider)
    started: list = []

    class Watch(agents.RunHooks):
        async def on_agent_start(self, context, agent):
            started.append(agent)

    refs: list = []

    async def go():
        with ap.run(subject="user-1") as run:
            result = await Runner.run(governed, "hi", run_config=config(script), hooks=Watch())
            refs.append(run.run_ref)
        return result

    result = asyncio.run(go())
    assert [call["system"] for call in script.seen] == ["Approved A.", "Approved A.", "Approved B.", "Approved C.", "Approved A."]
    assert [call["id"] for call in script.seen] == ["gpt-a", "gpt-a", "gpt-b", "gpt-c", "gpt-a"], "the release's model, built by the provider"
    assert [agent.name for agent in started] == ["a", "b", "c", "a"]
    assert not any(agent is original for agent in started for original in (a, b, c)), "an original agent ran"
    assert result.last_agent.name == "a" and result.last_agent is not a, "the last agent is a clone"
    for agent in (a, b, c):
        model, entries, same_list = before[agent.name]
        assert agent.model == model and agent.handoffs is same_list and agent.handoffs == entries, "the originals are unchanged"
    assert sorted((r["tag"], r["count"], r["agentRun"], r["modelCalls"], r["tools"]["calls"]) for r in fx.rows(ap)) == [("slot-a", 1, 1, 3, 1), ("slot-b", 1, 0, 1, 0), ("slot-c", 1, 0, 1, 0)]
    assert len({run_id_of(ref) for ref in refs}) == 1
    assert fx.named("slot_unreached") == []


@pytest.mark.parametrize("mode", ["run", "tracing-off", "stream"])
def test_one_slot_for_every_agent_one_run_row_five_calls_steps_a_b_c_the_same_with_tracing_off_and_streaming(fx, mode):
    ap = fx.start([fx.slot("support", "Approved.", "gpt-a")])
    a, _b, _c = cycle()
    script = Scripted(WALK)
    governed = govern_agent(ap, a, slots="support", model_provider=script.provider)

    async def go():
        with ap.run(subject="user-1"):
            if mode == "stream":
                result = Runner.run_streamed(governed, "hi", run_config=config(script))
                async for _event in result.stream_events():
                    pass
            else:
                await Runner.run(governed, "hi", run_config=config(script, tracing_disabled=mode == "tracing-off"))

    asyncio.run(go())
    assert len(script.seen) == 5 and all(call["system"] == "Approved." and call["id"] == "gpt-a" for call in script.seen)
    everything = fx.all(ap)
    assert sorted(row["step"] for row in everything if row.get("type") == "step") == ["a", "b", "c"]
    assert [(r["count"], r["modelCalls"], r["tools"]["calls"], r["toolsReported"], r["tokens"]["input"]) for r in everything if r.get("type") == "window"] == [(1, 5, 1, True, 50)]


def test_passthrough_no_release_the_request_each_model_gets_is_the_same_as_without_airprompter_field_for_field(fx):
    ap = fx.start()
    make = lambda: Agent(name="a", instructions="ORIG a", model="gpt-5", tools=[lookup_tool()])  # noqa: E731
    bare, wrapped = Scripted([{"tools": ["lookup"]}, {"text": "ok"}]), Scripted([{"tools": ["lookup"]}, {"text": "ok"}])
    asyncio.run(Runner.run(make(), "hi", run_config=config(bare), previous_response_id="resp_0"))

    async def go():
        with ap.run():
            await Runner.run(govern_agent(ap, make(), slots="support", model_provider=wrapped.provider), "hi", run_config=config(wrapped), previous_response_id="resp_0")

    asyncio.run(go())
    assert wrapped.seen == bare.seen
    assert wrapped.seen[0]["settings"].reasoning is not None and wrapped.seen[0]["settings"].reasoning.effort == "low", "the implicit gpt-5 settings survive the Model object"
    assert [call["id"] for call in wrapped.seen] == ["gpt-5", "gpt-5"]
    assert fx.rows(ap) == []


def test_hosted_tools_previous_response_id_and_conversation_id_reach_the_model_sealed_settings_land(fx):
    ap = fx.start([fx.slot("support", "Approved.", "gpt-5", inference={"temperatureMilli": 300, "topPBps": 9000, "maxOutputTokens": 500, "reasoningEffort": "high", "stopSequences": ["END"]})])
    agent = Agent(name="a", instructions="ORIG", model="gpt-5", tools=[WebSearchTool()], model_settings=ModelSettings(temperature=1))
    script = Scripted([{"text": "ok"}])

    async def go(script: Scripted, **options: Any):
        with ap.run():
            await Runner.run(govern_agent(ap, agent, slots="support", model_provider=script.provider), "hi", run_config=config(script), **options)

    asyncio.run(go(script, conversation_id="conv_1"))
    call = script.seen[0]
    assert call["conversation_id"] == "conv_1" and call["types"] == ["WebSearchTool"]
    settings = call["settings"]
    assert (settings.temperature, settings.top_p, settings.max_tokens, settings.reasoning.effort) == (0.3, 0.9, 500, "high")
    assert call["prompt"] is None
    assert len(fx.named("adapter_inference_unsupported")) == 1, "stopSequences has no Responses parameter: said once"
    assert fx.named("adapter_inference_overridden")[0]["parameters"] == ["temperature"]
    again = Scripted([{"text": "ok"}])
    asyncio.run(go(again, previous_response_id="resp_9"))
    assert again.seen[0]["previous_response_id"] == "resp_9"
    assert [row["toolsReported"] for row in fx.rows(ap)] == [False], "a hosted tool fires no hook: the row says tools were not observed"


def test_canary_a_serialized_run_state_and_the_streamed_events_hold_no_approved_text(fx):
    ap = fx.start([fx.slot("support", "SECRET-APPROVED-CANARY", "gpt-a")])
    a = Agent(name="a", instructions="ORIG", model="gpt-a", tools=[lookup_tool()])

    async def go():
        script = Scripted([{"tools": ["lookup"]}, {"text": "ok"}])
        with ap.run():
            result = await Runner.run(govern_agent(ap, a, slots="support", model_provider=script.provider), "hi", run_config=config(script))
        assert "SECRET-APPROVED-CANARY" not in result.to_state().to_string()
        streamed, events = Scripted([{"text": "ok"}]), []
        with ap.run():
            stream = Runner.run_streamed(govern_agent(ap, a, slots="support", model_provider=streamed.provider), "hi", run_config=config(streamed))
            async for event in stream.stream_events():
                events.append(event)
            assert "SECRET-APPROVED-CANARY" not in stream.to_state().to_string()
        assert streamed.seen[0]["system"] == "SECRET-APPROVED-CANARY", "the model got the approved text"
        raw = [event.data for event in events if event.type == "raw_response_event"]
        assert raw and all(getattr(getattr(data, "response", None), "instructions", None) is None for data in raw)
        assert "SECRET-APPROVED-CANARY" not in repr(events)

    asyncio.run(go())


def test_a_stream_returned_out_of_ap_run_and_held_is_one_run_without_the_hold_the_run_ends_early(fx):
    ap = fx.start([fx.slot("support", "Approved.", "gpt-a")])
    a, _b, _c = cycle()

    async def go(hold: bool) -> Scripted:
        script = Scripted(WALK)
        with ap.run(subject="u") as run:
            stream = Runner.run_streamed(govern_agent(ap, a, slots="support", model_provider=script.provider), "hi", run_config=config(script))
            release = run.hold() if hold else (lambda error_class=None: None)
        async for _event in stream.stream_events():
            pass
        release()
        return script

    assert len(asyncio.run(go(True)).seen) == 5
    assert [(r["count"], r["modelCalls"]) for r in fx.rows(ap)] == [(1, 5)], "one run with every call"
    asyncio.run(go(False))
    assert sum(r["count"] for r in fx.rows(ap)) > 1, "without the hold the stream broke into several runs"


def test_held_stream_a_stream_read_after_ap_run_is_one_run_and_an_error_releases_with_its_class(fx):
    ap = fx.start([fx.slot("support", "Approved.", "gpt-a")])
    a, _b, _c = cycle()
    script = Scripted(WALK)

    async def go(agent: Any, played: Scripted) -> list:
        with ap.run(subject="u") as run:
            events = held_stream(run, Runner.run_streamed(govern_agent(ap, agent, slots="support", model_provider=played.provider), "hi", run_config=config(played)))
        assert fx.rows(ap) == [], "held past the block"
        return [event async for event in events]

    assert asyncio.run(go(a, script)) and len(script.seen) == 5
    assert [(r["count"], r["modelCalls"], r["status"]) for r in fx.rows(ap)] == [(1, 5, "ok")], "one run with every call"

    def boom() -> str:
        raise RuntimeError("boom")

    # A tool error with no failure function ends the stream with an error no model call recorded: the release's class decides.
    raising = Agent(name="a", instructions="ORIG", model="gpt-a", tools=[function_tool(boom, name_override="boom", failure_error_function=None)])
    with pytest.raises(Exception) as raised:
        asyncio.run(go(raising, Scripted([{"tools": ["boom"]}, {"text": "never"}])))
    assert [(r["count"], r["modelCalls"], r["status"], r["errorClass"]) for r in fx.rows(ap)] == [(1, 1, "error", classify_error(raised.value))]


def test_a_handoff_target_chosen_at_run_time_is_governed_and_never_grows_the_static_map(fx):
    ap = fx.start([fx.slot("support", "Approved.", "gpt-a")])
    made: list = []

    async def factory(_context: Any, _arguments: str) -> Agent:
        made.append(Agent(name="helper", instructions="ORIG helper", model="gpt-a"))
        return made[-1]

    entry = Agent(name="a", instructions="ORIG a", model="gpt-a", handoffs=[agents.Handoff(tool_name="transfer_to_helper", tool_description="d", input_json_schema={}, on_invoke_handoff=factory, agent_name="helper")])
    script = Scripted([{"tools": ["transfer_to_helper"]}, {"text": "helped"}])
    governed = govern_agent(ap, entry, slots="support", model_provider=script.provider)
    static = inspect.getclosurevars(governed.handoffs[0].on_invoke_handoff).nonlocals["clones"]
    size = len(static)

    async def go():
        script.next = 0  # each request replays the hand-off
        with ap.run():
            await Runner.run(governed, "hi", run_config=config(script))

    asyncio.run(go())
    asyncio.run(go())
    assert [call["system"] for call in script.seen] == ["Approved.", "Approved.", "Approved.", "Approved."], "the run-time target ran governed"
    assert len(made) == 2 and len(static) == size, "the static map did not grow"
    ref = __import__("weakref").ref(made.pop(0))
    gc.collect()
    assert ref() is None, "a run-time target is not pinned once its run is done"


def test_an_owned_run_ends_when_the_provider_cannot_build_the_callers_model(fx):
    ap = fx.start()

    class Broken(ModelProvider):
        def get_model(self, model_name):
            raise LookupError(f"no model {model_name}")

    governed = govern_agent(ap, Agent(name="a", instructions="ORIG", model="gpt-a"), slots="support", model_provider=Broken())
    with pytest.raises(LookupError):
        asyncio.run(Runner.run(governed, "hi", run_config=RunConfig(model_provider=Broken())))
    assert ap._runs.open_runs == 0, "the run the call opened ended with it"


def test_a_held_stream_nobody_reads_ends_at_the_sweep_and_a_later_release_does_nothing(fx):
    ap = fx.start([fx.slot("support", "Approved.", "gpt-a")])
    with ap.run() as run:
        run.place("support")
        release = run.hold()
    assert fx.rows(ap) == [], "held: no row yet"
    fx.clock[0] += 15 * MINUTE
    ap.open_run().end()  # every open_run sweeps first
    assert [(r["count"], r["status"]) for r in fx.rows(ap)] == [(1, "interrupted")], "the sweep ended it"
    release(error_class="provider_error")
    assert fx.rows(ap) == [], "a release after the sweep writes nothing"


def test_tools_default_failure_text_is_an_error_a_custom_one_a_call_an_ungoverned_agent_as_tool_uncounted_a_governed_one_counted(fx):
    ap = fx.start([fx.slot("support", "Approved.", "gpt-a"), fx.slot("sub", "Approved sub.", "gpt-s")])

    def boom() -> str:
        raise RuntimeError("boom")

    broken = function_tool(boom, name_override="broken")
    custom = function_tool(boom, name_override="custom", failure_error_function=lambda _context, _error: "sorry")
    script = Scripted([{"tools": ["broken", "custom"]}, {"tools": ["governed_sub"]}, {"text": "sub says hi"}, {"tools": ["plain_sub"]}, {"text": "plain"}, {"text": "done"}])
    sub = Agent(name="sub", instructions="ORIG sub", model="gpt-s")
    options = {"slots": {"a": "support", "sub": "sub"}, "model_provider": script.provider}
    listened: list = []

    class Theirs(AgentHooks):
        async def on_tool_end(self, context, agent, tool, result):
            listened.append(tool.name)

    top = Agent(name="a", instructions="ORIG a", model="gpt-a", hooks=Theirs(), tools=[broken, custom, govern_agent(ap, sub, **options).as_tool("governed_sub", "d"), sub.as_tool("plain_sub", "d")])

    async def go():
        with ap.run(subject="u"):
            return await Runner.run(govern_agent(ap, top, **options), "hi", run_config=config(script))

    assert asyncio.run(go()).final_output == "done"
    assert [call["system"] for call in script.seen] == ["Approved.", "Approved.", "Approved sub.", "Approved.", "ORIG sub", "Approved."], "the plain sub-agent ran its own text"
    assert sorted(listened) == ["broken", "custom", "governed_sub", "plain_sub"], "the developer's hooks still fire on the clone's events"
    everything = fx.all(ap)
    assert sorted((r["tag"], r["count"], r["agentRun"], r["modelCalls"], r["tools"]["calls"], r["tools"]["errors"]) for r in everything if r.get("type") == "window") == [("sub", 1, 0, 1, 0, 0), ("support", 1, 1, 4, 4, 1)]
    assert any(row.get("type") == "step" and row["step"] == "sub" for row in everything)


def test_a_thrown_model_error_is_recorded_with_its_class_and_rethrown(fx):
    ap = fx.start([fx.slot("support", "Approved.", "gpt-a")])
    script = Scripted([{"fail": True}])
    governed = govern_agent(ap, Agent(name="a", instructions="x", model="gpt-a"), slots="support", model_provider=script.provider)

    async def go():
        with ap.run():
            await Runner.run(governed, "hi", run_config=config(script))

    with pytest.raises(RateLimitError):
        asyncio.run(go())
    assert [(r["count"], r["modelCalls"], r["status"], r["errorClass"]) for r in fx.rows(ap)] == [(1, 1, "error", "provider_rate_limited")]


def test_a_string_model_resolves_through_a_custom_provider_model_for_maps_the_id_an_unbuildable_model_declines(fx):
    ap = fx.start([fx.slot("support", "Approved.", "release-model")])
    script = Scripted([{"text": "ok"}])
    agent = Agent(name="a", instructions="ORIG", model="caller-model")

    class Failing(ModelProvider):
        def get_model(self, model_name):
            if model_name == "release-model":
                raise LookupError("unknown model")
            return script.provider.get_model(model_name)

    async def go(provider: Any, **options: Any):
        with ap.run():
            await Runner.run(govern_agent(ap, agent, slots="support", model_provider=provider, **options), "hi", run_config=RunConfig(model_provider=provider))

    asyncio.run(go(script.provider))
    asyncio.run(go(script.provider, model_for=lambda _release, _caller: script.model("mapped")))
    asyncio.run(go(Failing()))
    assert [(call["id"], call["system"]) for call in script.seen] == [("release-model", "Approved."), ("mapped", "Approved."), ("caller-model", "ORIG")]
    assert len(fx.named("model_unresolved")) == 1
    assert sorted((r["status"], r["errorClass"] or "", r["modelCalls"]) for r in fx.rows(ap)) == [("error", "model_unresolved", 0), ("ok", "", 2)], "two approved runs share a window row"


def test_run_config_model_wins_in_this_sdk_so_a_governed_agent_runs_the_callers_text_on_the_callers_model_unmeasured(fx):
    """Python's ``get_model`` lets ``RunConfig.model`` win over the agent's own (turn_preparation.py): documented as ungoverned."""
    ap = fx.start([fx.slot("support", "Approved.", "gpt-a")])
    script = Scripted([{"text": "ok"}])

    async def go():
        with ap.run():
            await Runner.run(govern_agent(ap, Agent(name="a", instructions="ORIG", model="gpt-a"), slots="support", model_provider=script.provider), "hi", run_config=config(script, model="caller-override"))

    asyncio.run(go())
    assert [(call["id"], call["system"]) for call in script.seen] == [("caller-override", "ORIG")]
    assert fx.rows(ap) == [], "nothing placed, nothing measured"


def test_a_callable_variable_source_fills_the_approved_text_a_slot_nobody_reaches_is_said_once(fx):
    async def tier(_context: Any) -> str:
        return "gold"

    ap = fx.start([fx.slot("support", "Help {{tier}} customers.", "gpt-a", variables=[{"name": "tier", "required": True, "trust": "operator"}])], variables={"tier": {"resolve": tier, "trust": "operator"}})
    script = Scripted([{"text": "ok"}])
    governed = govern_agent(ap, Agent(name="a", instructions="ORIG", model="gpt-a"), slots={"a": "support", "billing": "billing"}, model_provider=script.provider)

    async def go():
        with ap.run():
            await Runner.run(governed, "hi", run_config=config(script))

    asyncio.run(go())
    assert script.seen[0]["system"] == "Help gold customers."
    assert [(e["name"], e["slot"], e["adapter"]) for e in fx.named("slot_unreached")] == [("billing", "billing", "openai-agents")]


def test_no_ap_run_each_call_is_a_one_call_run_said_once(fx):
    ap = fx.start([fx.slot("support", "Approved.", "gpt-a")])
    script = Scripted([{"tools": ["lookup"]}, {"text": "ok"}])
    asyncio.run(Runner.run(govern_agent(ap, Agent(name="a", instructions="x", model="gpt-a", tools=[lookup_tool()]), slots="support", model_provider=script.provider), "hi", run_config=config(script)))
    assert [(r["count"], r["modelCalls"]) for r in fx.rows(ap)] == [(2, 2)]
    assert len(fx.named("run_scope_missing")) == 1


def test_a_run_opened_here_takes_the_runner_conversation_id_as_its_run_split_id_only_and_a_caller_run_is_joined_as_it_is(fx, monkeypatch):
    ap = fx.start([fx.slot("support", "Approved.", "gpt-a")])
    opened, subjects, open_run = [], [], ap.open_run

    def spy(input=None, **fields):
        assert getattr(input, "conversation_id", None) is None  # the Runner's conversation is never the subject's stand-in
        opened.append(getattr(input, "run_split_id", None))
        run = open_run(input, **fields)
        subjects.append((run.subject, run.run_id))
        return run

    monkeypatch.setattr(ap, "open_run", spy)
    script = Scripted([{"text": "ok"}])
    governed = govern_agent(ap, Agent(name="a", instructions="x", model="gpt-a"), slots="support", model_provider=script.provider)

    async def go() -> None:
        await Runner.run(governed, "hi", run_config=config(script), conversation_id="conv_7")
        async for _ in Runner.run_streamed(governed, "hi", run_config=config(script), conversation_id="conv_7").stream_events():
            pass
        await Runner.run(governed, "hi", run_config=config(script))  # no stored conversation: the run opens unnamed
        assert opened == ["conv_7", "conv_7", None]
        # A request test with no subject: two runs of one conversation are two subjects, each its own run id.
        assert all(subject == run_id for subject, run_id in subjects) and subjects[0][0] != subjects[1][0]
        with ap.run(conversation_id="mine"):  # the caller's own run, with the conversation it named, is joined
            await Runner.run(governed, "hi", run_config=config(script), conversation_id="conv_7")

    asyncio.run(go())
    assert opened.count("conv_7") == 2
    assert "conv_7" not in json.dumps([fx.events, fx.all(ap)], default=str)  # never logged, never written to a row


def test_approvals_an_interrupted_run_stays_open_and_the_resume_from_a_saved_run_state_is_the_same_run(fx):
    ap = fx.start([fx.slot("support", "Approved.", "gpt-a")])
    script = Scripted([{"tools": ["refund"]}, {"text": "refunded"}])
    governed = govern_agent(ap, Agent(name="a", instructions="ORIG", model="gpt-a", tools=[lookup_tool("refund", needs_approval=True)]), slots="support", model_provider=script.provider)

    async def go():
        session = ap.open_run(subject="u")
        with ap.with_run(session):
            first = await Runner.run(governed, "refund me", run_config=config(script))
        assert len(first.interruptions) == 1
        saved, ref = first.to_state().to_string(), session.run_ref
        assert fx.rows(ap) == [], "still open"
        state = await RunState.from_string(governed, saved)
        state.approve(state.get_interruptions()[0])
        same = ap.open_run(subject="u", resume=ref)
        assert same is session
        with ap.with_run(same):
            await Runner.run(governed, state, run_config=config(script))
        same.end()

    asyncio.run(go())
    assert len(script.seen) == 2 and all(call["system"] == "Approved." for call in script.seen)
    assert [(r["count"], r["modelCalls"], r["tools"]["calls"]) for r in fx.rows(ap)] == [(1, 2, 1)]


def test_a_local_mcp_tool_is_a_function_tool_at_run_time_its_call_is_counted(fx):
    load("mcp")  # skips with the package absent; __import__ of a dotted name answers the top package, so import the submodule itself
    mcp_types = importlib.import_module("mcp.types")
    ap = fx.start([fx.slot("support", "Approved.", "gpt-a")])
    script = Scripted([{"tools": ["mcp_lookup"]}, {"text": "ok"}])

    class Fake(MCPServer):
        name = "fake"

        async def connect(self): ...
        async def cleanup(self): ...
        async def list_prompts(self): ...
        async def get_prompt(self, name, arguments=None): ...

        async def list_tools(self, run_context=None, agent=None):
            return [mcp_types.Tool(name="mcp_lookup", description="d", inputSchema={"type": "object", "properties": {}, "required": [], "additionalProperties": False})]

        async def call_tool(self, tool_name, arguments, meta=None):
            return mcp_types.CallToolResult(content=[mcp_types.TextContent(type="text", text="from mcp")])

    agent = Agent(name="a", instructions="ORIG", model="gpt-a", mcp_servers=[Fake()])

    async def go():
        with ap.run():
            await Runner.run(govern_agent(ap, agent, slots="support", model_provider=script.provider), "hi", run_config=config(script))

    asyncio.run(go())
    assert len(script.seen) == 2
    assert [(r["count"], r["modelCalls"], r["tools"]["calls"], r["tools"]["errors"]) for r in fx.rows(ap)] == [(1, 2, 1, 0)]


def test_output_guardrails_with_server_managed_history_raise_user_error_on_a_governed_agent(fx):
    """The SDK lets only a Chat Completions model through (agent_runner_helpers.py); the governed copy's model is ours."""
    ap = fx.start([fx.slot("support", "Approved.", "gpt-a")])
    script = Scripted([{"text": "ok"}])

    @agents.output_guardrail
    async def ok(_context, _agent, _output):
        return agents.GuardrailFunctionOutput(output_info=None, tripwire_triggered=False)

    chat = agents.OpenAIChatCompletionsModel(model="gpt-a", openai_client=__import__("openai").AsyncOpenAI(api_key="test-only"))
    governed = govern_agent(ap, Agent(name="a", instructions="ORIG", model=chat, output_guardrails=[ok]), slots="support", model_provider=script.provider)
    with pytest.raises(UserError):
        asyncio.run(Runner.run(governed, "hi", run_config=config(script), previous_response_id="resp_0"))


def test_govern_agent_ends_on_a_cycle_by_construction_and_every_reachable_agent_is_cloned_mapped_or_not(fx):
    ap = fx.start()
    a, b, c = cycle()
    out: list = []
    worker = threading.Thread(target=lambda: out.append(govern_agent(ap, a, slots={"a": "slot-a"})), daemon=True)
    worker.start()
    worker.join(timeout=5)
    assert out, "govern_agent ended"
    governed = out[0]
    b2 = governed.handoffs[0]
    c2 = b2.handoffs[0]._agent_ref()
    assert b2 is not b and c2 is not c and (b2.name, c2.name) == ("b", "c"), "unmapped agents are clones too"
    assert c2.handoffs[0] is governed, "the cycle closes on the clone, not the original"
    assert b.handoffs[0]._agent_ref() is c, "the original handoff still names the original"
