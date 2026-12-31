"""Prompts as LangChain tools: ``airprompter(ap, slots=..., tools={name: PromptTool(...)})`` on the REAL ``create_agent`` and
``ChatOpenAI``, over a recorded transport, so these tests read what a provider would receive and the rows that would upload.
Twins of ``sdk-typescript/test/frameworks/langchainPromptTools.test.ts``.

    pip install 'airprompter-agent[langchain]' langchain-openai && WRAP_LIVE=1 python -m pytest tests/test_langchain_prompt_tools.py
"""

from __future__ import annotations

import asyncio
import contextvars
import gc
import json
import os
import threading
import time
import uuid
import weakref
from typing import Any, Callable, Optional

import pytest

if os.environ.get("WRAP_LIVE") != "1":
    pytest.importorskip("langchain")
    pytest.importorskip("langchain_openai")

try:  # the provider SDKs' own HTTP stack
    import httpx2 as httpx  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover
    import httpx

from langchain.agents import create_agent
from langchain.tools import ToolRuntime
from langchain.agents.middleware import AgentMiddleware
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from langchain_core.tools import tool
from langchain_openai import ChatOpenAI
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.types import Command, interrupt

from airprompter_agent.core.protocol.trust import release_digest
from airprompter_agent.frameworks.langchain import PromptTool, airprompter
from airprompter_agent.frameworks.langchain._tools import CallerModels, callers_of
from airprompter_agent.runtime.run import SlotFill as _SlotFill

from .test_run_session import Fixture, disable

ROUTER, BILLING = "support-routing", "billing-reply"
DESCRIPTION = "Helps with a charge, an invoice or a refund."
CONTEXT = {"airprompter": {"subject": "user-1"}}
UNTRUSTED = {"required": False, "trust": "operator"}


class Provider:
    """OpenAI Chat Completions, answered by ``script(system text, how many times it was seen, body)``: a string is the
    final answer, a list of ``(tool, arguments)`` asks for tools, an int is an HTTP failure."""

    def __init__(self, script: Callable[[str, int, dict], Any]):
        self.script, self.requests, self.keys, self.urls, self._lock = script, [], [], [], threading.Lock()

    def handle(self, request: Any) -> Any:
        body = json.loads(request.content)
        system = "".join(m["content"] for m in body["messages"] if m["role"] in ("system", "developer"))
        with self._lock:
            seen = sum(r["system"] == system for r in self.requests)
            n = len(self.requests)
            self.requests.append({**body, "system": system})
            self.keys.append(request.headers.get("authorization"))
            self.urls.append(str(request.url))
        turn = self.script(system, seen, body)
        if isinstance(turn, int):
            return httpx.Response(turn, json={"error": {"message": "failed", "type": "server_error"}})
        calls = [{"id": f"call_{n}_{i}", "type": "function", "function": {"name": name, "arguments": json.dumps(arguments)}} for i, (name, arguments) in enumerate(turn)] if isinstance(turn, list) else []
        content = "" if calls else turn
        usage = {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12}
        if body.get("stream"):
            chunk = lambda delta, finish=None: {"id": "c", "object": "chat.completion.chunk", "created": 1, "model": body["model"], "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}  # noqa: E731
            events = [chunk({"role": "assistant", "content": content}), *[chunk({"tool_calls": [{"index": i, **c}]}) for i, c in enumerate(calls)], chunk({}, "tool_calls" if calls else "stop"), {**chunk({}), "choices": [], "usage": usage}]
            return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=("".join(f"data: {json.dumps(e)}\n\n" for e in events) + "data: [DONE]\n\n").encode())
        return httpx.Response(200, json={"id": "c", "object": "chat.completion", "created": 1, "model": body["model"], "choices": [{"index": 0, "finish_reason": "tool_calls" if calls else "stop", "message": {"role": "assistant", "content": content, **({"tool_calls": calls} if calls else {})}}], "usage": usage})

    def model(self, model_id: str = "gpt-5", **extra: Any) -> ChatOpenAI:
        transport = httpx.MockTransport(self.handle)
        return ChatOpenAI(**{"model": model_id, "api_key": "test-only", "max_retries": 0, "http_client": httpx.Client(transport=transport), "http_async_client": httpx.AsyncClient(transport=transport), **extra})

    def systems(self) -> list[str]:
        return [r["system"] for r in self.requests]


@pytest.fixture
def fx():
    fixture = Fixture()
    yield fixture
    for agent in fixture.agents:
        try:
            agent.stop()
        except Exception:  # noqa: BLE001
            pass


def slot(fx: Fixture, tag: str, text: str, version_id: str, **extra: Any) -> dict:
    variables = [{"name": name, **how} for name, how in extra.pop("variables", {}).items()]
    return fx.plane.slot(tag=tag, text=text, version_id=version_id, model=extra.pop("model", "gpt-5"), variables=variables) | extra


def start(fx: Fixture, billing: Optional[dict] = None, **options: Any) -> Any:
    fx.plane.promote([slot(fx, ROUTER, "Route.", "ver_r"), *([billing] if billing else [])])
    return fx.start(**options)


def asks(arguments: Optional[dict] = None, times: int = 1, name: str = "billing_help", answer: str = "Refunded.") -> Callable[[str, int, dict], Any]:
    """The router calls the tool ``times`` times, then answers; anything else answers ``answer``."""
    return lambda system, seen, _body: ([(name, {"request": "Refund A-1", **(arguments or {})})] if seen < times else "Done.") if system == "Route." else answer


def agent_of(ap: Any, provider: Provider, spec: Optional[PromptTool] = None, model: Any = None, caller: Any = (), checkpointer: Any = None, **options: Any) -> Any:
    middleware = airprompter(ap, slots=ROUTER, tools={"billing_help": spec or PromptTool(BILLING, description=DESCRIPTION)}, **options)
    return create_agent(model or provider.model(), tools=list(caller), middleware=[middleware], checkpointer=checkpointer)


def ask(agent: Any, context: Any = CONTEXT, config: Any = None) -> dict:
    return agent.invoke({"messages": [HumanMessage("hi")]}, config, context=context)


def result_of(state: dict) -> ToolMessage:
    return next(m for m in reversed(state["messages"]) if isinstance(m, ToolMessage))


def rows(fx: Fixture, ap: Any) -> tuple[dict, list]:
    ap.stop()
    drained = ap.drain_memory_sink()
    return {r["tag"]: r for r in drained if r.get("type") == "window" and r.get("count", 0) > 0}, [r for r in drained if r.get("type") == "step"]


# ---------------------------------------------------------------- 1, 4: the release's prompt, one run


@pytest.mark.parametrize("mode", ["invoke", "ainvoke"])
def test_a_prompt_tool_runs_its_approved_prompt_model_and_settings_inside_the_one_run(fx, mode):
    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b", model="gpt-5-mini", inference={"temperatureMilli": 200}))
    provider = Provider(asks())
    agent = agent_of(ap, provider)
    state = ask(agent) if mode == "invoke" else asyncio.run(agent.ainvoke({"messages": [HumanMessage("hi")]}, context=CONTEXT))
    assert [(r["system"], r["model"], r.get("temperature")) for r in provider.requests] == [("Route.", "gpt-5", None), ("Bill.", "gpt-5-mini", 0.2), ("Route.", "gpt-5", None)]
    assert [m["content"] for m in provider.requests[1]["messages"] if m["role"] == "user"] == ["Refund A-1"], "the tool sees its request alone"
    assert (result_of(state).content, result_of(state).status) == ("Refunded.", "success")
    [offered] = provider.requests[0]["tools"]
    assert offered["function"]["description"] == DESCRIPTION and list(offered["function"]["parameters"]["properties"]) == ["request"]
    assert "tools" not in provider.requests[1], "the prompt does not get its own tool"
    assert [entry["tag"] for entry in ap.explain(state["airprompter_run_ref"])] == [ROUTER, BILLING], "feedback on the run reaches both versions"
    by_tag, steps = rows(fx, ap)
    router, billing = by_tag[ROUTER], by_tag[BILLING]
    assert (router["count"], router["agentRun"], router["modelCalls"], router["tools"], router["status"]) == (1, 1, 2, {"calls": 1, "errors": 0}, "ok")
    assert (billing["count"], billing["agentRun"], billing["modelCalls"], billing["tools"], billing["status"], billing["versionId"]) == (1, 0, 1, {"calls": 0, "errors": 0}, "ok", "ver_b")
    assert (router["tokens"]["input"], billing["tokens"]["input"], billing["tokens"]["output"]) == (20, 10, 2), "no call counted twice"
    assert [(s["tag"], s["step"], s["modelCalls"]) for s in steps] == [(BILLING, "billing_help", 1)], "the step is the tool's name"


def test_a_new_release_reaches_the_next_requests_tool_call_and_never_moves_a_run_that_placed_the_slot(fx):
    ap = start(fx, slot(fx, BILLING, "Bill v1.", "ver_1"))

    def script(system: str, seen: int, _body: dict) -> Any:
        if system == "Bill v1." and seen == 0:  # a release lands between this run's two tool calls
            fx.plane.promote([slot(fx, ROUTER, "Route.", "ver_r"), slot(fx, BILLING, "Bill v2.", "ver_2", model="gpt-5-mini")])
            ap.sync_now()
        if system != "Route.":
            return "ok"
        return [("billing_help", {"request": "x"})] if seen in (0, 1, 3) else "Done."  # twice in the first request, once in the next

    provider = Provider(script)
    agent = agent_of(ap, provider)
    ask(agent)
    assert provider.systems() == ["Route.", "Bill v1.", "Route.", "Bill v1.", "Route."], "one run, one version"
    ask(agent)
    assert provider.systems()[5:] == ["Route.", "Bill v2.", "Route."] and provider.requests[6]["model"] == "gpt-5-mini", "no rebuild"


def split_tool(fx: Fixture, subject_key: str) -> Any:
    """The tool's slot in a 50/50 test. Under its salt conversation-1 hashes to the candidate and conversation-7 to the control."""
    route, base, candidate = slot(fx, ROUTER, "Route.", "ver_r"), slot(fx, BILLING, "Base.", "ver_b"), slot(fx, BILLING, "Candidate.", "ver_c")
    fx.plane.promote([route, base], experiments=[{"tag": BILLING, "experimentId": "exp_1", "salt": "AAECAwQFBgcICQoLDA0ODw", "subjectKey": subject_key, "arms": [{"arm": "control", "weightBps": 5000, "releaseDigest": release_digest([base, route]), "overrides": []}, {"arm": "candidate", "weightBps": 5000, "releaseDigest": release_digest([candidate, route]), "overrides": [candidate]}]}])
    return fx.start()


@pytest.mark.parametrize("mode", ["invoke", "ainvoke"])
def test_a_tools_prompt_split_by_run_takes_the_arm_of_the_agents_thread_whatever_the_subject(fx, mode):
    ap = split_tool(fx, "run")
    provider = Provider(lambda system, _seen, body: "ok" if system != "Route." else "Done." if body["messages"][-1]["role"] == "tool" else [("billing_help", {"request": "x"})])
    agent = agent_of(ap, provider)

    def served(thread: Optional[str], subject: str) -> str:
        context, config, before = {"airprompter": {"subject": subject}}, {"configurable": {"thread_id": thread}} if thread else None, len(provider.requests)
        ask(agent, context, config) if mode == "invoke" else asyncio.run(agent.ainvoke({"messages": [HumanMessage("hi")]}, config, context=context))
        [system] = [r["system"] for r in provider.requests[before:] if r["system"] != "Route."]
        return system

    for subject in ("user-1", "user-2", "user-3"):
        assert (served("conversation-1", subject), served("conversation-7", subject)) == ("Candidate.", "Base."), subject
    assert fx.named("run_split_unnamed") == [], "the thread named every run"
    served(None, "user-1")
    assert [(e["tag"], e["experimentId"]) for e in fx.named("run_split_unnamed")] == [(BILLING, "exp_1")]


def test_a_tools_prompt_split_by_customer_still_follows_the_subject_and_never_the_thread(fx):
    ap = split_tool(fx, "request")
    provider = Provider(lambda system, _seen, body: "ok" if system != "Route." else "Done." if body["messages"][-1]["role"] == "tool" else [("billing_help", {"request": "x"})])
    agent = agent_of(ap, provider)
    for subject, thread in (("conversation-1", "conversation-7"), ("conversation-7", "conversation-1")):
        ask(agent, {"airprompter": {"subject": subject}}, {"configurable": {"thread_id": thread}})
    assert [system for system in provider.systems() if system != "Route."] == ["Candidate.", "Base."]


# ---------------------------------------------------------------- 2: variables


ARGUMENTS = {"order_id": "The order the customer names."}


def test_the_runs_variables_and_the_sources_fill_the_tools_prompt_and_each_prompt_takes_what_it_declares(fx):
    declared = {"name": {"required": True, "trust": "operator"}, "plan": {"required": True, "trust": "operator"}}
    ap = start(fx, slot(fx, BILLING, "Bill {{name}} on {{plan}}.", "ver_b", variables=declared))
    ap.variables.provide("plan", {"resolve": lambda context: f"pro/{context.subject}/{context.tag}", "trust": "operator"})
    provider = Provider(asks())
    ask(agent_of(ap, provider), {"airprompter": {"subject": "user-1", "variables": {"name": "Ann"}}})
    assert provider.systems() == ["Route.", "Bill Ann on pro/user-1/billing-reply.", "Route."], "the router, which declares neither, is still approved"


def test_a_variable_the_model_fills_joins_the_schema_renders_fenced_and_differs_per_call_on_one_version(fx):
    ap = start(fx, slot(fx, BILLING, "Order {{order_id}}.", "ver_1", variables={"order_id": {"required": True, "trust": "operator"}}))

    def script(system: str, seen: int, _body: dict) -> Any:
        if system != "Route.":
            if len(provider.requests) == 2:
                fx.plane.promote([slot(fx, ROUTER, "Route.", "ver_r"), slot(fx, BILLING, "New {{order_id}}.", "ver_2", variables={"order_id": UNTRUSTED})])
                ap.sync_now()
            return "ok"
        return [("billing_help", {"request": "x", "order_id": f"A-{seen}"})] if seen < 2 else "Done."

    provider = Provider(script)
    ask(agent_of(ap, provider, PromptTool(BILLING, description=DESCRIPTION, arguments=ARGUMENTS)))
    parameters = provider.requests[0]["tools"][0]["function"]["parameters"]
    assert parameters["required"] == ["request", "order_id"] and parameters["properties"]["order_id"]["description"] == ARGUMENTS["order_id"]
    first, second = provider.systems()[1], provider.systems()[3]
    assert first.startswith("Order <") and "A-0" in first, "a model's value is fenced as end-user text, though the prompt trusts the variable"
    assert second == first.replace("A-0", "A-1"), "the second call renders its own argument, on the version the run pinned before the release"
    by_tag, _ = rows(fx, ap)
    assert (by_tag[BILLING]["count"], by_tag[BILLING]["modelCalls"], by_tag[BILLING]["versionId"]) == (1, 2, "ver_1")


@pytest.mark.parametrize("wins", [False, True])
def test_the_callers_value_and_a_trusted_source_beat_the_models_unless_model_wins_names_them(fx, wins):
    ap = start(fx, slot(fx, BILLING, "{{given}}/{{sourced}}", "ver_b", variables={"given": UNTRUSTED, "sourced": UNTRUSTED}))
    ap.variables.provide("sourced", {"resolve": lambda _context: "source", "trust": "operator"})
    names = ("given", "sourced")
    provider = Provider(asks({name: "model" for name in names}))
    ask(agent_of(ap, provider, PromptTool(BILLING, description=DESCRIPTION, arguments=dict.fromkeys(names, "x"), model_wins=names if wins else ())), {"airprompter": {"variables": {"given": "caller"}}})
    assert provider.systems()[1].count("model") == (2 if wins else 0)
    assert wins or provider.systems()[1] == "caller/source"


def test_a_source_that_answers_nothing_is_not_filled_by_the_model(fx):
    ap = start(fx, slot(fx, BILLING, "Order {{order_id}}.", "ver_b", variables={"order_id": {"required": True, "trust": "operator"}}))
    ap.variables.provide("order_id", {"resolve": lambda _context: None, "trust": "operator"})
    provider = Provider(asks({"order_id": "A-1"}))
    state = ask(agent_of(ap, provider, PromptTool(BILLING, description=DESCRIPTION, arguments=ARGUMENTS)))
    assert "variables_unfilled" in result_of(state).content and provider.systems() == ["Route.", "Route."]


def test_parallel_calls_of_one_tool_each_render_their_own_argument_on_one_version(fx):
    ap = start(fx, slot(fx, BILLING, "Order {{order_id}}.", "ver_1", variables={"order_id": {"required": True, "trust": "operator"}}))
    orders = ["A-1", "A-2", "A-3"]
    provider = Provider(lambda system, seen, _body: next(f"re {order}" for order in orders if order in system) if system != "Route." else [("billing_help", {"request": "x", "order_id": order}) for order in orders] if seen == 0 else "Done.")
    state = ask(agent_of(ap, provider, PromptTool(BILLING, description=DESCRIPTION, arguments=ARGUMENTS)))
    assert [m.content for m in state["messages"] if isinstance(m, ToolMessage)] == ["re A-1", "re A-2", "re A-3"]
    by_tag, _ = rows(fx, ap)
    assert (by_tag[BILLING]["count"], by_tag[BILLING]["modelCalls"], by_tag[ROUTER]["tools"]["calls"]) == (1, 3, 3)


# ---------------------------------------------------------------- 3: subject, segments, A/B


def test_the_arm_follows_the_requests_subject_or_thread_and_a_model_cannot_set_it(fx):
    router, a, b = slot(fx, ROUTER, "Route.", "ver_r"), slot(fx, BILLING, "Bill A.", "ver_a"), slot(fx, BILLING, "Bill B.", "ver_b")
    fx.plane.promote([router, a], experiments=[{"experimentId": "exp_1", "tag": BILLING, "salt": "AAECAwQFBgcICQoLDA0ODw", "subjectKey": "request", "arms": [
        {"arm": "control", "weightBps": 5000, "releaseDigest": release_digest([router, a]), "overrides": []},
        {"arm": "candidate", "weightBps": 5000, "releaseDigest": release_digest([router, b]), "overrides": [b]},
    ]}])
    ap = fx.start()
    provider = Provider(lambda system, _seen, body: ([("billing_help", {"request": "x", "subject": "forced", "tags": {"tier": "x"}})] if body["messages"][-1]["role"] == "user" else "Done.") if system == "Route." else "ok")
    agent = agent_of(ap, provider, checkpointer=InMemorySaver())
    seen = set()
    for i in range(16):
        with ap.run(subject=f"user-{i}") as run:
            expected = run.place(BILLING).instructions
        ask(agent, {"airprompter": {"subject": f"user-{i}"}}, {"configurable": {"thread_id": f"s-{i}"}})
        assert provider.systems()[-2] == expected, "the arm the subject gets anywhere else"
        ask(agent, {}, {"configurable": {"thread_id": f"user-{i}"}})
        assert provider.systems()[-2] == expected, "the thread stands in for the subject"
        seen.add(expected)
    assert seen == {"Bill A.", "Bill B."}


def test_the_requests_tags_choose_the_tools_segment_never_the_models(fx):
    gold = slot(fx, BILLING, "Bill gold.", "ver_g")
    billing = slot(fx, BILLING, "Bill.", "ver_b", variants=[{"variantId": "gold", "when": {"key": "tier", "is": "gold"}, "pin": gold}])
    fx.plane.promote([slot(fx, ROUTER, "Route.", "ver_r"), billing], required_capabilities=["segment_rules", "variant_rules"])
    ap = fx.start()
    provider = Provider(lambda system, _seen, body: ([("billing_help", {"request": "x", "tags": {"tier": "gold"}})] if body["messages"][-1]["role"] == "user" else "Done.") if system == "Route." else "ok")
    agent = agent_of(ap, provider)
    for tier in ("free", "gold"):
        ask(agent, {"airprompter": {"subject": "user-1", "tags": {"tier": tier}}})
    assert [system for system in provider.systems() if system != "Route."] == ["Bill.", "Bill gold."]


# ---------------------------------------------------------------- 5: the model


def test_the_tools_model_is_built_from_the_parent_requests_and_keeps_its_key_and_gateway(fx):
    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b", model="gpt-5-mini"))
    provider = Provider(asks())
    ask(agent_of(ap, provider, model=provider.model("gpt-4.1", api_key="callers-key", base_url="https://gateway.test/v1")))
    assert [r["model"] for r in provider.requests] == ["gpt-5", "gpt-5-mini", "gpt-5"]
    assert set(provider.keys) == {"Bearer callers-key"} and all(url.startswith("https://gateway.test/v1/") for url in provider.urls)


def test_model_for_maps_the_tools_model_from_the_callers(fx):
    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b", model="gpt-5-mini"))
    provider = Provider(asks())
    given = provider.model("gpt-4.1")
    seen: list = []
    ask(agent_of(ap, provider, model=given, model_for=lambda release_id, caller: seen.append((release_id, caller is given)) or provider.model(f"mapped-{release_id}")))
    assert [r["model"] for r in provider.requests] == ["mapped-gpt-5", "mapped-gpt-5-mini", "mapped-gpt-5"]
    assert seen == [("gpt-5", True), ("gpt-5-mini", True)]


# ---------------------------------------------------------------- 6: options, streaming, interrupts


def test_return_direct_ends_the_turn_with_the_tools_answer(fx):
    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))
    provider = Provider(asks())
    state = ask(agent_of(ap, provider, PromptTool(BILLING, description=DESCRIPTION, return_direct=True)))
    assert provider.systems() == ["Route.", "Bill."] and state["messages"][-1].content == "Refunded."
    assert len(ap.explain(state["airprompter_run_ref"])) == 2, "the reference still names the tool's version"


def test_return_direct_ends_the_turn_on_a_failure_too(fx):
    ap = start(fx)
    provider = Provider(asks())
    state = ask(agent_of(ap, provider, PromptTool(BILLING, description=DESCRIPTION, return_direct=True)))
    last = state["messages"][-1]
    assert (last.status, last.content, provider.systems()) == ("error", "Sorry, this could not be answered right now.", ["Route."]), "LangChain's own rule, so a customer may read it"


def test_the_prompts_own_tools_run_with_the_callers_context_and_count_on_its_slot(fx):
    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))
    seen: list = []

    @tool
    def lookup(runtime: ToolRuntime) -> str:
        """looks it up"""
        seen.append(runtime.context)
        return "found"

    def script(system: str, seen_before: int, _body: dict) -> Any:
        return asks()(system, seen_before, {}) if system == "Route." else ([("lookup", {})] if seen_before == 0 else "Refunded.")

    provider = Provider(script)
    ask(agent_of(ap, provider, PromptTool(BILLING, description=DESCRIPTION, tools=[lookup])))
    assert seen == [CONTEXT] and provider.systems() == ["Route.", "Bill.", "Bill.", "Route."]
    by_tag, _ = rows(fx, ap)
    assert (by_tag[ROUTER]["tools"], by_tag[BILLING]["tools"], by_tag[BILLING]["modelCalls"]) == ({"calls": 1, "errors": 0}, {"calls": 1, "errors": 0}, 2)


def test_a_prompt_whose_tools_loop_stops_at_max_model_calls(fx):
    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))

    @tool
    def lookup() -> str:
        """looks it up"""
        return "found"

    provider = Provider(lambda system, seen, body: asks()(system, seen, body) if system == "Route." else [("lookup", {})])
    state = ask(agent_of(ap, provider, PromptTool(BILLING, description=DESCRIPTION, tools=[lookup], max_model_calls=3)))
    assert provider.systems().count("Bill.") == 3 and "model_call_limit" in result_of(state).content
    assert state["messages"][-1].content == "Done."


def test_streamed_tokens_name_the_tool_they_come_from(fx):
    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))
    provider = Provider(asks())
    agent = agent_of(ap, provider, model=provider.model(stream_usage=True))
    seen = [(chunk.text, metadata.get("lc_agent_name"), metadata.get("tags") or []) for _ns, (chunk, metadata) in agent.stream({"messages": [HumanMessage("hi")]}, context=CONTEXT, stream_mode="messages", subgraphs=True) if chunk.type == "AIMessageChunk" and chunk.text]
    assert [(text, name, "airprompter:tool:billing_help" in tags) for text, name, tags in seen] == [("Refunded.", "billing_help", True), ("Done.", None, False)]
    by_tag, _ = rows(fx, ap)
    assert by_tag[BILLING]["tokens"]["input"] == 10


@pytest.mark.parametrize("mode", ["invoke", "ainvoke"])
def test_an_interrupt_inside_the_prompts_tool_pauses_the_parent_and_resumes_in_place_as_one_run(fx, mode):
    ap = start(fx, slot(fx, BILLING, "Order {{order_id}}.", "ver_b", variables={"order_id": UNTRUSTED}))

    @tool
    def refund() -> str:
        """asks a human"""
        return f"approved: {interrupt('approve?')}"

    provider = Provider(lambda system, seen, body: asks({"order_id": "A-1"})(system, seen, body) if system == "Route." else ([("refund", {})] if seen == 0 else "Refunded."))
    agent = agent_of(ap, provider, PromptTool(BILLING, description=DESCRIPTION, tools=[refund], arguments=ARGUMENTS), checkpointer=InMemorySaver())
    config = {"configurable": {"thread_id": "t1"}}

    def go(request: Any) -> Any:
        return agent.invoke(request, config, context=CONTEXT) if mode == "invoke" else asyncio.run(agent.ainvoke(request, config, context=CONTEXT))

    assert "__interrupt__" in go({"messages": [HumanMessage("hi")]}) and not fx.named("adapter_prompt_tool_failed")
    state = go(Command(resume="yes"))
    assert [s.split(" ")[0] for s in provider.systems()] == ["Route.", "Order", "Order", "Route."], "nothing the prompt did runs twice"
    assert state["messages"][-1].content == "Done."
    by_tag, _ = rows(fx, ap)
    assert (by_tag[ROUTER]["count"], by_tag[ROUTER]["tools"], by_tag[BILLING]["count"], by_tag[BILLING]["tools"]) == (1, {"calls": 1, "errors": 0}, 1, {"calls": 1, "errors": 0})


# ---------------------------------------------------------------- 7: failure


def refused(fx: Fixture, state: dict, provider: Provider, reason: str, **event: Any) -> None:
    message = result_of(state)
    assert (message.status, message.content) == ("error", f"billing_help could not answer ({reason}). No action is confirmed. Do not say that anything was done; tell the user this could not be completed now.")
    assert state["messages"][-1].content == "Done.", "the agent carries on"
    [said] = fx.named("adapter_prompt_tool_failed")
    assert {k: said[k] for k in ("adapter", "slot", "method", "tool", "reason")} == {"adapter": "langchain", "slot": BILLING, "method": "tool", "tool": "billing_help", "reason": reason}
    assert said["runId"] == fx.named("run_placed")[0]["runId"] if fx.named("run_placed") else said["runId"]
    assert {k: v for k, v in said.items() if k not in ("adapter", "slot", "method", "tool", "reason", "event", "sdk", "agentId", "target", "runId")} == {"acted": False, **event}
    assert all(system for system in provider.systems()), "no model was ever asked with no system prompt"


@pytest.mark.parametrize("reason", ["slot_not_in_release", "slot_disabled", "variables_unfilled", "model_unresolved"])
def test_a_prompt_that_cannot_be_placed_is_an_error_the_agent_reads_and_no_model_is_asked(fx, reason):
    billing = {
        "slot_not_in_release": None,
        "variables_unfilled": slot(fx, BILLING, "Bill {{name}}.", "ver_b", variables={"name": {"required": True, "trust": "operator"}}),
        "model_unresolved": slot(fx, BILLING, "Bill.", "ver_b", model="nobodys-model"),
    }.get(reason, slot(fx, BILLING, "Bill.", "ver_b"))
    fx.plane.promote([slot(fx, ROUTER, "Route.", "ver_r"), *([billing] if billing else [])], directives=[disable("slot", tag=BILLING)] if reason == "slot_disabled" else [])
    ap = fx.start()
    provider = Provider(asks())
    state = ask(agent_of(ap, provider))
    refused(fx, state, provider, reason)
    assert provider.systems() == ["Route.", "Route."]
    by_tag, _ = rows(fx, ap)
    assert by_tag[ROUTER]["tools"] == {"calls": 1, "errors": 1} and by_tag[ROUTER]["status"] == "ok"
    if reason in ("variables_unfilled", "model_unresolved"):
        assert (by_tag[BILLING]["status"], by_tag[BILLING]["modelCalls"]) == ("error", 0), "one error row against the version it could not serve"


def test_with_no_release_at_all_the_agent_runs_its_own_prompt_and_its_tools_say_why(fx):
    ap = fx.start()
    provider = Provider(lambda system, seen, _body: [("billing_help", {"request": "x"})] if seen == 0 else "Done.")
    middleware = airprompter(ap, slots=ROUTER, tools={"billing_help": PromptTool(BILLING, description=DESCRIPTION)})
    state = ask(create_agent(provider.model(), system_prompt="Own.", middleware=[middleware]))
    refused(fx, state, provider, "no_verified_release")
    assert provider.systems() == ["Own.", "Own."]


def test_a_provider_failure_inside_the_tool_never_fails_the_agent_and_is_counted_with_its_class(fx):
    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))
    provider = Provider(lambda system, seen, body: asks()(system, seen, body) if system == "Route." else 500)
    state = ask(agent_of(ap, provider))
    refused(fx, state, provider, "call_failed", errorClass="provider_error")
    by_tag, steps = rows(fx, ap)
    assert (by_tag[ROUTER]["tools"], by_tag[BILLING]["modelCalls"]) == ({"calls": 1, "errors": 1}, 1)
    assert [(s["step"], s["status"], s["errorClass"]) for s in steps] == [("billing_help", "error", "provider_error")]


def test_arguments_that_are_not_text_are_an_error_the_model_can_correct(fx):
    ap = start(fx, slot(fx, BILLING, "Order {{order_id}}.", "ver_b", variables={"order_id": UNTRUSTED}))
    provider = Provider(asks({"order_id": 7}))
    refused(fx, ask(agent_of(ap, provider, PromptTool(BILLING, description=DESCRIPTION, arguments=ARGUMENTS))), provider, "arguments_invalid")


# ---------------------------------------------------------------- approvals that take longer than a run, and other hosts


def approvals(fx: Fixture, position: str) -> tuple[Any, Provider, Callable[..., Any], list]:
    """A refund that waits for a human, ``before`` the prompt tool (LangChain's approval middleware on it) or ``inside`` it (on
    the prompt's own tool). ``host(...)`` is one process's agent over the same checkpoints."""
    from langchain.agents.middleware import HumanInTheLoopMiddleware

    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))
    refunds: list = []

    @tool
    def refund() -> str:
        """refunds the order"""
        refunds.append("A-1")
        return "refunded"

    provider = Provider(lambda system, seen, body: asks()(system, seen, body) if system == "Route." else ([("refund", {})] if body["messages"][-1]["role"] == "user" else "Refunded."))
    saver = InMemorySaver()

    def host(key: str = "customer-key", **options: Any) -> Any:
        spec = PromptTool(BILLING, description=DESCRIPTION, tools=[refund], middleware=[HumanInTheLoopMiddleware(interrupt_on={"refund": True})] if position == "inside" else [])
        before = [HumanInTheLoopMiddleware(interrupt_on={"billing_help": True})] if position == "before" else []
        return create_agent(provider.model(api_key=key), middleware=[*before, airprompter(ap, slots=ROUTER, tools={"billing_help": spec}, **options)], checkpointer=saver)

    return ap, provider, host, refunds


THREAD = {"configurable": {"thread_id": "t1"}}
YES = Command(resume={"decisions": [{"type": "approve"}]})


@pytest.mark.parametrize("position", ["before", "inside"])
@pytest.mark.parametrize("mode", ["invoke", "ainvoke"])
def test_an_approval_longer_than_the_idle_sweep_still_runs_the_approved_action_on_the_callers_model(fx, position, mode):
    ap, provider, host, refunds = approvals(fx, position)
    agent = host()
    assert "__interrupt__" in ask(agent, config=THREAD)
    fx.advance(16 * 60_000)
    ap.open_run().end()  # every open runs the idle sweep first
    state = agent.invoke(YES, THREAD, context=CONTEXT) if mode == "invoke" else asyncio.run(agent.ainvoke(YES, THREAD, context=CONTEXT))
    assert (refunds, result_of(state).content, state["messages"][-1].content) == (["A-1"], "Refunded.", "Done.")
    assert set(provider.keys) == {"Bearer customer-key"}


@pytest.mark.parametrize("position", ["before", "inside"])
@pytest.mark.parametrize("given", ["model", "function"])
def test_an_approval_answered_on_another_host_runs_on_tool_model(fx, position, given):
    _ap, provider, host, refunds = approvals(fx, position)
    ask(host(), config=THREAD)
    callers_of(_ap)._held.clear()  # another process
    before = len(provider.keys)
    context = {**CONTEXT, "tenant": "acme"}
    tool_model = provider.model(api_key="acme-key") if given == "model" else (lambda context: provider.model(api_key=f"{context['tenant']}-key"))
    state = host(tool_model=tool_model).invoke(YES, THREAD, context=context)
    assert (refunds, state["messages"][-1].content) == (["A-1"], "Done.")
    assert provider.keys[before:] == ["Bearer acme-key"] * (len(provider.keys) - before - 1) + ["Bearer customer-key"], "the tool's calls, then the agent's own"


def failing(_context: Any) -> Any:
    raise KeyError("CANARY-TENANT")


async def awaited(_context: Any) -> Any:
    return None


NO = Command(resume={"decisions": [{"type": "reject", "message": "no"}]})


@pytest.mark.parametrize("mode", ["invoke", "ainvoke"])
@pytest.mark.parametrize("position", ["before", "inside"])
@pytest.mark.parametrize("answer", [YES, NO], ids=["approve", "reject"])
@pytest.mark.parametrize("tool_model", [None, lambda _context: None, failing, awaited])
def test_an_approval_answered_where_there_is_no_model_runs_that_action_alone_and_the_agent_is_told(fx, mode, position, answer, tool_model):
    ap, provider, host, refunds = approvals(fx, position)
    ask(host(), config=THREAD)
    callers_of(ap)._held.clear()  # another process
    asked = len(provider.requests)
    agent = host(tool_model=tool_model)
    state = agent.invoke(answer, THREAD, context=CONTEXT) if mode == "invoke" else asyncio.run(agent.ainvoke(answer, THREAD, context=CONTEXT))
    approved = ["A-1"] if position == "inside" and answer is YES else []  # the very action the human was shown
    assert "__interrupt__" not in state and refunds == approved and state["messages"][-1].content == "Done."
    assert [request["system"] for request in provider.requests[asked:]] == ["Route."], "the agent alone was asked again"
    said = fx.named("adapter_prompt_tool_failed")
    if position == "before" and answer is NO:
        assert said == [], "a rejected call never reaches the tool"
    else:
        assert result_of(state).content == "billing_help could not answer (caller_model_unknown). " + ("Some of its actions may have run: check before you call it again." if approved else "No action is confirmed. Do not say that anything was done; tell the user this could not be completed now.")
        assert [(e["tool"], e["reason"], e.get("error")) for e in said] == [("billing_help", "caller_model_unknown", {failing: "KeyError", None: None}.get(tool_model, said[0].get("error")))]
    assert "CANARY" not in json.dumps(fx.events, default=str)
    later = host(tool_model=provider.model()).invoke(None, THREAD, context=CONTEXT)
    assert refunds == approved and "__interrupt__" not in later


REASONS = ["arguments_invalid", "slot_not_in_release", "slot_disabled", "variables_unfilled", "model_unresolved", "model_call_limit", "empty_answer", "call_failed"]


@pytest.mark.parametrize("mode", ["invoke", "ainvoke"])
@pytest.mark.parametrize("topology", ["flat", "nested"])
@pytest.mark.parametrize("meanwhile", ["held", "lost", "raising", "given", *REASONS])
@pytest.mark.parametrize("answer", [YES, NO], ids=["approve", "reject"])
def test_an_answer_reaches_the_refund_it_was_given_to_and_never_the_next_one(fx, mode, topology, meanwhile, answer):
    """A support agent, or a supervisor's tool that runs one: the prompt tool's own refund of 10 waits, then the agent's of 9999.
    What happened ``meanwhile`` is where its model is, or every reason a prompt tool has to give no answer."""
    from langchain.agents.middleware import HumanInTheLoopMiddleware

    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))
    refunds: list = []
    approval = HumanInTheLoopMiddleware(interrupt_on={"refund": True})

    @tool
    def refund(amount: int) -> str:
        """refunds"""
        refunds.append(amount)
        return "refunded"

    def script(system: str, _seen: int, body: dict) -> Any:
        done = sum(message["role"] == "tool" for message in body["messages"])
        if system == "Lead.":
            return "Done." if done else [("support", {})]
        if system == "Bill.":
            return {"model_call_limit": [("note", {})], "empty_answer": "", "call_failed": 500}.get(meanwhile, "Billed.") if done else [("refund", {"amount": 10})]
        return ([("billing_help", {"request": "x"})], [("refund", {"amount": 9999})], "Done.")[min(done, 2)]

    @tool
    def note() -> str:
        """notes"""
        return "noted"

    provider, saver, options, given = Provider(script), InMemorySaver(), {}, {}

    def agent() -> Any:
        ours = airprompter(ap, slots=ROUTER, tools={"billing_help": PromptTool(BILLING, description=DESCRIPTION, tools=[refund, note], middleware=[approval], max_model_calls=1, **given)}, **options)
        return create_agent(provider.model(), tools=[refund], middleware=[approval, ours], checkpointer=saver if topology == "flat" else None)

    @tool
    def support() -> str:
        """asks support"""
        return agent().invoke({"messages": [HumanMessage("hi")]}, context=CONTEXT)["messages"][-1].text

    async def asupport() -> str:
        """asks support"""
        return (await agent().ainvoke({"messages": [HumanMessage("hi")]}, context=CONTEXT))["messages"][-1].text

    def go(request: Any) -> list:
        top = agent() if topology == "flat" else create_agent(provider.model(), tools=[support if mode == "invoke" else tool("support")(asupport)], system_prompt="Lead.", checkpointer=saver)
        given = {"context": CONTEXT} if topology == "flat" else {}
        state = top.invoke(request, THREAD, **given) if mode == "invoke" else asyncio.run(top.ainvoke(request, THREAD, **given))
        return [action["args"]["amount"] for each in state.get("__interrupt__", []) for action in each.value["action_requests"]]

    assert (go({"messages": [HumanMessage("hi")]}), refunds) == ([10], [])
    if meanwhile in ("lost", "raising", "given"):
        callers_of(ap)._held.clear()  # another process
    options.update({"raising": {"tool_model": failing}, "given": {"tool_model": provider.model()}}.get(meanwhile, {}))
    if meanwhile == "arguments_invalid":
        given["arguments"] = ARGUMENTS  # a deploy gave the prompt an argument the waiting call does not have
    released = {
        "slot_not_in_release": [],
        "slot_disabled": [slot(fx, BILLING, "Bill.", "ver_b")],
        "variables_unfilled": [slot(fx, BILLING, "Bill {{name}}.", "ver_c", variables={"name": {"required": True, "trust": "operator"}})],
        "model_unresolved": [slot(fx, BILLING, "Bill.", "ver_c", model="nobodys-model")],
    }.get(meanwhile)
    if released is not None:
        fx.plane.promote([slot(fx, ROUTER, "Route.", "ver_r"), *released], directives=[disable("slot", tag=BILLING)] if meanwhile == "slot_disabled" else [])
        ap.sync_now()
        fx.advance(16 * 60_000)
        ap.open_run().end()  # the idle sweep: the resume is a new run, on the new release
    ran = [10] if answer is YES else []
    assert (go(answer), refunds) == ([9999], ran), "the second refund is asked for, not run"
    reason = {"lost": "caller_model_unknown", "raising": "caller_model_unknown", "held": None, "given": None}.get(meanwhile, meanwhile)
    assert [(e["reason"], e["acted"]) for e in fx.named("adapter_prompt_tool_failed")] == ([(reason, bool(ran) or reason == "model_call_limit")] if reason else [])
    assert (go(NO), refunds) == ([], ran)


class Review(AgentMiddleware):
    """Asks a human about the tool's answer, inside the same tool step."""

    def wrap_tool_call(self, request: Any, handler: Any) -> Any:
        answer = handler(request)
        interrupt("send it?")
        return answer


def test_a_middleware_that_asks_after_the_tool_still_asks(fx):
    from langchain.agents.middleware import HumanInTheLoopMiddleware

    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))
    refunds: list = []

    @tool
    def refund() -> str:
        """refunds"""
        refunds.append(1)
        return "refunded"

    provider = Provider(lambda system, seen, body: asks()(system, seen, body) if system == "Route." else [("refund", {})])
    ours = airprompter(ap, slots=ROUTER, tools={"billing_help": PromptTool(BILLING, description=DESCRIPTION, tools=[refund], middleware=[HumanInTheLoopMiddleware(interrupt_on={"refund": True})])})
    agent = create_agent(provider.model(), middleware=[Review(), ours], checkpointer=InMemorySaver())
    ask(agent, config=THREAD)
    callers_of(ap)._held.clear()  # another process
    state = agent.invoke(YES, THREAD, context=CONTEXT)
    assert ([each.value for each in state["__interrupt__"]], refunds) == (["send it?"], [1])


def test_with_no_model_a_retry_middleware_makes_no_answer_of_the_refusal_and_an_earlier_action_is_told(fx):
    from langchain.agents.middleware import HumanInTheLoopMiddleware, ModelRetryMiddleware

    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))

    @tool
    def note() -> str:
        """notes"""
        return "noted"

    @tool
    def refund() -> str:
        """refunds"""
        raise AssertionError("rejected")

    provider = Provider(lambda system, seen, body: asks()(system, seen, body) if system == "Route." else [("note", {})] if seen == 0 else [("refund", {})])
    spec = PromptTool(BILLING, description=DESCRIPTION, tools=[note, refund], middleware=[ModelRetryMiddleware(max_retries=1, initial_delay=0), HumanInTheLoopMiddleware(interrupt_on={"refund": True})])
    agent = agent_of(ap, provider, spec, checkpointer=InMemorySaver())
    ask(agent, config=THREAD)
    callers_of(ap)._held.clear()  # another process
    state = agent.invoke(NO, THREAD, context=CONTEXT)
    assert result_of(state).content == "billing_help could not answer (caller_model_unknown). Some of its actions may have run: check before you call it again."
    assert len(fx.named("adapter_prompt_tool_failed")) == 1


@pytest.mark.parametrize("first, acted", [("note", True), ("refund", False), ("respond", True)])
def test_only_what_a_human_rejected_counts_as_not_done(fx, first, acted):
    """The refund is rejected where there is no model, after the prompt's own tool failed beside it, or a rejection or a human's
    own answer before it."""
    from langchain.agents.middleware import HumanInTheLoopMiddleware

    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))

    @tool
    def note() -> ToolMessage:
        """notes, and fails after it did"""
        return ToolMessage("timed out", tool_call_id="call_1_0", status="error")

    @tool
    def refund() -> str:
        """refunds"""
        raise AssertionError("rejected")

    provider = Provider(lambda system, seen, body: asks()(system, seen, body) if system == "Route." else [("note", {}), ("refund", {})] if first == "note" else [("refund", {})])
    spec = PromptTool(BILLING, description=DESCRIPTION, tools=[note, refund], middleware=[HumanInTheLoopMiddleware(interrupt_on={"refund": True}, interrupt_mode="per_call")])
    agent, no = agent_of(ap, provider, spec, checkpointer=InMemorySaver()), Command(resume={"type": "reject", "message": "no"})
    ask(agent, config=THREAD)
    if first != "note":
        assert "__interrupt__" in agent.invoke(no if first == "refund" else Command(resume={"type": "respond", "message": "done by hand"}), THREAD, context=CONTEXT)
    callers_of(ap)._held.clear()  # another process
    state = agent.invoke(no, THREAD, context=CONTEXT)
    assert result_of(state).content == "billing_help could not answer (caller_model_unknown). " + ("Some of its actions may have run: check before you call it again." if acted else "No action is confirmed. Do not say that anything was done; tell the user this could not be completed now.")
    assert [e["acted"] for e in fx.named("adapter_prompt_tool_failed")] == [acted]


class Own(AgentMiddleware):
    """The prompt's own middleware, doing one thing: ask a human after the model call, or fail at a hook once ``on``."""

    on = False

    def __init__(self, does: str):
        super().__init__()
        self.does = does

    def _before(self) -> None:
        if self.does == "wrap" and Own.on:
            raise RuntimeError("audit store down")

    def _after(self, answer: Any) -> Any:
        if self.does == "publish":
            interrupt("publish?")
        return answer

    def before_model(self, state: Any, runtime: Any) -> None:
        if self.does == "before" and Own.on:
            raise RuntimeError("audit store down")

    def after_model(self, state: Any, runtime: Any) -> None:
        if self.does == "after" and Own.on:
            raise RuntimeError("audit store down")

    def wrap_model_call(self, request: Any, handler: Any) -> Any:
        self._before()
        return self._after(handler(request))

    async def awrap_model_call(self, request: Any, handler: Any) -> Any:
        self._before()
        return self._after(await handler(request))


@pytest.mark.parametrize("mode", ["invoke", "ainvoke"])
@pytest.mark.parametrize("meanwhile", ["held", "lost", "arguments_invalid"])
def test_a_question_asked_after_the_prompts_model_call_still_gets_its_answer(fx, mode, meanwhile):
    """In a sub-agent, where LangGraph would hand an answer nobody took to the next question: the refund of 9999."""
    from langchain.agents.middleware import HumanInTheLoopMiddleware

    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))
    refunds, given = [], {}

    @tool
    def refund(amount: int) -> str:
        """refunds"""
        refunds.append(amount)
        return "refunded"

    def script(system: str, _seen: int, body: dict) -> Any:
        done = sum(message["role"] == "tool" for message in body["messages"])
        if system == "Lead.":
            return "Done." if done else [("support", {})]
        return "Billed." if system == "Bill." else ([("billing_help", {"request": "x"})], [("refund", {"amount": 9999})], "Done.")[min(done, 2)]

    provider = Provider(script)

    def agent() -> Any:
        spec = PromptTool(BILLING, description=DESCRIPTION, middleware=[Own("publish")], **given)
        return create_agent(provider.model(), tools=[refund], middleware=[HumanInTheLoopMiddleware(interrupt_on={"refund": True}), airprompter(ap, slots=ROUTER, tools={"billing_help": spec})])

    @tool("support")
    def support() -> str:
        """asks support"""
        return agent().invoke({"messages": [HumanMessage("hi")]}, context=CONTEXT)["messages"][-1].text

    @tool("support")
    async def asupport() -> str:
        """asks support"""
        return (await agent().ainvoke({"messages": [HumanMessage("hi")]}, context=CONTEXT))["messages"][-1].text

    lead = create_agent(provider.model(), tools=[support if mode == "invoke" else asupport], system_prompt="Lead.", checkpointer=InMemorySaver())
    go = lambda request: [each.value for each in (lead.invoke(request, THREAD) if mode == "invoke" else asyncio.run(lead.ainvoke(request, THREAD)))["__interrupt__"]]  # noqa: E731
    assert go({"messages": [HumanMessage("hi")]}) == ["publish?"]
    if meanwhile == "lost":
        callers_of(ap)._held.clear()  # another process
    if meanwhile == "arguments_invalid":
        given["arguments"] = ARGUMENTS
    assert [each["action_requests"][0]["args"] for each in go(YES)] == [{"amount": 9999}] and refunds == []
    assert [e["reason"] for e in fx.named("adapter_prompt_tool_failed")] == {"held": [], "lost": ["caller_model_unknown"]}.get(meanwhile, [meanwhile])


@pytest.mark.parametrize("mode", ["invoke", "ainvoke"])
@pytest.mark.parametrize("fails", ["selector", "lost", "limit", "before", "wrap", "after"])
def test_an_earlier_action_is_told_when_the_prompts_middleware_fails_first(fx, mode, fails):
    from langchain.agents.middleware import HumanInTheLoopMiddleware, LLMToolSelectorMiddleware, ModelCallLimitMiddleware

    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))

    @tool
    def note() -> str:
        """notes"""
        return "noted"

    @tool
    def refund() -> str:
        """refunds"""
        raise AssertionError("rejected")

    provider = Provider(lambda system, seen, body: asks()(system, seen, body) if system == "Route." else ([("refund", {})] if body["messages"][-1]["role"] == "tool" else [("note", {})]) if system == "Bill." else '{"tools": ["note", "refund"]}')
    own = {"selector": lambda: LLMToolSelectorMiddleware(), "lost": lambda: Own("wrap"), "limit": lambda: ModelCallLimitMiddleware(thread_limit=2, exit_behavior="error")}.get(fails, lambda: Own(fails))()
    spec = PromptTool(BILLING, description=DESCRIPTION, tools=[note, refund], middleware=[own, HumanInTheLoopMiddleware(interrupt_on={"refund": True})])
    agent = agent_of(ap, provider, spec, checkpointer=InMemorySaver())
    assert "__interrupt__" in ask(agent, config=THREAD)
    reason = "caller_model_unknown" if fails in ("selector", "lost") else "call_failed"
    if reason == "caller_model_unknown":
        callers_of(ap)._held.clear()  # another process
    Own.on = True
    try:
        state = agent.invoke(NO, THREAD, context=CONTEXT) if mode == "invoke" else asyncio.run(agent.ainvoke(NO, THREAD, context=CONTEXT))
    finally:
        Own.on = False
    assert result_of(state).content == f"billing_help could not answer ({reason}). Some of its actions may have run: check before you call it again."
    assert [(e["reason"], e["acted"]) for e in fx.named("adapter_prompt_tool_failed")] == [(reason, True)]


class AnswerReview(AgentMiddleware):
    """Asks a human about the prompt's answer, and gives the human's words in its place."""

    def after_model(self, state: Any, runtime: Any) -> Any:
        answer = state["messages"][-1]
        return None if not isinstance(answer, AIMessage) or answer.tool_calls else {"messages": [AIMessage(interrupt({"review": answer.text}) or "", id=answer.id)]}


@pytest.mark.parametrize("when", ["fresh", "approve", "reject"])
def test_nobody_is_asked_to_review_the_answer_of_a_refused_call(fx, when):
    from langchain.agents.middleware import HumanInTheLoopMiddleware

    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))

    @tool
    def refund() -> str:
        """refunds"""
        return "refunded"

    provider = Provider(lambda system, seen, body: asks()(system, seen, body) if system == "Route." else [("refund", {})])
    spec = PromptTool(BILLING, description=DESCRIPTION, tools=[refund], middleware=[AnswerReview(), HumanInTheLoopMiddleware(interrupt_on={"refund": True})])
    saver = InMemorySaver()
    if when == "fresh":
        state = ask(agent_of(ap, provider, spec, checkpointer=saver, tool_model=failing), config=THREAD)
    else:
        agent = agent_of(ap, provider, spec, checkpointer=saver)
        assert "action_requests" in ask(agent, config=THREAD)["__interrupt__"][0].value
        callers_of(ap)._held.clear()  # another process
        state = agent.invoke(YES if when == "approve" else NO, THREAD, context=CONTEXT)
    assert "__interrupt__" not in state
    assert "(caller_model_unknown)" in result_of(state).content
    assert [(e["reason"], e["acted"]) for e in fx.named("adapter_prompt_tool_failed")] == [("caller_model_unknown", when == "approve")]


def test_a_middleware_that_asks_again_while_the_answer_is_empty_does_not_loop(fx):
    from langchain.agents.middleware import HumanInTheLoopMiddleware

    ap, empty = start(fx, slot(fx, BILLING, "Bill.", "ver_b")), []

    class Again(AgentMiddleware):
        def wrap_model_call(self, request: Any, handler: Any) -> Any:
            while True:
                answer = handler(request)
                if answer.result[-1].text or answer.result[-1].tool_calls:
                    return answer
                empty.append(1)
                assert len(empty) < 20, "a loop"

    @tool
    def refund() -> str:
        """refunds"""
        raise AssertionError("rejected")

    provider = Provider(lambda system, seen, body: asks()(system, seen, body) if system == "Route." else [("refund", {})])
    spec = PromptTool(BILLING, description=DESCRIPTION, tools=[refund], middleware=[Again(), HumanInTheLoopMiddleware(interrupt_on={"refund": True})], max_model_calls=3)
    agent = agent_of(ap, provider, spec, checkpointer=InMemorySaver())
    assert "__interrupt__" in ask(agent, config=THREAD)
    callers_of(ap)._held.clear()  # another process
    assert "(caller_model_unknown)" in result_of(agent.invoke(NO, THREAD, context=CONTEXT)).content
    assert len(empty) == 3


def test_a_review_of_an_answer_ends_the_call_as_the_human_left_it(fx):
    ap, answers = start(fx, slot(fx, BILLING, "Bill.", "ver_b")), {}
    for thread, words in (("a", "Human says hello"), ("b", "")):
        agent = agent_of(ap, Provider(asks()), PromptTool(BILLING, description=DESCRIPTION, middleware=[AnswerReview()]), checkpointer=InMemorySaver())
        config = {"configurable": {"thread_id": thread}}
        assert ask(agent, config=config)["__interrupt__"][0].value == {"review": "Refunded."}
        answers[words] = result_of(agent.invoke(Command(resume=words), config, context=CONTEXT)).content
    assert answers == {"Human says hello": "Human says hello", "": "billing_help could not answer (empty_answer). No action is confirmed. Do not say that anything was done; tell the user this could not be completed now."}, "nothing ran, also after the resume"
    assert [e["acted"] for e in fx.named("adapter_prompt_tool_failed")] == [False]


def test_an_earlier_action_is_told_after_a_middleware_shortened_the_messages(fx):
    from langchain.agents.middleware import HumanInTheLoopMiddleware
    from langchain_core.messages import RemoveMessage

    class Shorten(AgentMiddleware):
        def before_model(self, state: Any, runtime: Any) -> Any:
            gone = [message for message in state["messages"] if isinstance(message, ToolMessage) or getattr(message, "tool_calls", None)]
            return {"messages": [RemoveMessage(id=message.id) for message in gone]}

    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))

    @tool
    def note() -> str:
        """notes"""
        return "noted"

    @tool
    def refund() -> str:
        """refunds"""
        raise AssertionError("rejected")

    provider = Provider(lambda system, seen, body: asks()(system, seen, body) if system == "Route." else [("note" if seen == 0 else "refund", {})])
    agent = agent_of(ap, provider, PromptTool(BILLING, description=DESCRIPTION, tools=[note, refund], middleware=[Shorten(), HumanInTheLoopMiddleware(interrupt_on={"refund": True})]), checkpointer=InMemorySaver())
    assert "__interrupt__" in ask(agent, config=THREAD)
    callers_of(ap)._held.clear()  # another process
    agent.invoke(NO, THREAD, context=CONTEXT)
    assert [(e["reason"], e["acted"]) for e in fx.named("adapter_prompt_tool_failed")] == [("caller_model_unknown", True)]


@pytest.mark.parametrize("mode", ["invoke", "ainvoke"])
@pytest.mark.parametrize("approval", [False, True])
def test_a_prompt_can_make_all_its_model_calls_under_the_callers_step_limit(fx, mode, approval):
    from langchain.agents.middleware import HumanInTheLoopMiddleware

    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))

    @tool
    def note() -> str:
        """notes"""
        return "noted"

    provider = Provider(lambda system, seen, body: asks()(system, seen, body) if system == "Route." else [("note", {})] if seen < 9 else "Billed.")
    agent = agent_of(ap, provider, PromptTool(BILLING, description=DESCRIPTION, tools=[note], middleware=[HumanInTheLoopMiddleware(interrupt_on={"refund": True})] if approval else []))
    config = {"recursion_limit": 25}
    state = ask(agent, config=config) if mode == "invoke" else asyncio.run(agent.ainvoke({"messages": [HumanMessage("hi")]}, config, context=CONTEXT))
    assert (result_of(state).content, provider.systems().count("Bill.")) == ("Billed.", 10)


@pytest.mark.parametrize("reason", ["caller_model_unknown", "slot_disabled"])
def test_a_middleware_of_the_prompt_that_asks_the_model_gets_the_refusal_and_one_that_retries_makes_no_answer_of_it(fx, reason):
    from langchain.agents.middleware import LLMToolSelectorMiddleware, ModelRetryMiddleware

    @tool
    def refund() -> str:
        """refunds"""
        raise AssertionError("no model asked for it")

    fx.plane.promote([slot(fx, ROUTER, "Route.", "ver_r"), slot(fx, BILLING, "Bill.", "ver_b")], directives=[disable("slot", tag=BILLING)] if reason == "slot_disabled" else [])
    ap, provider = fx.start(), Provider(asks())
    own = LLMToolSelectorMiddleware() if reason == "caller_model_unknown" else ModelRetryMiddleware(max_retries=1, initial_delay=0)
    state = ask(agent_of(ap, provider, PromptTool(BILLING, description=DESCRIPTION, tools=[refund], middleware=[own]), **({"tool_model": lambda _context: None} if reason == "caller_model_unknown" else {})))
    refused(fx, state, provider, reason, **({"error": "not_a_chat_model"} if reason == "caller_model_unknown" else {}))
    assert provider.systems() == ["Route.", "Route."]


def test_middleware_langchain_refuses_is_refused_at_construction(fx):
    own = Review()
    with pytest.raises(AssertionError, match="duplicate"):
        airprompter(start(fx), slots=ROUTER, tools={"billing_help": PromptTool(BILLING, description=DESCRIPTION, middleware=[own, own])})


@pytest.mark.parametrize("mode", ["invoke", "ainvoke"])
def test_a_missing_model_in_a_sub_agent_never_lets_an_earlier_approval_reach_the_next_refund(fx, mode):
    """A supervisor's tool runs a support agent: refund 10, then the prompt tool with its key service down, then refund 9999."""
    from langchain.agents.middleware import HumanInTheLoopMiddleware

    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))
    refunds: list = []

    @tool
    def refund(amount: int) -> str:
        """refunds"""
        refunds.append(amount)
        return "refunded"

    calls = [("refund", {"amount": 10}), ("billing_help", {"request": "x"}), ("refund", {"amount": 9999})]

    def script(system: str, _seen: int, body: dict) -> Any:
        done = sum(message["role"] == "tool" for message in body["messages"])
        if system == "Lead.":
            return "Done." if done else [("support", {})]
        return [calls[done]] if done < len(calls) else "Done."

    provider = Provider(script)

    @tool
    def support() -> str:
        """asks support"""
        ours = airprompter(ap, slots=ROUTER, tools={"billing_help": PromptTool(BILLING, description=DESCRIPTION)}, tool_model=failing)
        agent = create_agent(provider.model(), tools=[refund], middleware=[HumanInTheLoopMiddleware(interrupt_on={"refund": True}), ours])
        return agent.invoke({"messages": [HumanMessage("hi")]}, context=CONTEXT)["messages"][-1].text

    lead = create_agent(provider.model(), tools=[support], system_prompt="Lead.", checkpointer=InMemorySaver())

    def go(request: Any) -> list:
        state = lead.invoke(request, THREAD) if mode == "invoke" else asyncio.run(lead.ainvoke(request, THREAD))
        return [action["args"]["amount"] for each in state.get("__interrupt__", []) for action in each.value["action_requests"]]

    assert (go({"messages": [HumanMessage("hi")]}), refunds) == ([10], [])
    assert (go(YES), refunds) == ([9999], [10]), "the second refund is asked for, not run"
    assert (go(NO), refunds) == ([], [10])


@pytest.mark.parametrize("mode", ["invoke", "ainvoke"])
@pytest.mark.parametrize("own", ["sync", "async"])
@pytest.mark.parametrize("there_is_one", [False, True])
def test_a_tool_beside_a_prompt_tool_acts_exactly_once_with_or_without_a_model(fx, mode, own, there_is_one):
    from langchain.agents.middleware import HumanInTheLoopMiddleware

    if (mode, own) == ("invoke", "async"):
        pytest.skip("LangChain runs no async tool in invoke")
    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))
    paid: list = []

    def pay() -> str:
        """pays"""
        time.sleep(0.1)  # still going when the other one finds no model
        paid.append("A-1")
        return "paid"

    async def apay() -> str:
        """pays"""
        await asyncio.sleep(0.1)
        paid.append("A-1")
        return "paid"

    provider = Provider(lambda system, seen, _body: "Refunded." if system != "Route." else [("pay", {}), ("billing_help", {"request": "x"})] if seen == 0 else "Done.")
    saver = InMemorySaver()

    def go(request: Any, **options: Any) -> Any:
        middleware = [HumanInTheLoopMiddleware(interrupt_on={"pay": True, "billing_help": True}), airprompter(ap, slots=ROUTER, tools={"billing_help": PromptTool(BILLING, description=DESCRIPTION)}, **options)]
        agent = create_agent(provider.model(), tools=[tool("pay")(pay if own == "sync" else apay)], middleware=middleware, checkpointer=saver)
        return agent.invoke(request, THREAD, context=CONTEXT) if mode == "invoke" else asyncio.run(agent.ainvoke(request, THREAD, context=CONTEXT))

    go({"messages": [HumanMessage("hi")]})
    callers_of(ap)._held.clear()  # another process
    state = go(Command(resume={"decisions": [{"type": "approve"}, {"type": "approve"}]}), **({"tool_model": provider.model()} if there_is_one else {}))
    assert paid == ["A-1"] and "__interrupt__" not in state
    answer = "Refunded." if there_is_one else "billing_help could not answer (caller_model_unknown). No action is confirmed. Do not say that anything was done; tell the user this could not be completed now."
    assert [m.content for m in state["messages"] if isinstance(m, ToolMessage)] == ["paid", answer] and state["messages"][-1].content == "Done."


@pytest.mark.parametrize("return_direct", [False, True])
def test_without_a_checkpointer_a_call_with_no_model_is_an_ordinary_error(fx, return_direct):
    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))
    provider = Provider(asks())
    state = ask(agent_of(ap, provider, PromptTool(BILLING, description=DESCRIPTION, return_direct=return_direct), tool_model=failing))
    if return_direct:
        assert result_of(state).content == "Sorry, this could not be answered right now."
    else:
        refused(fx, state, provider, "caller_model_unknown", error="KeyError")


@pytest.mark.parametrize("given", ["model", "function"])
def test_tool_model_is_used_over_the_agents_own_which_is_then_never_held(fx, given):
    ap, provider, host, refunds = approvals(fx, "before")
    agent = host("expired-key", tool_model=provider.model(api_key="fresh-key") if given == "model" else lambda _context: provider.model(api_key="fresh-key"))
    ask(agent, config=THREAD)
    assert not callers_of(ap)._held
    agent.invoke(YES, THREAD, context=CONTEXT)
    assert refunds == ["A-1"] and [key for r, key in zip(provider.requests, provider.keys) if r["system"] == "Bill."] == ["Bearer fresh-key"] * 2


@pytest.mark.parametrize("position", ["before", "inside"])
def test_an_agent_built_anew_for_each_request_finds_its_model(fx, position):
    _ap, provider, host, refunds = approvals(fx, position)
    ask(host(), config=THREAD)
    state = host().invoke(YES, THREAD, context=CONTEXT)
    assert (refunds, state["messages"][-1].content, set(provider.keys)) == (["A-1"], "Done.", {"Bearer customer-key"})


@pytest.mark.parametrize("paused_first", [False, True])
@pytest.mark.parametrize("return_direct", [False, True])
def test_a_failure_after_the_prompts_own_tool_acted_says_so(fx, paused_first, return_direct):
    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))

    @tool
    def refund() -> str:
        """refunds"""
        return "refunded"

    @tool
    def confirm() -> str:
        """asks a human"""
        return interrupt("sure?")

    turns = [[("refund", {})], [("confirm", {})], 500] if paused_first else [[("refund", {})], 500]
    provider = Provider(lambda system, seen, body: asks()(system, seen, body) if system == "Route." else turns[seen])
    agent = agent_of(ap, provider, PromptTool(BILLING, description=DESCRIPTION, tools=[refund, confirm], return_direct=return_direct), checkpointer=InMemorySaver())
    state = ask(agent, config=THREAD)
    if paused_first:
        state = agent.invoke(Command(resume="yes"), THREAD, context=CONTEXT)
    assert result_of(state).content == ("Sorry, this could not be answered right now. Something may already have been done, so please check before you ask again." if return_direct else "billing_help could not answer (call_failed). Some of its actions may have run: check before you call it again.")


# ---------------------------------------------------------------- the caller's model is the call's own


def two_agents(fx: Fixture, provider: Provider, checkpointer: Any = None) -> tuple[Any, Any, Any]:
    """Two unnamed agents, each on its own customer's key, sharing one middleware."""
    from langchain.agents.middleware import HumanInTheLoopMiddleware

    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))
    shared = airprompter(ap, slots=ROUTER, tools={"billing_help": PromptTool(BILLING, description=DESCRIPTION)})
    approve = [HumanInTheLoopMiddleware(interrupt_on={"billing_help": True})] if checkpointer else []
    return ap, *(create_agent(provider.model(api_key=key), middleware=[*approve, shared], checkpointer=checkpointer) for key in ("key-a", "key-b"))


def once_each(system: str, _seen: int, body: dict) -> Any:
    return "ok" if system != "Route." else [("billing_help", {"request": body["messages"][-1]["content"]})] if body["messages"][-1]["role"] == "user" else "Done."


def keys_by_request(provider: Provider) -> set:
    return {(r["messages"][-1]["content"], key) for r, key in zip(provider.requests, provider.keys) if r["system"] == "Bill."}


@pytest.mark.parametrize("mode", ["invoke", "ainvoke"])
def test_two_agents_in_one_run_never_lend_each_other_a_model(fx, mode):
    provider = Provider(once_each)
    ap, a, b = two_agents(fx, provider, InMemorySaver())

    def go(agent: Any, request: Any, thread: str) -> Any:
        config = {"configurable": {"thread_id": thread}}
        return agent.invoke(request, config, context=CONTEXT) if mode == "invoke" else asyncio.run(agent.ainvoke(request, config, context=CONTEXT))

    with ap.run(subject="user-1"):  # both ask, and wait, before either tool runs
        for agent, name in ((a, "for a"), (b, "for b")):
            go(agent, {"messages": [HumanMessage(name)]}, name)
        for agent, name in ((a, "for a"), (b, "for b")):
            go(agent, YES, name)
    assert keys_by_request(provider) == {("for a", "Bearer key-a"), ("for b", "Bearer key-b")}


@pytest.mark.parametrize("mode", ["threads", "tasks"])
def test_two_agents_answering_at_once_in_one_run_never_lend_each_other_a_model(fx, mode):
    both = threading.Barrier(2, timeout=5)

    def script(system: str, seen: int, body: dict) -> Any:
        if mode == "threads" and system == "Route." and body["messages"][-1]["role"] == "user":
            both.wait()  # neither tool starts before both agents asked their model
        return once_each(system, seen, body)

    provider = Provider(script)
    ap, a, b = two_agents(fx, provider)
    asked = [(a, {"messages": [HumanMessage("for a")]}), (b, {"messages": [HumanMessage("for b")]})]

    async def tasks() -> None:
        await asyncio.gather(*(agent.ainvoke(request, context=CONTEXT) for agent, request in asked))

    with ap.run(subject="user-1"):
        if mode == "tasks":
            asyncio.run(tasks())
        else:
            threads = [threading.Thread(target=contextvars.copy_context().run, args=(lambda agent=agent, request=request: agent.invoke(request, context=CONTEXT),)) for agent, request in asked]
            [t.start() for t in threads]
            [t.join() for t in threads]
    assert keys_by_request(provider) == {("for a", "Bearer key-a"), ("for b", "Bearer key-b")}


def test_what_is_held_is_told_apart_by_message_and_goes_with_its_hour_or_its_answer():
    a, b = object(), object()
    held = CallerModels(for_ms=100)
    held.keep(0, "t", "c", "m1", "run", a)
    assert held.start(0, "t", "c", "rewritten", "run") is a, "a message rewritten under another id"
    assert held.start(0, "t", "c", "m1", "another run") is a, "a resume inside another ap.run"
    assert held.start(0, "t", "c", "other", "another run") is None and held.start(0, "u", "c", "m1", "run") is None, "somebody else's call"
    held.keep(0, "t", "c", "m2", "run", b)
    assert (held.start(0, "t", "c", "m1", "run"), held.start(0, "t", "c", "m2", "run"), held.start(0, "t", "c", None, "run")) == (a, b, None), "two, and no id: neither"
    held.keep(0, "t", "c", "m1", "run", b)
    assert held.start(0, "t", "c", "m1", "run") is None, "one id for two models: neither"
    held.drop(0, "t", "c", "m2", "run")
    held.keep(50, "t", "d", "m", "run", a)
    assert (held.start(99, "t", "d", "m", "run"), held.start(150, "t", "d", "m", "run")) == (a, None), "the hour"


def test_the_limit_drops_the_oldest_approval_and_never_a_call_in_progress():
    model = object()
    held = CallerModels(most=2, for_ms=1000, grace_ms=100)

    def left(now: float) -> str:
        with held._lock:
            return "".join(call for call in "abcdefghij" if held._found(now, "t", call, "m", "run"))

    for call in "abcdef":
        held.keep(0, "t", call, "m", "run", model)
    assert left(0) == "abcdef", "just asked for: all in progress"
    assert held.start(0, "t", "a", "m", "run") is model and held.start(0, "t", "b", "m", "run") is model
    held.keep(100, "t", "g", "m", "run", model)
    assert left(100) == "abefg", "c to f have not started for so long that they wait on an approval; a and b are running"
    held.stop(100, "t", "a", "m", "run", model, True)
    assert left(100) == "abfg", "a paused inside its tool, so it waits too, and is the newest that does"
    held.stop(100, "t", "b", "m", "run", model, False)
    assert left(100) == "abfg", "b is done, and its agent goes on"
    held.stop(5000, "t", "z", "m", "run", model, True)
    assert left(5000) == "" and held.start(5000, "t", "z", "m", "run") is model, "a call that ran past the hour before it paused"


def test_two_thousand_calls_at_once_all_find_their_model_and_leave_nothing(fx):
    from langchain_core.language_models.chat_models import BaseChatModel
    from langchain_core.outputs import ChatGeneration, ChatResult

    class Slow(BaseChatModel):
        model_name: str = "gpt-5"

        @property
        def _llm_type(self) -> str:
            return "slow"

        def bind_tools(self, *_args: Any, **_kwargs: Any) -> Any:
            return self

        def _generate(self, *_args: Any, **_kwargs: Any) -> Any:
            raise NotImplementedError

        async def _agenerate(self, messages: Any, *_args: Any, **_kwargs: Any) -> Any:
            if messages[0].text != "Route.":
                inside.append(len(callers_of(ap)))
                if len(inside) == 2000:
                    everyone.set()
                await everyone.wait()  # all of them are inside their tool together
                answer = AIMessage("ok")
            else:
                answer = AIMessage("Done.") if isinstance(messages[-1], ToolMessage) else AIMessage("", tool_calls=[{"name": "billing_help", "args": {"request": "x"}, "id": uuid.uuid4().hex}])
            return ChatResult(generations=[ChatGeneration(message=answer)])

    class OwnModel(AgentMiddleware):
        """Each request brings its customer's model."""

        async def awrap_model_call(self, request: Any, handler: Any) -> Any:
            model = Slow()
            alive.append(weakref.ref(model))
            return await handler(request.override(model=model))

    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))
    ours = airprompter(ap, slots=ROUTER, tools={"billing_help": PromptTool(BILLING, description=DESCRIPTION)}, model_for=lambda _id, model: model)
    agent = create_agent(Slow(), middleware=[OwnModel(), ours])
    alive: list = []
    inside: list = []

    async def one(index: int) -> Any:
        return result_of(await agent.ainvoke({"messages": [HumanMessage("hi")]}, context={"airprompter": {"subject": f"user-{index}"}}))

    async def burst() -> list:
        nonlocal everyone
        everyone = asyncio.Event()
        return await asyncio.wait_for(asyncio.gather(*[one(index) for index in range(2000)]), 120)

    everyone: Any = None
    assert [answer.content for answer in asyncio.run(burst())] == ["ok"] * 2000
    assert inside[-1] == 2000, "twice the limit on approvals, and none was dropped"
    assert len(callers_of(ap)) == 0
    ours._built.clear()  # every adapter's cache of built models, bounded on its own
    gc.collect()
    assert sum(model() is not None for model in alive) == 0


class Rewrite(AgentMiddleware):
    """Answers with a message of its own, as a PII middleware does, under ``id``."""

    def __init__(self, message_id: Optional[str]) -> None:
        super().__init__()
        self.message_id = message_id

    def wrap_model_call(self, request: Any, handler: Any) -> Any:
        answer = handler(request).result[0]
        return AIMessage(content=answer.content, tool_calls=answer.tool_calls, id=self.message_id)


@pytest.mark.parametrize("message_id", [None, "mine"])
@pytest.mark.parametrize("place", ["outside", "inside"])
def test_a_middleware_that_rewrites_the_answer_does_not_lose_the_model(fx, message_id, place):
    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))
    provider = Provider(asks())
    ours = airprompter(ap, slots=ROUTER, tools={"billing_help": PromptTool(BILLING, description=DESCRIPTION)})
    rewrite = Rewrite(message_id)
    state = ask(create_agent(provider.model(), middleware=[rewrite, ours] if place == "outside" else [ours, rewrite]))
    assert result_of(state).content == "Refunded."


def test_a_finished_threads_tool_step_replayed_is_told_there_is_no_model(fx):
    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))
    provider = Provider(asks(times=1))
    agent = agent_of(ap, provider, checkpointer=InMemorySaver())
    ask(agent, config=THREAD)
    [before_tools] = [step for step in agent.get_state_history(THREAD) if step.next == ("tools",)]
    state = agent.invoke(None, before_tools.config, context=CONTEXT)
    assert "caller_model_unknown" in result_of(state).content, "its model was let go when the agent ended"


@pytest.mark.parametrize("ends", ["answers", "fails"])
def test_models_are_let_go_when_the_agent_ends_or_fails(fx, ends):
    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))
    provider = Provider(lambda system, _seen, body: "ok" if system != "Route." else [("billing_help", {"request": "x"})] if body["messages"][-1]["role"] == "user" else "Done." if ends == "answers" else 500)
    middleware = airprompter(ap, slots=ROUTER, tools={"billing_help": PromptTool(BILLING, description=DESCRIPTION)})
    try:
        ask(create_agent(provider.model(), middleware=[middleware]))
    except Exception:  # noqa: BLE001
        assert ends == "fails"
    assert not callers_of(ap)._held


def test_a_model_held_for_an_abandoned_approval_goes_after_an_hour(fx):
    ap, provider, _host, _refunds = approvals(fx, "before")
    clock = [0.0]
    from langchain.agents.middleware import HumanInTheLoopMiddleware

    ours = airprompter(ap, slots=ROUTER, tools={"billing_help": PromptTool(BILLING, description=DESCRIPTION)}, now=lambda: clock[0])
    provider.script = once_each
    agent = create_agent(provider.model(), middleware=[HumanInTheLoopMiddleware(interrupt_on={"billing_help": True}), ours], checkpointer=InMemorySaver())
    ask(agent, config=THREAD)
    assert len(callers_of(ap)._held) == 1
    clock[0] = 3_600_000
    ask(agent, config={"configurable": {"thread_id": "t2"}})
    assert len(callers_of(ap)._held) == 1, "the first is gone, the second is held"
    assert "caller_model_unknown" in result_of(agent.invoke(YES, THREAD, context=CONTEXT)).content, "an approval past the hour needs tool_model"


# ---------------------------------------------------------------- what a run keeps in memory


@pytest.mark.parametrize("tools", [False, True])
def test_a_run_holds_an_old_release_only_with_prompt_tools_and_only_until_it_ends(fx, tools):
    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))
    provider = Provider(lambda *_: "Done.")
    middleware = airprompter(ap, slots=ROUTER, **({"tools": {"billing_help": PromptTool(BILLING, description=DESCRIPTION)}} if tools else {}))
    run = ap.open_run()
    with ap.with_run(run):
        ask(create_agent(provider.model(), middleware=[middleware]))
    old = weakref.ref(run._host.release().release)
    for version in ("v2", "v3"):
        fx.plane.promote([slot(fx, ROUTER, f"Route {version}.", version)])
        ap.sync_now()
    gc.collect()
    assert (old() is not None) == tools
    run.end()
    gc.collect()
    assert old() is None, "the run object is still referenced here"


@pytest.mark.parametrize("filled", [False, True])
def test_a_run_is_no_reference_cycle(fx, filled):
    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))
    gc.collect()
    gc.disable()
    try:
        run = ap.open_run()
        run._place_filled(BILLING, _SlotFill()) if filled else run.place(BILLING)
        alive = weakref.ref(run)
        run.end()
        del run
        assert alive() is None
    finally:
        gc.enable()


# ---------------------------------------------------------------- the prompt's own middleware


def test_the_parents_middleware_does_not_cover_the_prompts_tools_and_the_prompts_own_does(fx):
    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))

    class Audit(AgentMiddleware):
        def __init__(self) -> None:
            super().__init__()
            self.seen: list = []

        def wrap_model_call(self, request: Any, handler: Any) -> Any:
            self.seen.append(("model", str(request.system_message.content) if request.system_message else None))
            return handler(request)

        def wrap_tool_call(self, request: Any, handler: Any) -> Any:
            self.seen.append(("tool", request.tool_call["name"]))
            return handler(request)

    @tool
    def refund() -> str:
        """refunds the order"""
        return "refunded"

    parent, own = Audit(), Audit()
    provider = Provider(lambda system, seen, body: asks()(system, seen, body) if system == "Route." else ([("refund", {})] if seen == 0 else "Refunded."))
    middleware = airprompter(ap, slots=ROUTER, tools={"billing_help": PromptTool(BILLING, description=DESCRIPTION, tools=[refund], middleware=[own])})
    ask(create_agent(provider.model(), middleware=[parent, middleware]))
    assert parent.seen == [("model", None), ("tool", "billing_help"), ("model", None)]
    assert own.seen == [("model", None), ("tool", "refund"), ("model", None)], "before AirPrompter's own, so it never sees the approved text"


# ---------------------------------------------------------------- arguments, earlier placements, failed lookups


NAMES = ["self", "config", "run_manager"]


@pytest.mark.parametrize("mode", ["invoke", "ainvoke"])
@pytest.mark.parametrize("declared", [True, False])
def test_an_argument_may_have_any_name_and_an_undeclared_one_is_dropped(fx, mode, declared):
    ap = start(fx, slot(fx, BILLING, "/".join(f"{{{{{name}}}}}" for name in NAMES) if declared else "Bill.", "ver_b", variables=dict.fromkeys(NAMES, UNTRUSTED) if declared else {}))
    provider = Provider(asks({name: f"<{name}>" for name in NAMES}))
    agent = agent_of(ap, provider, PromptTool(BILLING, description=DESCRIPTION, arguments=dict.fromkeys(NAMES, "x") if declared else {}))
    state = ask(agent) if mode == "invoke" else asyncio.run(agent.ainvoke({"messages": [HumanMessage("hi")]}, context=CONTEXT))
    assert (result_of(state).content, result_of(state).status) == ("Refunded.", "success")
    if declared:
        assert all(name in provider.systems()[1] for name in NAMES)


@pytest.mark.parametrize("required", [True, False])
def test_a_slot_the_run_placed_before_the_tool_still_renders_the_models_argument(fx, required):
    ap = start(fx, slot(fx, BILLING, "Order [{{order_id}}].", "ver_b", variables={"order_id": {"required": required, "trust": "operator"}}))
    provider = Provider(asks({"order_id": "A-1"}))
    agent = agent_of(ap, provider, PromptTool(BILLING, description=DESCRIPTION, arguments=ARGUMENTS))
    with ap.run(subject="user-1") as run:
        assert run.place(BILLING).kind == ("passthrough" if required else "approved")
        state = ask(agent)
        assert len(ap.explain(run.run_ref)) == 2, "the version served, so feedback reaches it"
    assert result_of(state).content == "Refunded." and "A-1" in provider.systems()[1]
    by_tag, _ = rows(fx, ap)
    assert (by_tag[BILLING]["count"], by_tag[BILLING]["status"], by_tag[BILLING]["modelCalls"]) == (1, "ok", 1)


def test_one_failed_lookup_fails_that_call_and_not_the_next_one_of_the_run(fx):
    ap = start(fx, slot(fx, BILLING, "Plan {{plan}}.", "ver_b", variables={"plan": {"required": True, "trust": "operator"}}))
    answers = iter([RuntimeError("down"), "pro"])

    def resolve(_context: Any) -> str:
        answer = next(answers)
        if isinstance(answer, Exception):
            raise answer
        return answer

    ap.variables.provide("plan", {"resolve": resolve, "trust": "operator"})
    provider = Provider(asks(times=2))
    state = ask(agent_of(ap, provider))
    assert [m.status for m in state["messages"] if isinstance(m, ToolMessage)] == ["error", "success"]
    assert provider.systems() == ["Route.", "Route.", "Plan pro.", "Route."]
    by_tag, _ = rows(fx, ap)
    assert (by_tag[BILLING]["status"], by_tag[ROUTER]["tools"]) == ("ok", {"calls": 2, "errors": 1})


def test_a_disable_still_stops_a_tool_whose_first_lookup_failed(fx):
    billing = slot(fx, BILLING, "Plan {{plan}}.", "ver_b", variables={"plan": {"required": True, "trust": "operator"}})
    ap = start(fx, billing)
    down = [True]
    ap.variables.provide("plan", {"resolve": lambda _context: None if down[0] else "pro", "trust": "operator"})

    def script(system: str, seen: int, body: dict) -> Any:
        if seen == 1:
            down[0] = False
            fx.plane.promote([slot(fx, ROUTER, "Route.", "ver_r"), billing], directives=[disable("slot", tag=BILLING)])
            ap.sync_now()
        return asks(times=2)(system, seen, body)

    provider = Provider(script)
    state = ask(agent_of(ap, provider))
    assert "slot_disabled" in result_of(state).content and set(provider.systems()) == {"Route."}


def test_a_name_the_served_version_does_not_declare_is_said_once_by_name(fx):
    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))
    provider = Provider(asks({"order_id": "CANARY"}))
    agent = agent_of(ap, provider, PromptTool(BILLING, description=DESCRIPTION, arguments=ARGUMENTS))
    for _ in range(2):
        provider.requests.clear()
        ask(agent, {"airprompter": {"variables": {"plna": "CANARY"}}})
    said = [(e["slot"], e["versionId"], e["name"]) for e in fx.named("run_variable_undeclared")]
    assert said == [(ROUTER, "ver_r", "plna"), (BILLING, "ver_b", "order_id")]
    assert "CANARY" not in json.dumps(fx.events, default=str)


def test_a_run_variable_another_prompt_of_the_agent_declares_is_not_said(fx):
    gold = slot(fx, BILLING, "Gold {{tier_name}}.", "ver_g", variables={"tier_name": UNTRUSTED})
    billing = slot(fx, BILLING, "Bill {{name}}.", "ver_b", variables={"name": UNTRUSTED}, variants=[{"variantId": "gold", "when": {"key": "tier", "is": "gold"}, "pin": gold}])
    fx.plane.promote([slot(fx, ROUTER, "Route.", "ver_r"), billing], required_capabilities=["segment_rules", "variant_rules"])
    ap = fx.start()
    ask(agent_of(ap, Provider(asks())), {"airprompter": {"variables": {"name": "Ann", "tier_name": "x"}}})
    assert not fx.named("run_variable_undeclared")


@pytest.mark.parametrize("empty", ["", "  \n"])
def test_an_empty_answer_is_not_a_success(fx, empty):
    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))
    provider = Provider(asks(answer=empty))
    refused(fx, ask(agent_of(ap, provider)), provider, "empty_answer")


@pytest.mark.parametrize("tools, message", [
    ({"billing help": PromptTool(BILLING, description="x")}, "not a tool name"),
    ({"b": {"slot": BILLING}}, "takes a PromptTool"),
    ({"b": PromptTool(BILLING, description=" ")}, "needs a slot and a description"),
    ({"b": PromptTool(ROUTER, description="x")}, "the agent itself"),
    ({"a": PromptTool(BILLING, description="x"), "b": PromptTool(BILLING, description="x")}, "already uses"),
    ({"b": PromptTool(BILLING, description="x", arguments={"request": "x"})}, "the tool's own argument"),
    ({"b": PromptTool(BILLING, description="x", model_wins=["order_id"])}, "names from its arguments"),
    ({"b": PromptTool(BILLING, description="x", max_model_calls=0)}, "whole number from 1"),
    ({"b": PromptTool(BILLING, description="x", middleware=[airprompter(object(), slots=ROUTER)])}, "leave airprompter"),
    ([PromptTool(BILLING, description="x")], "takes a map"),
])
def test_a_wrong_option_is_refused_at_construction(fx, tools, message):
    with pytest.raises((TypeError, ValueError), match=message):
        airprompter(object(), slots={"router": ROUTER}, tools=tools)


def test_a_wrong_tool_model_is_refused_at_construction():
    with pytest.raises(TypeError, match="tool_model takes a chat model"):
        airprompter(object(), slots=ROUTER, tool_model="openai:gpt-5")


@pytest.mark.parametrize("mode", ["invoke", "ainvoke"])
def test_a_name_the_agents_own_tool_also_has_is_refused_and_that_tool_does_not_run(fx, mode):
    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))
    ran: list = []

    @tool
    def billing_help(request: str) -> str:
        """the caller's own"""
        ran.append(request)
        return request

    agent = agent_of(ap, Provider(asks()), caller=[billing_help])
    with pytest.raises(ValueError, match="another tool named 'billing_help'"):
        ask(agent) if mode == "invoke" else asyncio.run(agent.ainvoke({"messages": [HumanMessage("hi")]}, context=CONTEXT))
    assert ran == []


def test_a_middleware_may_copy_a_prompt_tool_to_describe_it_another_way(fx):
    from langchain.agents.middleware import wrap_model_call

    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"))

    @wrap_model_call
    def describe(request: Any, handler: Any) -> Any:
        return handler(request.override(tools=[t.model_copy(update={"description": "Another way."}) for t in request.tools]))

    provider = Provider(asks())
    middleware = airprompter(ap, slots=ROUTER, tools={"billing_help": PromptTool(BILLING, description=DESCRIPTION)})
    state = ask(create_agent(provider.model(), middleware=[describe, middleware]))
    assert provider.requests[0]["tools"][0]["function"]["description"] == "Another way." and result_of(state).content == "Refunded."


# ---------------------------------------------------------------- 8: nothing leaks, nothing changes without tools


def test_no_prompt_text_or_variable_reaches_the_logs_the_checkpoints_the_reference_or_the_rows(fx):
    ap = start(fx, slot(fx, BILLING, "CANARY-PROMPT {{order_id}}.", "ver_b", variables={"order_id": UNTRUSTED}))
    saver = InMemorySaver()
    provider = Provider(asks({"order_id": "CANARY-VALUE"}))
    state = ask(agent_of(ap, provider, PromptTool(BILLING, description=DESCRIPTION, arguments=ARGUMENTS), checkpointer=saver), config={"configurable": {"thread_id": "t1"}})
    assert "CANARY-PROMPT" in provider.systems()[1]
    checkpoints = repr([entry for entry in saver.list(None)]) + repr(dict(saver.blobs)) + repr(dict(saver.writes))
    assert "CANARY-PROMPT" not in checkpoints
    ap.stop()
    kept = json.dumps(fx.events, default=str) + state["airprompter_run_ref"] + json.dumps(ap.drain_memory_sink())
    assert "CANARY" not in kept


def test_without_tools_the_middleware_contributes_none_and_a_variable_no_prompt_declares_is_still_refused(fx):
    ap = start(fx)
    middleware = airprompter(ap, slots=ROUTER)
    assert not hasattr(middleware, "tools")
    provider = Provider(lambda *_: "Done.")
    ask(create_agent(provider.model(), system_prompt="Own.", middleware=[middleware]), {"airprompter": {"variables": {"nobody": "x"}}})
    assert provider.systems() == ["Own."] and "tools" not in provider.requests[0]
