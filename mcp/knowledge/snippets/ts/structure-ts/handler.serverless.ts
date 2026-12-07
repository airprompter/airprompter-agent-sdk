// src/handler.ts — serverless (AWS Lambda, Cloud Run jobs, Vercel functions): start once per cold start with
// `sync.mode: "on_invoke"`, and wrap each invocation in `ap.invoke`, which flushes that invocation's telemetry before
// it returns (a frozen process uploads nothing). One invocation is one run.
import { AirPrompterAgent } from "@airprompter/agent-sdk";

import { airprompterOptions } from "../root/airprompter.js"; // in your app: "./airprompter.js"

const ap = AirPrompterAgent.start({ ...airprompterOptions(), sync: { mode: "on_invoke" } }); // a promise, reused warm

export async function handler(event: { userId: string; question: string }) {
  const agent = await ap;
  return agent.invoke(() =>
    agent.run({ subject: event.userId }, async (run) => {
      const placed = await run.place("support.reply");
      // … call your model (or an instrumented client) with placed.instructions when placed.kind === "approved" …
      return { kind: placed.kind, runRef: run.runRef };
    }),
  );
}
