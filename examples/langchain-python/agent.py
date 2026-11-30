"""A LangChain support agent on an approved prompt: ``create_agent`` with one tool, ``lookup_order``, and AirPrompter's
middleware on the slot ``support.reply``. The middleware puts the release's system text and model on every model call,
and counts the whole request, every model call and tool in it, as one run.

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

from langchain.agents import create_agent
from langchain.tools import tool

from airprompter_agent import AirPrompterAgent
from airprompter_agent.frameworks.langchain import airprompter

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


agent = create_agent(
    "openai:gpt-5-nano",  # the release's model replaces this one; your key and base URL stay
    tools=[lookup_order],
    system_prompt="You are a helpful assistant.",  # runs only while AirPrompter has nothing approved to serve
    middleware=[airprompter(ap, slots="support.reply")],  # the one line that adds AirPrompter; keep it last
)

result = agent.invoke(
    {"messages": [{"role": "user", "content": "Where is my order A-1001?"}]},
    context={"airprompter": {"subject": "customer-42"}},  # your user's id: each user stays on one version
)
print(result["messages"][-1].text)

ap.stop()  # writes this run's telemetry to the spool before the process exits
