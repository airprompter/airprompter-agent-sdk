// The fallback for a framework with no AirPrompter adapter: place the slot inside one run, put the approved text and
// model where the framework takes its instructions, and record what the call cost. No framework API is assumed here:
// `callFramework` stands for your framework's own call with its own instructions/system-prompt option.
import type { AirPrompterAgent } from "@airprompter/agent-sdk";
import { normalizeUsage } from "@airprompter/agent-sdk/runtime";

declare function callFramework(input: { instructions: string; model: string; message: string }): Promise<{ text: string; usage?: unknown }>;
const OWN = { instructions: "You are a support agent.", model: "your-own-model" };

export function answer(ap: AirPrompterAgent, userId: string, message: string) {
  return ap.run({ subject: userId }, async (run) => {
    const placed = await run.place("support.reply"); // never throws
    if (placed.kind !== "approved") return callFramework({ ...OWN, message }); // nothing served: your own prompt and model, unmeasured
    const started = Date.now();
    const result = await callFramework({ instructions: placed.instructions, model: placed.model, message });
    run.recordModelCall("support.reply", { model: placed.model, latencyMs: Date.now() - started, usage: normalizeUsage(result), outputText: result.text });
    return { ...result, runRef: run.runRef };
  });
}
