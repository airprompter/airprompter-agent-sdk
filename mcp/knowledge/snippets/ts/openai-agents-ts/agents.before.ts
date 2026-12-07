// src/agents.ts — before: two agents with their instructions in code.
import { Agent, run } from "@openai/agents";

const billing = new Agent({ name: "billing", instructions: "Answer billing questions.", model: "gpt-5-mini" });
export const triage = new Agent({ name: "triage", instructions: "Route the request.", model: "gpt-5-mini", handoffs: [billing] });

export async function answer(message: string) {
  const result = await run(triage, message);
  return result.finalOutput;
}
