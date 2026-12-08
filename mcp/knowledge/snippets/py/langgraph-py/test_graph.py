# tests/test_graph.py — the graph with AirPrompter offline: nothing is promoted, so your own prompt and model run.
from airprompter_root import start_airprompter
from graph import SupportContext, create_support_graph
from langchain_core.language_models.fake_chat_models import GenericFakeChatModel
from langchain_core.messages import AIMessage


class FakeOrders:
    def status(self, order_id: str) -> str:
        return "shipped"


class ToolFreeFake(GenericFakeChatModel):
    def bind_tools(self, tools, **kwargs):  # the fake answers without tool calls
        return self


def test_graph_answers_when_nothing_is_served(tmp_path):
    ap = start_airprompter(organization_id="org_test", agent_id="agt_test", target="test", api_key=None, sync={"mode": "offline"}, state_dir=str(tmp_path))
    try:
        graph = create_support_graph(ap, ToolFreeFake(messages=iter([AIMessage("It shipped.")])))
        with ap.run(subject="user-1"):
            out = graph.invoke({"messages": [{"role": "user", "content": "Where is A-1?"}]}, context=SupportContext(FakeOrders(), "user-1"))
        assert out["messages"][-1].text == "It shipped."
    finally:
        ap.stop()
