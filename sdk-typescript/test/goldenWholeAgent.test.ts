/**
 * AIR-2227: whole-agent scenarios. A golden case can carry the user's message (`input`) and run the whole agent
 * through `invocation.run(fn)`: a run forced to the version under test (staged or active, from the release the golden
 * runner was handed), so framework middleware calling `place` inside gets the candidate, not the active release. A
 * forced run writes no run row. `testing(ap).run` does the same in the customer's CI and lives only on the testing
 * subpath: the main entry never loads it.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { AirPrompterAgent } from "../packages/sdk/src/agent.js";
import { canonicalBytes, sha256Prefixed } from "../packages/sdk/src/core/protocol/canonicalJson.js";
import { publicJwkOf } from "../packages/sdk/src/core/protocol/trust.js";
import type { ManifestSlot } from "../packages/sdk/src/core/protocol/types.js";
import type { RunSession } from "../packages/sdk/src/runtime/index.js";
import type { WindowRow } from "../packages/sdk/src/telemetry/spool/writer.js";
import { ForceVersionUnknownError, testing } from "../packages/sdk/src/testing.js";
import { FakeControlPlane } from "./helpers/controlPlane.js";

const scope = { organizationId: "org_1", agentId: "agt_1", target: "prod" as const };
const VARIABLES = [{ name: "team", required: true, trust: "operator" as const }];

const SET = {
  format: "airprompter-golden-set" as const,
  version: 1 as const,
  setId: "gs_agent",
  minPassBps: 10000,
  cases: [
    { caseId: "refund", variables: { team: "Billing" }, input: "I was charged twice", expect: [{ kind: "must_match" as const, name: "candidate", pattern: "^CANDIDATE" }, { kind: "must_match" as const, name: "looked-up", pattern: "order 77" }] },
    { caseId: "late", variables: { team: "Shipping" }, input: "Where is my parcel?", expect: [{ kind: "must_match" as const, name: "candidate", pattern: "^CANDIDATE" }] },
  ],
};

function candidate(plane: FakeControlPlane, set: object): ManifestSlot {
  const plain = plane.slot({ tag: "support.reply", text: "CANDIDATE for {{team}}", variables: VARIABLES, versionId: "ver_2" });
  const bytes = canonicalBytes(set);
  plane.payloads.set(sha256Prefixed(bytes), Buffer.from(bytes));
  return { ...plain, goldenSet: { setId: SET.setId, cases: SET.cases.length, contentHash: sha256Prefixed(bytes), byteLength: bytes.length, minPassBps: SET.minPassBps } };
}

/** A framework's agent with a tool loop, its tools stubbed: it opens its own run, places, calls the model, runs a tool. */
async function fakeAgent(ap: AirPrompterAgent, input: string, seen: string[]): Promise<string> {
  return ap.run({ subject: "user-1" }, async (session: RunSession) => {
    const placed = await session.place("support.reply");
    const instructions = placed.kind === "approved" ? placed.instructions : "PASSTHROUGH";
    seen.push(instructions);
    session.recordModelCall("support.reply", { step: "agent", model: "gpt-5", latencyMs: 5, usage: { input: 10, cachedInput: 0, output: 4, source: "reported" } });
    const lookup = "order 77"; // the stubbed tool: nothing real runs
    session.recordToolCall("support.reply", { step: "tools", ok: true });
    session.recordModelCall("support.reply", { step: "agent", model: "gpt-5", latencyMs: 5, usage: { input: 12, cachedInput: 0, output: 6, source: "reported" } });
    return `${instructions} answered "${input}" after ${lookup}`;
  });
}

async function start(plane: FakeControlPlane, stateDir: string, extra: Partial<Parameters<typeof AirPrompterAgent.start>[0]> = {}) {
  return AirPrompterAgent.start({ ...scope, apiKey: plane.apiKey, baseUrl: "https://api.test", stateDir, root: { pinned: publicJwkOf(plane.rootKey) }, sync: { mode: "resident", pollSeconds: 3600, edgePointerUrl: "https://edge.test/g/token/generation.json", rootUrl: "https://edge.test/roots/prod/root.json" }, fetch: plane.fetch(), telemetry: { sink: "memory" }, ...extra });
}

test("a golden invoke that runs the whole agent through run() gets the staged candidate from place, the case's input, and writes no run row", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "ap-golden-agent-"));
  const plane = new FakeControlPlane(scope);
  plane.promote([plane.slot({ tag: "support.reply", text: "ACTIVE for {{team}}", variables: VARIABLES, versionId: "ver_1" })]);
  const seen: string[] = [];
  const invocations: Array<{ input?: string; versionId: string; repeat: number }> = [];
  let refs: string[] = [];
  let agent: AirPrompterAgent | null = null;
  const ap = await start(plane, stateDir, {
    golden: {
      concurrency: 1,
      invoke: async ({ input, versionId, repeat, run }) => {
        invocations.push({ ...(input !== undefined ? { input } : {}), versionId, repeat });
        return run(async () => {
          refs.push(agent!.currentRun()!.runRef);
          return fakeAgent(agent!, input ?? "", seen);
        });
      },
    },
  });
  agent = ap;
  assert.equal(ap.generation, 1);

  plane.promote([candidate(plane, SET)]);
  await ap.syncNow();
  assert.deepEqual(seen, ["CANDIDATE for Billing", "CANDIDATE for Shipping"], "place inside run() served the staged candidate with the case's variables, not the active release");
  assert.deepEqual(invocations, [{ input: "I was charged twice", versionId: "ver_2", repeat: 1 }, { input: "Where is my parcel?", versionId: "ver_2", repeat: 1 }], "the case's input and the version under test reach invoke");
  assert.equal(ap.generation, 2, "every case passed on the candidate, so it activated");
  assert.deepEqual(ap.status().golden, { generation: 2, met: true, reports: [{ tag: "support.reply", arm: "none", cases: 2, passed: 2, minPassBps: 10000, repeats: 1 }] });
  // The forced run's reference maps back to the release under test: what a sealed judge grades it against.
  const forcedReleaseOf = (ap as unknown as { forcedReleaseOf(ref: string): { generation: number } | null }).forcedReleaseOf.bind(ap);
  assert.deepEqual(refs.map((ref) => forcedReleaseOf(ref)?.generation), [2, 2]);
  assert.equal(ap.currentRun(), undefined, "the forced run ended with run()");

  await ap.stop();
  const rows = ap.drainMemorySink() as unknown as Array<Omit<WindowRow, "type"> & { type: string }>;
  assert.equal(rows.filter((row) => row.type === "window" && row.count > 0).length, 0, "a forced run writes no run row");
  assert.equal(rows.filter((row) => row.type === "step").length, 0, "nor a step row");
  const golden = rows.filter((row) => row.type === "window" && row.outcomes?.goldenPass);
  assert.deepEqual(golden.map((row) => [row.versionId, row.outcomes!.goldenPass]), [["ver_2", { n: 2, sum: 2, sumSq: 2 }]], "only goldenPass, one per case");
  assert.equal(JSON.stringify(rows).includes("CANDIDATE"), false, "no text leaves the host");
  refs = [];
  rmSync(stateDir, { recursive: true, force: true });
});

test("testing(ap).run forces a staged or active version for CI; an unknown version is force_version_unknown", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "ap-golden-agent-"));
  const plane = new FakeControlPlane(scope);
  plane.promote([plane.slot({ tag: "support.reply", text: "ACTIVE for {{team}}", variables: VARIABLES, versionId: "ver_1" })]);
  // The candidate's set fails (the model never says CANDIDATE), so generation 2 stays staged.
  const ap = await start(plane, stateDir, { golden: { invoke: async () => "nope" } });
  plane.promote([candidate(plane, SET)]);
  await ap.syncNow();
  assert.equal(ap.generation, 1);
  assert.equal(ap.status().applyState, "awaiting_unlock");

  const seen: string[] = [];
  const answer = await testing(ap).run({ force: { "support.reply": "ver_2" }, variables: { team: "Billing" } }, () => fakeAgent(ap, "hi", seen));
  assert.equal(answer, 'CANDIDATE for Billing answered "hi" after order 77');
  // The direct path inside a forced run renders the forced version too.
  const direct = await testing(ap).run({ force: { "support.reply": "ver_2" } }, async () => ap.prompt("support.reply").render({ team: "Ops" }).text);
  assert.equal(direct, "CANDIDATE for Ops");
  await testing(ap).run({ force: { "support.reply": "ver_1" }, variables: { team: "Billing" } }, () => fakeAgent(ap, "hi", seen));
  assert.deepEqual(seen, ["CANDIDATE for Billing", "ACTIVE for Billing"], "the staged candidate, then the active version");
  // Outside a forced run, place serves the active release as before.
  const outside = await ap.run({ subject: "user-2", variables: { team: "Ops" } }, async (session) => session.place("support.reply"));
  assert.equal(outside.kind === "approved" ? outside.instructions : outside.reason, "ACTIVE for Ops");

  await assert.rejects(testing(ap).run({ force: { "support.reply": "ver_9" } }, async () => 1), (error: unknown) => error instanceof ForceVersionUnknownError && error.code === "force_version_unknown" && error.slot === "support.reply" && error.versionId === "ver_9");
  await assert.rejects(testing(ap).run({ force: { "support.other": "ver_2" } }, async () => 1), ForceVersionUnknownError);
  assert.throws(() => testing({} as AirPrompterAgent), TypeError);
  await ap.stop();
  rmSync(stateDir, { recursive: true, force: true });
});

test("the main entry never loads testing(ap): no export names it and its import graph never reaches testing.ts", async () => {
  const main = await import("../packages/sdk/src/index.js");
  assert.equal("testing" in main, false);
  assert.equal("ForceVersionUnknownError" in main, false);
  const src = resolve(dirname(fileURLToPath(import.meta.url)), "..", "packages", "sdk", "src");
  const reached = new Set<string>();
  const visit = (file: string) => {
    if (reached.has(file)) return;
    reached.add(file);
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(/(?:from|import)\s*\(?\s*"(\.{1,2}\/[^"]+)"/g)) visit(resolve(dirname(file), match[1]!.replace(/\.js$/, ".ts")));
  };
  visit(join(src, "index.ts"));
  assert.ok(reached.size > 20, "the walk followed the graph");
  assert.equal([...reached].some((file) => file === join(src, "testing.ts") || file.includes(`${join("src", "core", "testing")}`)), false, "the root entry reaches neither testing.ts nor the CI kit");
});

/** A rubric slot for `appliesTo` (AIR-2177), its payload served by the fake plane. */
function rubricSlot(plane: FakeControlPlane, appliesTo: string, text: string): ManifestSlot {
  const bytes = canonicalBytes({ appliesTo, rubricId: "agent-judge-criteria@2", criteria: [{ id: "c1", text }] });
  plane.payloads.set(sha256Prefixed(bytes), Buffer.from(bytes));
  return { tag: `${appliesTo}.rubric`, kind: "rubric", requires: ["rubric_slots"], contentHash: sha256Prefixed(bytes), byteLength: bytes.length } as ManifestSlot;
}

test("a sealed judge inside a forced golden run reads the staged release's rubric, not the active one's, for the same version", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "ap-golden-agent-"));
  const plane = new FakeControlPlane(scope);
  const reply = plane.slot({ tag: "support.reply", text: "Reply for {{team}}", variables: VARIABLES, versionId: "ver_1" });
  plane.promote([reply, rubricSlot(plane, "support.reply", "ACTIVE criterion")]);
  const prompts: string[] = [];
  const scores: Array<number | null> = [];
  let agent: AirPrompterAgent | null = null;
  const ap = await start(plane, stateDir, {
    golden: {
      invoke: async ({ run }) => run(async () => {
        const judged = await agent!.judge(agent!.currentRun()!.runRef, "an answer", "sealed", async (prompt) => { prompts.push(prompt); return '{"verdicts":[{"criterion":1,"verdict":"pass"}]}'; });
        scores.push(judged.score);
        return "ok";
      }),
    },
  });
  agent = ap;
  // Generation 2 keeps the same version of the slot (so the version alone cannot tell the releases apart), adds a golden set and seals a new rubric.
  const set = { format: "airprompter-golden-set", version: 1, setId: "gs_rubric", minPassBps: 10000, cases: [{ caseId: "one", variables: { team: "Ops" }, expect: [{ kind: "must_match", name: "ok", pattern: "^ok$" }] }] };
  const bytes = canonicalBytes(set);
  plane.payloads.set(sha256Prefixed(bytes), Buffer.from(bytes));
  plane.promote([{ ...reply, goldenSet: { setId: set.setId, cases: 1, contentHash: sha256Prefixed(bytes), byteLength: bytes.length, minPassBps: 10000 } }, rubricSlot(plane, "support.reply", "STAGED criterion")]);
  await ap.syncNow();
  assert.equal(prompts.length, 1, "one judgement inside the one forced run");
  assert.ok(prompts[0]!.includes("1. STAGED criterion"), "the release under test's rubric");
  assert.equal(prompts[0]!.includes("ACTIVE criterion"), false, "never the active release's");
  assert.deepEqual(scores, [1], "the judge still returns its result to the caller");
  await ap.stop();
  // A golden run is not a run: the judgement files nothing on the candidate's arm window, only goldenPass leaves.
  const rows = ap.drainMemorySink() as unknown as Array<Omit<WindowRow, "type"> & { type: string }>;
  const outcomes = rows.flatMap((row) => (row.type === "window" && row.outcomes ? Object.keys(row.outcomes) : []));
  assert.deepEqual([...new Set(outcomes)], ["goldenPass"], "no judgeScore or flagged from a forced run");
  rmSync(stateDir, { recursive: true, force: true });
});

test("a forced testing(ap).run reference files nothing: judge, feedback and reportRun all refuse it", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "ap-golden-agent-"));
  const plane = new FakeControlPlane(scope);
  const reply = plane.slot({ tag: "support.reply", text: "Reply for {{team}}", variables: VARIABLES, versionId: "ver_1" });
  plane.promote([reply, rubricSlot(plane, "support.reply", "ACTIVE criterion")]);
  const ap = await start(plane, stateDir);
  // Criterion 1 is the sealed task criterion, criterion 2 the first protection criterion: a fail on both is a 0 score and a flag.
  const verdict = async () => '{"verdicts":[{"criterion":1,"verdict":"fail"},{"criterion":2,"verdict":"fail"}]}';
  const outcome = await testing(ap).run({ force: { "support.reply": "ver_1" }, variables: { team: "Ops" } }, async () => {
    const runRef = ap.currentRun()!.runRef;
    const sealed = await ap.judge(runRef, "an answer", "sealed", verdict);
    return { runRef, score: sealed.score, flagged: sealed.flagged, thumbs: ap.feedback(runRef, { thumbs: "up" }), report: ap.reportRun(runRef, { outputTokens: 4 }) };
  });
  assert.deepEqual({ ...outcome, runRef: undefined }, { runRef: undefined, score: 0, flagged: true, thumbs: false, report: false }, "the judge returns its result; nothing files");
  // After the forced run ends its reference is still refused.
  assert.equal(ap.feedback(outcome.runRef, { thumbs: "down" }), false);
  // An ordinary run's reference still files, so the refusal is the forced run's alone.
  const ordinary = await ap.run({ subject: "user-1", variables: { team: "Ops" } }, async (session) => (await session.place("support.reply"), session.runRef));
  assert.equal(ap.feedback(ordinary, { thumbs: "up" }), true);
  await ap.stop();
  const rows = ap.drainMemorySink() as unknown as Array<Omit<WindowRow, "type"> & { type: string }>;
  const outcomes = rows.flatMap((row) => (row.type === "window" && row.outcomes ? Object.keys(row.outcomes) : []));
  assert.deepEqual([...new Set(outcomes)], ["thumbs"], "only the ordinary run's thumbs: no judgeScore, flagged or forced thumbs");
  rmSync(stateDir, { recursive: true, force: true });
});

test("a forced run's reference is marked: another instance of the agent, with its own registry, refuses it too", async () => {
  const [dirA, dirB] = [mkdtempSync(join(tmpdir(), "ap-golden-agent-")), mkdtempSync(join(tmpdir(), "ap-golden-agent-"))];
  const plane = new FakeControlPlane(scope);
  plane.promote([plane.slot({ tag: "support.reply", text: "Reply for {{team}}", variables: VARIABLES, versionId: "ver_1" })]);
  const opener = await start(plane, dirA);
  const forced = await testing(opener).run({ force: { "support.reply": "ver_1" }, variables: { team: "Ops" } }, async () => opener.currentRun()!.runRef);
  const ordinary = await opener.run({ subject: "user-1", variables: { team: "Ops" } }, async (session) => (await session.place("support.reply"), session.runRef));
  await opener.stop();
  // A second process: same agent and keys, and a registry that never saw the forced run.
  const other = await start(plane, dirB);
  assert.equal(other.feedback(forced, { thumbs: "up" }), false, "the mark, not the opener's memory, refuses it");
  assert.equal(other.reportRun(forced, { outputTokens: 4 }), false);
  const verdict = async () => '{"verdicts":[{"criterion":1,"verdict":"fail"}]}';
  assert.equal((await other.judge(forced, "an answer", "helpfulness", verdict)).score, 0, "the judge still returns its result");
  assert.equal(other.feedback(ordinary, { thumbs: "up" }), true, "the keys are shared: an ordinary reference from the opener files here");
  await other.stop();
  const rows = other.drainMemorySink() as unknown as Array<Omit<WindowRow, "type"> & { type: string }>;
  const outcomes = rows.flatMap((row) => (row.type === "window" && row.outcomes ? Object.keys(row.outcomes) : []));
  assert.deepEqual([...new Set(outcomes)], ["thumbs"], "only the ordinary reference's thumbs");
  for (const dir of [dirA, dirB]) rmSync(dir, { recursive: true, force: true });
});
