# tests/test_agent.py — the agent with AirPrompter offline: nothing is promoted, so your own prompt and model run.
import asyncio

from agent import answer, create_support_agent
from airprompter_root import start_airprompter
from pydantic_ai.models.test import TestModel


def test_agent_answers_when_nothing_is_served(tmp_path):
    ap = start_airprompter(organization_id="org_test", agent_id="agt_test", target="test", api_key=None, sync={"mode": "offline"}, state_dir=str(tmp_path))
    try:
        agent = create_support_agent(ap, model=TestModel(custom_output_text="It shipped."))
        assert asyncio.run(answer(agent, "user-1", "Where is my order?"))["text"] == "It shipped."
    finally:
        ap.stop()
