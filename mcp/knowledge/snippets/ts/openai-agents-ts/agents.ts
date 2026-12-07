// src/agents.ts — after: govern the entry agent once; the copy (and every agent it hands off to) runs on each agent's
// approved prompt, model and settings. Govern before `.asTool()`, and keep tracing's sensitive data off.
import type { AirPrompterAgent } from "@airprompter/agent-sdk";
import { governAgent, heldStream } from "@airprompter/agent-sdk/frameworks/openai-agents";
import { Agent, Runner } from "@openai/agents";

export function createSupport(ap: AirPrompterAgent) {
  const billing = new Agent({ name: "billing", instructions: "Answer billing questions.", model: "gpt-5-mini" });
  const triage = new Agent({ name: "triage", instructions: "Route the request.", model: "gpt-5-mini", handoffs: [billing] });
  const governed = governAgent(ap, triage, { slots: { triage: "support.triage", billing: "support.billing" } });
  // The Agents SDK records the text it sends in its own trace spans unless told not to.
  const runner = new Runner({ traceIncludeSensitiveData: false });
  return {
    answer: (userId: string, message: string) =>
      ap.run({ subject: userId }, async (session) => {
        const result = await runner.run(governed, message); // one run across every agent, tool and handoff
        return { output: result.finalOutput, runRef: session.runRef };
      }),
    // A stream returned out of ap.run holds the run until it completes.
    stream: (userId: string, message: string) => ap.run({ subject: userId }, (session) => heldStream(session, runner.run(governed, message, { stream: true }))),
  };
}
