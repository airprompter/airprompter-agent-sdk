// src/dev.ts — the local loop's entry (`npm run dev`, with `airprompter dev ./prompts` running): the same app on the
// local registry. The only file that imports airprompter.dev.ts.
import { createServer } from "node:http";

import { startDevAirPrompter } from "../root/airprompter.dev.js"; // in your app: "./airprompter.dev.js"
import { stopOnSignal } from "../root/lifecycle.js";
import { createSupportAgent } from "./agent.js";
import { createApp } from "./app.js";

const ap = await startDevAirPrompter();
const server = createServer(createApp(createSupportAgent(ap))).listen(3000);
stopOnSignal(ap, server);
