# app/support_agents.py — after: govern the entry agent once; the copy, and every agent it hands off to, runs on each
# agent's approved prompt, model and settings. Give each agent its own model: RunConfig(model=...) wins in this SDK and
# runs ungoverned. Keep the Agents SDK's tracing from recording the text it sends.
from agents import Agent, RunConfig, Runner
from airprompter_agent import AirPrompterAgent
from airprompter_agent.frameworks.openai_agents import govern_agent, held_stream


def create_support(ap: AirPrompterAgent):
    billing = Agent(name="billing", instructions="Answer billing questions.", model="gpt-5-mini")
    triage = Agent(name="triage", instructions="Route the request.", model="gpt-5-mini", handoffs=[billing])
    governed = govern_agent(ap, triage, slots={"triage": "support.triage", "billing": "support.billing"})
    config = RunConfig(trace_include_sensitive_data=False)  # or OPENAI_AGENTS_TRACE_INCLUDE_SENSITIVE_DATA=false

    async def answer(user_id: str, message: str) -> dict:
        with ap.run(subject=user_id) as run:
            result = await Runner.run(governed, message, run_config=config)  # one run across agents, tools, handoffs
            return {"output": result.final_output, "run_ref": run.run_ref}

    def stream(user_id: str, message: str):
        with ap.run(subject=user_id) as run:
            return held_stream(run, Runner.run_streamed(governed, message, run_config=config))  # holds the run until read

    return answer, stream
