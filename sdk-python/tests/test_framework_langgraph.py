"""The LangGraph chat model (``frameworks/langgraph``) through a REAL hand-built ``StateGraph`` with ``ToolNode`` and the
real ``ChatOpenAI``, with recorded responses served through the client's own ``http_client`` (an
``httpx.MockTransport``), so these tests read what a provider would receive and the rows that would upload. LangGraph
is not a dependency of this SDK: the suite skips when it is absent, and ``WRAP_LIVE=1`` turns the skip into a failure.

    pip install 'airprompter-agent[langgraph]' langchain-openai && WRAP_LIVE=1 python -m pytest tests/test_framework_langgraph.py
"""

from __future__ import annotations

import asyncio
import json
import os
import threading
from typing import Any
from uuid import UUID

import pytest

if os.environ.get("WRAP_LIVE") != "1":
    pytest.importorskip("langgraph")
    pytest.importorskip("langchain_openai")

try:  # the provider SDKs' own HTTP stack
    import httpx2 as httpx  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover
    import httpx

from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage
from langchain_core.tools import tool
from langchain_openai import ChatOpenAI
from langgraph.graph import END, START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode
from pydantic import BaseModel

from airprompter_agent import RunInput
from airprompter_agent.runtime import VariableSource
from airprompter_agent.frameworks.langgraph import airprompter_chat_model

from .test_run_session import Fixture

TAG = "support.reply"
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
        usage = {"prompt_tokens": turn.get("input", 10), "completion_tokens": turn.get("output", 2), "total_tokens": 12}
        content = turn.get("content", "")
        if body.get("stream"):
            chunk = lambda delta, finish=None: {"id": "c", "object": "chat.completion.chunk", "created": 1, "model": body["model"], "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}  # noqa: E731
            pieces = [content[i : i + 4] for i in range(0, len(content), 4)]
            events = [chunk({"role": "assistant", "content": ""}), *[chunk({"content": p}) for p in pieces], *[chunk({"tool_calls": [{"index": i, **c}]}) for i, c in enumerate(calls)], chunk({}, "tool_calls" if calls else "stop")]
            events.append({"id": "c", "object": "chat.completion.chunk", "created": 1, "model": body["model"], "choices": [], "usage": usage})
            return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=("".join(f"data: {json.dumps(e)}\n\n" for e in events) + "data: [DONE]\n\n").encode())
        message: dict = {"role": "assistant", "content": content, **({"tool_calls": calls} if calls else {})}
        return httpx.Response(200, json={"id": "c", "object": "chat.completion", "created": 1, "model": body["model"], "choices": [{"index": 0, "finish_reason": "tool_calls" if calls else "stop", "message": message}], "usage": usage})

    def model(self, model_id: str = "gpt-5", **extra: Any) -> ChatOpenAI:
        transport = httpx.MockTransport(self.handle)
        return ChatOpenAI(model=model_id, api_key="test-only", max_retries=0, stream_usage=True, http_client=httpx.Client(transport=transport), http_async_client=httpx.AsyncClient(transport=transport), **extra)


@tool
def lookup() -> str:
    """the lookup tool"""
    return "found it"


@tool
def failing() -> str:
    """the lookup tool"""
    raise ValueError("down")


failing.name = "lookup"


@pytest.fixture
def fx():
    fixture = Fixture()
    yield fixture
    for agent in fixture.agents:
        try:
            agent.stop()
        except Exception:  # noqa: BLE001
            pass


def promoted(fx: Fixture, text: str = TEXT, model: str = "gpt-5", start: Any = None, **extra: Any):
    fx.plane.promote([{**fx.plane.slot(tag=TAG, text=text, version_id="ver_a", model=model, variables=extra.pop("variables", [])), **extra}])
    return fx.start(**(start or {}))


def rows(ap: Any, kind: str = "window") -> list[dict]:
    ap.stop()
    return [row for row in ap.drain_memory_sink() if row.get("type") == kind and (kind != "window" or row.get("count", 0) > 0)]


def two_node_graph(model: Any, tools: list = [lookup]) -> Any:  # noqa: B006 — read only
    """research (with tools, in a loop) then draft: the shape of a hand-built agent."""
    researcher = model.bind_tools(tools)

    def research(state: MessagesState) -> dict:
        return {"messages": [researcher.invoke(state["messages"])]}

    async def aresearch(state: MessagesState) -> dict:
        return {"messages": [await researcher.ainvoke(state["messages"])]}

    def draft(state: MessagesState) -> dict:
        return {"messages": [model.invoke(state["messages"])]}

    async def adraft(state: MessagesState) -> dict:
        return {"messages": [await model.ainvoke(state["messages"])]}

    from langchain_core.runnables import RunnableLambda

    graph = StateGraph(MessagesState)
    graph.add_node("research", RunnableLambda(research, afunc=aresearch))
    graph.add_node("tools", ToolNode(tools, handle_tool_errors=True))
    graph.add_node("draft", RunnableLambda(draft, afunc=adraft))
    graph.add_edge(START, "research")
    graph.add_conditional_edges("research", lambda state: "tools" if state["messages"][-1].tool_calls else "draft", ["tools", "draft"])
    graph.add_edge("tools", "research")
    graph.add_edge("draft", END)
    return graph.compile()


FIVE = [{"tools": ["lookup"]}, {"tools": ["lookup"]}, {"tools": ["lookup"]}, {"content": "Research done."}, {"content": "Here is the draft reply."}]
ASK = {"messages": [HumanMessage("hi")]}


@pytest.mark.parametrize("mode", ["invoke", "messages stream", "ainvoke", "messages astream"])
def test_a_two_node_graph_inside_ap_run_is_one_run_with_both_steps(fx, mode):
    ap = promoted(fx)
    provider = Provider(FIVE)
    graph = two_node_graph(airprompter_chat_model(ap, provider.model(), slots=TAG))

    async def asynchronously() -> None:
        async with ap.run(subject="user-1"):
            if mode == "ainvoke":
                await graph.ainvoke(ASK)
            else:
                async for _ in graph.astream(ASK, stream_mode="messages"):
                    pass

    if mode in ("ainvoke", "messages astream"):
        asyncio.run(asynchronously())
    else:
        with ap.run(subject="user-1"):
            graph.invoke(ASK) if mode == "invoke" else [None for _ in graph.stream(ASK, stream_mode="messages")]
    assert [r["system"] for r in provider.requests] == [[TEXT]] * 5
    assert all(r.get("stream") is True for r in provider.requests) == ("stream" in mode)
    ap.stop()
    drained = ap.drain_memory_sink()
    [row] = [r for r in drained if r.get("type") == "window" and r.get("count", 0) > 0]
    assert (row["count"], row["agentRun"], row["modelCalls"], row["tools"], row["toolsReported"]) == (1, 1, 5, {"calls": 3, "errors": 0}, True)
    assert sorted((r["step"], r["modelCalls"]) for r in drained if r.get("type") == "step") == [("draft", 1), ("research", 4)]


def test_streaming_yields_the_same_tokens_as_the_bare_model(fx):
    ap = promoted(fx)
    turns = [{"content": "Seven tokens of reply text here!"}]

    def tokens(model: Any) -> list[str]:
        graph = StateGraph(MessagesState)
        graph.add_node("draft", lambda state: {"messages": [model.invoke(state["messages"])]})
        graph.add_edge(START, "draft")
        graph.add_edge("draft", END)
        with ap.run(subject="user-1"):
            return [chunk.content for chunk, _ in graph.compile().stream(ASK, stream_mode="messages") if chunk.content]

    bare = tokens(Provider(turns).model())
    wrapped = tokens(airprompter_chat_model(ap, Provider(turns).model(), slots=TAG))
    assert len(bare) >= 7 and wrapped == bare


def test_no_ap_run_each_model_call_is_a_one_call_run_logged_once(fx):
    ap = promoted(fx)
    graph = two_node_graph(airprompter_chat_model(ap, Provider([{"content": "a"}, {"content": "b"}]).model(), slots={"research": TAG, "draft": TAG}))
    graph.invoke(ASK)
    [row] = rows(ap)
    assert (row["count"], row["modelCalls"]) == (2, 2)
    assert len(fx.named("run_scope_missing")) == 1


def test_a_run_the_model_opens_takes_the_graph_thread_id_as_its_run_split_id_only_and_a_caller_run_is_joined_as_it_is(fx, monkeypatch):
    ap = promoted(fx)
    opened, subjects, open_run = [], [], ap.open_run

    def spy(input=None, **fields):
        assert getattr(input, "conversation_id", None) is None  # the thread is never the subject's stand-in
        opened.append(getattr(input, "run_split_id", None))
        run = open_run(input, **fields)
        subjects.append((run.subject, run.run_id))
        return run

    monkeypatch.setattr(ap, "open_run", spy)
    graph = two_node_graph(airprompter_chat_model(ap, Provider([{"content": "a"}]).model(), slots=TAG))
    thread = {"configurable": {"thread_id": "thread-7"}}
    graph.invoke(ASK, thread)
    asyncio.run(graph.ainvoke(ASK, thread))
    [None for _ in graph.stream(ASK, thread, stream_mode="messages")]
    assert opened == ["thread-7"] * 6
    # A request test with no subject: six runs of one thread are six subjects, each its own run id, never the thread.
    assert all(subject == run_id for subject, run_id in subjects) and len({subject for subject, _ in subjects}) == 6
    graph.invoke(ASK)  # no thread: the run opens unnamed
    graph.invoke(ASK, {"configurable": {"thread_id": ""}})  # an empty thread id names nothing
    graph.invoke(ASK, {"configurable": {"thread_id": True}})  # nor does a boolean
    assert opened[6:] == [None] * 6
    # A UUID or an integer (0 included) is its text.
    for given in (UUID("0f8fad5b-d9cb-469f-a165-70867728950e"), 7, 0):
        graph.invoke(ASK, {"configurable": {"thread_id": given}})
        assert opened[-2:] == [str(given)] * 2
    with ap.run(conversation_id="mine"):  # the caller's own run, with the conversation it named, is joined
        graph.invoke(ASK, thread)
    assert opened.count("thread-7") == 6
    assert "thread-7" not in json.dumps([fx.events, rows(ap)], default=str)  # never logged, never written to a row


def test_tool_counts_a_failure_and_a_retry_does_not_count_twice(fx):
    ap = promoted(fx)
    model = airprompter_chat_model(ap, Provider([{"content": "one"}, {"content": "two"}]).model(), slots=TAG)
    messages = [HumanMessage("hi"), AIMessage("", tool_calls=[{"id": "t1", "name": "lookup", "args": {}}, {"id": "t2", "name": "lookup", "args": {}}]), ToolMessage("ok", tool_call_id="t1"), ToolMessage("down", tool_call_id="t2", status="error")]
    with ap.run(subject="user-1"):
        model.invoke(messages)
        model.invoke(messages)  # a retry sees the same tool results
    [row] = rows(ap)
    assert (row["tools"], row["modelCalls"]) == ({"calls": 2, "errors": 1}, 2)


def test_a_tool_node_error_reaches_the_count_through_the_graph(fx):
    ap = promoted(fx)
    graph = two_node_graph(airprompter_chat_model(ap, Provider([{"tools": ["lookup"]}, {"content": "ok"}, {"content": "draft"}]).model(), slots=TAG), [failing])
    with ap.run(subject="user-1"):
        graph.invoke(ASK)
    [row] = rows(ap)
    assert row["tools"] == {"calls": 1, "errors": 1}


def test_a_thrown_model_error_is_recorded_and_reraised(fx):
    ap = promoted(fx)
    model = airprompter_chat_model(ap, Provider([{"fail": 500}]).model(), slots=TAG)
    with pytest.raises(Exception):
        with ap.run(subject="user-1"):
            model.invoke([HumanMessage("hi")])
    [row] = rows(ap)
    assert (row["modelCalls"], row["errorClass"]) == (1, "provider_error")


def test_sealed_settings_reach_the_wire_on_chat_openai_over_the_callers_own(fx):
    ap = promoted(fx, inference={"temperatureMilli": 200, "topPBps": 9000, "maxOutputTokens": 300, "stopSequences": ["END"]})
    provider = Provider([{"content": "ok"}])
    with ap.run(subject="user-1"):
        airprompter_chat_model(ap, provider.model(temperature=0.9), slots=TAG).invoke([HumanMessage("hi")])
    [call] = provider.requests
    assert (call["temperature"], call["top_p"], call.get("max_completion_tokens") or call.get("max_tokens"), call["stop"]) == (0.2, 0.9, 300, ["END"])


class Answer(BaseModel):
    answer: str


def test_bind_tools_and_with_structured_output_run_on_the_release_model_when_it_differs(fx):
    ap = promoted(fx, model="gpt-5-mini")
    provider = Provider([{"tools": ["lookup"]}, {"content": json.dumps({"answer": "yes"})}])
    model = airprompter_chat_model(ap, provider.model("gpt-5"), slots=TAG)
    with ap.run(subject="user-1"):
        model.bind_tools([lookup]).invoke([HumanMessage("hi")])
        parsed = model.with_structured_output(Answer, method="json_schema").invoke([HumanMessage("hi")])
    assert parsed == Answer(answer="yes")
    assert [r["model"] for r in provider.requests] == ["gpt-5-mini", "gpt-5-mini"]
    assert len(provider.requests[0]["tools"]) == 1 and provider.requests[1].get("response_format")
    assert all(r["system"] == [TEXT] for r in provider.requests)
    [row] = rows(ap)
    assert (row["modelCalls"], row["tokens"]["input"]) == (2, 20)


def test_include_raw_and_the_system_text_replaces_the_callers_own(fx):
    ap = promoted(fx)
    provider = Provider([{"content": json.dumps({"answer": "yes"})}])
    model = airprompter_chat_model(ap, provider.model(), slots=TAG)

    async def go() -> Any:
        async with ap.run(subject="user-1"):
            return await model.with_structured_output(Answer, method="json_schema", include_raw=True).ainvoke([SystemMessage("own"), HumanMessage("hi")])

    out = asyncio.run(go())
    assert out["parsed"] == Answer(answer="yes") and out["raw"] is not None
    assert provider.requests[0]["system"] == [TEXT]


def test_a_release_no_provider_claims_declines_once_and_the_callers_request_goes_out(fx):
    ap = promoted(fx, model="acme-house-model")
    provider = Provider([{"content": "a"}, {"content": "b"}])
    model = airprompter_chat_model(ap, provider.model("gpt-5"), slots=TAG)
    with ap.run(subject="user-1"):
        model.invoke([SystemMessage("own"), HumanMessage("hi")])
        model.invoke([SystemMessage("own"), HumanMessage("hi")])
    assert [r["system"] for r in provider.requests] == [["own"], ["own"]]
    assert len(fx.named("model_unresolved")) == 1
    [row] = rows(ap)
    assert row["errorClass"] == "model_unresolved"


def test_model_for_maps_the_release_id_and_none_declines(fx):
    ap = promoted(fx, model="gpt-5-mini")
    routed = Provider([{"content": "ok"}])
    with ap.run(subject="user-1"):
        airprompter_chat_model(ap, Provider([]).model(), slots=TAG, model_for=lambda release_id, _caller: routed.model(f"{release_id}-routed")).invoke([HumanMessage("hi")])
    assert [r["model"] for r in routed.requests] == ["gpt-5-mini-routed"]
    own = Provider([{"content": "ok"}])
    with ap.run(subject="user-2"):
        airprompter_chat_model(ap, own.model(), slots=TAG, model_for=lambda *_: None).invoke([HumanMessage("hi")])
    assert [(r["model"], r["system"]) for r in own.requests] == [("gpt-5", [])]


def test_an_unmapped_node_passes_through_unmeasured(fx):
    ap = promoted(fx)
    provider = Provider([{"content": "a"}, {"content": "b"}])
    graph = two_node_graph(airprompter_chat_model(ap, provider.model(), slots={"draft": TAG}))
    with ap.run(subject="user-1"):
        graph.invoke(ASK)
    assert [r["system"] for r in provider.requests] == [[], [TEXT]]
    [row] = rows(ap)
    assert row["modelCalls"] == 1


def test_a_callable_variable_source_fills_under_ainvoke_and_is_unfilled_under_sync_invoke(fx):
    async def name(context: Any) -> str:
        return "Ada"

    ap = promoted(fx, text="Hello {{name}}.", variables=[{"name": "name", "required": True, "trust": "operator"}], start={"variables": {"name": VariableSource(resolve=name, trust="operator")}})
    provider = Provider([{"content": "ok"}])
    model = airprompter_chat_model(ap, provider.model(), slots=TAG)

    async def go() -> None:
        async with ap.run(subject="user-1"):
            await model.ainvoke([HumanMessage("hi")])

    asyncio.run(go())
    with ap.run(subject="user-2"):
        model.invoke([HumanMessage("hi")])  # sync: the coroutine source cannot run, so the slot passes through
    assert [r["system"] for r in provider.requests] == [["Hello Ada."], []]


def test_airprompter_writes_no_prompt_text_into_graph_state(fx):
    ap = promoted(fx, text="CANARY-approved-text")
    graph = two_node_graph(airprompter_chat_model(ap, Provider([{"tools": ["lookup"]}, {"content": "a"}, {"content": "b"}]).model(), slots=TAG))
    with ap.run(RunInput(subject="user-1")):
        out = graph.invoke(ASK)
    assert "CANARY" not in json.dumps(out, default=str)
