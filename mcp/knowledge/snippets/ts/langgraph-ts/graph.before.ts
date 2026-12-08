// src/graph.ts — before: a hand-built LangGraph graph with its model and system prompt in code.
import { SystemMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { END, MessagesAnnotation, START, StateGraph } from "@langchain/langgraph";
import { ToolNode, toolsCondition } from "@langchain/langgraph/prebuilt";
import { ChatOpenAI } from "@langchain/openai";
import { z } from "zod";

const lookupOrder = tool(async ({ orderId }: { orderId: string }) => JSON.stringify({ orderId, status: "shipped" }), {
  name: "lookup_order",
  description: "Look up an order's status by its id.",
  schema: z.object({ orderId: z.string() }),
});

const model = new ChatOpenAI({ model: "gpt-5-mini" }).bindTools([lookupOrder]);

export const graph = new StateGraph(MessagesAnnotation)
  .addNode("agent", async (state) => ({ messages: [await model.invoke([new SystemMessage("You are a support agent."), ...state.messages])] }))
  .addNode("tools", new ToolNode([lookupOrder]))
  .addEdge(START, "agent")
  .addConditionalEdges("agent", toolsCondition, ["tools", END])
  .addEdge("tools", "agent")
  .compile();
