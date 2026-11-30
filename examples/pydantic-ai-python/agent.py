"""A Pydantic AI support agent on an approved prompt: an ``Agent`` with one tool, ``lookup_order``, and the
``AirPrompter`` capability on the slot ``support.reply``. The capability puts the release's instructions and model on
every model call, and counts the whole ``agent.run_sync``, every model call and tool in it, as one run.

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

from pydantic_ai import Agent

from airprompter_agent import AirPrompterAgent, RunInput
from airprompter_agent.frameworks.pydantic_ai import RUN_REF_KEY, AirPrompter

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

support = Agent(
    "openai:gpt-5-nano",  # the release's model replaces this one; your key and base URL stay
    name="support",
    instructions="You are a helpful assistant.",  # runs only while AirPrompter has nothing approved to serve
    deps_type=str,
    # The one line that adds AirPrompter. `input` names the run's subject: your user's id, so each user stays on one version.
    capabilities=[AirPrompter(ap, slots="support.reply", input=lambda ctx: RunInput(subject=ctx.deps))],
)


@support.tool_plain
def lookup_order(order_id: str) -> str:
    """Look up an order's status and delivery date by its id."""
    return json.dumps({"order_id": order_id, "status": "shipped", "arrives": "2026-12-02"})


result = support.run_sync("Where is my order A-1001?", deps="customer-42")
print(result.output)
run_ref = result.response.metadata[RUN_REF_KEY]  # send it with your user's thumbs: ap.feedback(run_ref, {"thumbs": "up"})

ap.stop()  # writes this run's telemetry to the spool before the process exits
