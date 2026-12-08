// src/reply.ts — before: the prompt and model are in code.
import OpenAI from "openai";

const openai = new OpenAI();

export async function reply(question: string) {
  const completion = await openai.chat.completions.create({
    model: "gpt-5-mini",
    messages: [{ role: "system", content: "You are a support agent." }, { role: "user", content: question }],
  });
  return completion.choices[0]?.message.content;
}
