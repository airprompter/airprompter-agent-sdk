// test/graph.test.ts — the graph on a fake control plane, forced to the version under test.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { publicJwkOf } from "@airprompter/agent-sdk/core";
import { FakeControlPlane, testing } from "@airprompter/agent-sdk/testing";
import { MemorySaver } from "@langchain/langgraph";

import { startAirPrompter } from "../root/airprompter.js"; // in your app: "../src/airprompter.js"
import { createSupportGraph } from "./graph.js";

test("the graph's agent node runs on the approved prompt", async () => {
  const plane = new FakeControlPlane({ organizationId: "org_test", agentId: "agt_test", target: "prod" });
  plane.promote([plane.slot({ tag: "support.reply", text: "Answer as the support team.", model: "gpt-5-mini", versionId: "ver_candidate" })]);
  const ap = await startAirPrompter({ ...plane.scope, apiKey: plane.apiKey, baseUrl: "https://api.test", stateDir: mkdtempSync(join(tmpdir(), "ap-")), root: { pinned: publicJwkOf(plane.rootKey) }, sync: { rootUrl: "https://api.test/roots/prod/root.json" }, fetch: plane.fetch() });
  try {
    const graph = createSupportGraph(ap, new MemorySaver()); // in a real test, a fake chat model and stub tools
    const orders = { status: async () => "shipped" };
    const out = await testing(ap).run({ force: { "support.reply": "ver_candidate" } }, () =>
      graph.invoke({ messages: [{ role: "user", content: "Where is A-1?" }] }, { configurable: { thread_id: "t-1" }, context: { orders, userId: "u-1" } }),
    );
    assert.ok(out.messages.length > 1);
  } finally {
    await ap.stop();
  }
});
