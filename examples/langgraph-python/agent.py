"""A LangGraph support agent on an approved prompt: a graph wired by hand, a model node and a tool node with one tool,
``lookup_order``, whose chat model is AirPrompter's on the slot ``support.reply``. Every call the model node makes runs on
the release's system text and model, and ``with ap.run(...)`` around ``graph.invoke`` counts the whole request as one run.

As written it runs against the local registry ``airprompter dev ../prompts`` serves, with no AirPrompter account
(``AIRPROMPTER_BASE_URL`` names it when it is not on port 4180). README.md › "Make it your agent" says which lines
change for a real one.

Example::

    airprompter dev ../prompts      # in another terminal
    python -m venv .venv && .venv/bin/pip install .
    OPENAI_API_KEY=sk-… AIRPROMPTER_AGENT_KEY=apa_dev_local .venv/bin/python agent.py
"""

import json
import os
from pathlib import Path

from langchain_core.messages import SystemMessage
from langchain_core.tools import tool
from langchain_openai import ChatOpenAI
from langgraph.graph import END, START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode, tools_condition

from airprompter_agent import AirPrompterAgent
from airprompter_agent.frameworks.langgraph import airprompter_chat_model

registry = os.environ.get("AIRPROMPTER_BASE_URL", "http://127.0.0.1:4180")
ap = AirPrompterAgent.start(
    organization_id="org_dev",
    agent_id="agt_dev",
    target="dev",
    api_key=os.environ.get("AIRPROMPTER_AGENT_KEY"),
    base_url=registry,
    # The local registry's own root, scoped to the environment `airprompter dev` serves (`dev`), and the document
    # where that root lists the keys that sign each release.
    root={"pinned": json.loads((Path(__file__).parent / "../prompts/.airprompter-dev/root.pub.json").read_text()), "hosted_environment": "dev"},
    sync={"root_url": f"{registry}/roots/dev/root.json"},
)
# A script that serves one request takes the newest approved version first. A long-running server polls on its own.
ap.sync_now()


@tool
def lookup_order(order_id: str) -> str:
    """Look up an order's status and delivery date by its id."""
    return json.dumps({"order_id": order_id, "status": "shipped", "arrives": "2026-12-02"})


# The one line that adds AirPrompter. The release's model replaces gpt-5-nano; your key and base URL stay.
model = airprompter_chat_model(ap, ChatOpenAI(model="gpt-5-nano"), slots="support.reply").bind_tools([lookup_order])


def call_model(state: MessagesState) -> dict:
    # That system text runs only while AirPrompter has nothing approved to serve.
    return {"messages": [model.invoke([SystemMessage("You are a helpful assistant."), *state["messages"]])]}


builder = StateGraph(MessagesState)
builder.add_node("agent", call_model)
builder.add_node("tools", ToolNode([lookup_order]))
builder.add_edge(START, "agent")
builder.add_conditional_edges("agent", tools_condition, ["tools", END])
builder.add_edge("tools", "agent")
graph = builder.compile()

with ap.run(subject="customer-42"):  # your user's id: each user stays on one version
    result = graph.invoke({"messages": [{"role": "user", "content": "Where is my order A-1001?"}]})
print(result["messages"][-1].text)

ap.stop()  # writes this run's telemetry to the spool before the process exits
