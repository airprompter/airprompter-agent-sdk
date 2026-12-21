// The Zapier driver (TypeScript): the Zapier app in integrations/zapier, loaded as `zapier-platform build` loads it
// (its `index.js` over the compiled `dist/`), on the SDK version the app pins (its own node_modules), and run through
// `zapier-platform-core`'s app tester, the way the app's own tests and Zapier's CLI invoke a step. The connection is
// the app's custom auth (agent id, Update key, environment; the API base URL left at its production default); the
// app's client uses the platform's global `fetch`, so the host's AirPrompter is installed as that `fetch` for the run.
// One app tester per case: its `z.cache` is the connection's storage between steps, as Zapier keeps it.
//
//   const { calls, runRefs, results } = await driveRun({ fixture, load, host });

import { runSteps } from "./step-program.mjs";

/** The Get prompt step's variable fields: `var__<name>`, so a variable named like a step field cannot shadow it. */
const VARIABLE_PREFIX = "var__";

/** A Zapier error in Zapier's own terms: its kind, and the code an app error carries (`z.errors.Error(message, code)`). */
function zapierErrorOf(error) {
  let code = null;
  try {
    code = JSON.parse(error?.message ?? "")?.code ?? null;
  } catch {
    code = null;
  }
  return code ? `${error.name} ${code}` : String(error?.name ?? "Error");
}

export async function driveRun({ fixture, load, host }) {
  const { default: App } = await load("@airprompter/zapier");
  const zapier = await load("zapier-platform-core");
  const { HOSTED_ROOTS } = await load("@airprompter/agent-sdk/frameworks/steps");
  const createAppTester = zapier.createAppTester ?? zapier.default?.createAppTester;
  const origin = host.airprompter();
  const appTester = createAppTester(App);
  const authData = (connection) => ({
    agentId: origin.scope.agentId,
    updateKey: origin.updateKey,
    environment: origin.scope.target,
    // `hosted`: the advanced root field left empty, so the app verifies against the root it pins for the production API.
    ...(connection === "hosted" ? {} : { rootKey: JSON.stringify(origin.rootPublicJwk) }),
  });
  const platformFetch = globalThis.fetch;
  const { log, error } = console;
  globalThis.fetch = origin.fetch;
  // The app refuses a Root key on AirPrompter's hosted APIs unless its own process opts in (as a developer's shell
  // does); the harness sends its own root against the production URL, so it opts in for the run.
  const optIn = process.env.AIRPROMPTER_ZAPIER_LOCAL_REGISTRY;
  process.env.AIRPROMPTER_ZAPIER_LOCAL_REGISTRY = "1";
  // The app tester writes every `z.console` line and a memory line per invocation to the process's console; the
  // harness's report is the case's verdict, so the platform's own chatter is kept out of it.
  console.log = () => {};
  console.error = () => {};
  try {
    const { runRefs, results } = await runSteps({
      fixture,
      origin,
      hostedRoot: HOSTED_ROOTS.prod,
      call: {
        async getPrompt({ slot, variables, subject }, connection) {
          const inputData = { slot, ...Object.fromEntries(Object.entries(variables).map(([name, value]) => [`${VARIABLE_PREFIX}${name}`, value])), ...(subject !== undefined ? { subject } : {}) };
          const out = await appTester(App.creates.get_prompt.operation.perform, { authData: authData(connection), inputData });
          return { prompt: out.prompt, model: out.model, versionId: out.version_id, arm: out.arm, servedFrom: out.served_from, inference: inferenceOf(out), runRef: out.run_ref };
        },
        async reportRun({ runRef, inputTokens, outputTokens, latencyMs, error, thumbs }, connection) {
          // Zapier hands every field over as entered: numbers and choices as text.
          const text = (value) => (value === undefined ? undefined : String(value));
          const inputData = Object.fromEntries(Object.entries({ run_ref: runRef, input_tokens: text(inputTokens), output_tokens: text(outputTokens), latency_ms: text(latencyMs), error, thumbs }).filter(([, value]) => value !== undefined));
          await appTester(App.creates.report_run.operation.perform, { authData: authData(connection), inputData });
        },
        // AIR-2318: Rate Run, from SDK 1.0.0-rc.6. A step with no thumbs leaves the choice empty, as an unmapped field is.
        async rateRun({ runRef, thumbs }, connection) {
          await appTester(App.creates.rate_run.operation.perform, { authData: authData(connection), inputData: { run_ref: runRef, ...(thumbs !== undefined ? { thumbs } : {}) } });
        },
      },
      errorOf: zapierErrorOf,
    });
    return { calls: [], runRefs, results };
  } finally {
    globalThis.fetch = platformFetch;
    if (optIn === undefined) delete process.env.AIRPROMPTER_ZAPIER_LOCAL_REGISTRY;
    else process.env.AIRPROMPTER_ZAPIER_LOCAL_REGISTRY = optIn;
    Object.assign(console, { log, error });
  }
}

/** The Get prompt step's flat settings fields, back in the core's names (a field Zapier shows empty is left out). */
function inferenceOf(out) {
  return Object.fromEntries(Object.entries({ temperature: out.temperature, topP: out.top_p, maxOutputTokens: out.max_output_tokens, stopSequences: out.stop_sequences?.length ? out.stop_sequences : null, reasoningEffort: out.reasoning_effort }).filter(([, value]) => value !== null && value !== undefined));
}
