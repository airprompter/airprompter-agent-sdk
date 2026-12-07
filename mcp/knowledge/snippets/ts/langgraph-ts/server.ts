// src/server.ts — one request is one run: `ap.run` around the invoke; a stream is consumed inside it; a graph that
// interrupts owns its run (openRun / withRun / end({ interrupted })) and the resume reopens it by its reference.
import { Command, MemorySaver } from "@langchain/langgraph";

import { startAirPrompter } from "../root/airprompter.js"; // in your app: "./airprompter.js"
import { createSupportGraph, type Orders, type SupportGraph } from "./graph.js";

const ap = await startAirPrompter();
const graph: SupportGraph = createSupportGraph(ap, new MemorySaver()); // a durable checkpointer in production
declare const orders: Orders;
declare const runRefs: { get(threadId: string): Promise<string | undefined>; set(threadId: string, runRef: string): Promise<void> };

export async function ask(userId: string, threadId: string, question: string) {
  const config = { configurable: { thread_id: threadId }, context: { orders, userId } };
  const run = ap.openRun({ subject: userId, conversationId: threadId }); // this graph can interrupt: it owns its run
  const out = await ap.withRun(run, () => graph.invoke({ messages: [{ role: "user", content: question }] }, config));
  if ("__interrupt__" in out) {
    await runRefs.set(threadId, run.runRef); // park it; the resume below continues the same run
    run.end({ interrupted: true });
    return { waitingFor: out.__interrupt__ };
  }
  run.end();
  return { text: out.messages.at(-1)?.text, runRef: run.runRef };
}

export async function resume(userId: string, threadId: string, approval: unknown) {
  const config = { configurable: { thread_id: threadId }, context: { orders, userId } };
  const ref = await runRefs.get(threadId);
  const run = ap.openRun({ subject: userId, conversationId: threadId, ...(ref ? { resume: ref } : {}) });
  try {
    const out = await ap.withRun(run, () => graph.invoke(new Command({ resume: approval }), config));
    return { text: out.messages.at(-1)?.text, runRef: run.runRef };
  } finally {
    run.end();
  }
}

/** Streaming: `graph.stream` returns before the graph runs, so the whole stream is read inside the run. */
export async function askStreaming(userId: string, threadId: string, question: string, send: (chunk: unknown) => void) {
  await ap.run({ subject: userId, conversationId: threadId }, async () => {
    const stream = await graph.stream({ messages: [{ role: "user", content: question }] }, { configurable: { thread_id: threadId }, context: { orders, userId }, streamMode: "messages" });
    for await (const chunk of stream) send(chunk);
  });
}
