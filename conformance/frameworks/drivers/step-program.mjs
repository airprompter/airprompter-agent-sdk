// The program a no-code step fixture describes (AIR-2559), run the same way for the Steps core, the Zapier app and
// the n8n node: a sequence of step invocations, each its own Get prompt or Report run, as a Zap or a workflow runs
// them. The platform driver supplies the two calls in its own terms; nothing here knows a platform.
//
//   const { runRefs, results } = await runSteps({ fixture, origin, call: { getPrompt, reportRun }, errorOf });
//
// fixture.agent: { steps: [
//   { op: "getPrompt", as: "a", slot, variables?, subject?, connection?: "pinned" | "hosted" },
//   { op: "reportRun", run: "a" | forged: "a", inputTokens?, outputTokens?, latencyMs?, error?, thumbs?, rating? },
// ] }
// A connection is `pinned` (the default: the harness's root passed in, as a registry this build does not pin) or
// `hosted` (no root passed: the root this build pins for AirPrompter Production, read from the client's root URL).
//
// results: { steps: [one answer per step], rootReads: [each root document URL read, in order], pinnedRoot }. A served
// Get prompt answers { prompt, model, versionId, arm, servedFrom, inference }, a delivered report { reported: true },
// and a refused step { error } in the platform's own error terms (`errorOf`). `pinnedRoot` is the key id of
// the Production root the step's SDK pins (044af6e8…: the root minted 2026-11-27).

import { createHash } from "node:crypto";

/** The run reference with its MAC altered, as the run-session vectors forge one. */
export const forge = (ref) => `${ref.slice(0, -3)}${ref.endsWith("AAA") ? "BBB" : "AAA"}`;

/** The protocol's key id: RFC 7638's SHA-256 of the key's required members in lexical order, as hex. */
export const thumbprintOf = (jwk) => createHash("sha256").update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).digest("hex");

/** The answer every platform's Get prompt maps to: what the step serves, never the run reference itself. */
export const served = ({ prompt, model, versionId, arm, servedFrom, inference }) => ({ prompt, model, versionId, arm, servedFrom, inference });

export async function runSteps({ fixture, origin, call, errorOf, hostedRoot }) {
  const refs = {};
  const runRefs = [];
  const answers = [];
  for (const step of fixture.agent.steps) {
    const connection = step.connection ?? "pinned";
    try {
      if (step.op === "getPrompt") {
        const result = await call.getPrompt({ slot: step.slot, variables: step.variables ?? {}, ...(step.subject !== undefined ? { subject: step.subject } : {}) }, connection);
        if (step.as) refs[step.as] = result.runRef;
        runRefs.push(result.runRef);
        answers.push(served(result));
      } else if (step.op === "reportRun") {
        const runRef = step.forged ? forge(refs[step.forged]) : refs[step.run];
        if (typeof runRef !== "string") throw new Error(`reportRun names run ${step.run ?? step.forged}, which no getPrompt served`);
        const { op: _op, run: _run, forged: _forged, connection: _connection, ...usage } = step;
        await call.reportRun({ runRef, ...usage }, connection);
        answers.push({ reported: true });
      } else throw new Error(`a step program has no ${step.op} step`);
    } catch (error) {
      answers.push({ error: errorOf(error) });
    }
  }
  const rootReads = origin.requests.filter((line) => /\/roots\/[^/]+\/root\.json$/.test(line)).map((line) => line.split(" ")[1]);
  return { runRefs, results: { steps: answers, rootReads: [...new Set(rootReads)], pinnedRoot: hostedRoot ? thumbprintOf(hostedRoot) : null } };
}
