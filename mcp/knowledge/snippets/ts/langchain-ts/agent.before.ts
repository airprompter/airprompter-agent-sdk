// src/agent.ts — before: a LangChain agent with its prompt and model in code.
import { createAgent, tool } from "langchain";
import { z } from "zod";

const lookupOrder = tool(async ({ orderId }) => JSON.stringify({ orderId, status: "shipped" }), {
  name: "lookup_order",
  description: "Look up an order's status by its id.",
  schema: z.object({ orderId: z.string() }),
});

export const agent = createAgent({
  model: "openai:gpt-5-mini",
  tools: [lookupOrder],
  systemPrompt: "You are a support agent. Be brief.",
});

export async function answer(userId: string, question: string) {
  const result = await agent.invoke({ messages: [{ role: "user", content: question }] });
  return result.messages.at(-1)?.text;
}
