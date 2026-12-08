# tests/test_agent.py — the agent with AirPrompter offline: nothing is promoted, so your own prompt and model run
# untouched. The same test proves the integration never breaks a request.
from airprompter_root import start_airprompter
from agent import answer, create_support_agent
from langchain_core.language_models.fake_chat_models import GenericFakeChatModel
from langchain_core.messages import AIMessage


def test_agent_answers_when_nothing_is_served(tmp_path):
    ap = start_airprompter(organization_id="org_test", agent_id="agt_test", target="test", api_key=None, sync={"mode": "offline"}, state_dir=str(tmp_path))
    try:
        model = GenericFakeChatModel(messages=iter([AIMessage("It shipped.")]))
        agent = create_support_agent(ap, model=model, tools=[])
        assert answer(agent, "user-1", "Where is my order?")["text"] == "It shipped."
    finally:
        ap.stop()
