// src/agent.ts — after: the same agent, built from the runtime it is given. AirPrompter's middleware is the last
// entry in `middleware`, so nothing listed after it can send the approved text to a model the release did not pin.
import type { AgentRuntime } from "@airprompter/agent-sdk";
import { airprompter } from "@airprompter/agent-sdk/frameworks/langchain";
import { createAgent, tool } from "langchain";
import { z } from "zod";

const lookupOrder = tool(async ({ orderId }) => JSON.stringify({ orderId, status: "shipped" }), {
  name: "lookup_order",
  description: "Look up an order's status by its id.",
  schema: z.object({ orderId: z.string() }),
});

/** Built once at boot with the app's one `ap` (injected, never imported here). */
export function createSupportAgent(ap: AgentRuntime) {
  return createAgent({
    name: "support", // the step name on the run's rows
    model: "openai:gpt-5-mini", // the release's model replaces it on your provider; your key and base URL stay
    tools: [lookupOrder],
    systemPrompt: "You are a support agent. Be brief.", // runs only while AirPrompter has nothing approved to serve
    middleware: [airprompter(ap, { slots: "support.reply" })], // keep it last
  });
}

export type SupportAgent = ReturnType<typeof createSupportAgent>;

/** One request is one run: the subject keeps each user on one version; the run reference comes back in the result. */
export async function answer(agent: SupportAgent, userId: string, question: string) {
  const result = await agent.invoke(
    { messages: [{ role: "user", content: question }] },
    { context: { airprompter: { subject: userId } } },
  );
  return { text: result.messages.at(-1)?.text, runRef: (result as { airprompter_run_ref?: string }).airprompter_run_ref };
}
