// src/reply.ts — after: the instrumented client puts the approved text in `system`, the release's model and its sealed
// settings on every Messages call, and measures it into the run.
import type { AirPrompterAgent } from "@airprompter/agent-sdk";
import { instrument } from "@airprompter/agent-sdk/frameworks/anthropic";
import Anthropic from "@anthropic-ai/sdk";

export function createReplier(ap: AirPrompterAgent, client: Anthropic = new Anthropic()) {
  const anthropic = instrument(client, ap, { slot: "support.reply" });
  return (userId: string, question: string) =>
    ap.run({ subject: userId }, async (run) => {
      const message = await anthropic.messages.create({ model: "claude-haiku-4-5", max_tokens: 1024, messages: [{ role: "user", content: question }] });
      return { content: message.content, runRef: run.runRef };
    });
}
