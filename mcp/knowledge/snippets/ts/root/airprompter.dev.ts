// src/airprompter.dev.ts — the local loop's composition root: the same agent on the `airprompter dev ./prompts`
// registry. Only the dev entry imports this file; production code never does.
import { readFileSync } from "node:fs";

import { AirPrompterAgent, type StartOptions } from "@airprompter/agent-sdk";

const REGISTRY = "http://127.0.0.1:4180"; // `airprompter dev ./prompts --port 4180`

export async function startDevAirPrompter(overrides: Partial<StartOptions> = {}): Promise<AirPrompterAgent> {
  // The registry's own root, found from this file (not the working directory): prompts/ sits beside src/.
  const root = JSON.parse(readFileSync(new URL("../prompts/.airprompter-dev/root.pub.json", import.meta.url), "utf8"));
  const ap = await AirPrompterAgent.start({
    organizationId: "org_dev",
    agentId: "agt_dev",
    target: "dev",
    apiKey: "apa_dev_local", // the local registry's fixed dev key, not a secret
    baseUrl: REGISTRY,
    root: { pinned: root, hostedEnvironment: "dev" },
    sync: { rootUrl: `${REGISTRY}/roots/dev/root.json`, pollSeconds: 2 },
    ...overrides,
  });
  await ap.syncNow(); // take the newest saved version before the first request
  return ap;
}
