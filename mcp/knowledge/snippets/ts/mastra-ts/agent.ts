// src/agent.ts — after: one processor, the same object in both lists, first in inputProcessors. The run's input and
// reference travel in the request's RequestContext (`airprompter.*` keys).
import type { AgentRuntime } from "@airprompter/agent-sdk";
import { airprompterProcessor } from "@airprompter/agent-sdk/frameworks/mastra";
import { Agent } from "@mastra/core/agent";
import { RequestContext } from "@mastra/core/request-context";

export function createSupportAgent(ap: AgentRuntime) {
  const p = airprompterProcessor(ap, { slots: "support.reply" });
  return new Agent({ id: "support", name: "support", instructions: "You are a support agent.", model: "openai/gpt-5-mini", inputProcessors: [p], outputProcessors: [p] });
}

export async function answer(agent: ReturnType<typeof createSupportAgent>, userId: string, question: string) {
  const requestContext = new RequestContext([["airprompter.subject", userId]]); // one per request, never reused
  const result = await agent.generate(question, { requestContext });
  return { text: result.text, runRef: requestContext.get("airprompter.runRef") as string | undefined };
}
