// src/main.ts — the production entry: start AirPrompter once, build the agent with it, stop it on shutdown.
import { createServer } from "node:http";

import { startAirPrompter } from "../root/airprompter.js"; // in your app: "./airprompter.js"
import { stopOnSignal } from "../root/lifecycle.js"; // in your app: "./lifecycle.js"
import { createSupportAgent } from "./agent.js";
import { createApp } from "./app.js";

const ap = await startAirPrompter();
const server = createServer(createApp(createSupportAgent(ap))).listen(3000);
stopOnSignal(ap, server);
