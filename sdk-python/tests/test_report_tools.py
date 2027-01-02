"""``start(report_tools=True)``: the customer's own LangChain tools in the check-in's ``catalog.tools``, and nothing when
it is off. On the REAL ``create_agent``. Twins of ``sdk-typescript/test/frameworks/reportTools.test.ts``."""

from __future__ import annotations

import asyncio
import json
import os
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
    tools.note("one", [{"name": "a", "description": "old"}, {"name": "b"}], 0)
    tools.note("two", [{"name": "c"}], 0)
    tools.note("one", [{"name": "a", "description": "new"}], 1000)  # a middleware may offer fewer on one call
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
    ap.note_tools("x", lambda: pytest.fail("read while off"))


def test_a_tool_that_cannot_be_described_never_fails_the_call(fx):
    events: list = []
    ap = start(fx, report_tools=True, logger=events.append)
    ap.note_tools("x", lambda: 1 / 0)
    ap.note_tools("x", lambda: 1 / 0)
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


def test_an_agent_with_no_slot_is_not_reported_and_the_body_keeps_to_the_schema(fx):
    ap = start(fx, report_tools=True)
    create_agent(Provider(lambda *_: "Done.").model(), tools=[refund_order], name="other", middleware=[airprompter(ap, slots={"mine": ROUTER})]).invoke({"messages": [{"role": "user", "content": "hi"}]}, context=CONTEXT)
    assert reported(ap) == []
    ap.note_tools("x", lambda: [{"name": f"t{i}", "description": "d" * 500, "inputs": [f"i{n}" for n in range(50)]} for i in range(300)])
    jsonschema = pytest.importorskip("jsonschema")
    schema = json.loads((Path(__file__).resolve().parents[2] / "protocol/schemas/heartbeat.schema.json").read_text())
    listed = reported(ap)
    jsonschema.validate(listed, schema["$defs"]["request"]["properties"]["catalog"]["properties"]["tools"])
    assert len(listed) > 30
