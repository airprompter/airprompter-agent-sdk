"""An OpenAI Agents SDK support agent on an approved prompt: an ``Agent`` with one tool, ``lookup_order``, governed with
``govern_agent`` on the slot ``support.reply``. The governed copy puts the release's system text and model on every model
call, and ``with ap.run(...)`` around ``Runner.run_sync`` counts the whole request, every model call and tool in it, as
one run.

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

from agents import Agent, RunConfig, Runner, function_tool

from airprompter_agent import AirPrompterAgent
from airprompter_agent.frameworks.openai_agents import govern_agent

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


@function_tool
def lookup_order(order_id: str) -> str:
    """Look up an order's status and delivery date by its id."""
    return json.dumps({"order_id": order_id, "status": "shipped", "arrives": "2026-12-02"})


support = Agent(
    name="support",
    instructions="You are a helpful assistant.",  # runs only while AirPrompter has nothing approved to serve
    model="gpt-5-nano",  # the release's model replaces this one; your key and base URL stay
    tools=[lookup_order],
)
# The one line that adds AirPrompter: a governed copy of the agent and of every agent it can hand off to.
governed = govern_agent(ap, support, slots="support.reply")

# The Agents SDK records the text it sends in its own trace spans unless told not to: keep that out of your traces.
run_config = RunConfig(trace_include_sensitive_data=False)
with ap.run(subject="customer-42"):  # your user's id: each user stays on one version
    result = Runner.run_sync(governed, "Where is my order A-1001?", run_config=run_config)
print(result.final_output)

ap.stop()  # writes this run's telemetry to the spool before the process exits
