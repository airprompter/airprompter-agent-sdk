// src/graph.ts — after: the graph is built from what it is given. AirPrompter is the chat model (a hand-built graph has
// no middleware list); per-request clients come through LangGraph's `context`, never through checkpointed state.
import type { AgentRuntime } from "@airprompter/agent-sdk";
import { airprompterChatModel } from "@airprompter/agent-sdk/frameworks/langgraph";
import { SystemMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { Annotation, END, MessagesAnnotation, START, StateGraph, type BaseCheckpointSaver } from "@langchain/langgraph";
import { ToolNode, toolsCondition } from "@langchain/langgraph/prebuilt";
import { ChatOpenAI } from "@langchain/openai";
import { z } from "zod";

export interface Orders {
  status(orderId: string): Promise<string>;
}

/** Run-time context: per request, never checkpointed. Clients and the user's id live here, not in state. */
export const SupportContext = Annotation.Root({ orders: Annotation<Orders>, userId: Annotation<string> });

const lookupOrder = tool(
  async ({ orderId }: { orderId: string }, config) => (config.context as typeof SupportContext.State).orders.status(orderId),
  { name: "lookup_order", description: "Look up an order's status by its id.", schema: z.object({ orderId: z.string() }) },
);

export function createSupportGraph(ap: AgentRuntime, checkpointer: BaseCheckpointSaver) {
  // Slots by node name: the node is the run's step. An unmapped node passes through on your own prompt.
  const model = airprompterChatModel(ap, { slots: { agent: "support.reply" } }, new ChatOpenAI({ model: "gpt-5-mini" })).bindTools([lookupOrder]);
  return new StateGraph(MessagesAnnotation, SupportContext)
    // The approved text replaces this system message on the provider request only; graph state never holds it.
    .addNode("agent", async (state) => ({ messages: [await model.invoke([new SystemMessage("You are a support agent."), ...state.messages])] }))
    .addNode("tools", new ToolNode([lookupOrder]))
    .addEdge(START, "agent")
    .addConditionalEdges("agent", toolsCondition, ["tools", END])
    .addEdge("tools", "agent")
    .compile({ checkpointer });
}

export type SupportGraph = ReturnType<typeof createSupportGraph>;
