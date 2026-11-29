/**
 * Signed per-slot variant rules (protocol 4.4.0, AIR-2223): the shared vectors through `resolveVariant`, the digest,
 * the manifest checks, and the runtime end to end over the fake control plane: a variant's payload is fetched and
 * served through the real store, a run reads its tags once per slot and keeps the variant, late tags reach a later
 * slot only, and process tags < `RunInput.tags` < `setTags`.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createRequire } from "node:module";

import { Ajv2020 } from "ajv/dist/2020.js";

import { AirPrompterAgent } from "../packages/sdk/src/agent.js";
import { resolveVariant, servablePins } from "../packages/sdk/src/core/protocol/assignment.js";
import { publicJwkOf, referencedPayloads, optionalPayloads, releaseDigest, verifyManifest } from "../packages/sdk/src/core/protocol/trust.js";
import type { Experiment, Manifest, ManifestSlot, SlotVariant } from "../packages/sdk/src/core/protocol/types.js";
import { FakeControlPlane } from "../packages/sdk/src/core/testing/index.js";
import { requiredModelsMissing } from "../packages/sdk/src/sync/sync/loop.js";

const addFormats = createRequire(import.meta.url)("ajv-formats").default as (ajv: Ajv2020) => void;
const protocolPath = (path: string) => new URL(`../../protocol/${path}`, import.meta.url);
const scope = { organizationId: "org_1", agentId: "agt_variants", target: "prod" as const };
const TAG = "support.reply";
const OTHER = "support.classify";
const CAPS = ["variant_rules"];

function fixture(processTags?: Readonly<Record<string, string>>) {
  const plane = new FakeControlPlane(scope);
  const start = () => AirPrompterAgent.start({
    ...scope, apiKey: plane.apiKey, baseUrl: "https://api.test", stateDir: mkdtempSync(join(tmpdir(), "ap-variants-")),
    root: { pinned: publicJwkOf(plane.rootKey) }, sync: { mode: "resident", pollSeconds: 3600, rootUrl: "https://edge.test/roots/prod/root.json" },
    fetch: plane.fetch(), telemetry: { sink: "memory" }, ...(processTags ? { tags: processTags } : {}),
  });
  const slotOf = (tag: string, text: string, versionId: string, extra: Partial<ManifestSlot> = {}) => ({ ...plane.slot({ tag, text, versionId, variables: [] }), ...extra });
  const rule = (variantId: string, when: SlotVariant["when"], pin: ManifestSlot): SlotVariant => ({ variantId, when, pin });
  return { plane, start, slotOf, rule };
}
const textOf = (placed: { kind: string; instructions?: string }) => (placed.kind === "approved" ? placed.instructions : `(${placed.kind})`);

test("variants.json: every case through resolveVariant, at least 30", () => {
  const file = JSON.parse(readFileSync(protocolPath("vectors/variants.json"), "utf8")) as { cases: Array<{ name: string; slot: ManifestSlot; tags: Record<string, string>; capabilities?: string[]; expect: { variantId: string; versionId: string } }> };
  assert.ok(file.cases.length >= 30);
  for (const c of file.cases) {
    const chosen = resolveVariant(c.slot, c.tags, new Set(c.capabilities ?? []));
    assert.deepEqual({ variantId: chosen.variantId, versionId: chosen.pin.versionId }, c.expect, c.name);
  }
});

test("the digest: variants enter only when present, in rule order, and a slot without them keeps its digest", () => {
  const { slotOf, rule } = fixture();
  const base = slotOf(TAG, "Reply", "ver_1");
  const v7 = slotOf(TAG, "Reply for enterprise", "ver_7");
  const v9 = slotOf(TAG, "Reply for the young", "ver_9");
  const rules = [rule("enterprise", { key: "plan", is: "enterprise" }, v7), rule("young", { key: "age_band", range: { gte: 18, lt: 25 } }, v9)];
  assert.notEqual(releaseDigest([{ ...base, variants: rules }]), releaseDigest([base]));
  assert.notEqual(releaseDigest([{ ...base, variants: rules }]), releaseDigest([{ ...base, variants: [...rules].reverse() }]), "order is the rule");
  assert.equal(releaseDigest([{ ...base, variants: undefined } as unknown as ManifestSlot]), releaseDigest([base]), "an undefined member is absent");
  const file = JSON.parse(readFileSync(protocolPath("vectors/manifest-verify.json"), "utf8")) as { digests: Array<{ name: string; slots: ManifestSlot[]; releaseDigest: string }> };
  const withVariants = file.digests.filter((c) => c.slots.some((slot) => slot.variants));
  assert.ok(withVariants.length >= 1);
  for (const c of withVariants) assert.equal(releaseDigest(c.slots), c.releaseDigest, c.name);
});

test("the manifest checks: malformed rules refuse the manifest, an unreadable when does not, and the schema agrees", async () => {
  const { plane, slotOf, rule } = fixture();
  const base = slotOf(TAG, "Reply", "ver_1");
  const v7 = slotOf(TAG, "Reply for enterprise", "ver_7");
  const when = { key: "plan", is: "enterprise" };
  const verify = (manifest: Manifest) => verifyManifest({ manifest, root: plane.root, now: new Date().toISOString(), scope, storedGeneration: 0, payloads: null });
  const reason = (slot: ManifestSlot, extra: Parameters<FakeControlPlane["promote"]>[1] = {}) => {
    const verdict = verify(plane.promote([slot], { requiredCapabilities: CAPS, ...extra }));
    return verdict.ok ? "ok" : verdict.reason;
  };
  assert.equal(reason({ ...base, variants: [rule("enterprise", when, v7)] }), "ok");
  assert.equal(reason({ ...base, variants: [rule("later", { key: "plan", later: "x" } as never, v7)] }), "ok", "a when this reader cannot read is not malformed");
  assert.equal(reason({ ...base, variants: [rule("default", when, v7)] }), "protocol_unsupported", "default is reserved");
  assert.equal(reason({ ...base, variants: [rule("Upper", when, v7)] }), "protocol_unsupported", "the id grammar");
  assert.equal(reason({ ...base, variants: [rule("a", when, v7), rule("a", when, v7)] }), "protocol_unsupported", "ids are unique");
  assert.equal(reason({ ...base, variants: [rule("a", when, { ...v7, tag: OTHER })] }), "protocol_unsupported", "the pin is the slot's tag");
  assert.equal(reason({ ...base, variants: [rule("a", when, { ...v7, kind: "workflow" })] }), "protocol_unsupported", "the pin is the slot's kind");
  assert.equal(reason({ ...base, variants: [rule("a", when, { ...v7, variants: [rule("b", when, v7)] })] }), "protocol_unsupported", "no nesting");
  assert.equal(reason({ ...base, variants: [] }), "protocol_unsupported", "one rule at least");
  assert.equal(reason({ ...base, variants: Array.from({ length: 17 }, (_, i) => rule(`r${i}`, when, v7)) }), "protocol_unsupported", "sixteen at most");
  assert.equal(reason({ ...base, variants: [{ ...rule("a", when, v7), weight: 1 } as SlotVariant] }), "protocol_unsupported", "a rule has three members");
  const experiment: Experiment = { experimentId: "exp_1", tag: TAG, salt: "AAECAwQFBgcICQoLDA0ODw", subjectKey: "request", arms: [{ arm: "control", weightBps: 5000, releaseDigest: releaseDigest([base]), overrides: [] }, { arm: "candidate", weightBps: 5000, releaseDigest: releaseDigest([v7]), overrides: [{ ...v7, variants: [rule("a", when, v7)] }] }] };
  assert.equal(reason(base, { experiments: [experiment] }), "protocol_unsupported", "never on an arm override");
  assert.equal(verify(plane.promote([{ ...base, variants: [rule("enterprise", when, v7)] }])).ok, true, "variants without variant_rules: the schema refuses the writer's slip; a reader that can read the rules serves them");

  const ajv = new Ajv2020({ strict: true, strictRequired: false, allErrors: true, allowUnionTypes: true });
  addFormats(ajv);
  let manifestId = "";
  for (const file of readdirSync(protocolPath("schemas")).filter((name) => name.endsWith(".schema.json"))) {
    const schema = JSON.parse(readFileSync(new URL(file, protocolPath("schemas/")), "utf8")) as { $id: string };
    ajv.addSchema(schema);
    if (file === "manifest.schema.json") manifestId = schema.$id;
  }
  const validate = ajv.getSchema(manifestId)!;
  const promoted = plane.promote([{ ...base, variants: [rule("enterprise", when, v7)] }], { requiredCapabilities: CAPS });
  assert.equal(validate(promoted), true, JSON.stringify(validate.errors));
  assert.equal(validate(plane.promote([{ ...base, variants: [rule("enterprise", when, v7)] }])), false, "the schema asks for variant_rules");
});

test("every walker visits variant pins: payloads, required models, optional payloads, the pin walk", () => {
  const { plane, slotOf, rule } = fixture();
  const base = slotOf(TAG, "Reply", "ver_1");
  const v7 = slotOf(TAG, "Reply for enterprise", "ver_7", { model: "gpt-5", modelRequired: true });
  const future = slotOf(TAG, "Reply from the future", "ver_8", { requires: ["later_slots"] });
  const payload = plane.promote([{ ...base, variants: [rule("enterprise", { key: "plan", is: "enterprise" }, v7), rule("future", { key: "plan", is: "later" }, future)] }], { requiredCapabilities: CAPS }).payload;
  assert.deepEqual([...referencedPayloads(payload).keys()].sort(), [base.contentHash, v7.contentHash].sort(), "a servable variant pin is referenced; one whose requires is unmet is not");
  assert.deepEqual([...optionalPayloads(payload)], [future.contentHash], "a variant pin with requires is a position");
  assert.deepEqual(requiredModelsMissing(payload, ["claude-sonnet-5"]), ["gpt-5"]);
  assert.deepEqual(servablePins(payload).map(({ pin, arm }) => `${pin.versionId}@${arm}`), ["ver_1@none", "ver_7@none"]);
});

test("a release with one variant is pulled through the store and the variant's text is served (its payload was fetched)", async () => {
  const { plane, start, slotOf, rule } = fixture();
  const base = slotOf(TAG, "Reply politely.", "ver_1");
  const v7 = slotOf(TAG, "Reply as an enterprise account manager.", "ver_7");
  plane.promote([{ ...base, variants: [rule("enterprise", { key: "plan", in: ["enterprise", "business"] }, v7)] }], { requiredCapabilities: CAPS });
  const ap = await start();
  try {
    assert.ok(plane.requests.some((url) => url.includes(v7.contentHash.slice("sha256:".length)) || url.includes(encodeURIComponent(v7.contentHash))), "the variant's payload was fetched");
    assert.equal(ap.prompt(TAG, { tags: { plan: "business" } }).render({}).text, "Reply as an enterprise account manager.");
    assert.equal(ap.prompt(TAG, { tags: { plan: "free" } }).render({}).text, "Reply politely.");
    assert.equal(ap.prompt(TAG).render({}).text, "Reply politely.", "no tags: the slot's own pin");
    const rendered = ap.prompt(TAG, { tags: { plan: "enterprise" } }).render({});
    assert.deepEqual([rendered.versionId, rendered.arm], ["ver_7", "none"]);
  } finally {
    await ap.stop();
  }
});

test("a run with a matching RunInput.tags gets the variant on every place; a later setTags never moves it", async () => {
  const { plane, start, slotOf, rule } = fixture();
  const base = slotOf(TAG, "Reply politely.", "ver_1");
  const v7 = slotOf(TAG, "Reply as an enterprise account manager.", "ver_7");
  plane.promote([{ ...base, variants: [rule("enterprise", { key: "plan", is: "enterprise" }, v7)] }], { requiredCapabilities: CAPS });
  const ap = await start();
  try {
    await ap.run({ subject: "ann", tags: { plan: "enterprise" } }, async (run) => {
      assert.equal(textOf(await run.place(TAG)), "Reply as an enterprise account manager.");
      run.setTags({ plan: "free" });
      assert.equal(textOf(await run.place(TAG)), "Reply as an enterprise account manager.", "pinned for the run");
      assert.equal(ap.prompt(TAG).render({}).text, "Reply as an enterprise account manager.", "the direct path inside the run serves the run's pin");
    });
    await ap.run({ subject: "ann", tags: { plan: "free" } }, async (run) => {
      assert.equal(textOf(await run.place(TAG)), "Reply politely.", "the next run reads its own tags");
    });
  } finally {
    await ap.stop();
  }
});

test("setTags before a second slot's first place picks that slot's variant, and the first slot does not move", async () => {
  const { plane, start, slotOf, rule } = fixture();
  const classify = slotOf(OTHER, "Classify.", "ver_c1");
  const classifyBilling = slotOf(OTHER, "Classify billing.", "ver_c2");
  const reply = slotOf(TAG, "Reply politely.", "ver_1");
  const replyBilling = slotOf(TAG, "Reply about the invoice.", "ver_7");
  const billing = { key: "intent", is: "billing" };
  plane.promote([{ ...classify, variants: [rule("billing", billing, classifyBilling)] }, { ...reply, variants: [rule("billing", billing, replyBilling)] }], { requiredCapabilities: CAPS });
  const ap = await start();
  try {
    await ap.run({ subject: "ann" }, async (run) => {
      assert.equal(textOf(await run.place(OTHER)), "Classify.", "no intent yet");
      run.setTags({ intent: "billing" });
      assert.equal(textOf(await run.place(TAG)), "Reply about the invoice.", "the late tag reaches the later slot's rule");
      assert.equal(textOf(await run.place(OTHER)), "Classify.", "the first slot's pin does not move");
    });
  } finally {
    await ap.stop();
  }
});

test("process tags < RunInput.tags < setTags: the later wins, read once at the slot's first place", async () => {
  const { plane, start, slotOf, rule } = fixture({ plan: "free", region: "eu-west-1" });
  const base = slotOf(TAG, "Base.", "ver_1");
  const free = slotOf(TAG, "Free.", "ver_2");
  const business = slotOf(TAG, "Business.", "ver_3");
  const enterprise = slotOf(TAG, "Enterprise.", "ver_4");
  const plan = (value: string) => ({ all: [{ key: "plan", is: value }, { key: "region", is: "eu-west-1" }] });
  plane.promote([{ ...base, variants: [rule("enterprise", plan("enterprise"), enterprise), rule("business", plan("business"), business), rule("free", plan("free"), free)] }], { requiredCapabilities: CAPS });
  const ap = await start();
  try {
    assert.equal(await ap.run({}, async (run) => textOf(await run.place(TAG))), "Free.", "process tags alone");
    assert.equal(await ap.run({ tags: { plan: "business" } }, async (run) => textOf(await run.place(TAG))), "Business.", "RunInput.tags over process tags; the process region still applies");
    assert.equal(await ap.run({ tags: { plan: "business" } }, async (run) => {
      run.setTags({ plan: "enterprise" });
      return textOf(await run.place(TAG));
    }), "Enterprise.", "setTags over RunInput.tags");
  } finally {
    await ap.stop();
  }
});

test("a chosen variant takes no experiment arm for its slot; with no match the experiment applies as before", async () => {
  const { plane, start, slotOf, rule } = fixture();
  const base = slotOf(TAG, "Control.", "ver_1");
  const candidate = slotOf(TAG, "Candidate.", "ver_2");
  const v7 = slotOf(TAG, "Enterprise.", "ver_7");
  const slot = { ...base, variants: [rule("enterprise", { key: "plan", is: "enterprise" }, v7)] };
  const experiment: Experiment = { experimentId: "exp_1", tag: TAG, salt: "AAECAwQFBgcICQoLDA0ODw", subjectKey: "request", arms: [{ arm: "control", weightBps: 0, releaseDigest: releaseDigest([slot]), overrides: [] }, { arm: "candidate", weightBps: 10_000, releaseDigest: releaseDigest([candidate]), overrides: [candidate] }] };
  plane.promote([slot], { requiredCapabilities: CAPS, experiments: [experiment] });
  const ap = await start();
  try {
    const matched = ap.prompt(TAG, { tags: { plan: "enterprise" } }).render({});
    assert.deepEqual([matched.text, matched.arm], ["Enterprise.", "none"]);
    const unmatched = ap.prompt(TAG, { tags: { plan: "free" } }).render({});
    assert.deepEqual([unmatched.text, unmatched.arm], ["Candidate.", "candidate"]);
  } finally {
    await ap.stop();
  }
});

test("a variant pin's own output checks run on its output, not the slot's", async () => {
  const { plane, start, slotOf, rule } = fixture();
  const base = slotOf(TAG, "Answer in JSON.", "ver_1", { outputChecks: [{ kind: "length", name: "short", maxTokens: 1 }] });
  const v7 = slotOf(TAG, "Answer at length.", "ver_7", { outputChecks: [{ kind: "length", name: "long", minTokens: 1 }] });
  plane.promote([{ ...base, variants: [rule("enterprise", { key: "plan", is: "enterprise" }, v7)] }], { requiredCapabilities: CAPS });
  const ap = await start();
  try {
    const rendered = ap.prompt(TAG, { tags: { plan: "enterprise" } }).render({});
    const outcome = ap.checks(rendered, "A long and thorough answer.", { outputTokens: 6, record: false });
    assert.deepEqual(outcome.results.map((result) => result.name), ["long"]);
  } finally {
    await ap.stop();
  }
});

test("checks follow the variant chosen, not its version: a variant that keeps the slot's version runs its own checks", async () => {
  const { plane, start, slotOf, rule } = fixture();
  const base = slotOf(TAG, "Answer.", "ver_1", { outputChecks: [{ kind: "length", name: "short", maxTokens: 1 }] });
  const sameVersion = { ...base, model: "gpt-5", outputChecks: [{ kind: "length" as const, name: "long", minTokens: 1 }] };
  const sameVersionToo = { ...base, model: "gpt-5-mini", outputChecks: [{ kind: "length" as const, name: "longer", minTokens: 2 }] };
  plane.promote([{ ...base, variants: [rule("first", { key: "plan", is: "pro" }, sameVersion), rule("second", { key: "plan", is: "enterprise" }, sameVersionToo)] }], { requiredCapabilities: CAPS });
  const ap = await start();
  try {
    const names = (rendered: Parameters<AirPrompterAgent["checks"]>[0]) => ap.checks(rendered, "A long answer.", { outputTokens: 3, record: false }).results.map((result) => result.name);
    const second = ap.prompt(TAG, { tags: { plan: "enterprise" } }).render({});
    assert.deepEqual([second.versionId, second.model, second.variantId], ["ver_1", "gpt-5-mini", "second"]);
    assert.deepEqual(names(second), ["longer"], "two variants sharing a version: the one served");
    assert.deepEqual(names(ap.prompt(TAG, { tags: { plan: "pro" } }).render({})), ["long"]);
    assert.deepEqual(names(ap.prompt(TAG, { tags: { plan: "free" } }).render({})), ["short"], "no variant: the slot's own");
    await ap.run({ subject: "ann", tags: { plan: "enterprise" } }, async (run) => {
      await run.place(TAG);
      run.recordModelCall(TAG, { model: "gpt-5-mini", latencyMs: 1, usage: { input: 1, cachedInput: 0, output: 3, source: "reported" }, outputText: "A long answer." });
    });
    (ap as unknown as { spool: { closeWindows(nowMs: number): void } }).spool.closeWindows(Date.now() + 120_000);
    const rows = (ap.drainMemorySink() as Array<{ tag?: string; count?: number; checks?: { passed: number; failed: number } }>).filter((row) => row.tag === TAG && (row.count ?? 0) > 0);
    assert.deepEqual(rows.map((row) => row.checks), [{ passed: 1, failed: 0 }], "the run's row counts the variant's one check");
  } finally {
    await ap.stop();
  }
});

test("a run served by a variant is out of the experiment: its freeze stops only runs on the slot's own pin", async () => {
  const { plane, start, slotOf, rule } = fixture();
  const base = slotOf(TAG, "Control.", "ver_1");
  const candidate = slotOf(TAG, "Candidate.", "ver_2");
  const slot = { ...base, variants: [rule("enterprise", { key: "plan", is: "enterprise" }, slotOf(TAG, "Enterprise.", "ver_7"))] };
  const experiment: Experiment = { experimentId: "exp_1", tag: TAG, salt: "AAECAwQFBgcICQoLDA0ODw", subjectKey: "request", arms: [{ arm: "control", weightBps: 5000, releaseDigest: releaseDigest([slot]), overrides: [] }, { arm: "candidate", weightBps: 5000, releaseDigest: releaseDigest([candidate]), overrides: [candidate] }] };
  const freeze = (["control", "candidate"] as const).map((arm) => ({ kind: "disable" as const, scope: "arm" as const, arm, experimentId: "exp_1", issuedAt: new Date().toISOString() }));
  plane.promote([slot], { requiredCapabilities: CAPS, experiments: [experiment], directives: freeze });
  const ap = await start();
  try {
    assert.equal(ap.prompt(TAG, { tags: { plan: "enterprise" } }).render({}).text, "Enterprise.", "the variant serves through the freeze");
    assert.throws(() => ap.prompt(TAG, { tags: { plan: "free" } }).render({}), (error: Error) => error.name === "RenderRefusedError", "the slot's own pin is frozen");
    await ap.run({ tags: { plan: "enterprise" } }, async (run) => assert.equal(textOf(await run.place(TAG)), "Enterprise."));
    await ap.run({ tags: { plan: "free" } }, async (run) => assert.equal((await run.place(TAG)).kind, "passthrough"));
  } finally {
    await ap.stop();
  }
});

test("the variables report merges a slot's and its variants' needs under one entry", async () => {
  const { plane, start, slotOf, rule } = fixture();
  const base = slotOf(TAG, "Hello {{name}}", "ver_1", { variables: [{ name: "name", required: true, trust: "operator" }] });
  const v7 = slotOf(TAG, "Hello {{name}} at {{company}}", "ver_7", { variables: [{ name: "company", required: true, trust: "operator" }, { name: "name", required: true, trust: "operator" }] });
  plane.promote([{ ...base, variants: [rule("enterprise", { key: "plan", is: "enterprise" }, v7)] }], { requiredCapabilities: CAPS });
  const ap = await start();
  try {
    assert.deepEqual(ap.status().variables.unsourced, [{ tag: TAG, arm: "none", names: ["name", "company"] }], "the slot's own first, then what a variant adds");
  } finally {
    await ap.stop();
  }
});

test("a re-place after a disabled arm reads the tags of the slot's first place, never a later setTags", async () => {
  const { plane, start, slotOf } = fixture();
  const base = slotOf(TAG, "Control.", "ver_1");
  const candidate = slotOf(TAG, "Candidate.", "ver_2");
  const selector = { mode: "when" as const, when: { key: "plan", is: "pro" } };
  const audience = { audienceId: "aud_AAAAAAAAAAAAAAAAAAAAAA", selector };
  const experiment: Experiment = { experimentId: "exp_1", tag: TAG, salt: "AAECAwQFBgcICQoLDA0ODw", subjectKey: "request", audience, arms: [{ arm: "control", weightBps: 0, releaseDigest: releaseDigest([base]), overrides: [] }, { arm: "candidate", weightBps: 10_000, releaseDigest: releaseDigest([candidate]), overrides: [candidate] }] };
  const observations = [{ ...audience, tag: TAG, observeFrom: "2026-01-01T00:00:00Z" }];
  plane.promote([base], { experiments: [experiment], observations });
  const ap = await start();
  try {
    await ap.run({ subject: "ann", tags: { plan: "pro" } }, async (run) => {
      assert.equal(ap.prompt(TAG).render({}).arm, "candidate");
      run.setTags({ plan: "free" });
      plane.promote([base], { experiments: [experiment], observations, directives: [{ kind: "disable", scope: "arm", arm: "candidate", experimentId: "exp_1", issuedAt: new Date().toISOString() }] });
      await ap.syncNow();
      // With the late tag the run would be outside the audience (arm none); with its first-place tags it stays in and re-places to control.
      assert.equal(ap.prompt(TAG).render({}).arm, "control");
    });
  } finally {
    await ap.stop();
  }
});
