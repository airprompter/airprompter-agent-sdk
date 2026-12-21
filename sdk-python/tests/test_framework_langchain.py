"""The LangChain middleware (``frameworks/langchain``) on the REAL ``create_agent`` and ``ChatOpenAI``, with recorded
responses served through the client's own ``http_client`` option (an ``httpx.MockTransport``), so these tests read what
a provider would receive and the window row that would upload. No fake of ``create_agent``. LangChain is not a
dependency of this SDK: the suite skips when it is absent, and ``WRAP_LIVE=1`` turns the skip into a failure.

    pip install 'airprompter-agent[langchain]' langchain-openai && WRAP_LIVE=1 python -m pytest tests/test_framework_langchain.py
"""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
import threading
from typing import Any, Optional

import pytest

if os.environ.get("WRAP_LIVE") != "1":
    pytest.importorskip("langchain")
    pytest.importorskip("langchain_openai")

try:  # the provider SDKs' own HTTP stack
    import httpx2 as httpx  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover
    import httpx

from langchain.agents import create_agent
from langchain.agents.middleware import AgentMiddleware, HumanInTheLoopMiddleware, ModelFallbackMiddleware, ModelRetryMiddleware, wrap_model_call
from langchain.chat_models import init_chat_model
from langchain_core.messages import HumanMessage, SystemMessage
from langchain_core.tools import StructuredTool, ToolException, tool
from langchain_openai import ChatOpenAI
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.types import Command
from pydantic import BaseModel

from airprompter_agent.frameworks.langchain import airprompter

from .test_run_session import Fixture, MINUTE

TAG = "support-reply"
TEXT = "Approved text."


class Provider:
    """The OpenAI Chat Completions wire: each request kept as the provider saw it, each answer the next turn."""

    def __init__(self, turns: list[dict]):
        self.turns, self.requests, self._lock = turns, [], threading.Lock()

    def handle(self, request: Any) -> Any:
        body = json.loads(request.content)
        with self._lock:
            n = len(self.requests)
            self.requests.append({**body, "system": [m["content"] for m in body["messages"] if m["role"] in ("system", "developer")]})
        turn = self.turns[min(n, len(self.turns) - 1)]
        if turn.get("fail"):
            return httpx.Response(turn["fail"], json={"error": {"message": "failed", "type": "server_error"}})
        calls = [{"id": f"call_{n}_{i}", "type": "function", "function": {"name": name, "arguments": "{}"}} for i, name in enumerate(turn.get("tools", []))]
        usage = {"prompt_tokens": turn.get("input", 10), "completion_tokens": turn.get("output", 2), "total_tokens": 12, "prompt_tokens_details": {"cached_tokens": turn.get("cached", 0)}}
        content = turn.get("content", "")
        if body.get("stream"):
            chunk = lambda delta, finish=None, **extra: {"id": "c", "object": "chat.completion.chunk", "created": 1, "model": body["model"], "choices": [{"index": 0, "delta": delta, "finish_reason": finish}], **extra}  # noqa: E731
            events = [chunk({"role": "assistant", "content": content}), *[chunk({"tool_calls": [{"index": i, **c}]}) for i, c in enumerate(calls)], chunk({}, "tool_calls" if calls else "stop")]
            events.append({"id": "c", "object": "chat.completion.chunk", "created": 1, "model": body["model"], "choices": [], "usage": usage})
            return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=("".join(f"data: {json.dumps(e)}\n\n" for e in events) + "data: [DONE]\n\n").encode())
        message: dict = {"role": "assistant", "content": content, **({"tool_calls": calls} if calls else {})}
        return httpx.Response(200, json={"id": "c", "object": "chat.completion", "created": 1, "model": body["model"], "choices": [{"index": 0, "finish_reason": turn.get("finish") or ("tool_calls" if calls else "stop"), "message": message}], "usage": usage})

    def model(self, model_id: str = "gpt-5", **extra: Any) -> ChatOpenAI:
        transport = httpx.MockTransport(self.handle)
        return ChatOpenAI(model=model_id, api_key="test-only", max_retries=0, http_client=httpx.Client(transport=transport), http_async_client=httpx.AsyncClient(transport=transport), **extra)


@tool
def lookup() -> str:
    """the lookup tool"""
    return "found it"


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


CONTEXT = {"airprompter": {"subject": "user-1"}}
FIVE = [{"tools": ["lookup"], "input": 100 + 10 * i} for i in range(4)] + [{"content": "All done.", "input": 140, "output": 20}]


@pytest.mark.parametrize("mode", ["invoke", "stream", "ainvoke"])
def test_five_model_calls_and_four_tools_are_one_run_on_the_approved_text(fx, mode):
    ap = promoted(fx)
    provider = Provider(FIVE)
    agent = create_agent(provider.model(stream_usage=True), tools=[lookup], system_prompt="own", middleware=[airprompter(ap, slots=TAG)])
    request = {"messages": [HumanMessage("hi")]}
    if mode == "invoke":
        ref = agent.invoke(request, context=CONTEXT)["airprompter_run_ref"]
    elif mode == "ainvoke":
        ref = asyncio.run(agent.ainvoke(request, context=CONTEXT))["airprompter_run_ref"]
    else:
        ref = [chunk for mode_, chunk in agent.stream(request, context=CONTEXT, stream_mode=["messages", "values"]) if mode_ == "values"][-1]["airprompter_run_ref"]
    assert [r["system"] for r in provider.requests] == [[TEXT]] * 5 and {r["model"] for r in provider.requests} == {"gpt-5"}
    assert all(r.get("stream") for r in provider.requests) == (mode == "stream")
    assert len(ap.explain(ref)) == 1
    [row] = rows(fx, ap)
    assert (row["count"], row["agentRun"], row["modelCalls"], row["tools"], row["status"]) == (1, 1, 5, {"calls": 4, "errors": 0}, "ok")
    assert row["tokens"]["input"] == 600 and row["tokens"]["output"] == 28


def test_two_parallel_invokes_on_one_instance_are_two_runs(fx):
    ap = promoted(fx)
    provider = Provider([{"content": "hi"}])
    agent = create_agent(provider.model(), middleware=[airprompter(ap, slots=TAG)])
    refs: list = []
    threads = [threading.Thread(target=lambda s=s: refs.append(agent.invoke({"messages": [HumanMessage("hi")]}, context={"airprompter": {"subject": s}})["airprompter_run_ref"])) for s in ("a", "b")]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert len(set(refs)) == 2
    assert sum(row["count"] for row in rows(fx, ap)) == 2, "two runs in one window"


def test_structured_output_the_usage_is_read_from_the_handlers_message(fx):
    ap = promoted(fx)

    class Answer(BaseModel):
        reply: str

    provider = Provider([{"content": json.dumps({"reply": "ok"}), "input": 30, "output": 5}])
    result = create_agent(provider.model(), response_format=Answer, middleware=[airprompter(ap, slots=TAG)]).invoke({"messages": [HumanMessage("hi")]}, context=CONTEXT)
    assert result["structured_response"] == Answer(reply="ok")
    [row] = rows(fx, ap)
    assert row["tokens"]["input"] == 30 and row["tokens"]["output"] == 5 and row["status"] == "ok"


def test_a_thrown_model_error_reaches_the_row_with_its_class_through_the_sweep(fx):
    ap = promoted(fx)
    agent = create_agent(Provider([{"fail": 500}]).model(), middleware=[airprompter(ap, slots=TAG)])
    with pytest.raises(Exception) as raised:
        agent.invoke({"messages": [HumanMessage("hi")]}, context=CONTEXT)
    assert getattr(raised.value, "status_code", None) == 500, "Python does not wrap the provider's error"
    fx.advance(16 * MINUTE)
    ap.open_run()  # every open runs the idle sweep first
    [row] = rows(fx, ap)
    assert (row["status"], row["modelCalls"]) == ("error", 1) and row["errorClass"]


def test_a_retry_middleware_outside_it_a_failed_call_then_a_good_one_is_one_run_status_ok(fx):
    ap = promoted(fx)
    provider = Provider([{"fail": 500}, {"content": "fine"}])
    agent = create_agent(provider.model(), middleware=[ModelRetryMiddleware(max_retries=1, initial_delay=0, jitter=False), airprompter(ap, slots=TAG)])
    agent.invoke({"messages": [HumanMessage("hi")]}, context=CONTEXT)
    assert [r["system"] for r in provider.requests] == [[TEXT], [TEXT]], "listed last, it re-places on every attempt"
    [row] = rows(fx, ap)
    assert (row["count"], row["modelCalls"], row["status"]) == (1, 2, "ok")


def test_listed_last_a_fallback_model_never_runs_the_approved_text_on_a_model_the_release_did_not_pin(fx):
    ap = promoted(fx)
    provider = Provider([{"fail": 500}, {"content": "fine"}])
    fallback = provider.model("gpt-4.1-mini")
    create_agent(provider.model(), middleware=[ModelFallbackMiddleware(fallback), airprompter(ap, slots=TAG)]).invoke({"messages": [HumanMessage("hi")]}, context=CONTEXT)
    assert [(r["model"], r["system"]) for r in provider.requests] == [("gpt-5", [TEXT]), ("gpt-5", [TEXT])], "the fallback is re-placed onto the release's model"


def test_a_tool_error_ends_exactly_as_it_does_without_airprompter_and_counts_as_a_failed_call(fx):
    ap = promoted(fx)

    @tool
    def broken() -> str:
        """a tool that fails"""
        raise ValueError("boom")

    def fail_softly() -> str:
        raise ToolException("try again")

    soft = StructuredTool.from_function(fail_softly, name="soft", description="a tool whose error the model reads", handle_tool_error=True)

    seen = {}
    for name, with_ap in (("bare", False), ("ap", True)):
        provider = Provider([{"tools": ["soft"]}, {"tools": ["broken"]}, {"content": "done"}])
        agent = create_agent(provider.model(), tools=[broken, soft], middleware=[airprompter(ap, slots=TAG)] if with_ap else [])
        with pytest.raises(ValueError, match="boom"):  # LangChain's default ToolNode re-raises a plain error, with or without us
            agent.invoke({"messages": [HumanMessage("hi")]}, context=CONTEXT)
        seen[name] = [m for m in provider.requests[1]["messages"] if m["role"] == "tool"]
    assert seen["ap"] == seen["bare"], "a recoverable tool error reaches the model with LangChain's own text"
    fx.advance(16 * MINUTE)
    ap.open_run()
    [row] = rows(fx, ap)
    assert row["tools"] == {"calls": 2, "errors": 2}


def test_a_nested_agent_joins_the_run_and_does_not_end_it(fx):
    fx.plane.promote([fx.plane.slot(tag="outer", text="Outer.", version_id="ver_o", model="gpt-5"), fx.plane.slot(tag="inner", text="Inner.", version_id="ver_i", model="gpt-5")])
    ap = fx.start()
    provider = Provider([{"tools": ["ask_inner"]}, {"content": "inner done"}, {"content": "done"}])
    middleware = airprompter(ap, slots={"outer": "outer", "inner": "inner"})
    inner = create_agent(provider.model(), middleware=[middleware], name="inner")

    @tool
    def ask_inner() -> str:
        """asks the inner agent"""
        return inner.invoke({"messages": [HumanMessage("x")]}, context=CONTEXT)["messages"][-1].text

    result = create_agent(provider.model(), tools=[ask_inner], middleware=[middleware], name="outer").invoke({"messages": [HumanMessage("hi")]}, context=CONTEXT)
    assert [r["system"] for r in provider.requests] == [["Outer."], ["Inner."], ["Outer."]]
    assert len(ap.explain(result["airprompter_run_ref"])) == 2
    by_tag = {row["tag"]: row for row in rows(fx, ap)}
    assert (by_tag["outer"]["count"], by_tag["outer"]["agentRun"], by_tag["outer"]["modelCalls"], by_tag["inner"]["modelCalls"]) == (1, 1, 2, 1)
    assert by_tag["inner"]["agentRun"] == 0, "one run: the nested agent did not open, or end, its own"


def test_a_human_approval_interrupt_then_resume_is_one_run_and_the_checkpoint_holds_the_grown_reference(fx):
    ap = promoted(fx)
    provider = Provider([{"tools": ["lookup"]}, {"content": "done"}])
    agent = create_agent(provider.model(), tools=[lookup], middleware=[HumanInTheLoopMiddleware(interrupt_on={"lookup": True}), airprompter(ap, slots=TAG)], checkpointer=InMemorySaver())
    config = {"configurable": {"thread_id": "t1"}}
    paused = agent.invoke({"messages": [HumanMessage("hi")]}, config, context=CONTEXT)
    assert "__interrupt__" in paused
    # The approval interrupt fires in after_model: ours, listed last, ran first and saved the reference with its entry.
    assert len(ap.explain(agent.get_state(config).values["airprompter_run_ref"])) == 1
    agent.invoke(Command(resume={"decisions": [{"type": "approve"}]}), config, context=CONTEXT)
    [row] = rows(fx, ap)
    assert (row["count"], row["modelCalls"], row["tools"]["calls"], row["status"]) == (1, 2, 1, "ok")


def test_a_new_turn_on_the_same_thread_is_a_new_run(fx):
    ap = promoted(fx)
    agent = create_agent(Provider([{"content": "hi"}]).model(), middleware=[airprompter(ap, slots=TAG)], checkpointer=InMemorySaver())
    config = {"configurable": {"thread_id": "t1"}}
    first = agent.invoke({"messages": [HumanMessage("hi")]}, config, context=CONTEXT)["airprompter_run_ref"]
    second = agent.invoke({"messages": [HumanMessage("again")]}, config, context=CONTEXT)["airprompter_run_ref"]
    assert first != second
    assert sum(row["count"] for row in rows(fx, ap)) == 2, "two runs"


def test_a_coroutine_variable_source_fills_under_ainvoke_and_is_variables_unfilled_under_sync_invoke(fx):
    ap = promoted(fx, text="Hello {{name}}", variables=[{"name": "name", "required": True, "trust": "operator"}])

    async def name(_context: Any) -> str:
        return "Ann"

    ap.variables.provide("name", {"resolve": name, "trust": "operator"})
    provider = Provider([{"content": "hi"}])
    agent = create_agent(provider.model(), system_prompt="own", middleware=[airprompter(ap, slots=TAG)])
    asyncio.run(agent.ainvoke({"messages": [HumanMessage("hi")]}, context=CONTEXT))
    agent.invoke({"messages": [HumanMessage("hi")]}, context=CONTEXT)
    assert [r["system"] for r in provider.requests] == [["Hello Ann"], ["own"]], "sync invoke starts no event loop: the caller's prompt runs"
    assert ap.heartbeat_body()["runCounters"]["passthrough"] == {"variables_unfilled": 1}


def test_sealed_settings_reach_the_wire_on_a_plain_and_an_init_chat_model_built_model(fx):
    ap = promoted(fx, inference={"temperatureMilli": 200, "maxOutputTokens": 64})
    provider = Provider([{"content": "hi"}])
    transport = httpx.MockTransport(provider.handle)
    built = init_chat_model("openai:gpt-5", api_key="test-only", temperature=1, http_client=httpx.Client(transport=transport))
    for model in (provider.model(temperature=1), built):
        create_agent(model, middleware=[airprompter(ap, slots=TAG)]).invoke({"messages": [HumanMessage("hi")]}, context=CONTEXT)
    assert [(r["temperature"], r.get("max_completion_tokens")) for r in provider.requests] == [(0.2, 64), (0.2, 64)]


def test_a_caller_model_of_the_same_provider_loses_to_the_release_and_keeps_its_own_client(fx):
    ap = promoted(fx, model="openai:gpt-5")
    provider = Provider([{"content": "hi"}])
    create_agent(provider.model("gpt-4.1"), middleware=[airprompter(ap, slots=TAG)]).invoke({"messages": [HumanMessage("hi")]}, context=CONTEXT)
    assert provider.requests[0]["model"] == "gpt-5", "the provider prefix is LangChain's, and the caller's transport carried the call"


def test_an_unresolved_release_model_leaves_the_request_untouched_and_says_so_once(fx):
    ap = promoted(fx, model="claude-sonnet-5")  # another provider, whose package is not installed here
    provider = Provider([{"content": "hi"}])
    agent = create_agent(provider.model("gpt-4.1"), system_prompt="own", middleware=[airprompter(ap, slots=TAG)])
    for _ in range(2):
        agent.invoke({"messages": [HumanMessage("hi")]}, context=CONTEXT)
    assert [(r["model"], r["system"]) for r in provider.requests] == [("gpt-4.1", ["own"])] * 2
    assert len(fx.named("model_unresolved")) == 1
    assert [(row["count"], row["status"], row["errorClass"]) for row in rows(fx, ap)] == [(2, "error", "model_unresolved")], "one error row per run"


OWN = "The caller's own prompt."


def _text(content: Any) -> str:
    return content if isinstance(content, str) else "".join(block["text"] if isinstance(block, dict) else block for block in content)


def _blocks(content: Any) -> list:
    return ([{"type": "text", "text": content}] if content else []) if isinstance(content, str) else list(content)


def adding(after: str, before: Optional[str] = None) -> Any:
    """An outer middleware that adds to the system message as LangSmith Managed Agents' Slack middleware does: the blocks
    it received, then its own. Sync and async, so ``ainvoke`` runs through it too."""

    def added(request: Any) -> Any:
        received = request.system_message.content if request.system_message is not None else ""
        blocks = [*([{"type": "text", "text": before}] if before else []), *_blocks(received), {"type": "text", "text": after}]
        return request.override(system_message=SystemMessage(content=blocks))

    class Adds(AgentMiddleware):
        name = f"Adds{after}"  # type: ignore[assignment]

        def wrap_model_call(self, request: Any, handler: Any) -> Any:
            return handler(added(request))

        async def awrap_model_call(self, request: Any, handler: Any) -> Any:
            return await handler(added(request))

    return Adds()


def spy(seen: list) -> Any:
    """Listed after airprompter only to read what it handed on; never how an agent should list it."""

    @wrap_model_call(name="Spy")
    def look(request: Any, handler: Any) -> Any:
        seen.append(request.system_message.content if request.system_message is not None else None)
        return handler(request)

    return look


def ask(agent: Any) -> None:
    agent.invoke({"messages": [HumanMessage("hi")]}, context=CONTEXT)


@pytest.mark.parametrize("mode", ["invoke", "ainvoke"])
def test_an_outer_middlewares_system_text_reaches_the_provider_when_own_prompt_names_the_callers_prompt(fx, mode):
    ap = promoted(fx)
    provider = Provider([{"content": "ok"}])
    build = lambda **options: create_agent(provider.model(), system_prompt=OWN, middleware=[adding("OUTER-NOTE"), airprompter(ap, slots=TAG, **options)])  # noqa: E731
    for options in ({"own_prompt": OWN}, {}):
        request = {"messages": [HumanMessage("hi")]}
        agent = build(**options)
        agent.invoke(request, context=CONTEXT) if mode == "invoke" else asyncio.run(agent.ainvoke(request, context=CONTEXT))
    assert [_text(r["system"][0]) for r in provider.requests] == [TEXT + "OUTER-NOTE", TEXT], "kept with own_prompt; unset, the whole message goes as before"
    assert not fx.named("adapter_own_prompt_not_found")
    assert [(row["count"], row["status"]) for row in rows(fx, ap)] == [(2, "ok")]


def test_own_prompt_text_added_before_and_after_stays_in_order_and_the_block_keeps_its_own_fields(fx):
    ap = promoted(fx, text="Approved \\g<0> text.")
    seen: list = []
    own = SystemMessage(content=[{"type": "text", "text": OWN, "cache_control": {"type": "ephemeral"}}])
    ask(create_agent(Provider([{"content": "ok"}]).model(), system_prompt=own, middleware=[adding("AFTER", "BEFORE"), airprompter(ap, slots=TAG, own_prompt=OWN), spy(seen)]))
    assert seen[0] == [{"type": "text", "text": "BEFORE"}, {"type": "text", "text": "Approved \\g<0> text.", "cache_control": {"type": "ephemeral"}}, {"type": "text", "text": "AFTER"}]
    rows(fx, ap)


def test_own_prompt_inside_a_longer_string_an_outer_middleware_joined_onto_only_that_text_is_swapped(fx):
    ap = promoted(fx)
    provider = Provider([{"content": "ok"}])

    @wrap_model_call(name="Joins")
    def joining(request: Any, handler: Any) -> Any:  # deepagents joins strings: the caller's prompt, its own, an addendum
        return handler(request.override(system_message=SystemMessage(content=request.system_message.content + "\n\nOUTER-NOTE")))

    ask(create_agent(provider.model(), system_prompt="Mine.\n\nHarness guidance.", middleware=[joining, airprompter(ap, slots=TAG, own_prompt="Mine.")]))
    assert provider.requests[0]["system"] == [TEXT + "\n\nHarness guidance.\n\nOUTER-NOTE"]
    rows(fx, ap)


def test_own_prompt_blank_never_keeps_the_received_text_and_says_why(fx):
    ap = promoted(fx)
    provider = Provider([{"content": "ok"}])
    for own in ("", "  "):
        ask(create_agent(provider.model(), system_prompt=OWN, middleware=[adding("OUTER-NOTE"), airprompter(ap, slots=TAG, own_prompt=own)]))
    assert [r["system"] for r in provider.requests] == [[TEXT]] * 2
    assert [e["reason"] for e in fx.named("adapter_own_prompt_not_found")] == ["blank", "blank"], "one per middleware instance and slot"
    rows(fx, ap)


def test_own_prompt_found_more_than_once_in_one_block_or_across_blocks_replaces_the_whole_message(fx):
    ap = promoted(fx)
    provider = Provider([{"content": "ok"}])

    def repeating(content: Any) -> Any:
        @wrap_model_call(name=f"Repeats{len(str(content))}")
        def repeat(request: Any, handler: Any) -> Any:  # a harness that repeats the prompt, a quoted copy, a short value
            return handler(request.override(system_message=SystemMessage(content=content)))

        return repeat

    ask(create_agent(provider.model(), system_prompt=OWN, middleware=[repeating([{"type": "text", "text": OWN}, {"type": "text", "text": f"Quoted: {OWN}"}]), airprompter(ap, slots=TAG, own_prompt=OWN)]))
    ask(create_agent(provider.model(), system_prompt=OWN, middleware=[repeating(f"{OWN} You are helpful. You answer."), airprompter(ap, slots=TAG, own_prompt="You")]))
    assert [r["system"] for r in provider.requests] == [[TEXT]] * 2
    assert [e["reason"] for e in fx.named("adapter_own_prompt_not_found")] == ["ambiguous", "ambiguous"]
    rows(fx, ap)


def test_own_prompt_the_message_handed_on_carries_no_copy_of_the_callers_prompt(fx):
    ap = promoted(fx)
    handed: list = []

    @wrap_model_call(name="Keeps")
    def keep(request: Any, handler: Any) -> Any:
        handed.append(request.system_message)
        return handler(request)

    own = SystemMessage(content=[{"type": "text", "text": OWN}], id="sys-1", name="own", additional_kwargs={"note": "x"})
    ask(create_agent(Provider([{"content": "ok"}]).model(), system_prompt=own, middleware=[adding("OUTER-NOTE"), airprompter(ap, slots=TAG, own_prompt=OWN), keep]))
    assert _text(handed[0].content) == TEXT + "OUTER-NOTE"
    assert OWN not in handed[0].model_dump_json(), "as a trace serializes it"
    rows(fx, ap)


def test_own_prompt_not_found_replaces_the_whole_message_never_beside_the_callers_and_says_so_once_per_slot(fx):
    ap = promoted(fx)
    provider = Provider([{"content": "ok"}])

    @wrap_model_call(name="Rewrites")
    def rewriting(request: Any, handler: Any) -> Any:  # rewrites the caller's prompt rather than adding to it
        return handler(request.override(system_message=SystemMessage(content=request.system_message.text.upper() + " OUTER-NOTE")))

    agent = create_agent(provider.model(), system_prompt=OWN, middleware=[rewriting, airprompter(ap, slots=TAG, own_prompt=OWN)])
    ask(agent)
    ask(agent)
    assert [r["system"] for r in provider.requests] == [[TEXT]] * 2
    said = fx.named("adapter_own_prompt_not_found")
    assert [(e["adapter"], e["slot"], e["method"], e["reason"]) for e in said] == [("langchain", TAG, "wrap_model_call", "not_found")]
    assert "caller" not in json.dumps(said), "the event carries no prompt text"
    rows(fx, ap)


def test_own_prompt_with_nothing_approved_sends_the_request_as_received(fx):
    ap = fx.start()
    provider = Provider([{"content": "ok"}])
    ask(create_agent(provider.model(), system_prompt=OWN, middleware=[adding("OUTER-NOTE"), airprompter(ap, slots=TAG, own_prompt=OWN)]))
    assert _text(provider.requests[0]["system"][0]) == OWN + "OUTER-NOTE"
    rows(fx, ap)


def test_own_prompt_may_be_the_system_message_given_to_create_agent_and_a_value_that_is_not_text_fails_construction(fx):
    ap = promoted(fx)
    provider = Provider([{"content": "ok"}])
    own = SystemMessage(content=OWN)
    ask(create_agent(provider.model(), system_prompt=own, middleware=[adding("OUTER-NOTE"), airprompter(ap, slots=TAG, own_prompt=own)]))
    assert [_text(r["system"][0]) for r in provider.requests] == [TEXT + "OUTER-NOTE"]
    for bad in (42, {"triage": 7}, ["text"], {"triage": None}, {"role": "system", "content": "Own."}, {"type": "system", "content": "Own."}, {"type": "text", "text": "Own."}):
        with pytest.raises(TypeError):
            airprompter(ap, slots=TAG, own_prompt=bad)
    airprompter(ap, slots=TAG, own_prompt={"role": "Role's own prompt.", "type": own, "content": "Content's own.", "text": "Text's own."})
    assert not fx.named("adapter_own_prompt_not_found")
    rows(fx, ap)


def test_own_prompt_keyed_like_slots_swaps_each_agents_own_and_an_agent_the_map_does_not_name_is_as_unset(fx):
    ap = promoted(fx)
    provider = Provider([{"content": "ok"}])
    middleware = airprompter(ap, slots={"triage": TAG, "reply": TAG, "other": TAG}, own_prompt={"triage": "Triage's own.", "reply": SystemMessage(content="Reply's own.")})
    for name, own in (("triage", "Triage's own."), ("reply", "Reply's own."), ("other", "Other's own.")):
        ask(create_agent(provider.model(), name=name, system_prompt=own, middleware=[adding("OUTER-NOTE"), middleware]))
    assert [_text(r["system"][0]) for r in provider.requests] == [TEXT + "OUTER-NOTE", TEXT + "OUTER-NOTE", TEXT]
    assert not fx.named("adapter_own_prompt_not_found"), "an unnamed entry is not drift"
    fallback = airprompter(ap, slots={"reply": TAG, "default": TAG}, own_prompt={"default": "Anyone's own."})
    ask(create_agent(provider.model(), name="reply", system_prompt="Anyone's own.", middleware=[adding("OUTER-NOTE"), fallback]))
    assert _text(provider.requests[-1]["system"][0]) == TEXT + "OUTER-NOTE", "default answers for a name the map lacks, as slots does"
    rows(fx, ap)


def test_a_miss_is_said_once_per_slot_and_reason_so_a_later_drift_is_reported_after_an_ambiguity(fx):
    ap = promoted(fx)
    shapes = iter([f"{OWN} {OWN}", "Rewritten.", "Rewritten.", f"{OWN} {OWN}"])

    @wrap_model_call(name="Drifts")
    def drifting(request: Any, handler: Any) -> Any:
        return handler(request.override(system_message=SystemMessage(content=next(shapes))))

    agent = create_agent(Provider([{"content": "ok"}]).model(), system_prompt=OWN, middleware=[drifting, airprompter(ap, slots=TAG, own_prompt=OWN)])
    for _ in range(4):
        ask(agent)
    assert [e["reason"] for e in fx.named("adapter_own_prompt_not_found")] == ["ambiguous", "not_found"]
    rows(fx, ap)


def test_swap_own_prompt_reads_text_blocks_and_bare_strings_skips_none_and_other_blocks_as_the_typescript_twin():
    from airprompter_agent.frameworks.contract import _swap_own_prompt

    image = {"type": "image_url", "image_url": "x"}
    assert _swap_own_prompt(["Own.", None, image, {"type": "text", "text": "After."}], "Own.", "A") == (["A", None, image, {"type": "text", "text": "After."}], None)
    assert _swap_own_prompt([None, {"type": "text", "text": "Pre Own."}], "Own.", "A") == ([None, {"type": "text", "text": "Pre A"}], None)
    assert _swap_own_prompt(["Own.", {"type": "text", "text": "Own."}], "Own.", "A") == (None, "ambiguous")
    assert _swap_own_prompt([None], "Own.", "A") == (None, "not_found")
    assert _swap_own_prompt(None, "Own.", "A") == (None, "not_found")
    assert _swap_own_prompt("x", " \n", "A") == (None, "blank")


def test_without_langchain_the_import_names_the_extra_to_install():
    code = "import sys\nfor name in ('langchain', 'langchain.agents', 'langchain.agents.middleware'): sys.modules[name] = None\ntry:\n    import airprompter_agent.frameworks.langchain\nexcept ImportError as e:\n    print(e)\n"
    out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, check=True).stdout
    assert "pip install 'airprompter-agent[langchain]'" in out

