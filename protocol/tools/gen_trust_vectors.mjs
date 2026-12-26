#!/usr/bin/env node
// Generates protocol/vectors/manifest-verify.json from the private keys
// embedded below: real ES256 signatures over real canonical bytes, one case
// per refusal in trust-chain.md plus the accept cases. Keys are test keys and
// nothing else; they were generated once and are committed so the documents
// are reproducible (signatures still vary per run — ECDSA is randomised —
// which is why CI verifies a fresh file as well as the checked-in one).
//
//   $ node protocol/tools/gen_trust_vectors.mjs protocol/vectors/manifest-verify.json
//   $ node conformance/run.mjs     # the fresh file must still verify

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const { canonicalJson, releaseDigest, sha256Prefixed } = await import(join(here, "..", "..", "conformance", "reference.mjs"));
const { jwkThumbprint, lineVectorCases, publicJwkOf, signBytes } = await import(join(here, "..", "..", "conformance", "trust.mjs"));

const PROTOCOL = readFileSync(join(here, "..", "VERSION"), "utf8").trim();
const LINE = lineVectorCases(PROTOCOL); // derived from VERSION, and the owner's pinned literals (conformance/trust.mjs)
const KEYS = {
  root: { kty: "EC", crv: "P-256", x: "kHE8TI-jnQoL1Gb2fyooDgcvVUJGUQQwPXzfX1MGiK4", y: "-7-BQROtrrTIaS5tnbfiS72az-XDBzbph57mB8MT1jU", d: "hUxny0ocprVEGy2YVbwSFp3-SDNGSaZ2CEtyPISSNx8" },
  root2: { kty: "EC", crv: "P-256", x: "hOULaRqrgyc2St_4ql3hM3izY_z_LQttTS86ttFtrog", y: "DMcYKS3vcb6f87MfX9LMswbwb1GHmP4nGdRAn2l_9II", d: "hdViynm0uZGus5CvdSmMOZhmasQlv79Hh8zCLiTafbM" },
  targets: { kty: "EC", crv: "P-256", x: "2MDfMOVEz8pM_m7u_O9zMlr4T2GHN_tlpj9pfVMGdyo", y: "ym9DiH-4GitdO8-tBC3sZePPU-bEV9Hc0kYOen_IYho", d: "suiXAnwPf-Gk1JvX1m2PHRVKuL0iSXfIakwiFef6b5g" },
  targets2: { kty: "EC", crv: "P-256", x: "pzFiUrZVpM-NT02wHXJyzlcHP9or-ZxLgxR24t5x3iA", y: "nKKRl1lN4X8flhUg4KlE2Qqc5LZm62MnZLL96beQqcY", d: "PfaY6vfUmyzNmINe1mTP1XXcMYaql1Z3M-Z36qJq32c" },
  targetsOld: { kty: "EC", crv: "P-256", x: "m7ZYFNOFv1vzyBKaKFIMAJnndXPIwAV4Ocv-KZjgjYk", y: "9r0Dm26RQU5qPk09TE3CG_FkBf5s_uE_rRrwRaJ9DlI", d: "189Y3MrD1Kvy6DO2Iuan9Dsqas720OaOTeUWc4z5D-c" },
  customer: { kty: "EC", crv: "P-256", x: "KzsmGuM-Z53x0MWWsHgFHIsdG_b9cFKjSnAMbzY7oBw", y: "DVgFOkksqri95aXKTV6K5K19EPjmVtEEakm12yo70VY", d: "x78RSsCI0IyvrCrvYPCQeI-VeAxtEXEU3yT9eISUoM8" },
  stranger: { kty: "EC", crv: "P-256", x: "SRbRjFVinD_IgVolkoIQ7Gm_NA7-AMDdtFnm9GE7K60", y: "lM4vYLVTRnyZGKRYr9Ww-cQmSCK9bECU-2_Y8WRYzIc", d: "ejW56s3ZZEOOfnzGVUpJwj4nf8Q2juc27-9PS_8LTWw" },
};
const id = Object.fromEntries(Object.entries(KEYS).map(([name, jwk]) => [name, jwkThumbprint(jwk)]));
const pub = (name) => ({ keyType: "ecdsa-p256", scheme: "ES256", publicKey: publicJwkOf(KEYS[name]) });

const NOW = "2026-09-12T12:00:00Z";
const SCOPE = { organizationId: "org_7d3f9a2b", agentId: "agt_4e8c1b6d", target: "prod" };

function rootDoc({ version, expires = "2026-12-11T00:00:00Z", targets = ["targets"], threshold = 1, extraKeys = {}, signWith = ["root"], purpose = "platform", environment = "prod", rootKeys = ["root"] }) {
  const keys = {};
  for (const name of rootKeys) keys[id[name]] = pub(name);
  for (const name of targets) keys[id[name]] = { ...pub(name), ...(extraKeys[name] ?? {}) };
  const signed = {
    type: "root",
    protocol: PROTOCOL,
    purpose,
    environment,
    version,
    expires,
    keys,
    roles: { root: { keyIds: rootKeys.map((n) => id[n]), threshold: 1 }, targets: { keyIds: targets.map((n) => id[n]), threshold } },
  };
  const bytes = Buffer.from(canonicalJson(signed), "utf8");
  return { signed, signatures: signWith.map((name) => ({ keyId: id[name], alg: "ES256", sig: signBytes(bytes, KEYS[name]) })) };
}

const triage = Buffer.from("You are a support triage assistant.\n<ticket>{{ticket_body}}</ticket>\n", "utf8");
const reply = Buffer.from("Draft a reply for {{customer_name}}.\n", "utf8");
const slots = [
  { tag: "support.reply", kind: "prompt", artifactId: "prm_1c4d5e6f7a8b", versionId: "ver_01j9x4k2n0aa", versionOrdinal: 3, contentHash: sha256Prefixed(reply), byteLength: reply.length, model: "gpt-5", variables: [{ name: "customer_name", required: true, trust: "operator" }] },
  { tag: "support.triage", kind: "prompt", artifactId: "prm_8b2f3c1d9e4a", versionId: "ver_01j9x4k2m7q8", versionOrdinal: 7, contentHash: sha256Prefixed(triage), byteLength: triage.length, model: "claude-sonnet-5", variables: [{ name: "ticket_body", required: true, trust: "end_user" }] },
];
const digest = releaseDigest(slots);
// 0.4.4: a slot's variant rules are in its digest input when present, as carried, each pin projected as a slot is.
const variantText = (name) => Buffer.from(`Draft a reply for {{customer_name}} (${name}).\n`, "utf8");
const variantPin = (versionId, versionOrdinal, name) => ({ ...slots[0], versionId, versionOrdinal, contentHash: sha256Prefixed(variantText(name)), byteLength: variantText(name).length });
const variantRules = [
  { variantId: "enterprise", when: { key: "plan", in: ["enterprise", "business"] }, pin: variantPin("ver_01j9x4k2n0bb", 7, "enterprise") },
  { variantId: "young", when: { all: [{ key: "age_band", range: { gte: 18, lt: 25 } }, { not: { key: "region", is: "cn-north-1" } }] }, pin: variantPin("ver_01j9x4k2n0cc", 9, "young") },
];
const variantSlot = { ...slots[0], variants: variantRules };
const variantDigest = releaseDigest([variantSlot, slots[1]]);
if (variantDigest === digest) throw new Error("variants must change the release digest");
if (releaseDigest([{ ...slots[0], variants: [...variantRules].reverse() }, slots[1]]) === variantDigest) throw new Error("variant order is part of the release digest");
if (releaseDigest([{ ...slots[0], variants: undefined }, slots[1]]) !== digest) throw new Error("a slot without variants keeps its digest");
// 0.4.8 (AIR-2694): a manifest's segments block is in the digest input, { segments, slots }, the block as carried;
// without one the input is the bare pins array, so every release sealed before keeps its digest. An arm's digest uses
// the manifest's block unchanged.
const segmentId = (label) => `aud_${label.padEnd(22, "0")}`;
const segmentsBlock = { attributes: [
  { key: "company_size", match: "range", unknownId: segmentId("Su"), buckets: [{ id: segmentId("Sa"), range: { gte: 1, lt: 11 } }, { id: segmentId("Sb"), range: { gte: 11 } }] },
  { key: "plan", match: "values", unknownId: segmentId("Pu"), buckets: [{ id: segmentId("Pe"), values: ["business", "enterprise"] }] },
] };
const segmentsDigest = releaseDigest(slots, segmentsBlock);
if (segmentsDigest === digest) throw new Error("a segments block must change the release digest");
if (releaseDigest(slots, undefined) !== digest || releaseDigest(slots, null) !== digest) throw new Error("a release without segments keeps its digest");
// The block as carried: a reader never reorders it, so a block out of canonical order (attributes not by key, buckets
// not by id, values unsorted) has its own digest, and every SDK reproduces it from the bytes it was given.
const segmentsOutOfOrder = { attributes: [
  { key: "plan", match: "values", unknownId: segmentId("Pu"), buckets: [{ id: segmentId("Pe"), values: ["enterprise", "business"] }] },
  { key: "company_size", match: "range", unknownId: segmentId("Su"), buckets: [{ id: segmentId("Sb"), range: { gte: 11 } }, { id: segmentId("Sa"), range: { gte: 1, lt: 11 } }] },
] };
const segmentsOutOfOrderDigest = releaseDigest(slots, segmentsOutOfOrder);
if (segmentsOutOfOrderDigest === segmentsDigest) throw new Error("the digest covers the block as carried, not a reordered copy");
// A block a reader cannot read as a whole (an id repeated across attributes): the manifest loads, nothing is measured.
const segmentsUnreadable = { attributes: [segmentsBlock.attributes[1], { key: "tier", match: "values", unknownId: segmentId("Tu"), buckets: [{ id: segmentId("Pe"), values: ["gold"] }] }] };
// 0.4.8: segment rules (audiences.md › Segments › Segment rules). Each names its combination in `segments` (sorted ids),
// its `when` the AND of those buckets' leaves; a rule's `segments` enter the digest input only when present.
const planEnterprise = { key: "plan", in: ["business", "enterprise"] };
const sizeSmall = { key: "company_size", range: { gte: 1, lt: 11 } };
const sizeLarger = { key: "company_size", range: { gte: 11 } };
const segmentRules = [
  { variantId: "seg-ent-larger", segments: [segmentId("Pe"), segmentId("Sb")], when: { all: [planEnterprise, sizeLarger] }, pin: variantPin("ver_01j9x4k2n0dd", 11, "enterprise") },
  { variantId: "seg-ent-small", segments: [segmentId("Pe"), segmentId("Sa")], when: { all: [planEnterprise, sizeSmall] }, pin: variantPin("ver_01j9x4k2n0ee", 12, "small") },
];
const segmentRuleSlots = [{ ...slots[0], variants: segmentRules }, slots[1]];
const segmentRulesDigest = releaseDigest(segmentRuleSlots, segmentsBlock);
const segmentRulesBare = segmentRules.map(({ segments: _segments, ...rule }) => rule);
if (releaseDigest([{ ...slots[0], variants: segmentRulesBare }, slots[1]], segmentsBlock) === segmentRulesDigest) throw new Error("a rule's segments are part of the release digest");
// Two rules a run can both match (Enterprise, and a small company): a writer's bug. The manifest loads, and a reader
// serves the slot's own pin to a run in both, logging variant_rules_overlap; it never refuses the release for it.
const overlapRules = [
  { variantId: "seg-ent", segments: [segmentId("Pe")], when: planEnterprise, pin: segmentRules[0].pin },
  { variantId: "seg-small", segments: [segmentId("Sa")], when: sizeSmall, pin: segmentRules[1].pin },
];
const overlapSlots = [{ ...slots[0], variants: overlapRules }, slots[1]];
const overlapDigest = releaseDigest(overlapSlots, segmentsBlock);
// A malformed rule refuses the manifest (protocol_unsupported), as a bad variantId always has: a rule's `segments` is
// checked for shape (1–8 `aud_` ids, sorted in UTF-16 code-unit order, unique), never against the block.
const malformedRules = [
  ["segments unsorted", { segments: [segmentId("Sb"), segmentId("Pe")] }],
  ["segments with an id twice", { segments: [segmentId("Pe"), segmentId("Pe")] }],
  ["segments empty", { segments: [] }],
  ["nine segments", { segments: ["A0", "A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8"].map(segmentId) }],
  ["segments that are not aud_ ids", { segments: ["plan:enterprise"] }],
  ["segments null", { segments: null }],
  ["the variantId default", { variantId: "default" }],
  ["a pin of another tag", { pin: { ...segmentRules[0].pin, tag: slots[1].tag } }],
].map(([label, patch]) => {
  const ruleSlots = [{ ...slots[0], variants: [{ ...segmentRules[0], ...patch }, segmentRules[1]] }, slots[1]];
  return { label, slots: ruleSlots, releaseDigest: releaseDigest(ruleSlots, segmentsBlock) };
});
// 0.4.8: a manifest whose any rule carries `segments` asks for `segment_rules` beside `variant_rules`, so a reader before
// 0.4.8 refuses it by name; a reader with it refuses segment rules in a manifest that does not ask for it.
const segmentRuleCaps = ["segment_rules", "variant_rules"];
const segmentRulePayloads = segmentRules.map((rule, i) => ({ contentHash: rule.pin.contentHash, bytes: variantText(["enterprise", "small"][i]).toString("base64url") }));
// T15: a slot whose model is required — the flag is part of the digest input only when true, so this release has a
// different digest from the plain one and every SDK must reproduce it from the pins.
const requiredSlots = [slots[0], { ...slots[1], modelRequired: true }];
const requiredDigest = releaseDigest(requiredSlots);
if (requiredDigest === digest) throw new Error("modelRequired: true must change the release digest");
if (releaseDigest([slots[0], { ...slots[1], modelRequired: false }]) !== digest) throw new Error("modelRequired: false must not change the release digest");
const payloadsOk = [
  { contentHash: slots[0].contentHash, bytes: reply.toString("base64url") },
  { contentHash: slots[1].contentHash, bytes: triage.toString("base64url") },
];
// T34: a slot with a golden set — the reference is in the digest input, and the cases are a payload the chain
// verifies like any other (golden-sets.md). Canonical bytes, so every SDK reproduces the hash from the cases.
const goldenSet = { format: "airprompter-golden-set", version: 1, setId: "gs_20260912", minPassBps: 10000, cases: [
  { caseId: "billing-refund", variables: { ticket_body: "I was charged twice, please refund one" }, expect: [{ kind: "must_match", name: "names-billing", pattern: "billing", flags: "i" }] },
  { caseId: "where-is-my-order", variables: { ticket_body: "Order 1234 has not arrived" }, expect: [{ kind: "must_match", name: "mentions-order", pattern: "1234" }] },
] };
const goldenBytes = Buffer.from(canonicalJson(goldenSet), "utf8");
const goldenSlots = [slots[0], { ...slots[1], goldenSet: { setId: goldenSet.setId, cases: goldenSet.cases.length, contentHash: sha256Prefixed(goldenBytes), byteLength: goldenBytes.length, minPassBps: goldenSet.minPassBps } }];
const goldenDigest = releaseDigest(goldenSlots);
if (goldenDigest === digest) throw new Error("a golden set must change the release digest");
const payloadsWithGolden = [...payloadsOk, { contentHash: sha256Prefixed(goldenBytes), bytes: goldenBytes.toString("base64url") }];
// 0.4.7 (AIR-2227): a set's repeats are in the digest input only when present, so a set run once keeps its digest.
const repeatsSlots = [goldenSlots[0], { ...goldenSlots[1], goldenSet: { ...goldenSlots[1].goldenSet, repeats: 3 } }];
const repeatsDigest = releaseDigest(repeatsSlots);
if (repeatsDigest === goldenDigest) throw new Error("repeats must change the release digest");
if (releaseDigest([goldenSlots[0], { ...goldenSlots[1], goldenSet: { ...goldenSlots[1].goldenSet, repeats: undefined } }]) !== goldenDigest) throw new Error("a set without repeats keeps its digest");
// A slot's inference settings are in the digest input when present — and only the settings, in one order,
// so every SDK reproduces the digest whatever order the manifest's author wrote the keys in.
// The block suits the slot's model (Claude takes one sampling parameter and no reasoning effort): a release the control plane seals.
const inferenceSlots = [slots[0], { ...slots[1], inference: { stopSequences: ["\n\nHuman:"], temperatureMilli: 200, maxOutputTokens: 800 } }];
const inferenceDigest = releaseDigest(inferenceSlots);
if (inferenceDigest === digest) throw new Error("inference must change the release digest");
if (releaseDigest([slots[0], { ...slots[1], inference: { maxOutputTokens: 800, temperatureMilli: 200, stopSequences: ["\n\nHuman:"] } }]) !== inferenceDigest) throw new Error("the inference digest input is order-free");
// A JSON null in the block is unset, in every implementation: the digest is the one without the key.
if (releaseDigest([slots[0], { ...slots[1], inference: { temperatureMilli: 200, topPBps: null } }]) !== releaseDigest([slots[0], { ...slots[1], inference: { temperatureMilli: 200 } }])) throw new Error("a null inference key is unset");
// A variable's default and source are in the digest input when present — and only then, so a slot without them
// keeps its digest; a null is unset, as it is for an inference key.
const variableSlots = [slots[0], { ...slots[1], variables: [{ name: "ticket_body", required: true, trust: "end_user", source: "caller" }, { name: "tone", required: false, trust: "operator", default: "warm", source: "runtime" }] }];
const variableDigest = releaseDigest(variableSlots);
if (variableDigest === digest) throw new Error("a variable's default and source must change the release digest");
if (releaseDigest([slots[0], { ...slots[1], variables: [{ name: "ticket_body", required: true, trust: "end_user", default: null, source: null }] }]) !== digest) throw new Error("a null default or source is unset");
// 0.4.5: a variable's type and choices are in the digest input when present, and only then. The slot lists
// variable_details in requires, so a reader without the capability serves the rest of the release.
const typedSlots = [slots[0], { ...slots[1], requires: ["variable_details"], variables: [{ name: "ticket_body", required: true, trust: "end_user", type: "long_text" }, { name: "tone", required: false, trust: "operator", default: "warm", type: "text", choices: ["warm", "formal", "playful"] }, { name: "due", required: false, trust: "operator", type: "date" }] }];
const typedDigest = releaseDigest(typedSlots);
if (typedDigest === releaseDigest([slots[0], { ...slots[1], requires: ["variable_details"], variables: [{ name: "ticket_body", required: true, trust: "end_user" }, { name: "tone", required: false, trust: "operator", default: "warm" }, { name: "due", required: false, trust: "operator" }] }])) throw new Error("a variable's type and choices must change the release digest");
if (releaseDigest([slots[0], { ...slots[1], variables: [{ name: "ticket_body", required: true, trust: "end_user", type: null, choices: null }] }]) !== digest) throw new Error("a null type or choices is unset");
// A workflow step's own settings are in the digest input when present, projected as a slot's are.
const stepText = Buffer.from("Summarise {{document}} in three sentences.\n", "utf8");
const workflowSlot = {
  tag: "docs.summarise", kind: "workflow", artifactId: "wfl_2a3b4c5d6e7f", versionId: "ver_wf_01", versionOrdinal: 1, contentHash: sha256Prefixed(stepText), byteLength: stepText.length, model: "claude-sonnet-5",
  variables: [{ name: "document", required: true, trust: "end_user" }],
  steps: [{ stepId: "docs.summarise#1", ordinal: 1, promptArtifactId: "prm_step1", promptVersionId: "ver_step1", contentHash: sha256Prefixed(stepText), byteLength: stepText.length }],
};
// Sorted by tag as the control plane writes them (the service refuses an unsorted slot list; the digest sorts either way).
const stepInferenceSlots = [{ ...workflowSlot, steps: [{ ...workflowSlot.steps[0], inference: { maxOutputTokens: 1200, temperatureMilli: 0 } }] }, slots[0], slots[1]];
const stepInferenceDigest = releaseDigest(stepInferenceSlots);
if (stepInferenceDigest === releaseDigest([workflowSlot, slots[0], slots[1]])) throw new Error("a step's inference must change the release digest");
const payloadsWithStep = [...payloadsOk, { contentHash: sha256Prefixed(stepText), bytes: stepText.toString("base64url") }];

// slot.requires: a kind this reader cannot serve. The capability is deliberately one no SDK implements, the slot is open
// past tag, kind and requires, and its bytes are never fetched.
const unmetSlot = { tag: "support.scorer", kind: "later_kind", requires: ["later_slots"], contentHash: `sha256:${"e".repeat(64)}`, byteLength: 12, laterStyle: "weighted" };
const unmetSlots = [slots[0], unmetSlot, slots[1]];
const laterSlot = { tag: "support.later", kind: "later_kind", requires: ["later_slots"], contentHash: `sha256:${"e".repeat(64)}`, byteLength: 12, laterStyle: "weighted" };
const unmetExperiment = { experimentId: "exp_scorer", tag: "support.scorer", salt: "AAECAwQFBgcICQoLDA0ODw", subjectKey: "request", arms: [{ arm: "control", weightBps: 9000, releaseDigest: digest, overrides: [] }, { arm: "candidate", weightBps: 1000, releaseDigest: "", overrides: [{ ...unmetSlot, contentHash: `sha256:${"f".repeat(64)}` }] }] };

const candidateText = Buffer.from("You are a careful triage assistant.\n", "utf8");
const candidateTriage = { ...slots[1], versionId: "ver_candidate", contentHash: sha256Prefixed(candidateText), byteLength: candidateText.length };

// AIR-2687: the shape a 0.4.7 writer sealed for a judge rubric, kept as one case. `rubric_slots` is retired (0.4.8), so a
// reader sees an open slot whose capability it lacks (skipped, payload never asked for) and an unmet arm override
// (dropped); the arm's digest is the slots with both overrides in place, the rubric one added.
const legacyRubricBytes = (texts) => Buffer.from(canonicalJson({ appliesTo: "support.triage", rubricId: "agent-judge-criteria@2", criteria: texts.map((text, index) => ({ id: `c${index + 1}`, text })) }), "utf8");
const legacyRubric = (bytes) => ({ tag: "support.triage.rubric", kind: "rubric", requires: ["rubric_slots"], contentHash: sha256Prefixed(bytes), byteLength: bytes.length });
const legacySlots = [slots[0], slots[1], legacyRubric(legacyRubricBytes(["Names exactly one category."]))];
const legacyDigest = releaseDigest(legacySlots);
const legacyExperiment = { experimentId: "exp_legacy_rubric", tag: "support.triage", salt: "AAECAwQFBgcICQoLDA0ODw", subjectKey: "request", arms: [{ arm: "control", weightBps: 9000, releaseDigest: legacyDigest, overrides: [] }, { arm: "candidate", weightBps: 1000, releaseDigest: "", overrides: [candidateTriage, legacyRubric(legacyRubricBytes(["Names exactly one category.", "Never promises a refund."]))] }] };

// 0.4.8: the candidate arm's release beside a segments block: its override in place, the manifest's block unchanged.
const segmentsArmDigest = releaseDigest([slots[0], candidateTriage], segmentsBlock);
if (segmentsArmDigest === releaseDigest([slots[0], candidateTriage])) throw new Error("an arm's digest covers the manifest's segments");

/** S16: a well-formed per-slot experiment — the candidate arm overrides that slot only, on a digest of its own. */
function experimentFor(tag, experimentId) {
  const own = slots.find((s) => s.tag === tag);
  return { experimentId, tag, salt: "AAECAwQFBgcICQoLDA0ODw", subjectKey: "request", arms: [{ arm: "control", weightBps: 9000, releaseDigest: digest, overrides: [] }, { arm: "candidate", weightBps: 1000, releaseDigest: "", overrides: [{ ...own, versionId: "ver_candidate" }] }] };
}

/**
 * AIR-2607: the release an arm activates — the manifest's slots with the arm's overrides in place of their tags — so
 * every arm with overrides carries the digest a reader would compute, never a placeholder, and a cross-language check
 * can recompute it. An override's tag is the experiment's (or another the manifest has); one of a tag the manifest
 * lacks joins the set.
 */
function armDigest(baseSlots, overrides) {
  const byTag = new Map(baseSlots.map((slot) => [slot.tag, slot]));
  for (const override of overrides) byTag.set(override.tag, override);
  return releaseDigest([...byTag.values()]);
}

function payload(overrides = {}) {
  const p = {
    protocol: PROTOCOL,
    ...SCOPE,
    generation: 42,
    releaseDigest: digest,
    issuedAt: "2026-09-12T11:00:00Z",
    leaseSeconds: 3600,
    applyPolicy: "unlock_required",
    requireCountersign: false,
    slots,
    directives: [],
    ...overrides,
  };
  // An experiment of a later shape (arms not a list) stays as written: the case is about that shape.
  if (Array.isArray(p.experiments)) {
    p.experiments = p.experiments.map((experiment) => (!Array.isArray(experiment?.arms) ? experiment : { ...experiment, arms: experiment.arms.map((arm) => (arm.overrides?.length ? { ...arm, releaseDigest: armDigest(p.slots, arm.overrides) } : arm)) }));
  }
  return p;
}
function manifest(p, signWith = ["targets"], countersignatures) {
  const bytes = Buffer.from(canonicalJson(p), "utf8");
  const doc = { payload: p, signatures: signWith.map((name) => ({ keyId: id[name], alg: "ES256", sig: signBytes(bytes, KEYS[name]) })) };
  if (countersignatures) doc.countersignatures = countersignatures;
  return doc;
}
function countersign(d, name = "customer", signedAt = "2026-09-12T10:30:00Z") {
  return { keyId: id[name], alg: "ES256", releaseDigest: d, sig: signBytes(Buffer.from(d, "utf8"), KEYS[name]), signedAt };
}
const customerRoot = rootDoc({ version: 1, purpose: "countersign", targets: ["customer"], rootKeys: ["root2"], signWith: ["root2"] });

const rootV1 = rootDoc({ version: 1 });
const base = {
  pinnedRoot: publicJwkOf(KEYS.root),
  purpose: "platform",
  environment: "prod",
  scope: SCOPE,
  now: NOW,
  storedRootVersion: 0,
  storedGeneration: 41,
};

const rootCases = [
  { name: "root v1 signed by the pinned root is accepted", ...base, candidate: rootV1, expected: { ok: true } },
  { name: "root signed by a stranger is refused", ...base, candidate: rootDoc({ version: 1, signWith: ["stranger"] }), expected: { ok: false, reason: "root_signature_invalid" } },
  { name: "root signed by a targets key (not root) is refused — a signing key cannot authorize its successor", ...base, candidate: rootDoc({ version: 1, signWith: ["targets"] }), expected: { ok: false, reason: "root_signature_invalid" } },
  { name: "root whose bytes were altered after signing is refused", ...base, candidate: (() => { const d = rootDoc({ version: 1 }); return { ...d, signed: { ...d.signed, expires: "2027-12-11T00:00:00Z" } }; })(), expected: { ok: false, reason: "root_signature_invalid" } },
  { name: "expired root is refused (and an accepted one that expires degrades, never bricks)", ...base, candidate: rootDoc({ version: 1, expires: "2026-09-01T00:00:00Z" }), expected: { ok: false, reason: "root_expired", effect: "refuse_new_manifests_keep_active" } },
  { name: "root for another environment is refused", ...base, candidate: rootDoc({ version: 1, environment: "staging" }), expected: { ok: false, reason: "root_scope_mismatch" } },
  { name: "root for the countersign purpose is not a platform root", ...base, candidate: rootDoc({ version: 1, purpose: "countersign" }), expected: { ok: false, reason: "root_scope_mismatch" } },
  { name: "root version below the stored one is refused", ...base, storedRootVersion: 2, trustedRoot: rootDoc({ version: 2 }), candidate: rootV1, expected: { ok: false, reason: "root_rollback" } },
  { name: "root listing a key under a foreign id is refused", ...base, candidate: (() => { const d = rootDoc({ version: 1 }); const keys = { ...d.signed.keys }; keys[id.targets] = pub("stranger"); const signed = { ...d.signed, keys }; const bytes = Buffer.from(canonicalJson(signed), "utf8"); return { signed, signatures: [{ keyId: id.root, alg: "ES256", sig: signBytes(bytes, KEYS.root) }] }; })(), expected: { ok: false, reason: "key_id_mismatch" } },
  { name: "rotation: root v2 (signed by root) listing the new key is accepted over v1", ...base, storedRootVersion: 1, trustedRoot: rootV1, candidate: rootDoc({ version: 2, targets: ["targets2", "targetsOld"], extraKeys: { targetsOld: { notAfter: "2026-10-01T00:00:00Z" } } }), expected: { ok: true } },
];

/** An experiment with every arm disabled that this reader sits out, under this audience. */
const frozenAudience = (audience) => ({ ...base, root: rootV1, manifest: manifest(payload({ experiments: [{ ...experimentFor("support.triage", "exp_frozen"), audience, arms: [{ arm: "control", weightBps: 9000, releaseDigest: digest, overrides: [] }, { arm: "candidate", weightBps: 1000, releaseDigest: "", overrides: [{ tag: "support.triage", kind: "later_kind", requires: ["later_slots"] }] }] }], directives: [{ kind: "disable", scope: "arm", arm: "control", experimentId: "exp_frozen", issuedAt: "2026-09-12T10:00:00Z" }, { kind: "disable", scope: "arm", arm: "candidate", experimentId: "exp_frozen", issuedAt: "2026-09-12T10:00:00Z" }] })), payloads: payloadsOk, expected: { ok: true, signingKeyId: id.targets, generation: 42 } });

const manifestCases = [
  { name: "valid chain: root v1, manifest signed by the listed targets key, payloads hash", ...base, root: rootV1, manifest: manifest(payload()), payloads: payloadsOk, expected: { ok: true, signingKeyId: id.targets, generation: 42 } },
  { name: "equal generation is a no-op re-fetch, not a rollback", ...base, storedGeneration: 42, root: rootV1, manifest: manifest(payload()), expected: { ok: true, signingKeyId: id.targets, generation: 42 } },
  { name: "envelope with one unknown key and one listed key passes", ...base, root: rootV1, manifest: manifest(payload(), ["stranger", "targets"]), expected: { ok: true, signingKeyId: id.targets, generation: 42 } },
  { name: "manifest signed by a key absent from root is refused", ...base, root: rootV1, manifest: manifest(payload(), ["stranger"]), expected: { ok: false, reason: "unknown_signing_key" } },
  { name: "manifest signed by the root key itself is refused (root never signs manifests)", ...base, root: rootV1, manifest: manifest(payload(), ["root"]), expected: { ok: false, reason: "unknown_signing_key" } },
  { name: "expired root refuses new manifests; the active release keeps serving", ...base, root: rootDoc({ version: 1, expires: "2026-09-01T00:00:00Z" }), manifest: manifest(payload()), expected: { ok: false, reason: "root_expired", effect: "refuse_new_manifests_keep_active" } },
  { name: "payload altered after signing is refused", ...base, root: rootV1, manifest: (() => { const m = manifest(payload()); return { ...m, payload: { ...m.payload, leaseSeconds: 60 } }; })(), expected: { ok: false, reason: "signature_invalid" } },
  { name: "signature bytes corrupted is refused", ...base, root: rootV1, manifest: (() => { const m = manifest(payload()); const sig = m.signatures[0].sig; return { ...m, signatures: [{ ...m.signatures[0], sig: (sig[0] === "A" ? "B" : "A") + sig.slice(1) }] }; })(), expected: { ok: false, reason: "signature_invalid" } },
  { name: "threshold 2 with one valid signature is refused", ...base, root: rootDoc({ version: 1, targets: ["targets", "targets2"], threshold: 2 }), manifest: manifest(payload(), ["targets"]), expected: { ok: false, reason: "signature_threshold" } },
  { name: "threshold 2 with two valid signatures is accepted", ...base, root: rootDoc({ version: 1, targets: ["targets", "targets2"], threshold: 2 }), manifest: manifest(payload(), ["targets", "targets2"]), expected: { ok: true, signingKeyId: id.targets, generation: 42 } },
  { name: "the same key twice does not meet a threshold of 2", ...base, root: rootDoc({ version: 1, targets: ["targets", "targets2"], threshold: 2 }), manifest: manifest(payload(), ["targets", "targets"]), expected: { ok: false, reason: "signature_threshold" } },
  { name: "signing key past its notAfter is refused", ...base, root: rootDoc({ version: 1, targets: ["targets"], extraKeys: { targets: { notAfter: "2026-09-01T00:00:00Z" } } }), manifest: manifest(payload()), expected: { ok: false, reason: "signing_key_expired" } },
  { name: "signing key before its notBefore is refused", ...base, root: rootDoc({ version: 1, targets: ["targets"], extraKeys: { targets: { notBefore: "2026-10-01T00:00:00Z" } } }), manifest: manifest(payload()), expected: { ok: false, reason: "signing_key_expired" } },
  { name: "rotation: manifest signed by the removed key is refused under root v2", ...base, storedRootVersion: 2, root: rootDoc({ version: 2, targets: ["targets2"] }), manifest: manifest(payload(), ["targets"]), expected: { ok: false, reason: "unknown_signing_key" } },
  { name: "rotation: manifest signed by the new key is accepted under root v2", ...base, storedRootVersion: 2, root: rootDoc({ version: 2, targets: ["targets2"] }), manifest: manifest(payload(), ["targets2"]), expected: { ok: true, signingKeyId: id.targets2, generation: 42 } },
  { name: "manifest for another organization is refused", ...base, root: rootV1, manifest: manifest(payload({ organizationId: "org_other" })), expected: { ok: false, reason: "scope_mismatch" } },
  { name: "manifest for another agent is refused", ...base, root: rootV1, manifest: manifest(payload({ agentId: "agt_other" })), expected: { ok: false, reason: "scope_mismatch" } },
  { name: "staging manifest presented to a prod runtime is refused", ...base, root: rootV1, manifest: manifest(payload({ target: "staging" })), expected: { ok: false, reason: "scope_mismatch" } },
  { name: "generation below the stored one is refused (server-side rollback is a NEW generation)", ...base, storedGeneration: 43, root: rootV1, manifest: manifest(payload()), expected: { ok: false, reason: "generation_rollback" } },
  { name: "a referenced payload that was not fetched is refused", ...base, root: rootV1, manifest: manifest(payload()), payloads: [payloadsOk[0]], expected: { ok: false, reason: "payload_missing" } },
  { name: "payload bytes that do not hash to contentHash are refused", ...base, root: rootV1, manifest: manifest(payload()), payloads: [payloadsOk[0], { contentHash: slots[1].contentHash, bytes: Buffer.from("tampered", "utf8").toString("base64url") }], expected: { ok: false, reason: "payload_hash_mismatch" } },
  { name: "payload with the right hash but wrong declared length is refused", ...base, root: rootV1, manifest: manifest(payload({ slots: [slots[0], { ...slots[1], byteLength: slots[1].byteLength + 1 }] })), payloads: payloadsOk, expected: { ok: false, reason: "payload_hash_mismatch" } },
  { name: "an unsupported protocol line is refused", ...base, root: rootV1, manifest: manifest(payload({ protocol: "9.0.0" })), expected: { ok: false, reason: "protocol_unsupported" } },
  { name: "countersign required, none present: refused", ...base, root: rootV1, countersignRoot: customerRoot, manifest: manifest(payload({ requireCountersign: true })), expected: { ok: false, reason: "countersign_missing" } },
  { name: "countersign required, valid customer signature: accepted", ...base, root: rootV1, countersignRoot: customerRoot, manifest: manifest(payload({ requireCountersign: true }), ["targets"], [countersign(digest)]), expected: { ok: true, signingKeyId: id.targets, generation: 42 } },
  { name: "countersign by a key outside the customer root is refused", ...base, root: rootV1, countersignRoot: customerRoot, manifest: manifest(payload({ requireCountersign: true }), ["targets"], [countersign(digest, "stranger")]), expected: { ok: false, reason: "countersign_missing" } },
  { name: "countersign over a different digest is refused", ...base, root: rootV1, countersignRoot: customerRoot, manifest: manifest(payload({ requireCountersign: true }), ["targets"], [countersign("sha256:" + "b".repeat(64))]), expected: { ok: false, reason: "countersign_missing" } },
  { name: "countersign with corrupted bytes is refused", ...base, root: rootV1, countersignRoot: customerRoot, manifest: manifest(payload({ requireCountersign: true }), ["targets"], [(() => { const c = countersign(digest); return { ...c, sig: (c.sig[0] === "A" ? "B" : "A") + c.sig.slice(1) }; })()]), expected: { ok: false, reason: "countersign_invalid" } },
  { name: "locally required countersign applies even when the manifest says false (the local side can be stricter)", ...base, requireCountersign: true, root: rootV1, countersignRoot: customerRoot, manifest: manifest(payload({ requireCountersign: false })), expected: { ok: false, reason: "countersign_missing" } },
  { name: "a slot whose model is required verifies; the flag is in its release digest (T15)", ...base, root: rootV1, manifest: manifest(payload({ slots: requiredSlots, releaseDigest: requiredDigest })), payloads: payloadsOk, expected: { ok: true, signingKeyId: id.targets, generation: 42 } },
  { name: "a slot with a golden set verifies when the set's payload is fetched; the reference is in its release digest (T34)", ...base, root: rootV1, manifest: manifest(payload({ slots: goldenSlots, releaseDigest: goldenDigest })), payloads: payloadsWithGolden, expected: { ok: true, signingKeyId: id.targets, generation: 42 } },
  { name: "a golden set's payload is referenced like any other: not fetched is refused (T34)", ...base, root: rootV1, manifest: manifest(payload({ slots: goldenSlots, releaseDigest: goldenDigest })), payloads: payloadsOk, expected: { ok: false, reason: "payload_missing" } },
  { name: "a slot with inference settings verifies, and the settings are in its release digest", ...base, root: rootV1, manifest: manifest(payload({ slots: inferenceSlots, releaseDigest: inferenceDigest })), payloads: payloadsOk, expected: { ok: true, signingKeyId: id.targets, generation: 42 } },
  { name: "a workflow step with inference settings verifies, and the step's settings are in the release digest", ...base, root: rootV1, manifest: manifest(payload({ slots: stepInferenceSlots, releaseDigest: stepInferenceDigest })), payloads: payloadsWithStep, expected: { ok: true, signingKeyId: id.targets, generation: 42 } },
  { name: "a slot variable with a default and a source verifies, and both are in the release digest", ...base, root: rootV1, manifest: manifest(payload({ slots: variableSlots, releaseDigest: variableDigest })), payloads: payloadsOk, expected: { ok: true, signingKeyId: id.targets, generation: 42 } },
  { name: "a slot whose variables carry a type and choices verifies; both are in the release digest and the slot requires variable_details (0.4.5)", ...base, root: rootV1, manifest: manifest(payload({ slots: typedSlots, releaseDigest: typedDigest })), payloads: payloadsOk, expected: { ok: true, signingKeyId: id.targets, generation: 42 } },
  { name: "a directive of a kind the runtime does not honour refuses the whole manifest before any payload is fetched (S4)", ...base, root: rootV1, manifest: manifest(payload({ directives: [{ kind: "reboot", issuedAt: "2026-09-12T10:00:00Z" }, { kind: "disable", scope: "agent", issuedAt: "2026-09-12T10:00:00Z" }] })), payloads: payloadsOk, expected: { ok: false, reason: "directive_unknown" } },
  { name: "the two kinds the runtime honours verify (S4): disable acts without a local act, request_unlock only asks", ...base, root: rootV1, manifest: manifest(payload({ directives: [{ kind: "disable", scope: "slot", tag: "support.reply", issuedAt: "2026-09-12T10:00:00Z", reason: "incident" }, { kind: "request_unlock", releaseDigest: digest, requestedBy: "usr_console", requestedAt: "2026-09-12T10:00:00Z", expiresAt: "2026-09-12T14:00:00Z" }] })), payloads: payloadsOk, expected: { ok: true, signingKeyId: id.targets, generation: 42 } },
  // S16 (M15): per-prompt experiments — a well-formed experiments[] verifies; the conflicts are refused before any payload.
  { name: "experiments[] with one split per slot verifies (S16)", ...base, root: rootV1, manifest: manifest(payload({ experiments: [experimentFor("support.triage", "exp_a"), experimentFor("support.reply", "exp_b")] })), expected: { ok: true, signingKeyId: id.targets, generation: 42 } },
  { name: "a slot in two experiments is refused (S16, M15)", ...base, root: rootV1, manifest: manifest(payload({ experiments: [experimentFor("support.triage", "exp_a"), experimentFor("support.triage", "exp_b")] })), expected: { ok: false, reason: "experiment_conflict" } },
  { name: "an override naming another experiment's slot is refused (S16, M15)", ...base, root: rootV1, manifest: manifest(payload({ experiments: [{ ...experimentFor("support.triage", "exp_a"), arms: [{ arm: "control", weightBps: 9000, releaseDigest: digest, overrides: [] }, { arm: "candidate", weightBps: 1000, releaseDigest: "", overrides: [slots.find((s) => s.tag === "support.reply")] }] }] })), expected: { ok: false, reason: "experiment_conflict" } },
  { name: "an arm-scoped disable without its experiment on an experiments[] manifest is refused (S16, M15)", ...base, root: rootV1, manifest: manifest(payload({ experiments: [experimentFor("support.triage", "exp_a")], directives: [{ kind: "disable", scope: "arm", arm: "candidate", issuedAt: "2026-09-12T11:30:00Z" }] })), expected: { ok: false, reason: "experiment_conflict" } },
  { name: "experiment on a countersign target: both arms must be countersigned (D58)", ...base, root: rootV1, countersignRoot: customerRoot, manifest: manifest(payload({ requireCountersign: true, experiments: [{ experimentId: "exp_1", tag: "support.triage", salt: "AAECAwQFBgcICQoLDA0ODw", subjectKey: "request", arms: [{ arm: "control", weightBps: 9000, releaseDigest: digest, overrides: [] }, { arm: "candidate", weightBps: 1000, releaseDigest: "", overrides: [candidateTriage] }] }] }), ["targets"], [countersign(digest)]), expected: { ok: false, reason: "countersign_missing" } },
  // One wire: any patch of VERSION's line loads with no capability to ask for; other lines (the next, the previous and
  // the retired 4.x numbering, derived from VERSION by lineCases), and a capability this reader lacks, are refused.
  ...LINE.accepted.map((protocol) => ({ name: `a ${protocol} manifest (this line) with no requiredCapabilities loads`, ...base, root: rootV1, manifest: manifest(payload({ protocol })), payloads: payloadsOk, expected: { ok: true, signingKeyId: id.targets, generation: 42 } })),
  ...LINE.refused.map((protocol) => ({ name: `a ${protocol} manifest (another line) is refused`, ...base, root: rootV1, manifest: manifest(payload({ protocol })), expected: { ok: false, reason: "protocol_unsupported" } })),
  { name: "a major-3 manifest is refused", ...base, root: rootV1, manifest: manifest(payload({ protocol: "3.1.0" })), expected: { ok: false, reason: "protocol_unsupported" } },
  { name: "a major-1 manifest is refused", ...base, root: rootV1, manifest: manifest(payload({ protocol: "1.0.0" })), expected: { ok: false, reason: "protocol_unsupported" } },
  { name: "a manifest naming a capability this reader lacks is refused whole", ...base, root: rootV1, manifest: manifest(payload({ requiredCapabilities: ["guardrail_slots"] })), expected: { ok: false, reason: "protocol_unsupported", directivesStand: true } },
  { name: "a manifest with no observations loads", ...base, root: rootV1, manifest: manifest(payload()), payloads: payloadsOk, expected: { ok: true, signingKeyId: id.targets, generation: 42 } },
  // slot.requires (trust-chain.md): an unmet slot is absent; its payload is not required, its experiment is ignored, the rest loads and a disable still applies.
  { name: "a slot of an unknown kind with an unmet requires is skipped; its payload is not required, its experiment is ignored, the others load and a disable applies", ...base, root: rootV1, manifest: manifest(payload({ slots: unmetSlots, releaseDigest: digest, experiments: [unmetExperiment, experimentFor("support.triage", "exp_b")], directives: [{ kind: "disable", scope: "slot", tag: "support.reply", issuedAt: "2026-09-12T10:00:00Z" }, { kind: "disable", scope: "arm", arm: "candidate", experimentId: "exp_scorer", issuedAt: "2026-09-12T10:00:00Z" }] })), payloads: [...payloadsOk, { contentHash: experimentFor("support.triage", "exp_b").arms[1].overrides[0].contentHash, bytes: triage.toString("base64url") }], expected: { ok: true, signingKeyId: id.targets, generation: 42 }, servableTags: ["support.reply", "support.triage"], skippedTags: ["support.scorer"], disabledSlots: ["support.reply"] },
  { name: "the same capability in top-level requiredCapabilities refuses the manifest", ...base, root: rootV1, manifest: manifest(payload({ slots: unmetSlots, releaseDigest: digest, requiredCapabilities: ["later_slots"] })), expected: { ok: false, reason: "protocol_unsupported", directivesStand: true } },
  // An arm override with an unmet requires: only that entry goes; the experiment and its other overrides stay, and no payload is asked of it.
  { name: "an override of another tag with an unmet requires and no contentHash is dropped; the experiment and its prompt override stay and no payload is required of it", ...base, root: rootV1, manifest: manifest(payload({ experiments: [{ ...experimentFor("support.triage", "exp_override"), arms: [{ arm: "control", weightBps: 9000, releaseDigest: digest, overrides: [] }, { arm: "candidate", weightBps: 1000, releaseDigest: "", overrides: [candidateTriage, { tag: "support.scorer", kind: "later_kind", requires: ["later_slots"] }] }] }] })), payloads: [...payloadsOk, { contentHash: candidateTriage.contentHash, bytes: candidateText.toString("base64url") }], expected: { ok: true, signingKeyId: id.targets, generation: 42 }, servableTags: ["support.reply", "support.triage"], skippedTags: [], disabledSlots: [], servableOverrides: { exp_override: { control: [], candidate: ["support.triage"] } } },
  { name: "the 0.4.7 leftover shape: a rubric slot and a candidate's rubric override requiring the retired rubric_slots load; the slot is skipped, the override dropped, and no rubric payload is asked for", ...base, root: rootV1, manifest: manifest(payload({ slots: legacySlots, releaseDigest: legacyDigest, experiments: [legacyExperiment] })), payloads: [...payloadsOk, { contentHash: candidateTriage.contentHash, bytes: candidateText.toString("base64url") }], expected: { ok: true, signingKeyId: id.targets, generation: 42 }, servableTags: ["support.reply", "support.triage"], skippedTags: ["support.triage.rubric"], disabledSlots: [], servableOverrides: { exp_legacy_rubric: { control: [], candidate: ["support.triage"] } } },
  { name: "an arm that loses the override of the experiment's own tag: the host sits the experiment out", ...base, root: rootV1, manifest: manifest(payload({ experiments: [{ ...experimentFor("support.triage", "exp_open"), arms: [{ arm: "control", weightBps: 9000, releaseDigest: digest, overrides: [] }, { arm: "candidate", weightBps: 1000, releaseDigest: "", overrides: [{ tag: "support.triage", kind: "later_kind", requires: ["later_slots"], contentHash: `sha256:${"f".repeat(64)}`, byteLength: 3 }] }] }] })), payloads: payloadsOk, expected: { ok: true, signingKeyId: id.targets, generation: 42 }, servableTags: ["support.reply", "support.triage"], skippedTags: [], disabledSlots: [], servableOverrides: {} },
  { name: "an override of another tag with no requires still conflicts", ...base, root: rootV1, manifest: manifest(payload({ experiments: [{ ...experimentFor("support.triage", "exp_other"), arms: [{ arm: "control", weightBps: 9000, releaseDigest: digest, overrides: [] }, { arm: "candidate", weightBps: 1000, releaseDigest: "", overrides: [slots[0]] }] }] })), expected: { ok: false, reason: "experiment_conflict" } },
  { name: "an unknown subject key: the host sits the experiment out and never hashes by run", ...base, root: rootV1, manifest: manifest(payload({ experiments: [{ ...experimentFor("support.triage", "exp_later_key"), subjectKey: "later_key" }] })), payloads: payloadsOk, expected: { ok: true, signingKeyId: id.targets, generation: 42 }, servableTags: ["support.reply", "support.triage"], skippedTags: [], disabledSlots: [], servableOverrides: {} },
  { name: "the run subject key: a reader with run_split acts on the experiment, as on a request split", ...base, root: rootV1, manifest: manifest(payload({ experiments: [{ ...experimentFor("support.triage", "exp_run_key"), subjectKey: "run" }] })), payloads: payloadsOk, expected: { ok: true, signingKeyId: id.targets, generation: 42 }, servableTags: ["support.reply", "support.triage"], skippedTags: [], disabledSlots: [], servableOverrides: { exp_run_key: { control: [], candidate: ["support.triage"] } } },
  { name: "a frozen experiment stops a host that sits it out: every arm disabled", ...base, root: rootV1, manifest: manifest(payload({ experiments: [{ ...experimentFor("support.triage", "exp_frozen"), arms: [{ arm: "control", weightBps: 9000, releaseDigest: digest, overrides: [] }, { arm: "candidate", weightBps: 1000, releaseDigest: "", overrides: [{ tag: "support.triage", kind: "later_kind", requires: ["later_slots"] }] }] }], directives: [{ kind: "disable", scope: "arm", arm: "control", experimentId: "exp_frozen", issuedAt: "2026-09-12T10:00:00Z" }, { kind: "disable", scope: "arm", arm: "candidate", experimentId: "exp_frozen", issuedAt: "2026-09-12T10:00:00Z" }] })), payloads: payloadsOk, expected: { ok: true, signingKeyId: id.targets, generation: 42 }, servableTags: ["support.reply", "support.triage"], skippedTags: [], disabledSlots: [], servableOverrides: {}, frozenTags: ["support.triage"] },
  { name: "a sat-out frozen experiment stops runs in its audience, and only those", ...frozenAudience({ audienceId: "aud_AAAAAAAAAAAAAAAAAAAAAA", selector: { mode: "when", when: { key: "region", is: "west" } } }), frozenRuns: [{ name: "in the audience", tags: { region: "west" }, frozenTags: ["support.triage"] }, { name: "out of the audience", tags: { region: "east" }, frozenTags: [] }] },
  { name: "a sat-out frozen experiment with an audience this reader cannot read matches nothing", ...frozenAudience({ audienceId: "aud_AAAAAAAAAAAAAAAAAAAAAA", selector: { mode: "when", when: { key: "region", later: "west" } } }), frozenRuns: [{ name: "any run", tags: { region: "west" }, frozenTags: [] }] },
  { name: "a sat-out frozen experiment with a non-object audience matches nothing and does not throw", ...frozenAudience(null), frozenRuns: [{ name: "any run", tags: { region: "west" }, frozenTags: [] }] },
  // A capability this reader lacks is refused after the envelope, so a disable on that generation still reaches the host.
  { name: "a capability refusal comes after the envelope, and its directives stand", ...base, root: rootV1, manifest: manifest(payload({ requiredCapabilities: ["guardrail_slots"], directives: [{ kind: "disable", scope: "agent", issuedAt: "2026-09-12T10:00:00Z" }] })), expected: { ok: false, reason: "protocol_unsupported", directivesStand: true } },
  { name: "a manifest of shapes this reader cannot read still stands behind its capability", ...base, root: rootV1, manifest: manifest(payload({ requiredCapabilities: ["guardrail_slots"], experiments: [{ experimentId: "exp_new", tag: "support.triage", arms: "a later shape" }] })), expected: { ok: false, reason: "protocol_unsupported", directivesStand: true } },
  { name: "an unknown capability with a bad signature is a bad signature", ...base, root: rootV1, manifest: (() => { const m = manifest(payload({ requiredCapabilities: ["guardrail_slots"] })); return { ...m, payload: { ...m.payload, leaseSeconds: 60 } }; })(), expected: { ok: false, reason: "signature_invalid" } },
  { name: "an unknown capability for another agent is a scope mismatch", ...base, root: rootV1, manifest: manifest(payload({ requiredCapabilities: ["guardrail_slots"], agentId: "agt_other" })), expected: { ok: false, reason: "scope_mismatch" } },
  { name: "an unknown capability below the stored generation is a rollback", ...base, storedGeneration: 43, root: rootV1, manifest: manifest(payload({ requiredCapabilities: ["guardrail_slots"] })), expected: { ok: false, reason: "generation_rollback" } },
  { name: "an arm-scoped disable with no experiment is refused even with no experiments", ...base, root: rootV1, manifest: manifest(payload({ directives: [{ kind: "disable", scope: "arm", arm: "candidate", issuedAt: "2026-09-12T11:30:00Z" }] })), expected: { ok: false, reason: "experiment_conflict" } },
  { name: "bad weights with no audience are refused at verification, not at render", ...base, root: rootV1, manifest: manifest(payload({ experiments: [{ ...experimentFor("support.triage", "exp_w"), arms: [{ arm: "control", weightBps: 9000, releaseDigest: digest, overrides: [] }, { arm: "candidate", weightBps: 500, releaseDigest: "", overrides: [candidateTriage] }] }] })), expected: { ok: false, reason: "protocol_unsupported" } },
  // A pull path carries what it cannot read: no capability refusal, no servable filter, and every pair under the payload is checked. The runtime verifies again at apply.
  { name: "a carrier takes a manifest with a capability it lacks", carrying: true, ...base, root: rootV1, manifest: manifest(payload({ requiredCapabilities: ["guardrail_slots"] })), payloads: payloadsOk, expected: { ok: true, signingKeyId: id.targets, generation: 42 } },
  { name: "a carrier takes a manifest of shapes it cannot read", carrying: true, ...base, root: rootV1, manifest: manifest(payload({ requiredCapabilities: ["guardrail_slots"], experiments: [{ experimentId: "exp_new", tag: "support.triage", arms: "a later shape" }] })), payloads: payloadsOk, expected: { ok: true, signingKeyId: id.targets, generation: 42 } },
  { name: "a carrier still checks the envelope", carrying: true, ...base, root: rootV1, manifest: manifest(payload({ requiredCapabilities: ["guardrail_slots"], agentId: "agt_other" })), expected: { ok: false, reason: "scope_mismatch" } },
  { name: "a carrier checks the bytes of a slot it cannot serve", carrying: true, ...base, root: rootV1, manifest: manifest(payload({ slots: unmetSlots, releaseDigest: digest })), payloads: [...payloadsOk, { contentHash: unmetSlot.contentHash, bytes: Buffer.from("not those bytes").toString("base64url") }], expected: { ok: false, reason: "payload_hash_mismatch" } },
  // M9: a slot carrying requires with no payload is absent. A carrier sees it the same way.
  { name: "a carrier goes without a payload named only under requires", carrying: true, absentRequires: true, ...base, root: rootV1, manifest: manifest(payload({ slots: unmetSlots, releaseDigest: digest })), payloads: payloadsOk, expected: { ok: true, signingKeyId: id.targets, generation: 42 } },
  { name: "a carrier refuses a missing payload the release needs", carrying: true, absentRequires: true, ...base, root: rootV1, manifest: manifest(payload({})), payloads: [], expected: { ok: false, reason: "payload_missing" } },
  { name: "without absentRequires, M9 is strict even for a carrier", carrying: true, ...base, root: rootV1, manifest: manifest(payload({ slots: unmetSlots, releaseDigest: digest })), payloads: payloadsOk, expected: { ok: false, reason: "payload_missing" } },
  // 0.4.8: segments never refuse a manifest (audiences.md › What a reader cannot read): a block loads, read or not.
  { name: "a manifest with a segments block loads (0.4.8)", ...base, root: rootV1, manifest: manifest(payload({ segments: segmentsBlock, releaseDigest: segmentsDigest })), payloads: payloadsOk, expected: { ok: true, signingKeyId: id.targets, generation: 42 } },
  { name: "a manifest with segment rules beside its segments block loads; its digest covers each rule's segments (0.4.8)", ...base, root: rootV1, manifest: manifest(payload({ requiredCapabilities: segmentRuleCaps, segments: segmentsBlock, slots: segmentRuleSlots, releaseDigest: segmentRulesDigest })), payloads: [...payloadsOk, ...segmentRulePayloads], expected: { ok: true, signingKeyId: id.targets, generation: 42 } },
  { name: "segment rules that overlap (a writer's bug) never refuse a manifest: it loads, and a run in both gets the slot's own pin (0.4.8)", ...base, root: rootV1, manifest: manifest(payload({ requiredCapabilities: segmentRuleCaps, segments: segmentsBlock, slots: overlapSlots, releaseDigest: overlapDigest })), payloads: [...payloadsOk, ...segmentRulePayloads], expected: { ok: true, signingKeyId: id.targets, generation: 42 } },
  { name: "segment rules in a manifest that does not list segment_rules are refused (0.4.8)", ...base, root: rootV1, manifest: manifest(payload({ requiredCapabilities: ["variant_rules"], segments: segmentsBlock, slots: segmentRuleSlots, releaseDigest: segmentRulesDigest })), payloads: [...payloadsOk, ...segmentRulePayloads], expected: { ok: false, reason: "protocol_unsupported" } },
  ...malformedRules.map(({ label, slots: ruleSlots, releaseDigest: ruleDigest }) => ({ name: `a segment rule with ${label} is malformed: the manifest is refused (0.4.8)`, ...base, root: rootV1, manifest: manifest(payload({ requiredCapabilities: segmentRuleCaps, segments: segmentsBlock, slots: ruleSlots, releaseDigest: ruleDigest })), payloads: [...payloadsOk, ...segmentRulePayloads], expected: { ok: false, reason: "protocol_unsupported" } })),
  { name: "a manifest with a segments block a reader cannot read loads, unmeasured (0.4.8)", ...base, root: rootV1, manifest: manifest(payload({ segments: segmentsUnreadable, releaseDigest: releaseDigest(slots, segmentsUnreadable) })), payloads: payloadsOk, expected: { ok: true, signingKeyId: id.targets, generation: 42 } },
  // A stage is a slug: one agent's own stage name loads like any other, and an SDK never branches on it.
  { name: "a custom stage: a manifest for target qa verifies for a runtime on qa", ...base, scope: { ...SCOPE, target: "qa" }, root: rootV1, manifest: manifest(payload({ target: "qa" })), payloads: payloadsOk, expected: { ok: true, signingKeyId: id.targets, generation: 42 } },
];

const doc = {
  $comment: "Generated by protocol/tools/gen_trust_vectors.mjs from embedded TEST keys. Real signatures; regenerate deliberately (ECDSA is randomised). See trust-chain.md.",
  protocol: PROTOCOL,
  keyIds: id,
  rootMetadata: rootCases,
  manifests: manifestCases,
  carriers: [
    { name: "slots, steps, golden sets and arm overrides, whatever a reader can serve", payload: { slots: [{ tag: "a", contentHash: `sha256:${"1".repeat(64)}`, byteLength: 1, steps: [{ stepId: "a#1", contentHash: `sha256:${"2".repeat(64)}`, byteLength: 2 }], goldenSet: { setId: "g", contentHash: `sha256:${"3".repeat(64)}`, byteLength: 3 } }], experiments: [{ tag: "a", arms: [{ arm: "control", overrides: [] }, { arm: "b", overrides: [{ tag: "a", requires: ["later_slots"], contentHash: `sha256:${"4".repeat(64)}`, byteLength: 4 }] }] }] }, carried: [[`sha256:${"1".repeat(64)}`, 1], [`sha256:${"2".repeat(64)}`, 2], [`sha256:${"3".repeat(64)}`, 3], [`sha256:${"4".repeat(64)}`, 4]], optional: [`sha256:${"4".repeat(64)}`] },
    { name: "a pin under a member no reader of this version knows", payload: { slots: [{ tag: "a", kind: "later_kind", requires: ["later_slots"], laterRules: [{ name: "b", pin: { contentHash: `sha256:${"5".repeat(64)}`, byteLength: 5 } }] }] }, carried: [[`sha256:${"5".repeat(64)}`, 5]], optional: [`sha256:${"5".repeat(64)}`] },
    { name: "a pair is both members, well-formed", payload: { slots: [{ tag: "a", contentHash: `sha256:${"6".repeat(64)}` }, { tag: "b", byteLength: 7 }, { tag: "c", contentHash: "md5:abc", byteLength: 7 }, { tag: "d", contentHash: `sha256:${"7".repeat(64)}`, byteLength: -1 }, { tag: "e", contentHash: `sha256:${"8".repeat(64)}`, byteLength: 1.5 }] }, carried: [], optional: [] },
    { name: "a slot of nothing but tag, kind and requires carries nothing", payload: { slots: [{ tag: "a", kind: "later_kind", requires: ["later_slots"] }] }, carried: [], optional: [] },
    { name: "a hash a slot without requires also names is not optional", payload: { slots: [{ tag: "a", contentHash: `sha256:${"9".repeat(64)}`, byteLength: 9 }, { tag: "b", kind: "later_kind", requires: ["later_slots"], contentHash: `sha256:${"9".repeat(64)}`, byteLength: 9 }] }, carried: [[`sha256:${"9".repeat(64)}`, 9]], optional: [] },
    { name: "a requires on the payload root excuses nothing", payload: { requires: ["later_slots"], slots: [{ tag: "a", contentHash: `sha256:${"b".repeat(64)}`, byteLength: 11 }] }, carried: [[`sha256:${"b".repeat(64)}`, 11]], optional: [] },
    { name: "a pair under a member that is not under requires is required", payload: { slots: [{ tag: "a", laterRules: [{ pin: { contentHash: `sha256:${"a".repeat(64)}`, byteLength: 10 } }] }] }, carried: [[`sha256:${"a".repeat(64)}`, 10]], optional: [] },
    // 0.4.4: a variant pin is a position like a slot or an arm override: under its own `requires` its hash may be absent.
    { name: "a variant pin carrying requires is a position: its payload is optional", payload: { slots: [{ tag: "a", kind: "prompt", contentHash: `sha256:${"c".repeat(64)}`, byteLength: 12, variants: [{ variantId: "v", when: { key: "plan", is: "enterprise" }, pin: { tag: "a", kind: "prompt", requires: ["later_slots"], contentHash: `sha256:${"d".repeat(64)}`, byteLength: 13 } }] }] }, carried: [[`sha256:${"c".repeat(64)}`, 12], [`sha256:${"d".repeat(64)}`, 13]], optional: [`sha256:${"d".repeat(64)}`] },
    { name: "a variant pin without requires is required", payload: { slots: [{ tag: "a", kind: "prompt", contentHash: `sha256:${"c".repeat(64)}`, byteLength: 12, variants: [{ variantId: "v", when: { key: "plan", is: "enterprise" }, pin: { tag: "a", kind: "prompt", contentHash: `sha256:${"e".repeat(64)}`, byteLength: 14 } }] }] }, carried: [[`sha256:${"c".repeat(64)}`, 12], [`sha256:${"e".repeat(64)}`, 14]], optional: [] },
  ],
  digests: [
    { name: "a slot with variant rules: variants enter its digest input as carried, each pin projected as a slot (0.4.4)", slots: [variantSlot, slots[1]], releaseDigest: variantDigest },
    { name: "an open slot projects the listed members it has", slots: [laterSlot], releaseDigest: releaseDigest([laterSlot]) },
    { name: "an open slot with nothing but tag, kind and requires", slots: [{ tag: "support.later", kind: "later_kind", requires: ["later_slots"] }], releaseDigest: releaseDigest([{ tag: "support.later", kind: "later_kind", requires: ["later_slots"] }]) },
    { name: "a release beside an open slot", slots: [slots[0], laterSlot, slots[1]], releaseDigest: releaseDigest([slots[0], laterSlot, slots[1]]) },
    { name: "a golden set without repeats: the digest it had before 0.4.7 (each case runs once)", slots: goldenSlots, releaseDigest: goldenDigest },
    { name: "a golden set with repeats: repeats enter its digest input (0.4.7, scenario_repeats)", slots: repeatsSlots, releaseDigest: repeatsDigest },
    { name: "a release with a segments block: the input is { segments, slots }, the block as carried (0.4.8)", slots, segments: segmentsBlock, releaseDigest: segmentsDigest },
    { name: "an arm beside a segments block: its override in place, the manifest's block unchanged (0.4.8)", slots: [slots[0], candidateTriage], segments: segmentsBlock, releaseDigest: segmentsArmDigest },
    { name: "the same pins without a segments block: the bare pins array, the digest they always had (0.4.8)", slots, releaseDigest: digest },
    { name: "a segments block out of canonical order: the digest covers the block as carried, never reordered (0.4.8)", slots, segments: segmentsOutOfOrder, releaseDigest: segmentsOutOfOrderDigest },
    { name: "segment rules beside a segments block: each rule's segments enter the digest input (0.4.8)", slots: segmentRuleSlots, segments: segmentsBlock, releaseDigest: segmentRulesDigest },
  ],
};
const out = process.argv[2];
if (!out) throw new Error("usage: gen_trust_vectors.mjs <out.json>");
writeFileSync(out, `${JSON.stringify(doc, null, 2)}\n`);
console.log(`${rootCases.length} root cases, ${manifestCases.length} manifest cases -> ${out}`);
