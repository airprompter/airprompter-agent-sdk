// src/app.ts — the HTTP app, built from the agent it is given. The run reference stays on the server.
import type { IncomingMessage, ServerResponse } from "node:http";

import { answer, type SupportAgent } from "./agent.js";

declare function saveAnswer(userId: string, text: string | undefined, runRef: string | undefined): Promise<string>;

async function bodyOf(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function createApp(agent: SupportAgent) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const { userId, question } = (await bodyOf(req)) as { userId: string; question: string };
    const { text, runRef } = await answer(agent, userId, question);
    // Keep the run reference beside the answer, keyed by your own message id; the client gets the id only.
    const messageId = await saveAnswer(userId, text, runRef);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ messageId, text }));
  };
}
