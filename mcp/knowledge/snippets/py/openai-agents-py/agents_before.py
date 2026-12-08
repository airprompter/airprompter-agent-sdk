# app/support_agents.py — before: two agents with their instructions in code.
from agents import Agent, Runner

billing = Agent(name="billing", instructions="Answer billing questions.", model="gpt-5-mini")
triage = Agent(name="triage", instructions="Route the request.", model="gpt-5-mini", handoffs=[billing])


async def answer(message: str):
    result = await Runner.run(triage, message)
    return result.final_output
