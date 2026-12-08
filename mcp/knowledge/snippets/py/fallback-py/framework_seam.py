# The fallback for a framework with no AirPrompter adapter: place the slot inside one run, put the approved text and
# model where the framework takes its instructions, and record what the call cost. No framework API is assumed here:
# `call_framework` stands for your framework's own call with its own instructions / system-prompt option.
import time
from typing import Any, Callable

from airprompter_agent import AirPrompterAgent
from airprompter_agent.runtime import normalize_usage

OWN = {"instructions": "You are a support agent.", "model": "your-own-model"}


def answer(ap: AirPrompterAgent, call_framework: Callable[..., Any], user_id: str, message: str) -> Any:
    with ap.run(subject=user_id) as run:
        placed = run.place("support.reply")  # never raises
        if placed.kind != "approved":
            return call_framework(message=message, **OWN)  # nothing served: your own prompt and model, unmeasured
        started = time.monotonic()
        result = call_framework(message=message, instructions=placed.instructions, model=placed.model)
        run.record_model_call("support.reply", model=placed.model, latency_ms=(time.monotonic() - started) * 1000, usage=normalize_usage(result))
        return result
