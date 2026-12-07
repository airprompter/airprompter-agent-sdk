// src/reply.ts — after: the client is instrumented once, with the slot it serves, and injected. Inside `ap.run` the
// approved instructions, the release's model and its sealed settings go on every call, measured into one run.
import type { AirPrompterAgent } from "@airprompter/agent-sdk";
import { instrument } from "@airprompter/agent-sdk/frameworks/openai";
import OpenAI from "openai";

export function createReplier(ap: AirPrompterAgent, client: OpenAI = new OpenAI()) {
  const openai = instrument(client, ap, { slot: "support.reply" });
  return async function reply(userId: string, question: string) {
    return ap.run({ subject: userId }, async (run) => {
      const completion = await openai.chat.completions.create({
        model: "gpt-5-mini", // the release's model when this is its id; another id needs `modelFor`
        messages: [{ role: "user", content: question }], // the approved text becomes the system message
      });
      return { text: completion.choices[0]?.message.content, runRef: run.runRef }; // read runRef late: it grows as slots pin
    });
  };
}

/** Streaming with a slot: `create({ stream: true })`, read inside the run (a `.stream()` helper passes through unmeasured). */
export function createStreamingReplier(ap: AirPrompterAgent, client: OpenAI = new OpenAI()) {
  const openai = instrument(client, ap, { slot: "support.reply" });
  return (userId: string, question: string, send: (text: string) => void) =>
    ap.run({ subject: userId }, async () => {
      const stream = await openai.chat.completions.create({ model: "gpt-5-mini", stream: true, messages: [{ role: "user", content: question }] });
      for await (const chunk of stream) send(chunk.choices[0]?.delta.content ?? "");
    });
}
