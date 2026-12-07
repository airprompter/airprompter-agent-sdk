// src/airprompter.ts — the one module that starts AirPrompter in production (the composition root).
// The entry calls startAirPrompter() once at boot and hands `ap` to the code that needs it. Nothing else in the app
// imports AirPrompterAgent. The local `airprompter dev` loop has its own module (airprompter.dev.ts) that only the dev
// entry imports, so no setting can swap this file's trust anchor.
import { AirPrompterAgent, type StartOptions } from "@airprompter/agent-sdk";

// SDK-required: the root is pinned in source. AirPrompter's production root key; the signing keys under it are read
// from https://api.airprompter.com/roots/prod/root.json and used only if they verify against it.
const PRODUCTION_ROOT = { kty: "EC", crv: "P-256", x: "hYhEFO-xyNoWyt5x0BgshEmNXPN1_mzDLISlT4nTDzE", y: "OTbj5sdj8qKiIPzCsrdD297_vlNqahPTZWGgoa9cOtE" } as const;

function required(name: string, value: string | undefined): string {
  if (!value) throw new Error(`${name} is not set: the agent's ids and Agent key come from the AirPrompter console`);
  return value;
}

/** Starts the agent once per process. `overrides` is for tests (a fake control plane's fetch and ids, a temp stateDir). */
export async function startAirPrompter(overrides: Partial<StartOptions> = {}, env: NodeJS.ProcessEnv = process.env): Promise<AirPrompterAgent> {
  return AirPrompterAgent.start({
    organizationId: overrides.organizationId ?? required("AIRPROMPTER_ORG_ID", env.AIRPROMPTER_ORG_ID),
    agentId: overrides.agentId ?? required("AIRPROMPTER_AGENT_ID", env.AIRPROMPTER_AGENT_ID),
    target: overrides.target ?? required("AIRPROMPTER_TARGET", env.AIRPROMPTER_TARGET),
    apiKey: overrides.apiKey ?? required("AIRPROMPTER_AGENT_KEY", env.AIRPROMPTER_AGENT_KEY), // from your secret store; never log it
    root: { pinned: PRODUCTION_ROOT },
    sync: { mode: "resident", pollSeconds: 30 },
    ...overrides,
  });
}
