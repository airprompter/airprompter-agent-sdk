/**
 * A Vercel AI SDK support agent on an approved prompt: `generateText` with one tool, `lookup_order`, on a model wrapped
 * with AirPrompter's middleware on the slot `support.reply`. The middleware puts the release's system text and
 * settings on every model call, and `ap.run` around the call counts the whole request, every step in it, as one run.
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

import { openai } from "@ai-sdk/openai";
import { AirPrompterAgent } from "@airprompter/agent-sdk";
import { airprompterMiddleware } from "@airprompter/agent-sdk/frameworks/ai-sdk";
import { generateText, stepCountIs, tool, wrapLanguageModel, type LanguageModelMiddleware } from "ai";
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

const lookupOrder = tool({
  description: "Look up an order's status and delivery date by its id.",
  inputSchema: z.object({ order_id: z.string() }),
  execute: async ({ order_id }) => ({ order_id, status: "shipped", arrives: "2026-12-02" }),
});

// The one line that adds AirPrompter. Name the model the release pins: the middleware declines a call to another.
// The middleware is typed without the `ai` package, so `ai` 7's own type names it.
const model = wrapLanguageModel({ model: openai("gpt-5-mini"), middleware: airprompterMiddleware(ap, { slot: "support.reply" }) as LanguageModelMiddleware });

const { text } = await ap.run({ subject: "customer-42" }, () => // your user's id: each user stays on one version
  generateText({
    model,
    system: "You are a helpful assistant.", // runs only while AirPrompter has nothing approved to serve
    tools: { lookup_order: lookupOrder },
    stopWhen: stepCountIs(10),
    prompt: "Where is my order A-1001?",
  }),
);
console.log(text);

await ap.stop(); // writes this run's telemetry to the spool before the process exits
