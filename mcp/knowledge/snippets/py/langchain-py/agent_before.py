# app/agent.py — before: a LangChain agent with its prompt and model in code.
from langchain.agents import create_agent
from langchain_core.tools import tool


@tool
def lookup_order(order_id: str) -> str:
    """Look up an order's status by its id."""
    return f'{{"order_id": "{order_id}", "status": "shipped"}}'


agent = create_agent("openai:gpt-5-mini", tools=[lookup_order], system_prompt="You are a support agent. Be brief.")


def answer(user_id: str, question: str) -> str:
    result = agent.invoke({"messages": [{"role": "user", "content": question}]})
    return result["messages"][-1].text
