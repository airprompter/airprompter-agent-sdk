// src/server.ts — the entry: start AirPrompter once, build the agent with it, stop it on shutdown.
import { startAirPrompter } from "../root/airprompter.js"; // in your app: "./airprompter.js"
import { answer, createSupportAgent } from "./agent.js";

const ap = await startAirPrompter();
const agent = createSupportAgent(ap);

/** A web-standard handler (Hono, Next.js route, Bun, Deno, Node's fetch adapters all take one). */
export async function handle(request: Request): Promise<Response> {
  const { userId, question } = (await request.json()) as { userId: string; question: string };
  const { text, runRef } = await answer(agent, userId, question);
  // The run reference stays on your server: keep it beside the answer, keyed by your own message id.
  const messageId = await saveAnswer(userId, text, runRef);
  return Response.json({ messageId, text });
}

process.once("SIGTERM", () => {
  void ap.stop(); // ends open runs and flushes the content-free telemetry before the process exits
});

declare function saveAnswer(userId: string, text: string | undefined, runRef: string | undefined): Promise<string>;
