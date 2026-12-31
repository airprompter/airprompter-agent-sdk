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
import { isForcedRunRef, parseRunRef } from "../packages/sdk/src/core/index.js";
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
  // The forced run's reference maps back to the release under test: where the "prompt" judge reads its criteria.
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

test("a \"prompt\" judge inside a forced golden run reads the success criteria of the version under test, not the active one's", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "ap-golden-agent-"));
  const plane = new FakeControlPlane(scope);
  const reply = plane.slot({ tag: "support.reply", text: "Reply for {{team}}\n\n## Success criteria\n- ACTIVE criterion", variables: VARIABLES, versionId: "ver_1" });
  plane.promote([reply]);
  const prompts: string[] = [];
  const scores: Array<number | null> = [];
  let agent: AirPrompterAgent | null = null;
  const ap = await start(plane, stateDir, {
    golden: {
      invoke: async ({ run }) => run(async () => {
        const judged = await agent!.judge(agent!.currentRun()!.runRef, "an answer", "prompt", async (prompt) => { prompts.push(prompt); return '{"verdicts":[{"criterion":1,"verdict":"pass"}]}'; });
        scores.push(judged.score);
        return "ok";
      }),
    },
  });
  agent = ap;
  // Generation 2 stages a candidate version whose prompt rewrites its own success criteria, with a golden set.
  const set = { format: "airprompter-golden-set", version: 1, setId: "gs_criteria", minPassBps: 10000, cases: [{ caseId: "one", variables: { team: "Ops" }, expect: [{ kind: "must_match", name: "ok", pattern: "^ok$" }] }] };
  const bytes = canonicalBytes(set);
  plane.payloads.set(sha256Prefixed(bytes), Buffer.from(bytes));
  const staged = plane.slot({ tag: "support.reply", text: "Reply for {{team}}\n\n## Success criteria\n- STAGED criterion", variables: VARIABLES, versionId: "ver_2" });
  plane.promote([{ ...staged, goldenSet: { setId: set.setId, cases: 1, contentHash: sha256Prefixed(bytes), byteLength: bytes.length, minPassBps: 10000 } }]);
  await ap.syncNow();
  assert.equal(prompts.length, 1, "one judgement inside the one forced run");
  assert.ok(prompts[0]!.includes("1. STAGED criterion"), "the version under test's criteria");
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
  plane.promote([plane.slot({ tag: "support.reply", text: "Reply for {{team}}\n\n## Success criteria\n- Answers the question.", variables: VARIABLES, versionId: "ver_1" })]);
  const ap = await start(plane, stateDir);
  // Criterion 1 is the prompt's own task criterion, criterion 2 the first protection criterion: a fail on both is a 0 score and a flag.
  const verdict = async () => '{"verdicts":[{"criterion":1,"verdict":"fail"},{"criterion":2,"verdict":"fail"}]}';
  const outcome = await testing(ap).run({ force: { "support.reply": "ver_1" }, variables: { team: "Ops" } }, async () => {
    const runRef = ap.currentRun()!.runRef;
    const judged = await ap.judge(runRef, "an answer", "prompt", verdict);
    return { runRef, score: judged.score, flagged: judged.flagged, thumbs: ap.feedback(runRef, { thumbs: "up" }), report: ap.reportRun(runRef, { outputTokens: 4 }) };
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

test("AIR-2687: a \"prompt\" judge on a forced run whose release is not held has no criteria, never the active release's", async () => {
  // Another process, or a release evicted from the bounded registry: the instance cannot find the release under test.
  const [dirA, dirB] = [mkdtempSync(join(tmpdir(), "ap-golden-agent-")), mkdtempSync(join(tmpdir(), "ap-golden-agent-"))];
  const plane = new FakeControlPlane(scope);
  plane.promote([plane.slot({ tag: "support.reply", text: "Reply for {{team}}\n\n## Success criteria\n- ACTIVE criterion", variables: VARIABLES, versionId: "ver_1" })]);
  const opener = await start(plane, dirA);
  const forced = await testing(opener).run({ force: { "support.reply": "ver_1" }, variables: { team: "Ops" } }, async () => opener.currentRun()!.runRef);
  await opener.stop();
  const events: Array<Record<string, unknown>> = [];
  const other = await start(plane, dirB, { logger: (e) => events.push(e as Record<string, unknown>) });
  const prompts: string[] = [];
  const result = await other.judge(forced, "an answer", "prompt", async (prompt) => (prompts.push(prompt), '{"verdicts":[]}'));
  assert.equal(prompts[0]!.includes("ACTIVE criterion"), false, "never the active release's criteria");
  assert.deepEqual([result.score, result.taskPass + result.taskFail + result.taskUnclear], [null, 0], "no task criteria");
  assert.deepEqual(events.filter((e) => e.event === "judge_prompt_unavailable").map((e) => e.reason), ["forced_release_gone"], "logged once");
  await other.stop();
  for (const dir of [dirA, dirB]) rmSync(dir, { recursive: true, force: true });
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

const outcomesOf = (rows: unknown): string[] => [...new Set((rows as Array<{ type: string; outcomes?: Record<string, unknown> }>).flatMap((row) => (row.type === "window" && row.outcomes ? Object.keys(row.outcomes) : [])))];

test("a forced workflow serves the staged steps, and every step reference files nothing on any instance", async () => {
  const [dirA, dirB] = [mkdtempSync(join(tmpdir(), "ap-golden-agent-")), mkdtempSync(join(tmpdir(), "ap-golden-agent-"))];
  const plane = new FakeControlPlane(scope);
  const reply = plane.slot({ tag: "support.reply", text: "Reply for {{team}}", variables: VARIABLES, versionId: "ver_1" });
  plane.promote([reply, plane.slot({ tag: "docs.flow", text: "flow", versionId: "wf_1", steps: [{ text: "ACTIVE step", versionId: "step_v1" }] })]);
  const ap = await start(plane, dirA);
  plane.promote([reply, plane.slot({ tag: "docs.flow", text: "flow", versionId: "wf_2", steps: [{ text: "STAGED step", versionId: "step_v2" }] })], { applyPolicy: "unlock_required" });
  await ap.syncNow();
  assert.equal(ap.status().applyState, "awaiting_unlock");
  const keys = (ap as unknown as { runRefKeys: Uint8Array[] }).runRefKeys;
  const verdict = async () => '{"verdicts":[{"criterion":1,"verdict":"fail"}]}';
  const inside = async () => {
    const flow = ap.workflow("docs.flow");
    const step = flow.steps[0]!;
    const rendered = ap.prompt("support.reply").render({ team: "Ops" });
    return { text: step.text, version: step.versionId, refs: flow.steps.map((s) => s.runRef), renderRef: rendered.runRef, runRef: ap.currentRun()!.runRef, thumbs: ap.feedback(step.runRef, { thumbs: "up" }), report: ap.reportRun(step.runRef, { outputTokens: 4 }), score: (await ap.judge(step.runRef, "an answer", "helpfulness", verdict)).score };
  };
  // A workflow forced to its staged version, and one served on the active release inside a run forcing another slot.
  const staged = await testing(ap).run({ force: { "docs.flow": "wf_2" }, variables: { team: "Ops" } }, inside);
  const active = await testing(ap).run({ force: { "support.reply": "ver_1" }, variables: { team: "Ops" } }, inside);
  assert.deepEqual([staged.text, staged.version], ["STAGED step", "step_v2"], "the release under test serves the steps, not the active one's or an empty text");
  assert.deepEqual([active.text, active.version], ["ACTIVE step", "step_v1"]);
  for (const outcome of [staged, active]) {
    assert.deepEqual({ thumbs: outcome.thumbs, report: outcome.report, score: outcome.score }, { thumbs: false, report: false, score: 0 }, "the opener refuses a step reference; the judge still returns its result");
    assert.ok([...outcome.refs, outcome.renderRef].every((ref) => isForcedRunRef(parseRunRef(ref, keys))), "every reference a forced run hands out is marked");
    assert.deepEqual([...new Set(outcome.refs.map((ref) => parseRunRef(ref, keys)!.runId))], [parseRunRef(outcome.runRef, keys)!.runId], "a step reference names the forced run");
  }
  await ap.stop();
  assert.deepEqual(outcomesOf(ap.drainMemorySink()), []);
  const other = await start(plane, dirB);
  for (const ref of [...staged.refs, ...active.refs]) {
    assert.equal(other.feedback(ref, { thumbs: "up" }), false, "a second instance refuses it too");
    assert.equal(other.reportRun(ref, { outputTokens: 4 }), false);
  }
  await other.stop();
  assert.deepEqual(outcomesOf(other.drainMemorySink()), []);
  for (const dir of [dirA, dirB]) rmSync(dir, { recursive: true, force: true });
});

test("resume never crosses the forced boundary: inside it gets the forced run, outside a forced reference opens a fresh run", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "ap-golden-agent-"));
  const plane = new FakeControlPlane(scope);
  plane.promote([plane.slot({ tag: "support.reply", text: "ACTIVE for {{team}}", variables: VARIABLES, versionId: "ver_1" })]);
  const ap = await start(plane, stateDir, { golden: { invoke: async () => "nope" } });
  plane.promote([candidate(plane, SET)]);
  await ap.syncNow();
  const keys = (ap as unknown as { runRefKeys: Uint8Array[] }).runRefKeys;
  const runs = (ap as unknown as { runs: { findLive(ref: string): RunSession | undefined } }).runs;
  const production = ap.openRun({ subject: "user-1", variables: { team: "Ops" } });
  await production.place("support.reply");
  const liveRef = production.runRef;
  // Inside: resuming a live production run (a framework's checkpoint) gets the forced run, which places the candidate.
  const inside = await testing(ap).run({ force: { "support.reply": "ver_2" }, variables: { team: "Ops" } }, async () => {
    const forced = ap.currentRun()!;
    const resumed = ap.openRun({ resume: liveRef });
    const placed = await resumed.place("support.reply");
    return { same: resumed === forced, text: placed.kind === "approved" ? placed.instructions : placed.kind, ref: forced.runRef, found: runs.findLive(forced.runRef) === forced };
  });
  assert.deepEqual({ same: inside.same, text: inside.text, found: inside.found }, { same: true, text: "CANDIDATE for Ops", found: true });
  production.end();
  // Outside: a forced reference never resumes; a fresh production run opens, unmarked, and files normally.
  const fresh = await ap.run({ resume: inside.ref, subject: "user-2", variables: { team: "Ops" } }, async (session) => (await session.place("support.reply"), session.runRef));
  assert.notEqual(parseRunRef(fresh, keys)!.runId, parseRunRef(inside.ref, keys)!.runId);
  assert.equal(isForcedRunRef(parseRunRef(fresh, keys)), false);
  assert.equal(ap.feedback(fresh, { thumbs: "up" }), true);
  // Outside, a live forced run is hidden from the adapter lookup and never resumed.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let liveForced = "";
  const pending = testing(ap).run({ force: { "support.reply": "ver_2" }, variables: { team: "Ops" } }, async () => {
    liveForced = ap.currentRun()!.runRef;
    await held;
  });
  while (!liveForced) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runs.findLive(liveForced), undefined);
  const outsideRef = await ap.run({ resume: liveForced, subject: "user-3" }, async (session) => session.runRef);
  assert.notEqual(parseRunRef(outsideRef, keys)!.runId, parseRunRef(liveForced, keys)!.runId);
  release();
  await pending;
  await ap.stop();
  const rows = ap.drainMemorySink() as unknown as Array<Omit<WindowRow, "type"> & { type: string }>;
  assert.deepEqual([...new Set(rows.filter((row) => row.type === "window" && row.count > 0).map((row) => row.versionId))], ["ver_1"], "only production runs on the active version wrote rows");
  rmSync(stateDir, { recursive: true, force: true });
});

test("LangChain middleware: a checkpoint holding a forced reference resumes nothing outside it, and inside a forced run the hook gets the forced run", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "ap-golden-agent-"));
  const plane = new FakeControlPlane(scope);
  plane.promote([plane.slot({ tag: "support.reply", text: "ACTIVE for {{team}}", variables: VARIABLES, versionId: "ver_1" })]);
  const ap = await start(plane, stateDir);
  const keys = (ap as unknown as { runRefKeys: Uint8Array[] }).runRefKeys;
  const { airprompter } = await import("../packages/sdk/src/frameworks/langchain/index.js");
  const middleware = airprompter(ap, { slots: "support.reply" }) as unknown as { afterModel: ((state: object, runtime: unknown) => { airprompter_run_ref: string }) | { hook: (state: object, runtime: unknown) => { airprompter_run_ref: string } } };
  const afterModel = typeof middleware.afterModel === "function" ? middleware.afterModel : middleware.afterModel.hook;
  const forcedRef = await testing(ap).run({ force: { "support.reply": "ver_1" }, variables: { team: "Ops" } }, async () => ap.currentRun()!.runRef);
  const forcedId = parseRunRef(forcedRef, keys)!.runId;
  const outside = afterModel({ airprompter_run_ref: forcedRef }, undefined).airprompter_run_ref;
  assert.notEqual(parseRunRef(outside, keys)!.runId, forcedId, "outside: a fresh run, not the forced run's id");
  assert.equal(isForcedRunRef(parseRunRef(outside, keys)), false);
  const inside = await testing(ap).run({ force: { "support.reply": "ver_1" }, variables: { team: "Ops" } }, async () => [afterModel({ airprompter_run_ref: outside }, undefined).airprompter_run_ref, ap.currentRun()!.runRef]);
  assert.equal(inside[0], inside[1], "inside: the hook's run is the forced run, whatever the state resumes");
  await ap.stop();
  rmSync(stateDir, { recursive: true, force: true });
});

test("a forced run's render observed after the run ended is never counted: no run, check or error row", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "ap-golden-agent-"));
  const plane = new FakeControlPlane(scope);
  const outputChecks = [{ kind: "must_not_match" as const, name: "no-guarantee", pattern: "guaranteed", flags: "i" }];
  const flow = () => plane.slot({ tag: "docs.flow", text: "flow", versionId: "wf_1", steps: [{ text: "Step for {{doc}}", versionId: "step_v1" }], variables: [{ name: "doc", required: true, trust: "operator" as const }] });
  plane.promote([{ ...plane.slot({ tag: "support.reply", text: "ACTIVE for {{team}}", variables: VARIABLES, versionId: "ver_1" }), outputChecks } as ManifestSlot, flow()]);
  const ap = await start(plane, stateDir, { golden: { invoke: async () => "nope" } });
  plane.promote([{ ...candidate(plane, SET), outputChecks } as ManifestSlot, flow()]);
  await ap.syncNow();
  const keys = (ap as unknown as { runRefKeys: Uint8Array[] }).runRefKeys;
  const response = async () => ({ choices: [{ message: { content: "refund guaranteed" }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 6 } });
  const { instrument } = await import("../packages/sdk/src/frameworks/openai.js");
  const client = { chat: { completions: { create: async (_params: Record<string, unknown>) => ({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "refund guaranteed" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }) } } };
  const openai = instrument(ap, client as never) as unknown as typeof client;
  for (const version of ["ver_2", "ver_1"]) {
    const [rendered, workflow] = await testing(ap).run({ force: { "support.reply": version }, variables: { team: "Ops" } }, async () => {
      return [ap.prompt("support.reply").render({ team: "Ops" }), ap.workflow("docs.flow")] as const;
    });
    assert.ok(isForcedRunRef(parseRunRef(rendered.runRef, keys)));
    await ap.observe(rendered, response); // after the forced run ended
    assert.equal(ap.checks(rendered, "refund guaranteed").failed, 1, "the checks still run for the caller");
    await assert.rejects(workflow.renderStepAsync(workflow.steps[0]!.stepId, {}), "a missing variable after the run ended");
    // A real instrumented client's call, attributed to the forced render after the run; checks and a nested attribute from the attribution.
    await ap.attribute(rendered, async () => {
      const attribution = ap.currentAttribution()!;
      assert.equal(attribution.forced, true);
      await openai.chat.completions.create({ model: "claude-sonnet-5", messages: [] });
      await ap.observe(attribution, response);
      assert.equal(ap.checks(attribution, "refund guaranteed").failed, 1);
      await ap.attribute(attribution, () => openai.chat.completions.create({ model: "claude-sonnet-5", messages: [] }));
    });
    await ap.attribute(workflow.steps[0]!, () => openai.chat.completions.create({ model: "claude-sonnet-5", messages: [] }));
  }
  // Control: a production render on the same agent still writes its run row, once.
  const production = ap.prompt("support.reply").render({ team: "Ops" });
  await ap.attribute(production, () => openai.chat.completions.create({ model: "claude-sonnet-5", messages: [] }));
  await ap.stop();
  const rows = ap.drainMemorySink() as unknown as Array<{ type: string; versionId: string; count?: number; checks?: unknown; errorClass?: string | null }>;
  assert.deepEqual(rows.filter((row) => row.type === "window" && (row.count || row.errorClass)).map((row) => [row.versionId, row.count]), [["ver_1", 1]], "only the production call: no run or error row from a forced run's render");
  assert.ok(rows.every((row) => !row.checks || row.count), "no check counts from a forced run's render");
  rmSync(stateDir, { recursive: true, force: true });
});

test("a forced render observed inside a production run is never folded into its row", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "ap-golden-agent-"));
  const plane = new FakeControlPlane(scope);
  plane.promote([plane.slot({ tag: "support.reply", text: "ACTIVE for {{team}}", variables: VARIABLES, versionId: "ver_1" })]);
  const ap = await start(plane, stateDir, { golden: { invoke: async () => "nope" } });
  plane.promote([candidate(plane, SET)]);
  await ap.syncNow();
  const { instrument } = await import("../packages/sdk/src/frameworks/openai.js");
  const big = async () => ({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "x" } }], usage: { prompt_tokens: 1000, completion_tokens: 7 } });
  const small = async () => ({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "x" } }], usage: { prompt_tokens: 5, completion_tokens: 6 } });
  const client = { chat: { completions: { create: async (_params: Record<string, unknown>) => big() } } };
  const openai = instrument(ap, client as never) as unknown as typeof client;
  const forced = await testing(ap).run({ force: { "support.reply": "ver_2" }, variables: { team: "Ops" } }, async () => ap.prompt("support.reply").render({ team: "Ops" }));
  await ap.run({ subject: "user-1", variables: { team: "Ops" } }, async () => {
    const production = ap.prompt("support.reply").render({ team: "Ops" });
    await ap.observe(production, small);
    await ap.observe(forced, big); // a forced render cached from a golden or testing run, used in a production request
    await ap.attribute(forced, () => openai.chat.completions.create({ model: "claude-sonnet-5", messages: [] }));
  });
  await ap.stop();
  const rows = ap.drainMemorySink() as unknown as Array<{ type: string; tag: string; versionId: string; count?: number; modelCalls?: number; tokens?: { input?: number } }>;
  assert.deepEqual(rows.filter((row) => row.type === "window" && row.count).map((row) => [row.tag, row.versionId, row.count, row.modelCalls, row.tokens?.input]), [["support.reply", "ver_1", 1, 1, 5]], "the production run's row holds only its own call");
  rmSync(stateDir, { recursive: true, force: true });
});
