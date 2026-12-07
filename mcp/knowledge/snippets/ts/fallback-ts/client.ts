// The other fallback: when the framework lets you hand it the OpenAI or Anthropic client it calls, instrument that
// client with a slot and run the framework inside `ap.run`. Every model call the framework makes is then placed and
// measured, as with a direct client.
import type { AirPrompterAgent } from "@airprompter/agent-sdk";
import { instrument } from "@airprompter/agent-sdk/frameworks/anthropic";
import Anthropic from "@anthropic-ai/sdk";

export function governedClient(ap: AirPrompterAgent): Anthropic {
  return instrument(new Anthropic(), ap, { slot: "support.reply" }); // pass this to the framework's client option
}
