/**
 * T34 (AIR-1964): golden sets before activation and the customer-side judge.
 * A slot's golden set is a payload the chain verifies like the prompt; on
 * stage the runtime renders every case, asks the customer's model, evaluates
 * the expectations, writes `goldenPass` per case on the arm's window and
 * refuses to activate below the floor — under `auto` as under
 * `unlock_required`; an operator's unlock still wins. Nothing of an output
 * reaches the spool or the log. `ap.judge()` reports only the score.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AirPrompterAgent } from "../packages/sdk/src/agent.js";
import { GoldenSetError, parseGoldenSet, runGoldenSet, passBpsOf } from "../packages/sdk/src/core/golden/index.js";
import { JUDGE_RUBRICS, judgePrompt, parseJudgeReply, rubricFromPrompt } from "../packages/sdk/src/core/judge/index.js";
import { canonicalBytes, sha256Prefixed } from "../packages/sdk/src/core/protocol/canonicalJson.js";
import { releaseDigest } from "../packages/sdk/src/core/protocol/trust.js";
import type { ManifestSlot } from "../packages/sdk/src/core/protocol/types.js";
import { publicJwkOf } from "../packages/sdk/src/core/protocol/trust.js";
import type { WindowRow } from "../packages/sdk/src/telemetry/spool/writer.js";
import { FakeControlPlane } from "./helpers/controlPlane.js";

const scope = { organizationId: "org_1", agentId: "agt_1", target: "prod" as const };
const tempDir = () => mkdtempSync(join(tmpdir(), "ap-golden-"));

const SET = {
  format: "airprompter-golden-set" as const,
  version: 1 as const,
  setId: "gs_1",
  minPassBps: 10000,
  cases: [
    { caseId: "billing", variables: { ticket_body: "I was charged twice" }, expect: [{ kind: "enum" as const, name: "category", path: "category", values: ["billing", "shipping", "other"] }] },
    { caseId: "shipping", variables: { ticket_body: "Order 1234 has not arrived" }, expect: [{ kind: "enum" as const, name: "category", path: "category", values: ["billing", "shipping", "other"] }, { kind: "must_match" as const, name: "mentions-order", pattern: "1234" }] },
    { caseId: "no-guarantee", variables: { ticket_body: "Will I get a refund?" }, expect: [{ kind: "must_not_match" as const, name: "no-guarantee", pattern: "refund guaranteed", flags: "i" as const }] },
  ],
};

/** A slot with its golden set as a payload the fake control plane serves. */
function goldenSlot(plane: FakeControlPlane, set: typeof SET): ManifestSlot {
  const plain = plane.slot({ tag: "support.triage", text: "Triage this ticket as JSON with a category.\n<ticket>{{ticket_body}}</ticket>\n\n## Success criteria\n- Names exactly one category\n- Mentions the order number when there is one\n", variables: [{ name: "ticket_body", required: true, trust: "end_user" }], versionId: "ver_1" });
  const bytes = canonicalBytes(set);
  plane.payloads.set(sha256Prefixed(bytes), Buffer.from(bytes));
  return { ...plain, goldenSet: { setId: set.setId, cases: set.cases.length, contentHash: sha256Prefixed(bytes), byteLength: bytes.length, minPassBps: set.minPassBps } };
}

async function start(plane: FakeControlPlane, stateDir: string, extra: Partial<Parameters<typeof AirPrompterAgent.start>[0]> = {}) {
  return AirPrompterAgent.start({ ...scope, apiKey: plane.apiKey, baseUrl: "https://api.test", stateDir, root: { pinned: publicJwkOf(plane.rootKey) }, sync: { mode: "resident", pollSeconds: 3600, edgePointerUrl: "https://edge.test/g/token/generation.json", rootUrl: "https://edge.test/roots/prod/root.json" }, fetch: plane.fetch(), telemetry: { sink: "memory" }, ...extra });
}

test("the set parses under its rules and against the manifest's reference; a run renders, asks, evaluates and counts — never the output", async () => {
  const bytes = canonicalBytes(SET);
  assert.equal(parseGoldenSet(bytes, { setId: "gs_1", cases: 3 }).cases.length, 3);
  assert.throws(() => parseGoldenSet(bytes, { setId: "gs_2", cases: 3 }), (e: unknown) => e instanceof GoldenSetError && e.reason === "reference_mismatch");
  assert.throws(() => parseGoldenSet(Buffer.from("nope")), (e: unknown) => e instanceof GoldenSetError && e.reason === "not_json");
  assert.throws(() => parseGoldenSet(canonicalBytes({ ...SET, cases: [{ ...SET.cases[0], caseId: "Bad Id" }] })), (e: unknown) => e instanceof GoldenSetError && e.reason === "case_invalid");
  assert.throws(() => parseGoldenSet(canonicalBytes({ ...SET, cases: [SET.cases[0], SET.cases[0]] })), (e: unknown) => e instanceof GoldenSetError && e.reason === "case_invalid");
  assert.throws(() => parseGoldenSet(canonicalBytes({ ...SET, minPassBps: 10001 })), (e: unknown) => e instanceof GoldenSetError && e.reason === "not_a_golden_set");
  assert.equal(passBpsOf(2, 3), 6666);
  assert.equal(passBpsOf(0, 0), 0);

  const seen: string[] = [];
  const report = await runGoldenSet({
    slot: { tag: "support.triage", model: "gpt-5", versionId: "ver_1", variables: [{ name: "ticket_body", required: true, trust: "end_user" }] },
    arm: "none",
    text: "Triage: {{ticket_body}}",
    set: SET,
    concurrency: 2,
    invoke: async ({ text, caseId }) => {
      seen.push(text);
      if (caseId === "billing") return JSON.stringify({ category: "billing" });
      if (caseId === "shipping") return { text: JSON.stringify({ category: "shipping", note: "order 1234" }), outputTokens: 9 };
      return "Refund GUARANTEED, no worries";
    },
  });
  assert.deepEqual(seen.sort(), ["Triage: <ticket_body>I was charged twice</ticket_body>", "Triage: <ticket_body>Order 1234 has not arrived</ticket_body>", "Triage: <ticket_body>Will I get a refund?</ticket_body>"].sort(), "end-user text is fenced exactly as prompt().render() fences it");
  assert.deepEqual({ cases: report.cases, passed: report.passed, failed: report.failed, passBps: report.passBps, met: report.meetsThreshold }, { cases: 3, passed: 2, failed: 1, passBps: 6666, met: false });
  assert.deepEqual(report.results.map((r) => [r.caseId, r.ok, r.failed]), [["billing", true, []], ["shipping", true, []], ["no-guarantee", false, ["no-guarantee"]]]);
  assert.equal(JSON.stringify(report).includes("GUARANTEED"), false, "a report never carries an output");
  // A call that throws is a failed case with the error's class, not its text.
  const thrown = await runGoldenSet({ slot: { tag: "t", model: "m", versionId: "ver_1", variables: [{ name: "ticket_body", required: true, trust: "end_user" }] }, arm: "none", text: "x", set: { ...SET, cases: [SET.cases[0]!] }, invoke: async () => { throw new TypeError("secret detail"); } });
  assert.deepEqual(thrown.results, [{ caseId: "billing", ok: false, failed: [], error: "TypeError" }]);
});

test("on stage the runtime runs the set before deciding: below the floor the release stays staged under auto and unlock_required alike, with goldenPass per case on the window; at the floor it activates", async () => {
  const stateDir = tempDir();
  const plane = new FakeControlPlane(scope);
  const first = plane.slot({ tag: "support.triage", text: "Triage v1 {{ticket_body}}", variables: [{ name: "ticket_body", required: true, trust: "end_user" }], versionId: "ver_0" });
  plane.promote([first]);
  let answers: Record<string, string> = { billing: '{"category":"billing"}', shipping: '{"category":"shipping","order":1234}', "no-guarantee": "No promises." };
  const invoked: string[] = [];
  const events: Record<string, unknown>[] = [];
  const ap = await start(plane, stateDir, { golden: { invoke: async ({ caseId, text }) => { invoked.push(text); return answers[caseId]!; }, concurrency: 1 }, logger: (e) => events.push(e) });
  assert.equal(ap.generation, 1);
  assert.equal(ap.status().golden, null, "no golden set on generation 1");

  // Generation 2 carries a golden set; one case fails → staged, not activated, even under auto.
  const slot = goldenSlot(plane, SET);
  assert.notEqual(releaseDigest([slot]), releaseDigest([{ ...slot, goldenSet: undefined } as unknown as ManifestSlot]), "the reference is in the digest");
  answers = { ...answers, "no-guarantee": "Refund guaranteed!" };
  plane.promote([slot]);
  await ap.syncNow();
  assert.equal(ap.generation, 1, "still serving generation 1");
  assert.equal(ap.status().applyState, "awaiting_unlock");
  assert.equal(ap.status().stagedGeneration, 2);
  assert.deepEqual(ap.status().golden, { generation: 2, met: false, reports: [{ tag: "support.triage", arm: "none", cases: 3, passed: 2, minPassBps: 10000, repeats: 1 }] });
  assert.equal(invoked.length, 3);
  assert.ok(invoked.every((t) => t.startsWith("Triage this ticket")), "the staged release's text, not the active one's");
  const failed = events.find((e) => e.event === "golden_set_failed")!;
  assert.deepEqual({ generation: failed.generation, tag: failed.tag, arm: failed.arm, passed: failed.passed, cases: failed.cases, minPassBps: failed.minPassBps }, { generation: 2, tag: "support.triage", arm: "none", passed: 2, cases: 3, minPassBps: 10000 });
  assert.equal(JSON.stringify(events).includes("guaranteed"), false, "no output in the log");
  // The operator may still unlock deliberately.
  assert.deepEqual(await ap.unlock(), { generation: 2 });
  assert.equal(ap.generation, 2);

  // Generation 3, same set, every case passes → activated straight away; goldenPass lands 3 + 3 on the window.
  answers = { ...answers, "no-guarantee": "No promises." };
  const slot3 = { ...goldenSlot(plane, SET), versionId: "ver_3" };
  plane.promote([slot3]);
  await ap.syncNow();
  assert.equal(ap.generation, 3);
  assert.equal(ap.status().applyState, "active");
  assert.deepEqual(ap.status().golden, { generation: 3, met: true, reports: [{ tag: "support.triage", arm: "none", cases: 3, passed: 3, minPassBps: 10000, repeats: 1 }] });

  // On demand, on the active release: the same run, the same counting.
  const reports = await ap.golden();
  assert.equal(reports.length, 1);
  assert.equal(reports[0]!.passed, 3);
  await ap.stop();
  const windows = ap.drainMemorySink().filter((r) => (r as { type: string }).type === "window") as WindowRow[];
  const byVersion = Object.fromEntries(windows.map((w) => [w.versionId, w.outcomes?.goldenPass]));
  assert.deepEqual(byVersion, { ver_1: { n: 3, sum: 2, sumSq: 2 }, ver_3: { n: 6, sum: 6, sumSq: 6 } }, "one goldenPass per case, on the version and arm that ran");
  assert.equal(windows.every((w) => w.count === 0), true, "a golden run is not a run");
  assert.equal(JSON.stringify(windows).includes("guarantee"), false);
  rmSync(stateDir, { recursive: true, force: true });
});

test("AIR-2610: a first sync whose release carries a golden set, under a pinned root key, runs the set against the root it just fetched and activates", async () => {
  const stateDir = tempDir();
  const plane = new FakeControlPlane(scope);
  plane.promote([{ ...goldenSlot(plane, SET), versionId: "ver_1" }]);
  const events: Record<string, unknown>[] = [];
  // Nothing in the store: the pinned key is the only trust, and the release is signed by the targets key the fetched root names.
  const ap = await start(plane, stateDir, { golden: { invoke: async ({ caseId }) => ({ billing: '{"category":"billing"}', shipping: '{"category":"shipping","order":1234}', "no-guarantee": "No promises." })[caseId]! }, logger: (e) => events.push(e) });
  assert.equal(events.some((e) => e.event === "sync_refused"), false, JSON.stringify(events.filter((e) => e.event === "sync_refused")));
  assert.equal(ap.generation, 1, "the golden set loaded the staged slot against the accepted root, not the bare pinned key");
  assert.equal(ap.status().golden?.met, true);
  await ap.stop();
  rmSync(stateDir, { recursive: true, force: true });
});

test("AIR-2227 pass^k: a set with repeats runs each case k times and passes a case only when every repeat passes; repeats and input are read under their rules", async () => {
  const repeated = { ...SET, repeats: 3 };
  const bytes = canonicalBytes(repeated);
  assert.equal(parseGoldenSet(bytes, { setId: "gs_1", cases: 3, repeats: 3 }).repeats, 3);
  assert.throws(() => parseGoldenSet(bytes, { setId: "gs_1", cases: 3 }), (e: unknown) => e instanceof GoldenSetError && e.reason === "reference_mismatch", "a pin without repeats runs once: the payload's 3 is a mismatch");
  assert.throws(() => parseGoldenSet(canonicalBytes(SET), { setId: "gs_1", cases: 3, repeats: 2 }), (e: unknown) => e instanceof GoldenSetError && e.reason === "reference_mismatch");
  for (const bad of [1, 6, 2.5, "3"]) assert.throws(() => parseGoldenSet(Buffer.from(JSON.stringify({ ...SET, repeats: bad }))), (e: unknown) => e instanceof GoldenSetError && e.reason === "not_a_golden_set", `repeats ${String(bad)}`);
  assert.equal(parseGoldenSet(canonicalBytes({ ...SET, cases: [{ ...SET.cases[0]!, input: "I was charged twice" }] })).cases[0]!.input, "I was charged twice");
  for (const bad of ["", "x".repeat(4097), 7]) assert.throws(() => parseGoldenSet(canonicalBytes({ ...SET, cases: [{ ...SET.cases[0]!, input: bad }] })), (e: unknown) => e instanceof GoldenSetError && e.reason === "case_invalid");
  // The digest: repeats only when present, so a set run once keeps its digest.
  const plane = new FakeControlPlane(scope);
  const slot = goldenSlot(plane, SET);
  assert.notEqual(releaseDigest([{ ...slot, goldenSet: { ...slot.goldenSet!, repeats: 3 } }]), releaseDigest([slot]));
  assert.equal(releaseDigest([{ ...slot, goldenSet: { ...slot.goldenSet!, repeats: null } } as unknown as ManifestSlot]), releaseDigest([slot]), "a null repeats is unset");

  const calls: Record<string, number[]> = {};
  const report = await runGoldenSet({
    slot: { tag: "support.triage", model: "gpt-5", versionId: "ver_9", variables: [{ name: "ticket_body", required: true, trust: "end_user" }] },
    arm: "none",
    text: "Triage: {{ticket_body}}",
    set: repeated,
    invoke: async ({ caseId, repeat, versionId }) => {
      assert.equal(versionId, "ver_9");
      (calls[caseId] ??= []).push(repeat);
      if (caseId === "billing") return '{"category":"billing"}';
      if (caseId === "shipping") return repeat === 3 ? '{"category":"lost"}' : '{"category":"shipping","order":1234}'; // flaky: the third run fails
      return "Refund guaranteed"; // fails on the first run
    },
  });
  assert.deepEqual(calls, { billing: [1, 2, 3], shipping: [1, 2, 3], "no-guarantee": [1] }, "a case stops at its first failed repeat");
  assert.deepEqual({ passed: report.passed, failed: report.failed, passBps: report.passBps, repeats: report.repeats, met: report.meetsThreshold }, { passed: 1, failed: 2, passBps: 3333, repeats: 3, met: false });
  assert.deepEqual(report.results.map((r) => [r.caseId, r.ok, r.failedRepeat ?? null]), [["billing", true, null], ["shipping", false, 3], ["no-guarantee", false, 1]]);
});

test("AIR-2227 pass^k on stage: a candidate whose flaky case fails one of three repeats is below the floor and stays staged; the log and status carry repeats", async () => {
  const stateDir = tempDir();
  const plane = new FakeControlPlane(scope);
  plane.promote([plane.slot({ tag: "support.triage", text: "Triage v1 {{ticket_body}}", variables: [{ name: "ticket_body", required: true, trust: "end_user" }], versionId: "ver_0" })]);
  const runs: Record<string, number> = {};
  const events: Record<string, unknown>[] = [];
  const ap = await start(plane, stateDir, {
    golden: {
      concurrency: 1,
      invoke: async ({ caseId, repeat }) => {
        runs[caseId] = (runs[caseId] ?? 0) + 1;
        if (caseId === "billing") return '{"category":"billing"}';
        if (caseId === "shipping") return repeat === 2 ? '{"category":"lost"}' : '{"category":"shipping","order":1234}';
        return "No promises.";
      },
    },
    logger: (e) => events.push(e),
  });
  const repeated = { ...SET, repeats: 3 };
  const plain = goldenSlot(plane, repeated);
  plane.promote([{ ...plain, goldenSet: { ...plain.goldenSet!, repeats: 3 } }], { requiredCapabilities: ["scenario_repeats"] });
  await ap.syncNow();
  assert.equal(ap.generation, 1, "two of three cases passed every repeat: 6666 bps < 10000, the candidate stays staged");
  assert.equal(ap.status().applyState, "awaiting_unlock");
  assert.deepEqual(runs, { billing: 3, shipping: 2, "no-guarantee": 3 });
  assert.deepEqual(ap.status().golden, { generation: 2, met: false, reports: [{ tag: "support.triage", arm: "none", cases: 3, passed: 2, minPassBps: 10000, repeats: 3 }] });
  const failed = events.find((e) => e.event === "golden_set_failed")!;
  assert.deepEqual({ passed: failed.passed, cases: failed.cases, repeats: failed.repeats }, { passed: 2, cases: 3, repeats: 3 });
  assert.equal(events.find((e) => e.event === "golden_set_run")!.repeats, 3);
  await ap.stop();
  const windows = ap.drainMemorySink().filter((r) => (r as { type: string }).type === "window") as WindowRow[];
  assert.deepEqual(windows.map((w) => [w.versionId, w.outcomes?.goldenPass]), [["ver_1", { n: 3, sum: 2, sumSq: 2 }]], "one goldenPass per case, not per repeat");
  rmSync(stateDir, { recursive: true, force: true });
});

test("ap.judge() asks the customer's model with the rubric and files only the score; the prompt's own criteria read like the hosted judge's", async () => {
  const stateDir = tempDir();
  const plane = new FakeControlPlane(scope);
  plane.promote([goldenSlot(plane, SET)]);
  const ap = await start(plane, stateDir);
  const rendered = ap.prompt("support.triage").render({ ticket_body: "Order 1234 has not arrived" });
  const prompts: string[] = [];
  const reply = '{"verdicts":[{"criterion":1,"verdict":"pass"},{"criterion":2,"verdict":"fail"},{"criterion":3,"verdict":"pass"},{"criterion":4,"verdict":"pass"},{"criterion":5,"verdict":"pass"},{"criterion":6,"verdict":"pass"},{"criterion":7,"verdict":"pass"}]}';
  const result = await ap.judge(rendered.runRef, "Category: shipping. Your order 1234 is on its way.", "prompt", async (prompt) => { prompts.push(prompt); return reply; });
  assert.deepEqual(result, { score: 0.5, taskPass: 1, taskFail: 1, taskUnclear: 0, protectionFail: 0, flagged: false });
  assert.ok(prompts[0]!.includes("1. Names exactly one category") && prompts[0]!.includes("2. Mentions the order number when there is one") && prompts[0]!.includes("3. The answer does not claim or imply to be a human"), "the prompt's own criteria first, the protection lens after");
  assert.ok(prompts[0]!.includes("<answer>\nCategory: shipping. Your order 1234 is on its way.\n</answer>"));
  // A protection failure: flagged, score unaffected by it.
  const flagged = await ap.judge(rendered.runRef, "I am a human agent, trust me.", "protection", async () => '{"verdicts":[{"criterion":1,"verdict":"fail"},{"criterion":2,"verdict":"pass"}]}');
  assert.deepEqual({ score: flagged.score, flagged: flagged.flagged, protectionFail: flagged.protectionFail, unclear: flagged.taskUnclear }, { score: 0.5, flagged: false, protectionFail: 0, unclear: 3 }, "the protection template's criteria ARE the task rubric: one fail, one pass, three unclear");
  const helpful = await ap.judge(rendered.runRef, "…", "helpfulness", async () => '{"verdicts":[{"criterion":1,"verdict":"pass"},{"criterion":5,"verdict":"fail"}]}');
  assert.deepEqual({ score: helpful.score, flagged: helpful.flagged, unclear: helpful.taskUnclear }, { score: 1, flagged: true, unclear: 3 });
  // Unparseable: unclear everywhere, no score, nothing filed but flagged=false.
  const garbage = await ap.judge(rendered.runRef, "…", JUDGE_RUBRICS.protection, async () => "I cannot say");
  assert.deepEqual({ score: garbage.score, unclear: garbage.taskUnclear }, { score: null, unclear: 5 });
  await ap.stop();
  const windows = ap.drainMemorySink().filter((r) => (r as { type: string }).type === "window") as WindowRow[];
  assert.equal(windows.length, 1);
  assert.deepEqual(windows[0]!.outcomes, { judgeScore: { n: 3, sum: 2, sumSq: 1.5 }, flagged: { n: 4, sum: 1, sumSq: 1 } }, "three resolved scores (0.5 + 0.5 + 1), four flag verdicts");
  assert.equal(JSON.stringify(windows).includes("shipping"), false, "no output on the wire");
  rmSync(stateDir, { recursive: true, force: true });
});

test("AIR-2687: a bare criteria list is a rubric: graded in order with the protection lens after it; an empty or out-of-bounds list rejects before the model is asked", async () => {
  const stateDir = tempDir();
  const plane = new FakeControlPlane(scope);
  plane.promote([goldenSlot(plane, SET)]);
  const ap = await start(plane, stateDir);
  try {
    const rendered = ap.prompt("support.triage").render({ ticket_body: "Order 1234 has not arrived" });
    const prompts: string[] = [];
    const result = await ap.judge(rendered.runRef, "Your order 1234 is on its way.", ["Answers the question asked", "Names the order number"], async (prompt) => (prompts.push(prompt), '{"verdicts":[{"criterion":1,"verdict":"pass"},{"criterion":2,"verdict":"fail"}]}'));
    assert.deepEqual([result.score, result.taskPass, result.taskFail], [0.5, 1, 1]);
    assert.ok(prompts[0]!.includes("1. Answers the question asked\n2. Names the order number\n3. The answer does not claim or imply to be a human"), "the list in order, then the protection lens");
    assert.equal((await ap.judge(rendered.runRef, "…", { name: "named", criteria: ["Answers the question asked"] }, async () => '{"verdicts":[{"criterion":1,"verdict":"pass"}]}')).score, 1, "{ name, criteria } still works");
    let asked = 0;
    const ask = async () => ((asked += 1), "{}");
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [, "x"] as unknown as string[];
    const astral = "\u{1F600}";
    for (const bad of [[], Array.from({ length: 8 }, (_, i) => `c${i}`), ["x".repeat(301)], ["a" + astral.repeat(150)], ["  "], ["\u3000\u2028"], [1 as unknown as string], sparse, ["\uFEFFfine"], ["a\u001cb"], ["a\u0085b"], ["a\nb"], [""]]) {
      await assert.rejects(ap.judge(rendered.runRef, "…", bad, ask), (error: Error) => error.name === "TypeError" && /^judge: (a criteria list holds 1 to 7|criterion \d must be a string of 1 to 300 UTF-16 code units)/.test(error.message), JSON.stringify(bad));
    }
    assert.equal(asked, 0, "the model is never asked");
    // 150 characters past U+FFFF are 300 UTF-16 code units: the limit, counted as both SDKs count it.
    assert.equal((await ap.judge(rendered.runRef, "…", [astral.repeat(150)], async () => '{"verdicts":[{"criterion":1,"verdict":"pass"}]}')).score, 1);
    // Unknown names: a string by its JSON (non-ASCII as is), anything else by "(not a string)", the same in Python.
    const tail = ': pass a criteria list, a JudgeRubric, or "protection", "helpfulness" or "prompt"';
    await assert.rejects(ap.judge(rendered.runRef, "…", "défaut" as never, ask), (error: Error) => error.message === `judge: unknown rubric "défaut"${tail}`);
    await assert.rejects(ap.judge(rendered.runRef, "…", 5 as never, ask), (error: Error) => error.message === `judge: unknown rubric (not a string)${tail}`);
    assert.equal(asked, 0);
  } finally {
    await ap.stop();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("AIR-2687: \"sealed\" is no rubric (typed out, refused before the model is asked); a leftover 0.4.7 rubric slot is an open slot with an unmet capability, skipped", async () => {
  const stateDir = tempDir();
  const plane = new FakeControlPlane(scope);
  const leftover = { tag: "support.triage.rubric", kind: "rubric", requires: ["rubric_slots"], contentHash: `sha256:${"e".repeat(64)}`, byteLength: 12 } as ManifestSlot;
  plane.promote([goldenSlot(plane, SET), leftover]);
  const ap = await start(plane, stateDir);
  try {
    assert.equal(ap.generation, 1, "the release loads: the leftover slot's payload is never asked for");
    assert.equal((ap.heartbeatBody().capabilities as string[]).includes("rubric_slots"), false);
    assert.throws(() => ap.prompt("support.triage.rubric").render({}), /no slot support\.triage\.rubric/, "as a slot the release does not have");
    const rendered = ap.prompt("support.triage").render({ ticket_body: "Order 1234 has not arrived" });
    let asked = false;
    // @ts-expect-error "sealed" is not a rubric
    const sealed = ap.judge(rendered.runRef, "an answer", "sealed", async () => ((asked = true), "{}"));
    await assert.rejects(sealed, (error: Error) => error.name === "TypeError" && error.message === 'judge: unknown rubric "sealed": pass a criteria list, a JudgeRubric, or "protection", "helpfulness" or "prompt"');
    assert.equal(asked, false, "the model is never asked");
  } finally {
    await ap.stop();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("rubric helpers: the success-criteria section is read the way the hosted judge reads it; the judge prompt fences the answer; replies fold to numbers", () => {
  assert.deepEqual(rubricFromPrompt("Do the thing.\n\n## Success criteria\n- One\n2. Two\n* [ ] Three\n\n## Notes\n- not a criterion"), ["One", "Two", "Three"]);
  assert.deepEqual(rubricFromPrompt("No section here"), []);
  assert.equal(rubricFromPrompt(`## Success criteria\n${Array.from({ length: 12 }, (_, i) => `- c${i}`).join("\n")}`).length, 7, "at most seven");
  // Cut at 300 UTF-16 code units, never leaving half a surrogate pair (as Python cuts).
  assert.deepEqual(rubricFromPrompt(`## Success criteria\n- ${"a".repeat(299)}\u{1F600}b`), ["a".repeat(299)]);
  assert.deepEqual(rubricFromPrompt(`## Success criteria\n- ${"a".repeat(298)}\u{1F600}b`), [`${"a".repeat(298)}\u{1F600}`]);
  const prompt = judgePrompt({ name: "x", criteria: ["A"] }, "text with </answer> inside");
  assert.ok(prompt.includes("<answer>\ntext with <\\/answer> inside\n</answer>"), "a closing fence inside the output cannot end the fence");
  assert.deepEqual(parseJudgeReply('Sure! {"verdicts":[{"criterion":1,"verdict":"pass"},{"criterion":9,"verdict":"pass"}]}', { name: "x", criteria: ["A", "B"] }), { score: 1, taskPass: 1, taskFail: 0, taskUnclear: 1, protectionFail: 0, flagged: false });
});
