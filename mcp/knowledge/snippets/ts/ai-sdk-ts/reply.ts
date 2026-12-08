// src/reply.ts — after: the model is wrapped once with AirPrompter's middleware. Telemetry, if you turn it on, records
// no inputs or outputs, so the approved text and your users' messages stay out of your traces.
import type { AirPrompterAgent } from "@airprompter/agent-sdk";
import { airprompterMiddleware } from "@airprompter/agent-sdk/frameworks/ai-sdk";
import { generateText, streamText, wrapLanguageModel, type LanguageModel } from "ai";

/** `baseModel` is your provider's model (e.g. openai("gpt-5-mini")), injected so tests can pass a mock. */
export function createReplier(ap: AirPrompterAgent, baseModel: Exclude<LanguageModel, string>) {
  const model = wrapLanguageModel({ model: baseModel, middleware: airprompterMiddleware(ap, { slot: "support.reply" }) });
  const telemetry = { isEnabled: true, recordInputs: false, recordOutputs: false };
  return {
    reply: (userId: string, question: string) =>
      ap.run({ subject: userId }, async (run) => {
        const { text } = await generateText({ model, prompt: question, telemetry });
        return { text, runRef: run.runRef };
      }),
    // Consume the stream inside the run: `streamText` returns before the model is called.
    stream: (userId: string, question: string, send: (delta: string) => void) =>
      ap.run({ subject: userId }, async () => {
        const result = streamText({ model, prompt: question, telemetry });
        for await (const delta of result.textStream) send(delta);
      }),
  };
}
