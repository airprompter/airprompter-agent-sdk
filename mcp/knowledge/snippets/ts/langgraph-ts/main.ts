// src/main.ts — the production entry: start AirPrompter once, build the graph and the service from it.
import { createServer } from "node:http";

import { MemorySaver } from "@langchain/langgraph";

import { startAirPrompter } from "../root/airprompter.js"; // in your app: "./airprompter.js"
import { stopOnSignal } from "../root/lifecycle.js";
import { createSupportGraph, type Orders } from "./graph.js";
import { createSupportService, type RunRefStore } from "./service.js";

declare const orders: Orders; // your own clients
declare const runRefs: RunRefStore; // your own store
declare function routes(service: ReturnType<typeof createSupportService>): Parameters<typeof createServer>[1];

const ap = await startAirPrompter();
const graph = createSupportGraph(ap, new MemorySaver()); // a durable checkpointer in production
const server = createServer(routes(createSupportService(ap, graph, orders, runRefs))).listen(3000);
stopOnSignal(ap, server);
