// test/agent.test.ts — the agent on a fake control plane: no AirPrompter account, no network, no provider key.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { publicJwkOf } from "@airprompter/agent-sdk/core";
import { FakeControlPlane, testing } from "@airprompter/agent-sdk/testing";

import { startAirPrompter } from "../root/airprompter.js"; // in your app: "../src/airprompter.js"
import { answer, createSupportAgent } from "./agent.js";

test("the support agent runs on the approved prompt", async () => {
  const plane = new FakeControlPlane({ organizationId: "org_test", agentId: "agt_test", target: "prod" });
  plane.promote([plane.slot({ tag: "support.reply", text: "Answer as the support team.", model: "gpt-5-mini", versionId: "ver_candidate" })]);
  const ap = await startAirPrompter({
    ...plane.scope,
    apiKey: plane.apiKey,
    baseUrl: "https://api.test",
    stateDir: mkdtempSync(join(tmpdir(), "ap-")),
    root: { pinned: publicJwkOf(plane.rootKey) },
    sync: { rootUrl: "https://api.test/roots/prod/root.json" },
    fetch: plane.fetch(),
  });
  try {
    const agent = createSupportAgent(ap); // in a real test, give createAgent a fake chat model and stub tools
    // A run forced to the version under test: what CI runs before that version serves anyone. It files nothing.
    const out = await testing(ap).run({ force: { "support.reply": "ver_candidate" } }, () => answer(agent, "user-1", "Where is my order?"));
    assert.ok(out.text);
  } finally {
    await ap.stop();
  }
});
