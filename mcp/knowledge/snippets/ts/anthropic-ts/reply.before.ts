// src/reply.ts — before: the system prompt and model are in code.
import Anthropic from "@anthropic-ai/sdk";

const anthropic = new Anthropic();

export async function reply(question: string) {
  const message = await anthropic.messages.create({
    model: "claude-haiku-4-5",
    max_tokens: 1024,
    system: "You are a support agent.",
    messages: [{ role: "user", content: question }],
  });
  return message.content;
}
