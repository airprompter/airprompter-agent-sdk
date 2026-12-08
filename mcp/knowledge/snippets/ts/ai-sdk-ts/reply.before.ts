// src/reply.ts — before: generateText with the system prompt in code.
import { generateText, type LanguageModel } from "ai";

export async function reply(model: LanguageModel, question: string) {
  const { text } = await generateText({ model, system: "You are a support agent.", prompt: question });
  return text;
}
