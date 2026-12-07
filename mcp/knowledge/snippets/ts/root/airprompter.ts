// src/airprompter.ts — the one module that starts AirPrompter (the composition root).
// Your server's entry calls startAirPrompter() once at boot and hands `ap` to the code that needs it;
// tests call it with a fake control plane. Nothing else in the app imports AirPrompterAgent.
import { readFileSync } from "node:fs";

import { AirPrompterAgent, type StartOptions } from "@airprompter/agent-sdk";

// SDK-required: the root is pinned in source. This is AirPrompter's production root key; the signing keys under it
// are read from https://api.airprompter.com/roots/prod/root.json and used only if they verify against it.
const PRODUCTION_ROOT = { kty: "EC", crv: "P-256", x: "hYhEFO-xyNoWyt5x0BgshEmNXPN1_mzDLISlT4nTDzE", y: "OTbj5sdj8qKiIPzCsrdD297_vlNqahPTZWGgoa9cOtE" } as const;

/** Start options from the environment: the local `airprompter dev` registry when AIRPROMPTER_BASE_URL is set, else production. */
export function airprompterOptions(env: NodeJS.ProcessEnv = process.env): StartOptions {
  const local = env.AIRPROMPTER_BASE_URL; // e.g. http://127.0.0.1:4180 while `airprompter dev ./prompts` runs
  const common = {
    organizationId: env.AIRPROMPTER_ORG_ID ?? "org_dev",
    agentId: env.AIRPROMPTER_AGENT_ID ?? "agt_dev",
    target: env.AIRPROMPTER_TARGET ?? "dev",
    apiKey: env.AIRPROMPTER_AGENT_KEY, // the SDK reads no environment variable itself; never log it, never put it on argv
  };
  if (local) {
    return {
      ...common,
      baseUrl: local,
      // The local registry's own root, and where it lists the keys that sign each release.
      root: { pinned: JSON.parse(readFileSync("prompts/.airprompter-dev/root.pub.json", "utf8")), hostedEnvironment: "dev" },
      sync: { rootUrl: `${local}/roots/dev/root.json`, pollSeconds: 2 },
    };
  }
  return { ...common, root: { pinned: PRODUCTION_ROOT }, sync: { mode: "resident", pollSeconds: 30 } };
}

/** Starts the agent once per process. `overrides` is for tests (a fake control plane's fetch, a temp stateDir). */
export async function startAirPrompter(overrides: Partial<StartOptions> = {}): Promise<AirPrompterAgent> {
  return AirPrompterAgent.start({ ...airprompterOptions(), ...overrides });
}
