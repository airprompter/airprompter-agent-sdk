# app/graph.py — after: the graph is built from what it is given. AirPrompter is the chat model (a hand-built graph has
# no middleware list); per-request clients come through LangGraph's `context` (Runtime), never through checkpointed state.
from dataclasses import dataclass
from typing import Any, Protocol

from airprompter_agent import AgentRuntime
from airprompter_agent.frameworks.langgraph import airprompter_chat_model
from langchain_core.messages import SystemMessage
from langchain_core.tools import tool
from langgraph.graph import END, START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode, tools_condition
from langgraph.runtime import Runtime


class Orders(Protocol):
    def status(self, order_id: str) -> str: ...


@dataclass
class SupportContext:
    """Run-time context: per request, never checkpointed. Clients and the user's id live here, not in state."""

    orders: Orders
    user_id: str


def create_support_graph(ap: AgentRuntime, base_model: Any, checkpointer: Any = None, orders_tool: Any = None):
    """`base_model` is your chat model (ChatOpenAI(...)), injected so tests can pass a fake one."""

    @tool
    def lookup_order(order_id: str) -> str:
        """Look up an order's status by its id."""
        return "unknown"  # a real tool reads the context's `orders` client (ToolRuntime in LangChain 1.x)

    tools = [orders_tool or lookup_order]
    # Slots by node name: the node is the run's step. An unmapped node passes through on your own prompt.
    model = airprompter_chat_model(ap, base_model, slots={"agent": "support.reply"})
    bound = model.bind_tools(tools)

    def call_model(state: MessagesState, runtime: Runtime[SupportContext]) -> dict:
        # The approved text replaces this system message on the provider request only; graph state never holds it.
        return {"messages": [bound.invoke([SystemMessage("You are a support agent."), *state["messages"]])]}

    builder = StateGraph(MessagesState, context_schema=SupportContext)
    builder.add_node("agent", call_model)
    builder.add_node("tools", ToolNode(tools))
    builder.add_edge(START, "agent")
    builder.add_conditional_edges("agent", tools_condition, ["tools", END])
    builder.add_edge("tools", "agent")
    return builder.compile(checkpointer=checkpointer)
