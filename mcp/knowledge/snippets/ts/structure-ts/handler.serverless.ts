// src/handler.ts — serverless (AWS Lambda, Cloud Run jobs, Vercel functions): start once per cold start with
// `sync.mode: "on_invoke"`, and wrap each invocation in `ap.invoke`, which writes that invocation's telemetry before
// it returns (a frozen process uploads nothing). One invocation is one run; its reference stays server-side.
import { startAirPrompter } from "../root/airprompter.js"; // in your app: "./airprompter.js"

const ready = startAirPrompter({ sync: { mode: "on_invoke" } }); // a promise, reused while warm

declare function replyWith(instructions: string | undefined, question: string): Promise<string>;
declare function saveRunRef(requestId: string, runRef: string): Promise<void>;

export async function handler(event: { requestId: string; userId: string; question: string }) {
  const ap = await ready;
  return ap.invoke(() =>
    ap.run({ subject: event.userId }, async (run) => {
      const placed = await run.place("support.reply");
      // An instrumented client or an adapter does this for you; by hand: the approved text when there is one.
      const text = await replyWith(placed.kind === "approved" ? placed.instructions : undefined, event.question);
      await saveRunRef(event.requestId, run.runRef); // for a later thumbs up or down; never sent to the client
      return { requestId: event.requestId, text };
    }),
  );
}
