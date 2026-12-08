// src/agent.ts — before: a Mastra agent with its instructions in code.
import { Agent } from "@mastra/core/agent";

export const support = new Agent({ id: "support", name: "support", instructions: "You are a support agent.", model: "openai/gpt-5-mini" });

export async function answer(question: string) {
  const result = await support.generate(question);
  return result.text;
}
