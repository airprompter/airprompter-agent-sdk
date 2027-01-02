"""``start(report_tools=True)``: the customer's own LangChain tools in the check-in's ``catalog.tools``, and nothing when
it is off. On the REAL ``create_agent``. Twins of ``sdk-typescript/test/frameworks/reportTools.test.ts``."""

from __future__ import annotations

import asyncio
import json
import os
import time
from pathlib import Path

import pytest

from airprompter_agent.runtime.external_tools import FORGET_MS, MAX_BYTES, ExternalTools, bounded_tool

SECRET = "secret-value-7731"


def test_the_list_keeps_to_the_wires_bounds():
    assert bounded_tool({"name": "a", "description": "  Two\n\n  lines.\x00 ", "inputs": ["x", "x", "", "y" * 65, 3, "z"]}) == {"name": "a", "description": "Two lines.", "inputs": ["x", "z"]}
    assert bounded_tool({"name": "a", "description": None, "inputs": None}) == {"name": "a"}
    assert bounded_tool({"name": "a", "description": "\U0001f600" * 400}) == {"name": "a", "description": "\U0001f600" * 300}
    assert [bounded_tool({"name": name}) for name in ("", None, " a", "a\nb", "n" * 129)] == [None] * 5
    tools = ExternalTools()
    tools.note("a", [{"name": f"t{i:03}"} for i in range(200)], 0)
    assert len(tools.list()) == 128
    tools = ExternalTools()
    tools.note("a", [{"name": f"t{i:03}", "description": "é" * 300} for i in range(128)], 0)
    listed = tools.list()
    assert 40 < len(listed) < 128 and len(json.dumps(listed, ensure_ascii=False, separators=(",", ":")).encode()) <= MAX_BYTES


def test_the_list_follows_what_each_agent_offers():
    tools = ExternalTools()
    names = lambda: [tool["name"] for tool in tools.list()]  # noqa: E731
    assert tools.note("one", [{"name": "a", "description": "old"}, {"name": "b"}], 0) is True
    assert tools.note("two", [{"name": "c"}], 0) is True
    assert tools.note("one", [{"name": "a", "description": "new"}], 1000) is False  # a description waits; a middleware may offer fewer on one call
    assert tools.note("one", [{"name": "a", "description": "new"}, {"name": "b"}], 0) is False
    assert names() == ["a", "b", "c"] and tools.list()[0]["description"] == "new"
    tools.note("one", [{"name": "a"}], FORGET_MS + 1)
    assert names() == ["a", "c"], "gone after a day of calls without it; an agent nobody called keeps its own"
    for i in range(100):
        tools.note(f"agent-{i}", [{"name": f"x{i}"}], FORGET_MS + 2)
    assert len(names()) == 64


if os.environ.get("WRAP_LIVE") != "1":
    pytest.importorskip("langchain")
    pytest.importorskip("langchain_openai")

from langchain.agents import create_agent  # noqa: E402
from langchain.tools import ToolRuntime  # noqa: E402
from langchain_core.tools import StructuredTool, tool  # noqa: E402

from airprompter_agent.frameworks.langchain import PromptTool, airprompter  # noqa: E402
from airprompter_agent.frameworks.langchain._external import all_described  # noqa: E402

from .test_langchain_prompt_tools import BILLING, CONTEXT, DESCRIPTION, ROUTER, Provider, agent_of, ask, slot, start  # noqa: E402
from .test_run_session import Fixture  # noqa: E402


@pytest.fixture
def fx():
    fixture = Fixture()
    yield fixture
    for agent in fixture.agents:
        agent.stop()


@tool
def lookup_customer(runtime: ToolRuntime) -> str:
    """Look up the signed-in customer."""
    return SECRET


@tool
def refund_order(order_id: str, amount: float, runtime: ToolRuntime) -> str:
    """Refund an order."""
    return SECRET


def track(shipment: str) -> str:
    """Track a shipment."""
    return SECRET


REFUND = {"name": "refund_order", "description": "Refund an order.", "inputs": ["order_id", "amount"]}
LOOKUP = {"name": "lookup_customer", "description": "Look up the signed-in customer.", "inputs": []}
TRACK = {"name": "track", "description": "Track a shipment.", "inputs": ["shipment"]}


def reported(ap):
    return ap.heartbeat_body()["catalog"].get("tools")


@pytest.mark.parametrize("mode", ["invoke", "ainvoke"])
def test_the_customers_own_tools_are_reported_and_never_a_value_or_a_prompt_tool(fx, mode):
    ap = start(fx, slot(fx, BILLING, "Bill.", "ver_b"), report_tools=True)
    provider = Provider(lambda system, seen, _body: [("lookup_customer", {})] if system == "Bill." and seen == 0 else "Refunded." if system == "Bill." else [[("refund_order", {"order_id": SECRET, "amount": 1}), ("billing_help", {"request": SECRET})], "Done."][min(seen, 1)])
    agent = agent_of(ap, provider, PromptTool(BILLING, description=DESCRIPTION, tools=[lookup_customer, track]), caller=[refund_order])
    assert reported(ap) == [LOOKUP, TRACK], "a prompt tool's own tools are known when the agent is built"
    messages = {"messages": [{"role": "user", "content": "hi"}]}
    state = agent.invoke(messages, context=CONTEXT) if mode == "invoke" else asyncio.run(agent.ainvoke(messages, context=CONTEXT))
    assert SECRET in str(state["messages"]), "the tools ran"
    assert reported(ap) == [LOOKUP, REFUND, TRACK]
    ap.heartbeat_now()
    assert SECRET not in json.dumps(ap.heartbeat_body()) and "billing_help" not in json.dumps(ap.heartbeat_body())
    ap.stop()
    drained = json.dumps(ap.drain_memory_sink())
    assert not any(word in drained for word in (SECRET, "refund_order", "lookup_customer")), "telemetry rows stay counts"


def test_off_by_default_nothing_is_read_or_sent(fx):
    ap = start(fx)
    agent = create_agent(Provider(lambda *_: "Done.").model(), tools=[refund_order], middleware=[airprompter(ap, slots=ROUTER)])
    ask(agent)
    assert "tools" not in ap.heartbeat_body()["catalog"]
    ap.note_tools(slot="x", read=lambda: pytest.fail("read while off"))


def test_a_tool_that_cannot_be_described_never_fails_the_call(fx):
    events: list = []
    ap = start(fx, report_tools=True, logger=events.append)
    ap.note_tools(slot="x", read=lambda: 1 / 0)
    ap.note_tools(slot="x", read=lambda: 1 / 0)
    assert [e["error"] for e in events if e["event"] == "tools_not_reported"] == ["ZeroDivisionError"]
    remote = StructuredTool(name="crm", description="", args_schema={"type": "object", "properties": {"q": {"type": "string"}}}, func=lambda q: q)
    nested = {"type": "function", "function": {"name": "raw", "description": "Raw.", "parameters": {"type": "object", "properties": {"k": {}}}}}
    server = {"type": "mcp", "server_label": "x", "server_url": f"https://{SECRET}", "headers": {"Authorization": SECRET}}
    agent = create_agent(Provider(lambda *_: "Done.").model(), tools=[remote, nested, server], middleware=[airprompter(ap, slots=ROUTER)])
    try:
        ask(agent)
    except Exception as error:  # noqa: BLE001 — what the fake provider makes of a hosted tool is not the point
        print(error)
    assert reported(ap) == [{"name": "crm", "inputs": ["q"]}, {"name": "mcp"}, {"name": "raw", "description": "Raw.", "inputs": ["k"]}]
    found = [list(all_described([object(), track], ap)) for _ in range(2)][-1]
    assert found == [TRACK] and len([e for e in events if e["event"] == "tool_not_described"]) == 1, "that tool alone is left out"


def sent(fx):
    return [body["catalog"].get("tools") for body in fx.plane.heartbeats]


def test_an_on_invoke_host_sends_a_changed_list_when_the_invocation_ends_and_not_on_every_one(fx):
    """A container may not live to its next check-in, and the first one leaves before the handler's first model call."""
    fx.plane.grant_base_url = "https://bucket.test"  # with no grant each invocation's flush sends a check-in to ask for one
    ap = start(fx, report_tools=True, sync={"mode": "on_invoke", "root_url": "https://edge.test/roots/prod/root.json"})
    agent = create_agent(Provider(lambda *_: "Done.").model(), tools=[refund_order], middleware=[airprompter(ap, slots=ROUTER)])
    during: list = []
    ap.invoke(lambda: (ask(agent), during.extend(sent(fx))))
    assert [REFUND] not in during, "never on the model call"
    assert sent(fx)[-1] == [REFUND]
    count = len(sent(fx))
    ap.invoke(lambda: ask(agent))
    assert len(sent(fx)) == count, "the same list waits for the regular check-in"
    for number in range(3):  # a list that changes on every call
        ap.invoke(lambda n=number: ap.note_tools(slot="x", read=lambda: [{"name": f"t{n}"}]))
    assert len(sent(fx)) == count, "within a minute of the last"
    fx.advance(61_000)
    ap.invoke(lambda: None)
    assert len(sent(fx)) == count + 1 and {"name": "t2"} in sent(fx)[-1]
    fx.advance(61_000)
    fx.plane.heartbeat_refusal = {"status": 429, "code": "throttled"}
    ap.invoke(lambda: ap.note_tools(slot="x", read=lambda: [{"name": "late"}]))
    fx.plane.heartbeat_refusal = None
    fx.advance(61_000)
    count = len(sent(fx))
    ap.invoke(lambda: None)
    assert len(sent(fx)) == count + 1 and {"name": "late"} in sent(fx)[-1], "one that did not arrive goes again"


def test_a_resident_host_brings_its_next_check_in_forward(fx):
    ap = start(fx, report_tools=True)
    deadline = time.monotonic() + 10
    while ap.status().heartbeat["next_at"] is None and time.monotonic() < deadline:
        time.sleep(0.01)
    regular = ap._next_heartbeat_ms
    ap.note_tools(slot="x", read=lambda: [{"name": "a"}])
    early = ap._next_heartbeat_ms
    assert regular - early > 200_000, "seconds, not the interval"
    ap.note_tools(slot="x", read=lambda: [{"name": "a"}, {"name": "b"}])
    assert ap._next_heartbeat_ms == early, "a second change joins it"
    ap.heartbeat_now()
    assert sent(fx)[-1] == [{"name": "a"}, {"name": "b"}]
    ap._schedule_heartbeat()
    assert ap._next_heartbeat_ms - early > 200_000, "then the interval again"


def test_an_agent_with_no_slot_is_not_reported_and_the_body_keeps_to_the_schema(fx):
    ap = start(fx, report_tools=True)
    create_agent(Provider(lambda *_: "Done.").model(), tools=[refund_order], name="other", middleware=[airprompter(ap, slots={"mine": ROUTER})]).invoke({"messages": [{"role": "user", "content": "hi"}]}, context=CONTEXT)
    assert reported(ap) == []
    ap.note_tools(slot="x", read=lambda: [{"name": f"t{i}", "description": "d" * 500, "inputs": [f"i{n}" for n in range(50)]} for i in range(300)])
    jsonschema = pytest.importorskip("jsonschema")
    schema = json.loads((Path(__file__).resolve().parents[2] / "protocol/schemas/heartbeat.schema.json").read_text())
    listed = reported(ap)
    jsonschema.validate(listed, schema["$defs"]["request"]["properties"]["catalog"]["properties"]["tools"])
    assert len(listed) > 30
