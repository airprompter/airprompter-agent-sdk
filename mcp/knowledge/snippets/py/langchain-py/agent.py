# app/agent.py — after: the agent is built from the runtime it is given. AirPrompter's middleware is the last entry in
# `middleware`, so nothing listed after it can send the approved text to a model the release did not pin.
from typing import Any, Optional

from airprompter_agent import AgentRuntime
from airprompter_agent.frameworks.langchain import airprompter
from langchain.agents import create_agent
from langchain_core.tools import tool


@tool
def lookup_order(order_id: str) -> str:
    """Look up an order's status by its id."""
    return f'{{"order_id": "{order_id}", "status": "shipped"}}'


def create_support_agent(ap: AgentRuntime, model: Any = "openai:gpt-5-mini", tools: Optional[list] = None):
    """Built once at boot with the app's one `ap` (injected, never imported here); tests pass a fake model."""
    return create_agent(
        model,  # the release's model replaces it on your provider; your key and base URL stay
        tools=[lookup_order] if tools is None else tools,
        system_prompt="You are a support agent. Be brief.",  # runs only while AirPrompter has nothing approved to serve
        middleware=[airprompter(ap, slots="support.reply")],  # keep it last
        name="support",  # the step name on the run's rows
    )


def answer(agent: Any, user_id: str, question: str) -> dict:
    """One request is one run; the subject keeps each user on one version; the reference comes back in the result."""
    result = agent.invoke({"messages": [{"role": "user", "content": question}]}, context={"airprompter": {"subject": user_id}})
    return {"text": result["messages"][-1].text, "run_ref": result.get("airprompter_run_ref")}
