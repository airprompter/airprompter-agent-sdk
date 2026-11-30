// The n8n driver (TypeScript): the AirPrompter node in integrations/n8n, loaded as n8n loads a community package (each
// file its `n8n` manifest lists, compiled), on the SDK version the package pins (its own node_modules), and executed
// as n8n executes a node: `execute` called on an execution context with the step's parameters, the credential, and
// workflow static data. The credential keeps the stored copy in the workflow's static data (no n8n user folder), the
// API base URL at its production default; the node's client uses the platform's global `fetch`, so the host's
// AirPrompter is installed as that `fetch` for the run. One workflow per case: its static data is the connection's
// storage between steps, as n8n keeps it.
//
//   const { calls, runRefs, results } = await driveRun({ fixture, load, host });

import { runSteps } from "./step-program.mjs";

const NODE = { id: "n1", name: "AirPrompter", type: "n8n-nodes-airprompter.airPrompter", typeVersion: 1, position: [0, 0], parameters: {} };

/** The slice of `IExecuteFunctions` the node reads, over one workflow's static data. */
function executeContext({ staticData, credentials, params }) {
  const valueOf = (name) => name.split(".").reduce((value, part) => (value && typeof value === "object" ? value[part] : undefined), params);
  return {
    getInputData: () => [{ json: {} }],
    getNodeParameter: (name, _i, fallback) => valueOf(name) ?? fallback,
    getCredentials: async () => credentials,
    getWorkflowStaticData: (type) => staticData[type === "node" ? "node" : "global"],
    getNode: () => NODE,
    continueOnFail: () => false,
    getMode: () => "trigger",
    helpers: {},
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  };
}

export async function driveRun({ fixture, load, host }) {
  const { AirPrompter } = await load("n8n-nodes-airprompter");
  const { HOSTED_ROOTS } = await load("@airprompter/agent-sdk/frameworks/steps");
  const origin = host.airprompter();
  const node = new AirPrompter();
  const staticData = { global: {}, node: {} };
  const credentials = (connection) => ({
    agentId: origin.scope.agentId,
    updateKey: origin.updateKey,
    environment: origin.scope.target,
    hostedEnvironment: "prod",
    storage: "workflowStaticData",
    // `hosted`: the Root Public Key left empty, so the node verifies against the root it pins for Production.
    ...(connection === "hosted" ? {} : { rootKey: JSON.stringify(origin.rootPublicJwk) }),
  });
  const run = async (params, connection) => {
    const [[item]] = await node.execute.call(executeContext({ staticData, credentials: credentials(connection), params }));
    return item.json;
  };
  const platformFetch = globalThis.fetch;
  globalThis.fetch = origin.fetch;
  try {
    const { runRefs, results } = await runSteps({
      fixture,
      origin,
      hostedRoot: HOSTED_ROOTS.prod,
      call: {
        async getPrompt({ slot, variables, subject }, connection) {
          return run({ operation: "getPrompt", slot, variables: { mappingMode: "defineBelow", value: variables }, subject: subject ?? "" }, connection);
        },
        async reportRun({ runRef, inputTokens, outputTokens, latencyMs, error, thumbs }, connection) {
          const additional = Object.fromEntries(Object.entries({ error, latencyMs, thumbs }).filter(([, value]) => value !== undefined));
          await run({ operation: "reportRun", runRef, usageFrom: "fields", ...(inputTokens !== undefined ? { inputTokens } : {}), ...(outputTokens !== undefined ? { outputTokens } : {}), additional }, connection);
        },
        // AIR-2318: Rate Run, from SDK 1.0.0-rc.6. A step with no thumbs leaves the field empty, as an unset expression does.
        async rateRun({ runRef, thumbs }, connection) {
          await run({ operation: "rateRun", runRef, thumbs: thumbs ?? "" }, connection);
        },
      },
      // n8n shows a node error by its message and description; the description says whether retrying may help.
      errorOf: (error) => `${error?.name ?? "Error"}${/Retrying may help/.test(error?.description ?? "") ? " (retryable)" : ""}: ${error?.message ?? String(error)}`,
    });
    return { calls: [], runRefs, results };
  } finally {
    globalThis.fetch = platformFetch;
  }
}
