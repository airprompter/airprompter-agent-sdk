# app/reply.py — after: the instrumented client puts the approved text in `system`, the release's model and its sealed
# settings on every Messages call, and measures it into the run. AsyncAnthropic works the same with `async with`.
from airprompter_agent import AirPrompterAgent
from airprompter_agent.frameworks.anthropic import instrument
from anthropic import Anthropic


def create_replier(ap: AirPrompterAgent, client: Anthropic):
    anthropic = instrument(client, ap, slot="support.reply")

    def reply(user_id: str, question: str) -> dict:
        with ap.run(subject=user_id) as run:
            message = anthropic.messages.create(model="claude-haiku-4-5", max_tokens=1024, messages=[{"role": "user", "content": question}])
            return {"content": message.content, "run_ref": run.run_ref}

    return reply
