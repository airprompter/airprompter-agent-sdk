# app/agent.py — after: one capability on the agent; each agent.run is one run on the agent's approved instructions,
# model and sealed settings. Dependencies travel in `deps` (the run's input reads the user from there), and the
# fallback text is `instructions`, which Pydantic AI renders per request.
from dataclasses import dataclass
from typing import Any

from airprompter_agent import AgentRuntime, RunInput
from airprompter_agent.frameworks.pydantic_ai import RUN_REF_KEY, AirPrompter
from pydantic_ai import Agent


@dataclass
class Deps:
    user_id: str


def create_support_agent(ap: AgentRuntime, model: Any = "openai:gpt-5-mini") -> Agent:
    return Agent(
        model,
        name="support",  # the slot map's key and the run's step
        deps_type=Deps,
        instructions="You are a support agent.",  # runs only while AirPrompter has nothing approved to serve
        capabilities=[AirPrompter(ap, slots="support.reply", input=lambda ctx: RunInput(subject=ctx.deps.user_id))],
    )


async def answer(agent: Agent, user_id: str, question: str) -> dict:
    result = await agent.run(question, deps=Deps(user_id))
    return {"text": result.output, "run_ref": (result.response.metadata or {}).get(RUN_REF_KEY)}
