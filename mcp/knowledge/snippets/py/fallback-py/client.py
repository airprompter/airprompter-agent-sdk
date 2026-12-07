# The other fallback: when the framework lets you hand it the OpenAI or Anthropic client it calls, instrument that
# client with a slot and run the framework inside `ap.run`: every model call it makes is placed and measured.
from airprompter_agent import AirPrompterAgent
from airprompter_agent.frameworks.anthropic import instrument
from anthropic import Anthropic


def governed_client(ap: AirPrompterAgent) -> Anthropic:
    return instrument(Anthropic(), ap, slot="support.reply")  # pass this to the framework's client option
