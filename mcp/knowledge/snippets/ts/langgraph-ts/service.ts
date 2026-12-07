// src/service.ts — one request is one run: `ap.run` around the invoke; a stream is read inside it; a graph that
// interrupts owns its run (openRun / withRun / end({ interrupted })) and the resume reopens it by its reference.
// Everything it needs is passed in: the runtime, the graph, the clients, the store for parked run references.
import type { AirPrompterAgent } from "@airprompter/agent-sdk";
import { Command } from "@langchain/langgraph";

import type { Orders, SupportGraph } from "./graph.js";

export interface RunRefStore {
  get(threadId: string): Promise<string | undefined>;
  set(threadId: string, runRef: string): Promise<void>;
}

export function createSupportService(ap: AirPrompterAgent, graph: SupportGraph, orders: Orders, runRefs: RunRefStore) {
  const configFor = (userId: string, threadId: string) => ({ configurable: { thread_id: threadId }, context: { orders, userId } });
  return {
    async ask(userId: string, threadId: string, question: string) {
      const run = ap.openRun({ subject: userId, conversationId: threadId }); // this graph can interrupt: it owns its run
      let interrupted = false;
      try {
        const out = await ap.withRun(run, () => graph.invoke({ messages: [{ role: "user", content: question }] }, configFor(userId, threadId)));
        if ("__interrupt__" in out) {
          interrupted = true;
          await runRefs.set(threadId, run.runRef); // park it; resume() continues the same run
          return { waitingFor: out.__interrupt__ };
        }
        await runRefs.set(threadId, run.runRef); // kept server-side, for a later thumbs up or down
        return { text: out.messages.at(-1)?.text };
      } finally {
        run.end(interrupted ? { interrupted: true } : {});
      }
    },
    async resume(userId: string, threadId: string, approval: unknown) {
      const ref = await runRefs.get(threadId);
      const run = ap.openRun({ subject: userId, conversationId: threadId, ...(ref ? { resume: ref } : {}) });
      try {
        const out = await ap.withRun(run, () => graph.invoke(new Command({ resume: approval }), configFor(userId, threadId)));
        return { text: out.messages.at(-1)?.text };
      } finally {
        run.end();
      }
    },
    /** Streaming: `graph.stream` returns before the graph runs, so the whole stream is read inside the run. */
    async askStreaming(userId: string, threadId: string, question: string, send: (chunk: unknown) => void) {
      await ap.run({ subject: userId, conversationId: threadId }, async () => {
        const stream = await graph.stream({ messages: [{ role: "user", content: question }] }, { ...configFor(userId, threadId), streamMode: "messages" });
        for await (const chunk of stream) send(chunk);
      });
    },
  };
}
