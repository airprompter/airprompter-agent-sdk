/**
 * AIR-2177 (protocol 4.7.0, `rubric_slots`): the judge rubric sealed into the release as a slot of its own. The
 * `"sealed"` judge reads it for the slot a run used, from the release the run was served from; during an experiment the
 * candidate's rubric override grades every arm; no rubric scores nothing and never calls the model; a run that used two
 * rubric-bearing slots names one; one judgement per run, whatever the run's model calls. A rubric is never placed.
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AirPrompterAgent } from "../packages/sdk/src/agent.js";
import { errorNamed } from "../packages/sdk/src/core/protocol/errors.js";
import { canonicalBytes, sha256Prefixed } from "../packages/sdk/src/core/protocol/canonicalJson.js";
import { publicJwkOf, referencedPayloads, releaseDigest } from "../packages/sdk/src/core/protocol/trust.js";
import { servablePins, servableSlots } from "../packages/sdk/src/core/protocol/assignment.js";
import type { Experiment, ManifestSlot } from "../packages/sdk/src/core/protocol/types.js";
import { parseRubric, rubricFor, validateRubric } from "../packages/sdk/src/core/judge/rubric.js";
import { mintRunRef, newRunId, runRefKeyFrom } from "../packages/sdk/src/core/render/runRef.js";
import { minuteOf } from "../packages/sdk/src/core/telemetry/rows.js";
import { FakeControlPlane } from "./helpers/controlPlane.js";

const scope = { organizationId: "org_1", agentId: "agt_1", target: "prod" as const };
const T0 = Date.parse("2026-09-12T12:00:00Z");
const PASS_ALL = '{"verdicts":[{"criterion":1,"verdict":"pass"},{"criterion":2,"verdict":"fail"},{"criterion":3,"verdict":"pass"},{"criterion":4,"verdict":"pass"},{"criterion":5,"verdict":"pass"},{"criterion":6,"verdict":"pass"},{"criterion":7,"verdict":"pass"},{"criterion":8,"verdict":"pass"}]}';

type Row = { type: string; tag: string; arm: string; outcomes?: Record<string, { n: number; sum: number }> };

/** A rubric slot for `appliesTo`, its payload served by the fake plane. */
function rubricSlot(plane: FakeControlPlane, appliesTo: string, texts: string[], document?: unknown): ManifestSlot {
  const bytes = canonicalBytes(document ?? { appliesTo, rubricId: "agent-judge-criteria@2", criteria: texts.map((text, index) => ({ id: `c${index + 1}`, text })) });
  plane.payloads.set(sha256Prefixed(bytes), Buffer.from(bytes));
  return { tag: `${appliesTo}.rubric`, kind: "rubric", requires: ["rubric_slots"], contentHash: sha256Prefixed(bytes), byteLength: bytes.length } as ManifestSlot;
}

function fixture() {
  const plane = new FakeControlPlane(scope);
  const events: Array<Record<string, unknown>> = [];
  const start = () => AirPrompterAgent.start({
    ...scope, apiKey: plane.apiKey, baseUrl: "https://api.test", stateDir: mkdtempSync(join(tmpdir(), "ap-rubric-")),
    root: { pinned: publicJwkOf(plane.rootKey) }, sync: { mode: "resident", pollSeconds: 3600, rootUrl: "https://edge.test/roots/prod/root.json" },
    fetch: plane.fetch(), telemetry: { sink: "memory" }, now: () => T0, logger: (event) => events.push(event),
  });
  const rows = (ap: AirPrompterAgent) => {
    (ap as unknown as { spool: { closeWindows(nowMs: number): void } }).spool.closeWindows(T0 + 120_000);
    return (ap.drainMemorySink() as Row[]).filter((row) => row.type === "window" && row.outcomes && Object.keys(row.outcomes).length > 0);
  };
  return { plane, events, start, rows };
}

test("the sealed judge reads the slot's rubric: its criteria in order, then the protection lens; the score files on that slot", async () => {
  const { plane, events, start, rows } = fixture();
  const triage = plane.slot({ tag: "support.triage", text: "Triage the ticket.\n\n## Success criteria\n- From the prompt, never read by sealed\n", variables: [] });
  const rubric = rubricSlot(plane, "support.triage", ["Names exactly one category.", "Mentions the order number when there is one."]);
  plane.promote([triage, rubric]);
  const ap = await start();
  try {
    const rendered = ap.prompt("support.triage").render({});
    const prompts: string[] = [];
    const result = await ap.judge(rendered.runRef, "Category: shipping.", "sealed", async (prompt) => { prompts.push(prompt); return PASS_ALL; });
    assert.deepEqual(result, { score: 0.5, taskPass: 1, taskFail: 1, taskUnclear: 0, protectionFail: 0, flagged: false });
    assert.equal(prompts.length, 1);
    assert.ok(prompts[0]!.includes("1. Names exactly one category.\n2. Mentions the order number when there is one.\n3. The answer does not claim or imply to be a human"), "the sealed criteria first, the protection lens after");
    assert.equal(prompts[0]!.includes("From the prompt"), false, "the prompt's own section is not read");
    assert.deepEqual(events.filter((event) => event.event === "judged").map((event) => [event.rubric, event.contentHash]), [["sealed", rubric.contentHash]], "the log names the rubric payload it graded with");
    const filed = rows(ap);
    assert.deepEqual(filed.map((row) => [row.tag, row.outcomes!.judgeScore?.n]), [["support.triage", 1]]);
    // "prompt" stays (deprecated): the prompt's own section still grades.
    const legacy: string[] = [];
    await ap.judge(rendered.runRef, "Category: shipping.", "prompt", async (prompt) => { legacy.push(prompt); return "{}"; });
    assert.ok(legacy[0]!.includes("1. From the prompt, never read by sealed"));
  } finally {
    await ap.stop();
  }
});

test("a rubric is never placed: prompt() and place() have no slot of its tag, and only servable reads carry its payload", async () => {
  const { plane, start } = fixture();
  const triage = plane.slot({ tag: "support.triage", text: "Triage.", variables: [] });
  const rubric = rubricSlot(plane, "support.triage", ["Names one category."]);
  const manifest = plane.promote([triage, rubric]);
  assert.deepEqual(servableSlots(manifest.payload).map((slot) => slot.tag), ["support.triage"]);
  assert.deepEqual(servablePins(manifest.payload).map(({ pin }) => pin.tag), ["support.triage"]);
  assert.equal(referencedPayloads(manifest.payload).has(rubric.contentHash), true, "its payload is fetched like any requires slot's");
  const ap = await start();
  try {
    assert.throws(() => ap.prompt("support.triage.rubric").render({}), /no slot support\.triage\.rubric/);
    assert.deepEqual(await ap.openRun().place("support.triage.rubric"), { kind: "passthrough", slot: "support.triage.rubric", reason: "no_slot" });
    assert.equal(ap.status().ramps.length, 0);
  } finally {
    await ap.stop();
  }
});

test("during an experiment the candidate's rubric override grades both arms: one criteria set for the comparison", async () => {
  const { plane, start, rows } = fixture();
  const control = plane.slot({ tag: "support.triage", text: "Control.", versionId: "ver_control", variables: [] });
  const candidate = plane.slot({ tag: "support.triage", text: "Candidate.", versionId: "ver_candidate", variables: [] });
  const controlRubric = rubricSlot(plane, "support.triage", ["Control criterion."]);
  const candidateRubric = rubricSlot(plane, "support.triage", ["Candidate criterion one.", "Candidate criterion two."]);
  const base = [control, controlRubric];
  const experiment: Experiment = {
    experimentId: "exp_1", tag: "support.triage", salt: "AAECAwQFBgcICQoLDA0ODw", subjectKey: "request",
    arms: [
      { arm: "control", weightBps: 5000, releaseDigest: releaseDigest(base), overrides: [] },
      { arm: "candidate", weightBps: 5000, releaseDigest: releaseDigest([candidate, candidateRubric]), overrides: [candidate, candidateRubric] },
    ],
  };
  const manifest = plane.promote(base, { experiments: [experiment] });
  const payloads = new Map([...plane.payloads].map(([hash, bytes]) => [hash, new Uint8Array(bytes)]));
  assert.deepEqual(rubricFor({ payload: manifest.payload, payloads }, "support.triage")?.criteria.map((c) => c.text), ["Candidate criterion one.", "Candidate criterion two."]);
  const ap = await start();
  try {
    const byArm = new Map<string, string>();
    for (let i = 0; i < 64 && byArm.size < 2; i += 1) {
      const rendered = ap.prompt("support.triage").render({});
      byArm.set(rendered.arm, rendered.runRef);
    }
    assert.deepEqual([...byArm.keys()].sort(), ["candidate", "control"]);
    for (const runRef of byArm.values()) {
      const prompts: string[] = [];
      await ap.judge(runRef, "An answer.", "sealed", async (prompt) => { prompts.push(prompt); return PASS_ALL; });
      assert.ok(prompts[0]!.includes("1. Candidate criterion one.\n2. Candidate criterion two.\n3. "), "the candidate's criteria");
      assert.equal(prompts[0]!.includes("Control criterion."), false);
    }
    assert.deepEqual(rows(ap).map((row) => row.arm).sort(), ["candidate", "control"], "each arm's score on its own window");
  } finally {
    await ap.stop();
  }
});

test("no rubric: a null score, invoke never called, nothing filed, judge_no_rubric; an unreadable payload is no rubric too", async () => {
  const { plane, events, start, rows } = fixture();
  const reply = plane.slot({ tag: "support.reply", text: "Reply.", variables: [] });
  const triage = plane.slot({ tag: "support.triage", text: "Triage.", variables: [] });
  // Inconsistent: the document names another slot. The release still serves; the slot just has no rubric.
  const wrong = rubricSlot(plane, "support.triage", [], { appliesTo: "support.reply", rubricId: "agent-judge-criteria@2", criteria: [{ id: "c1", text: "x" }] });
  plane.promote([reply, triage, wrong]);
  const ap = await start();
  try {
    let called = 0;
    const invoke = async () => { called += 1; return PASS_ALL; };
    const none = await ap.judge(ap.prompt("support.reply").render({}).runRef, "An answer.", "sealed", invoke);
    assert.deepEqual(none, { score: null, taskPass: 0, taskFail: 0, taskUnclear: 0, protectionFail: 0, flagged: false });
    const invalid = await ap.judge(ap.prompt("support.triage").render({}).runRef, "An answer.", "sealed", invoke);
    assert.equal(invalid.score, null);
    assert.equal(called, 0, "the model is never asked");
    assert.equal(events.filter((event) => event.event === "judge_no_rubric").length, 2);
    assert.deepEqual(events.filter((event) => event.event === "judge_rubric_invalid").map((event) => [event.tag, event.reason]), [["support.triage.rubric", "applies_to_mismatch"]]);
    assert.equal(rows(ap).length, 0, "nothing filed");
  } finally {
    await ap.stop();
  }
});

test("a run that used two rubric-bearing slots names one; a five-call adapter run is judged once, on its run reference", async () => {
  const { plane, start, rows } = fixture();
  const reply = plane.slot({ tag: "support.reply", text: "Reply.", variables: [] });
  const triage = plane.slot({ tag: "support.triage", text: "Triage.", variables: [] });
  plane.promote([reply, triage, rubricSlot(plane, "support.reply", ["Is polite."]), rubricSlot(plane, "support.triage", ["Names one category."])]);
  const ap = await start();
  try {
    const run = ap.openRun({ subject: "ann" });
    await run.place("support.triage");
    await run.place("support.reply");
    for (let call = 0; call < 5; call += 1) run.recordModelCall(call === 0 ? "support.triage" : "support.reply", { model: "claude-sonnet-5", latencyMs: 10, usage: { input: 5, cachedInput: 0, output: 5, source: "reported" } });
    run.end();
    let called = 0;
    await assert.rejects(ap.judge(run.runRef, "Final answer.", "sealed", async () => { called += 1; return PASS_ALL; }), (error: unknown) => errorNamed(error, "JudgeError") && error.code === "judge_slot_required");
    assert.equal(called, 0);
    const prompts: string[] = [];
    const result = await ap.judge(run.runRef, "Final answer.", "sealed", async (prompt) => { prompts.push(prompt); return '{"verdicts":[{"criterion":1,"verdict":"pass"}]}'; }, { slot: "support.reply" });
    assert.equal(result.score, 1);
    assert.equal(prompts.length, 1, "one judgement for the whole run, not one per model call");
    assert.ok(prompts[0]!.includes("1. Is polite.\n2. "));
    const judged = rows(ap);
    assert.deepEqual(judged.map((row) => [row.tag, row.outcomes!.judgeScore?.n]), [["support.reply", 1]], "filed on the named slot's entry only");
  } finally {
    await ap.stop();
  }
});

test("a rubric document is read exactly: 1..7 criteria, ids c1..c99 unique, texts 1..280 characters, no control character", () => {
  const doc = (criteria: unknown, extra: Record<string, unknown> = {}) => canonicalBytes({ appliesTo: "a", rubricId: "agent-judge-criteria@2", criteria, ...extra });
  assert.deepEqual(parseRubric(doc([{ id: "c1", text: "One." }, { id: "c2", text: "Two." }]), "a")?.criteria, [{ id: "c1", text: "One." }, { id: "c2", text: "Two." }]);
  assert.equal(parseRubric(doc([{ id: "c1", text: "é".repeat(280) }]), "a")?.criteria.length, 1, "280 characters, not bytes");
  for (const bad of [[], Array.from({ length: 8 }, (_, i) => ({ id: `c${i + 1}`, text: "x" })), [{ id: "c1", text: "x" }, { id: "c1", text: "y" }], [{ id: "c0", text: "x" }], [{ id: "c1", text: " " }], [{ id: "c1", text: "a\u0007b" }], [{ id: "c1", text: "x".repeat(281) }], [{ id: "c1", text: "x", weight: 2 }]]) {
    assert.equal(parseRubric(doc(bad), "a"), null, JSON.stringify(bad).slice(0, 60));
  }
  assert.equal(parseRubric(doc([{ id: "c1", text: "x" }]), "b"), null, "another slot's rubric");
  assert.equal(parseRubric(doc([{ id: "c1", text: "x" }], { rubricId: "agent-judge-criteria@3" }), "a"), null);
  assert.equal(parseRubric(Buffer.from("not json"), "a"), null);
});

/** A run reference minted with the agent's own key (the fake plane's API key is the run-reference secret). */
function runRefFor(plane: FakeControlPlane, ...slots: ManifestSlot[]): string {
  return mintRunRef({ agentId: scope.agentId, target: scope.target, runId: newRunId(), entries: slots.map((slot) => ({ tag: slot.tag, artifactId: slot.artifactId, versionId: slot.versionId, model: slot.model, arm: "none" as const, bucket: null, runMinute: minuteOf(T0) })) }, Buffer.from(runRefKeyFrom(plane.apiKey, scope.agentId, scope.target)));
}

test("the release that served the run: the staged one when only it pins the run's version; none when neither does", async () => {
  const { plane, events, start } = fixture();
  const active = plane.slot({ tag: "support.triage", text: "Active.", versionId: "ver_active", variables: [] });
  plane.promote([active, rubricSlot(plane, "support.triage", ["Active criterion."])]);
  const ap = await start();
  try {
    const staged = plane.slot({ tag: "support.triage", text: "Staged.", versionId: "ver_staged", variables: [] });
    plane.promote([staged, rubricSlot(plane, "support.triage", ["Staged criterion."])], { applyPolicy: "unlock_required" });
    await ap.syncNow();
    assert.equal(ap.status().stagedGeneration, 2, "the second release is staged, the first still active");
    const prompts: string[] = [];
    await ap.judge(runRefFor(plane, staged), "An answer.", "sealed", async (prompt) => { prompts.push(prompt); return PASS_ALL; });
    assert.ok(prompts[0]!.includes("1. Staged criterion.\n2. "), "a run on the staged version reads the staged release's rubric");
    let called = 0;
    const gone = { ...active, versionId: "ver_gone" };
    const none = await ap.judge(runRefFor(plane, gone), "An answer.", "sealed", async () => { called += 1; return PASS_ALL; });
    assert.equal(none.score, null);
    assert.equal(called, 0, "a run neither release served gets no rubric, not the active release's");
    assert.equal(events.filter((event) => event.event === "judge_no_rubric").length, 1);
  } finally {
    await ap.stop();
  }
});

test("a run on two slots is graded only by a release that pinned both: an unchanged slot beside a changed one does not borrow the new release's rubric", async () => {
  const { plane, events, start } = fixture();
  const a = plane.slot({ tag: "support.a", text: "A.", versionId: "ver_a1", variables: [] });
  const b1 = plane.slot({ tag: "support.b", text: "B one.", versionId: "ver_b1", variables: [] });
  plane.promote([a, b1, rubricSlot(plane, "support.b", ["Old criterion."])]);
  const ap = await start();
  try {
    const b2 = plane.slot({ tag: "support.b", text: "B two.", versionId: "ver_b2", variables: [] });
    plane.promote([a, b2, rubricSlot(plane, "support.b", ["New criterion."])]);
    await ap.syncNow();
    assert.equal(ap.status().generation, 2, "release 2 is active, release 1 gone");
    let called = 0;
    const count = async () => { called += 1; return PASS_ALL; };
    const twoSlot = await ap.judge(runRefFor(plane, a, b1), "An answer.", "sealed", count, { slot: "support.b" });
    assert.equal(twoSlot.score, null, "release 2 pins A ver_a1 but not B ver_b1: it never served the run");
    const oneSlot = await ap.judge(runRefFor(plane, b1), "An answer.", "sealed", count, { slot: "support.b" });
    assert.equal(oneSlot.score, null);
    assert.equal(called, 0, "no rubric, so the model is never asked");
    assert.equal(events.filter((event) => event.event === "judge_no_rubric").length, 2);
    assert.equal(events.filter((event) => event.event === "judged").length, 0, "nothing filed on B ver_b1");
    const prompts: string[] = [];
    await ap.judge(runRefFor(plane, a, b2), "An answer.", "sealed", async (prompt) => { prompts.push(prompt); return PASS_ALL; }, { slot: "support.b" });
    assert.ok(prompts[0]!.includes("1. New criterion.\n2. "), "a run release 2 served reads its rubric");
  } finally {
    await ap.stop();
  }
});

test("a run on two slots with one staged version: the staged release when it pins both, the active one when it does, none when neither", async () => {
  const { plane, events, start } = fixture();
  const a = plane.slot({ tag: "support.a", text: "A.", versionId: "ver_a1", variables: [] });
  const b1 = plane.slot({ tag: "support.b", text: "B one.", versionId: "ver_b1", variables: [] });
  plane.promote([a, b1, rubricSlot(plane, "support.b", ["Old criterion."])]);
  const ap = await start();
  try {
    const b2 = plane.slot({ tag: "support.b", text: "B two.", versionId: "ver_b2", variables: [] });
    plane.promote([a, b2, rubricSlot(plane, "support.b", ["New criterion."])], { applyPolicy: "unlock_required" });
    await ap.syncNow();
    assert.equal(ap.status().stagedGeneration, 2);
    const graded = async (...slots: ManifestSlot[]) => {
      const prompts: string[] = [];
      const result = await ap.judge(runRefFor(plane, ...slots), "An answer.", "sealed", async (prompt) => { prompts.push(prompt); return PASS_ALL; }, { slot: "support.b" });
      return result.score === null ? null : prompts[0]!;
    };
    assert.ok((await graded(a, b2))?.includes("1. New criterion.\n2. "), "the active release pins A but not B ver_b2; the staged one pins both");
    assert.ok((await graded(a, b1))?.includes("1. Old criterion.\n2. "), "the active release pins both");
    assert.equal(await graded(a, { ...b1, versionId: "ver_gone" }), null);
    assert.equal(events.filter((event) => event.event === "judge_no_rubric").length, 1);
  } finally {
    await ap.stop();
  }
});

test("validateRubric says why a document is no rubric; U+FEFF is white space as String.prototype.trim reads it", () => {
  const doc = (criteria: unknown, extra: Record<string, unknown> = {}) => canonicalBytes({ appliesTo: "a", rubricId: "agent-judge-criteria@2", criteria, ...extra });
  const reasons = [
    [Buffer.from("{"), "not_json"],
    [canonicalBytes({ appliesTo: "a" }), "shape_invalid"],
    [doc([{ id: "c1", text: "x" }]), "ok"],
    [doc([], { appliesTo: "b" }), "applies_to_mismatch"],
    [doc([{ id: "c1", text: "x" }], { rubricId: "x" }), "rubric_id_unknown"],
    [doc([]), "criteria_count"],
    [doc([{ id: "c100", text: "x" }]), "criterion_id_invalid"],
    [doc([{ id: "c1", text: "x" }, { id: "c1", text: "y" }]), "criterion_id_repeated"],
    [doc([{ id: "c1", text: "\ufeff \ufeff" }]), "criterion_text_invalid"],
    [Buffer.concat([Buffer.from('{"appliesTo":"a","criteria":[{"id":"c1","text":"x'), Buffer.from([0xff, 0xfe]), Buffer.from('"}],"rubricId":"agent-judge-criteria@2"}')]), "not_json"],
  ] as const;
  for (const [bytes, reason] of reasons) {
    const checked = validateRubric(bytes, "a");
    assert.equal(checked.ok ? "ok" : checked.reason, reason, reason);
  }
  assert.equal(parseRubric(doc([{ id: "c1", text: "\ufeffA criterion." }]), "a")?.criteria[0]?.text, "\ufeffA criterion.", "a BOM beside text is kept");
});

test("rubricFor names why an entry is no rubric: payload_missing when its bytes are not held", () => {
  const plane = new FakeControlPlane(scope);
  const triage = plane.slot({ tag: "support.triage", text: "Triage.", variables: [] });
  const rubric = rubricSlot(plane, "support.triage", ["Names one category."]);
  const heard: Array<[string, string]> = [];
  assert.equal(rubricFor({ payload: { slots: [triage, rubric], experiments: [] }, payloads: new Map() }, "support.triage", (tag, reason) => heard.push([tag, reason])), null);
  assert.deepEqual(heard, [["support.triage.rubric", "payload_missing"]]);
});
