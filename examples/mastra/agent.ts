/**
 * A Mastra support agent on an approved prompt: an `Agent` with one tool, `lookup_order`, and AirPrompter's processor
 * on the slot `support.reply`. The processor puts the release's system text and settings on every step, and counts
 * the whole request, every step and tool call in it, as one run.
 *
 * As written it runs against the local registry `airprompter dev ../prompts` serves, with no AirPrompter account
 * (`AIRPROMPTER_BASE_URL` names it when it is not on port 4180). README.md › "Make it your agent" says which lines
 * change for a real one.
 *
 * @example
 * ```sh
 * airprompter dev ../prompts      # in another terminal
 * npm install
 * OPENAI_API_KEY=sk-… AIRPROMPTER_AGENT_KEY=apa_dev_local npm start
 * ```
 */

import { readFileSync } from "node:fs";

import { AirPrompterAgent } from "@airprompter/agent-sdk";
import { airprompterProcessor } from "@airprompter/agent-sdk/frameworks/mastra";
import { Agent } from "@mastra/core/agent";
import { RequestContext } from "@mastra/core/request-context";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";

const registry = process.env.AIRPROMPTER_BASE_URL ?? "http://127.0.0.1:4180";
const ap = await AirPrompterAgent.start({
  organizationId: "org_dev",
  agentId: "agt_dev",
  target: "dev",
  apiKey: process.env.AIRPROMPTER_AGENT_KEY,
  baseUrl: registry,
  // The local registry's own root, scoped to the environment `airprompter dev` serves (`dev`), and the document
  // where that root lists the keys that sign each release.
  root: { pinned: JSON.parse(readFileSync(new URL("../prompts/.airprompter-dev/root.pub.json", import.meta.url), "utf8")), hostedEnvironment: "dev" },
  sync: { rootUrl: `${registry}/roots/dev/root.json` },
});
// A script that serves one request takes the newest approved version first. A long-running server polls on its own.
await ap.syncNow();

const lookupOrder = createTool({
  id: "lookup_order",
  description: "Look up an order's status and delivery date by its id.",
  inputSchema: z.object({ order_id: z.string() }),
  execute: async ({ order_id }) => ({ order_id, status: "shipped", arrives: "2026-12-02" }),
});

// The one line that adds AirPrompter: the same processor goes in both lists, first in `inputProcessors`.
const airprompter = airprompterProcessor(ap, { slots: "support.reply" });
const agent = new Agent({
  id: "support",
  name: "support",
  instructions: "You are a helpful assistant.", // runs only while AirPrompter has nothing approved to serve
  model: "openai/gpt-5-mini", // the release's model: the processor declines a step on another
  tools: { lookup_order: lookupOrder },
  inputProcessors: [airprompter],
  outputProcessors: [airprompter],
});

const requestContext = new RequestContext([["airprompter.subject", "customer-42"]]); // your user's id: each user stays on one version
const result = await agent.generate("Where is my order A-1001?", { requestContext, maxSteps: 10 });
console.log(result.text);

await ap.stop(); // writes this run's telemetry to the spool before the process exits
