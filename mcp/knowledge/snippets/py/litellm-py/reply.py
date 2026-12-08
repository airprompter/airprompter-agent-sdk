# app/reply.py — after: `instrument(ap, litellm, slot=...)` wraps completion and acompletion on the module it returns. Calls on
# `litellm` itself, a Router or text_completion are not placed; a call with `fallbacks` declines.
import litellm
from airprompter_agent import AirPrompterAgent
from airprompter_agent.frameworks.litellm import instrument


def create_replier(ap: AirPrompterAgent):
    llm = instrument(ap, litellm, slot="support.reply")

    def reply(user_id: str, question: str) -> dict:
        with ap.run(subject=user_id) as run:
            response = llm.completion(model="gpt-5-mini", messages=[{"role": "user", "content": question}])
            return {"response": response, "run_ref": run.run_ref}

    return reply
