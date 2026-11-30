// The Steps core driver (TypeScript): `createAutomationClient` from `@airprompter/agent-sdk/frameworks/steps`, built
// as a platform package builds it (the Zapier app, the n8n node), over a platform storage that lasts between
// invocations (a `MemoryKvStore` here) and AirPrompter at the host's origin, running the fixture's step program
// (step-program.mjs). Every call is one invocation: a fresh agent, the release pulled into the datastore, stopped.
// A step program's storages (AIR-2406) are separate `MemoryKvStore`s, each a worker or connection of its own, and
// the client reads the harness's fake clock, so a program can let a lease run out.
//
//   const { calls, runRefs, results } = await driveRun({ fixture, clock, load, host });

import { runSteps } from "./step-program.mjs";

export async function driveRun({ fixture, clock, load, host }) {
  const steps = await load("@airprompter/agent-sdk/frameworks/steps");
  const origin = host.airprompter();
  // One storage per name, shared by every step on it, as a platform keeps a connection's.
  const datastores = new Map();
  const datastoreOf = (storage) => {
    if (!datastores.has(storage)) datastores.set(storage, steps.kvAutomationDatastore(new steps.MemoryKvStore()));
    return datastores.get(storage);
  };
  const clientFor = (connection, storage) =>
    steps.createAutomationClient({
      agentId: origin.scope.agentId,
      updateKey: origin.updateKey,
      baseUrl: origin.baseUrl,
      environment: origin.scope.target,
      datastore: datastoreOf(storage),
      ...(connection === "hosted" ? {} : { root: origin.rootPublicJwk }),
      fetch: origin.fetch,
      now: () => clock.ms,
    });
  const { runRefs, results } = await runSteps({
    fixture,
    origin,
    clock,
    hostedRoot: steps.HOSTED_ROOTS.prod,
    call: {
      storages: true,
      getPrompt: (input, connection, storage) => clientFor(connection, storage).getPrompt(input),
      reportRun: (input, connection, storage) => clientFor(connection, storage).reportRun(input),
      rateRun: (input, connection, storage) => clientFor(connection, storage).rateRun(input),
      rolloutEvents: (previous, connection, storage) => clientFor(connection, storage).rolloutEvents(previous),
    },
    errorOf: (error) => (steps.isAutomationError(error) ? error.code : `${error?.name ?? "Error"}: ${error?.message ?? String(error)}`),
  });
  return { calls: [], runRefs, results };
}
