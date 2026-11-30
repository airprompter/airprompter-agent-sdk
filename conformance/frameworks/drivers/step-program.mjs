// The program a no-code step fixture describes (AIR-2559, AIR-2406), run the same way for the Steps core, the Zapier
// app and the n8n node: a sequence of step invocations, each its own Get prompt, Report run or rollout poll, as a Zap or
// an n8n workflow runs them, and the host events between them. The platform driver supplies the calls in its own terms;
// nothing here knows a platform or a language, so a Python Steps core is held to the same programs.
//
//   const { runRefs, results } = await runSteps({ fixture, origin, call: { getPrompt, reportRun, rateRun?, rolloutEvents? }, errorOf, clock? });
//
// fixture.agent: { steps: [
//   { op: "getPrompt", as: "a", slot, variables?, subject?, connection?: "pinned" | "hosted", storage? },
//   { op: "reportRun", run: "a" | forged: "a", inputTokens?, outputTokens?, latencyMs?, error?, thumbs?, rating?, storage? },
//   { op: "rateRun", run: "a" | forged: "a", thumbs?, rating?, storage? },  // AIR-2318: a rating later, never a count
//   { op: "rolloutEvents", as: "c1", since?: "c0", storage? },  // the rollout poll; `since` names an earlier poll's cursor
//   { op: "offline" } | { op: "online" },                      // AirPrompter stops / starts answering every request
//   { op: "advance", ms },                                     // the fake clock moves
//   { op: "publish", release: "<name>" },                      // AirPrompter now serves fixture.releases[name]
//   { op: "rootDocument", serve: "foreign" | "release" },      // the root URL serves a stranger's root document, or the release's
// ] }
// A connection is `pinned` (the default: the harness's root passed in, as a registry this build does not pin) or
// `hosted` (no root passed: the root this build pins for AirPrompter Production, read from the client's root URL).
// A storage is the platform storage a step's invocation reads and writes (`a` by default): another name is another
// worker or connection that has stored nothing yet (a split invocation). Named releases are sealed by the harness as
// the generations after `release`, in the order `releases` lists them, so every language opens the same bytes.
//
// results: { steps: [one answer per step], rootReads: [each root document URL read, in order], pinnedRoot }. A served
// Get prompt answers { prompt, model, versionId, arm, servedFrom, inference, leaseExpiresAt? }, a delivered report
// { reported: true }, a delivered rating { rated: true }, a rollout poll { events: [{ slot, state, summary, generation, versionId, previousVersionId,
// experiment }] }, a host event {}, and a refused step { error } in the platform's own error terms (`errorOf`).
// A rollout event's id and a cursor's digests are each SDK's own (opaque dedupe keys a platform keeps), so neither is
// an answer. `pinnedRoot` is the key id of the Production root the step's SDK pins (044af6e8…: the root minted
// 2026-11-27).

import { createHash } from "node:crypto";

/** The run reference with its MAC altered, as the run-session vectors forge one. */
export const forge = (ref) => `${ref.slice(0, -3)}${ref.endsWith("AAA") ? "BBB" : "AAA"}`;

/** The protocol's key id: RFC 7638's SHA-256 of the key's required members in lexical order, as hex. */
export const thumbprintOf = (jwk) => createHash("sha256").update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).digest("hex");

/** The answer every platform's Get prompt maps to: what the step serves, never the run reference itself. */
export const served = ({ prompt, model, versionId, arm, servedFrom, inference, leaseExpiresAt }) => ({ prompt, model, versionId, arm, servedFrom, inference, ...(leaseExpiresAt != null ? { leaseExpiresAt } : {}) });

/** A rollout event as a platform shows it: everything but the SDK's own dedupe id and the poll's instant. */
export const rolloutEvent = ({ slot, state, summary, generation, versionId, previousVersionId, experiment }) => ({ slot, state, summary, generation, versionId, previousVersionId, experiment });

const DEFAULT_STORAGE = "a";

export async function runSteps({ fixture, origin, call, errorOf, hostedRoot, clock = null }) {
  const refs = {};
  const cursors = {};
  const runRefs = [];
  const answers = [];
  // A driver that cannot give a step what it names fails the case by name, never runs it on something else.
  const storageOf = (step) => {
    const storage = step.storage ?? DEFAULT_STORAGE;
    if (storage !== DEFAULT_STORAGE && !call.storages) throw new Error(`this driver keeps one platform storage; step names storage ${storage}`);
    return storage;
  };
  for (const step of fixture.agent.steps) {
    const connection = step.connection ?? "pinned";
    try {
      if (step.op === "getPrompt") {
        const result = await call.getPrompt({ slot: step.slot, variables: step.variables ?? {}, ...(step.subject !== undefined ? { subject: step.subject } : {}) }, connection, storageOf(step));
        if (step.as) refs[step.as] = result.runRef;
        runRefs.push(result.runRef);
        answers.push(served(result));
      } else if (step.op === "reportRun") {
        const runRef = step.forged ? forge(refs[step.forged]) : refs[step.run];
        if (typeof runRef !== "string") throw new Error(`reportRun names run ${step.run ?? step.forged}, which no getPrompt served`);
        const { op: _op, run: _run, forged: _forged, connection: _connection, storage: _storage, ...usage } = step;
        await call.reportRun({ runRef, ...usage }, connection, storageOf(step));
        answers.push({ reported: true });
      } else if (step.op === "rateRun") {
        if (!call.rateRun) throw new Error("this driver has no Rate run step");
        const runRef = step.forged ? forge(refs[step.forged]) : refs[step.run];
        if (typeof runRef !== "string") throw new Error(`rateRun names run ${step.run ?? step.forged}, which no getPrompt served`);
        const { op: _op, run: _run, forged: _forged, connection: _connection, storage: _storage, ...rating } = step;
        await call.rateRun({ runRef, ...rating }, connection, storageOf(step));
        answers.push({ rated: true });
      } else if (step.op === "rolloutEvents") {
        if (!call.rolloutEvents) throw new Error("this driver has no rollout poll");
        if (step.since !== undefined && !(step.since in cursors)) throw new Error(`rolloutEvents since ${step.since}, which no earlier poll answered`);
        const { events, cursor } = await call.rolloutEvents(step.since === undefined ? null : cursors[step.since], connection, storageOf(step));
        if (step.as) cursors[step.as] = cursor;
        answers.push({ events: events.map(rolloutEvent) });
      } else if (step.op === "offline" || step.op === "online") {
        origin.setReachable(step.op === "online");
        answers.push({});
      } else if (step.op === "advance") {
        if (!clock) throw new Error("this driver's platform reads the wall clock; a step program that advances the clock cannot run on it");
        clock.ms += step.ms;
        answers.push({});
      } else if (step.op === "publish") {
        origin.publish(step.release);
        answers.push({});
      } else if (step.op === "rootDocument") {
        if (!origin.serveRoot) throw new Error("this driver's AirPrompter cannot serve another root document");
        origin.serveRoot(step.serve);
        answers.push({});
      } else throw new Error(`a step program has no ${step.op} step`);
    } catch (error) {
      answers.push({ error: errorOf(error) });
    }
  }
  const rootReads = origin.requests.filter((line) => /\/roots\/[^/]+\/root\.json$/.test(line)).map((line) => line.split(" ")[1]);
  return { runRefs, results: { steps: answers, rootReads: [...new Set(rootReads)], pinnedRoot: hostedRoot ? thumbprintOf(hostedRoot) : null } };
}
