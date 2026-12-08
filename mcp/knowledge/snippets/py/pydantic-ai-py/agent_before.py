# app/agent.py — before: a Pydantic AI agent with a system prompt in code.
from pydantic_ai import Agent

agent = Agent("openai:gpt-5-mini", name="support", system_prompt="You are a support agent.")


async def answer(question: str) -> str:
    result = await agent.run(question)
    return result.output
