// The Steps core driver (TypeScript): `createAutomationClient` from `@airprompter/agent-sdk/frameworks/steps`, built
// as a platform package builds it (the Zapier app, the n8n node), over a platform storage that lasts between
// invocations (a `MemoryKvStore` here) and AirPrompter at the host's origin, running the fixture's step program
// (step-program.mjs). Every call is one invocation: a fresh agent, the release pulled into the datastore, stopped.
//
//   const { calls, runRefs, results } = await driveRun({ fixture, clock, load, host });

import { runSteps } from "./step-program.mjs";

export async function driveRun({ fixture, clock, load, host }) {
  const steps = await load("@airprompter/agent-sdk/frameworks/steps");
  const origin = host.airprompter();
  // One connection's storage, shared by every step on it, as a platform keeps it.
  const datastore = steps.kvAutomationDatastore(new steps.MemoryKvStore());
  const clientFor = (connection) =>
    steps.createAutomationClient({
      agentId: origin.scope.agentId,
      updateKey: origin.updateKey,
      baseUrl: origin.baseUrl,
      environment: origin.scope.target,
      datastore,
      ...(connection === "hosted" ? {} : { root: origin.rootPublicJwk }),
      fetch: origin.fetch,
      now: () => clock.ms,
    });
  const { runRefs, results } = await runSteps({
    fixture,
    origin,
    hostedRoot: steps.HOSTED_ROOTS.prod,
    call: {
      getPrompt: (input, connection) => clientFor(connection).getPrompt(input),
      reportRun: (input, connection) => clientFor(connection).reportRun(input),
    },
    errorOf: (error) => (steps.isAutomationError(error) ? error.code : `${error?.name ?? "Error"}: ${error?.message ?? String(error)}`),
  });
  return { calls: [], runRefs, results };
}
