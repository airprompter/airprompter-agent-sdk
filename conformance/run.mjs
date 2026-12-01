#!/usr/bin/env node
// Protocol conformance: schemas compile, examples validate (and the refused
// ones do not), the semantic rules the schema cannot express hold on every
// example manifest, and the reference implementations pass every vector.
// Exit code 1 on the first failing section; every check in a section runs.
//
//   $ cd conformance && npm ci && node run.mjs
//   $ npm test     # run.mjs, then the harness's own tests

import { readFileSync, readdirSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

import {
  AssignmentError,
  CanonicalJsonError,
  assignArm,
  canonicalJson,
  orderedSteps,
  releaseDigest,
  sha256Prefixed,
  validateArms,
  decodeBase64Url,
  effectiveArms,
  mintRunRef,
  parseRunRef,
  runRefKeyFrom,
  rampWeightsAt,
  validateRamp,
  liveRampStep,
  heldRampStep,
  newestHoldRead,
  resolveVariant,
} from "./reference.mjs";
import { carriedHashes, frozenTags, optionalHashes, servableExperiments, servableSlots, trustedRootFromPinnedKey, verifyManifest, verifyRootMetadata } from "./trust.mjs";
import { LATENCY_BUCKET_EDGES_MS, SEGMENT_MAX_BYTES, SegmentPlanner, WindowAggregator, epochMinute, inspectLines, latencyBucketIndex, minuteOf, normalizeFeedback, segmentName, WINDOW_FIELDS_4_5_0 } from "./spool.mjs";
import { checksRefusals, evaluateChecks, patternRefusal, projectChecks } from "./checks.mjs";
import { spoolRowsToOtlp } from "./otel.mjs";
import { datastoreKeys, decodeRecord, encodeRecord } from "./datastore.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const protocolDir = join(here, "..", "protocol");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

let failures = 0;
const ok = (label) => console.log(`  ok   ${label}`);
const fail = (label, detail) => {
  failures += 1;
  console.log(`  FAIL ${label}${detail ? `\n       ${detail}` : ""}`);
};
const section = (title) => console.log(`\n${title}`);
const sameList = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---------------------------------------------------------------------------
section("schemas compile (draft 2020-12)");
// strictRequired is an ajv lint opinion (a `then: { required }` next to its `properties`), not a spec rule.
const ajv = new Ajv2020({ strict: true, strictRequired: false, allErrors: true, allowUnionTypes: true });
addFormats(ajv);
const schemaDir = join(protocolDir, "schemas");
const schemaFiles = readdirSync(schemaDir).filter((f) => f.endsWith(".schema.json")).sort();
for (const file of schemaFiles) ajv.addSchema(readJson(join(schemaDir, file)));
const schemaIds = {};
for (const file of schemaFiles) {
  const schema = readJson(join(schemaDir, file));
  try {
    ajv.getSchema(schema.$id);
    schemaIds[basename(file, ".schema.json")] = schema.$id;
    ok(file);
  } catch (error) {
    fail(file, error.message);
  }
}

const validatorFor = (name) => {
  const [base, fragment] = name.split("#");
  const id = schemaIds[base] + (fragment ? `#${fragment}` : "");
  const validate = ajv.getSchema(id);
  if (!validate) throw new Error(`no schema ${id}`);
  return validate;
};

// ---------------------------------------------------------------------------
section("examples validate");
const exampleSchema = (file) => {
  if (file.startsWith("manifest")) return "manifest";
  if (file.startsWith("key-set")) return "key-set";
  if (file.startsWith("bundle")) return "bundle";
  if (file.startsWith("heartbeat.request")) return "heartbeat#/$defs/request";
  if (file.startsWith("heartbeat.response")) return "heartbeat#/$defs/response";
  if (file.startsWith("edge-pointer")) return "edge-pointer";
  if (file.startsWith("store.")) return "store";
  if (file.startsWith("daemon.")) return "daemon";
  if (file.startsWith("spool-manifest")) return "spool-manifest";
  throw new Error(`no schema mapping for example ${file}`);
};
const exampleDir = join(protocolDir, "examples");
const examples = readdirSync(exampleDir).filter((f) => f.endsWith(".json")).sort();
const loaded = {};
for (const file of examples) {
  const document = readJson(join(exampleDir, file));
  loaded[file] = document;
  const validate = validatorFor(exampleSchema(file));
  if (validate(document)) ok(file);
  else fail(file, ajv.errorsText(validate.errors, { separator: "\n       " }));
}

section("refused examples are refused");
const refusedDir = join(exampleDir, "refused");
for (const file of readdirSync(refusedDir).filter((f) => f.endsWith(".json")).sort()) {
  const entry = readJson(join(refusedDir, file));
  const name = { manifest: "manifest", "key-set": "key-set", bundle: "bundle", "heartbeat-request": "heartbeat#/$defs/request", "heartbeat-response": "heartbeat#/$defs/response", "edge-pointer": "edge-pointer", store: "store", daemon: "daemon", "spool-manifest": "spool-manifest" }[entry.schema];
  const validate = validatorFor(name);
  // Refused for the reason it names: the schema's error sits at the path the fixture says, not just anywhere.
  if (validate(entry.document)) fail(file, `accepted, but: ${entry.reason}`);
  else if (typeof entry.code !== "string" || typeof entry.at !== "string") fail(file, "names no code and path");
  else if (!validate.errors.some((error) => error.instancePath.startsWith(entry.at))) fail(file, `refused elsewhere than ${entry.at}: ${ajv.errorsText(validate.errors)}`);
  else ok(`${file} — ${entry.reason}`);
}

section("rubric slots and their payloads (4.7.0, rubric_slots)");
{
  // Every rubric slot and rubric override the trust vectors seal is the five-member shape, and every rubric payload they
  // carry is a rubric document; the hand-written refusals are the shapes a reader treats as no rubric.
  const slotValidate = validatorFor("manifest#/$defs/slot");
  const rubricValidate = validatorFor("rubric");
  const vectors = readJson(join(protocolDir, "vectors", "manifest-verify.json")).manifests;
  let entries = 0;
  let documents = 0;
  for (const c of vectors) {
    const carried = new Map((c.payloads ?? []).map((entry) => [entry.contentHash, Buffer.from(entry.bytes, "base64url")]));
    const payload = c.manifest.payload;
    const rubrics = [...(payload.slots ?? []), ...(payload.experiments ?? []).flatMap((experiment) => (Array.isArray(experiment.arms) ? experiment.arms : []).flatMap((arm) => arm.overrides ?? []))].filter((entry) => entry?.kind === "rubric" && entry.contentHash);
    for (const entry of rubrics) {
      entries += 1;
      if (!slotValidate(entry)) fail(`${c.name}: rubric entry ${entry.tag}`, ajv.errorsText(slotValidate.errors));
      const bytes = carried.get(entry.contentHash);
      if (!bytes) continue;
      documents += 1;
      const document = JSON.parse(bytes.toString("utf8"));
      if (!rubricValidate(document)) fail(`${c.name}: rubric payload of ${entry.tag}`, ajv.errorsText(rubricValidate.errors));
      else if (canonicalJson(document) !== bytes.toString("utf8")) fail(`${c.name}: rubric payload of ${entry.tag} is canonical JSON`);
    }
  }
  if (entries >= 4 && documents >= 2) ok(`${entries} rubric entries and ${documents} rubric payloads in manifest-verify.json validate`);
  else fail("the trust vectors carry rubric entries and payloads", `${entries} entries, ${documents} payloads`);
  const good = { appliesTo: "support.triage", rubricId: "agent-judge-criteria@2", criteria: [{ id: "c1", text: "Names exactly one category." }] };
  const refusedDocuments = [
    ["no criteria", { ...good, criteria: [] }],
    ["eight criteria", { ...good, criteria: Array.from({ length: 8 }, (_, i) => ({ id: `c${i + 1}`, text: "A criterion." })) }],
    ["a criterion of 281 characters", { ...good, criteria: [{ id: "c1", text: "x".repeat(281) }] }],
    ["a criterion of white space only", { ...good, criteria: [{ id: "c1", text: "   " }] }],
    ["a control character in a criterion", { ...good, criteria: [{ id: "c1", text: "Line one\nline two" }] }],
    ["an id outside c1..c99", { ...good, criteria: [{ id: "c0", text: "A criterion." }] }],
    ["another rubricId", { ...good, rubricId: "agent-judge-criteria@3" }],
    ["a member this version does not define", { ...good, weights: [1] }],
  ];
  if (rubricValidate(good) && rubricValidate({ ...good, criteria: [{ id: "c1", text: "x".repeat(280) }] })) ok("a rubric document with 1..7 criteria of up to 280 characters validates");
  else fail("a rubric document validates", ajv.errorsText(rubricValidate.errors));
  for (const [name, document] of refusedDocuments) {
    if (rubricValidate(document)) fail(`rubric payload refused: ${name}`, "accepted");
    else ok(`rubric payload refused: ${name}`);
  }
}

section("audience selector schemas match negotiated semantics");
const audienceVectors = readJson(join(protocolDir, "vectors", "audiences.json"));
const validateManifest = validatorFor("manifest");
for (const vector of audienceVectors.manifests.filter((entry) => typeof entry.schemaOk === "boolean")) {
  const accepted = validateManifest(vector.manifest);
  if (accepted === vector.schemaOk) ok(vector.name);
  else fail(vector.name, `schema ${accepted ? "accepted" : "refused"}; expected ${vector.schemaOk ? "accepted" : "refused"}`);
}

// ---------------------------------------------------------------------------
section("manifest rules the schema cannot express");
const manifestRules = (label, manifest) => {
  const payload = manifest.payload;
  const tags = payload.slots.map((s) => s.tag);
  const sorted = [...tags].sort();
  if (tags.join("\n") !== sorted.join("\n")) fail(`${label}: slots sorted by tag`);
  else if (new Set(tags).size !== tags.length) fail(`${label}: slot tags unique`);
  else ok(`${label}: slots sorted and unique`);

  const digest = releaseDigest(payload.slots);
  if (digest === payload.releaseDigest) ok(`${label}: releaseDigest reproduces from slots`);
  else fail(`${label}: releaseDigest`, `computed ${digest}, manifest says ${payload.releaseDigest}`);

  for (const slot of payload.slots) {
    if (slot.kind !== "workflow") continue;
    try {
      orderedSteps(slot.tag, slot.steps);
      ok(`${label}: ${slot.tag} steps are 1-based, contiguous, tagged <tag>#<n>`);
    } catch (error) {
      fail(`${label}: ${slot.tag} steps`, error.message);
    }
  }

  for (const experiment of payload.experiments ?? []) {
    const { arms } = experiment;
    try {
      validateArms(arms);
      decodeBase64Url(experiment.salt);
      ok(`${label}: ${experiment.experimentId} weights sum to 10000 and the salt decodes`);
    } catch (error) {
      fail(`${label}: ${experiment.experimentId}`, error.message);
    }
    const control = arms[0];
    if (control.releaseDigest !== payload.releaseDigest || control.overrides.length !== 0) {
      fail(`${label}: first arm is the control arm (manifest digest, no overrides)`);
    } else ok(`${label}: first arm is the control arm`);
    for (const arm of arms.slice(1)) {
      const byTag = new Map(payload.slots.map((s) => [s.tag, s]));
      for (const override of arm.overrides) {
        // 4.7.0: a rubric override the control lacks is an addition (assignment-hash.md); any other names a slot.
        if (!byTag.has(override.tag) && override.kind !== "rubric") fail(`${label}: arm ${arm.arm} overrides unknown slot ${override.tag}`);
        byTag.set(override.tag, override);
      }
      const armDigest = releaseDigest([...byTag.values()]);
      if (armDigest === arm.releaseDigest) ok(`${label}: arm ${arm.arm} digest reproduces from slots + overrides`);
      else fail(`${label}: arm ${arm.arm} digest`, `computed ${armDigest}, manifest says ${arm.releaseDigest}`);
    }
    if (payload.requireCountersign) {
      const signed = new Set((manifest.countersignatures ?? []).map((c) => c.releaseDigest));
      const missing = arms.map((a) => a.releaseDigest).filter((d) => !signed.has(d));
      if (missing.length === 0) ok(`${label}: every arm's release is countersigned (D58)`);
      else fail(`${label}: countersign covers every arm`, `missing ${missing.join(", ")}`);
    }
  }
  for (const directive of payload.directives) {
    if (directive.kind === "request_unlock" && directive.expiresAt <= directive.requestedAt) fail(`${label}: unlock request expires after it was requested`);
  }
};
for (const [file, document] of Object.entries(loaded)) {
  if (file.startsWith("manifest")) manifestRules(file, document);
  if (file === "bundle.plaintext.json") {
    const contents = document.encryption.contents;
    manifestRules(`${file} › manifest`, contents.manifest);
    const referenced = new Set();
    for (const slot of contents.manifest.payload.slots) {
      referenced.add(slot.contentHash);
      for (const step of slot.steps ?? []) referenced.add(step.contentHash);
    }
    for (const experiment of contents.manifest.payload.experiments ?? []) for (const arm of experiment.arms) for (const o of arm.overrides) referenced.add(o.contentHash);
    const carried = new Map(contents.payloads.map((p) => [p.contentHash, p]));
    const missing = [...referenced].filter((h) => !carried.has(h));
    if (missing.length) fail(`${file}: bundle carries every referenced payload`, missing.join(", "));
    else ok(`${file}: bundle carries every referenced payload`);
    let hashesOk = true;
    for (const p of contents.payloads) {
      const bytes = Buffer.from(p.bytes, "base64url");
      if (bytes.length !== p.byteLength || sha256Prefixed(bytes) !== p.contentHash) {
        hashesOk = false;
        fail(`${file}: payload ${p.contentHash} bytes match hash and length`);
      }
    }
    if (hashesOk) ok(`${file}: every payload's bytes hash to its contentHash`);
    if (contents.notAfter <= contents.createdAt) fail(`${file}: notAfter after createdAt`);
  }
}

// ---------------------------------------------------------------------------
section("vectors: canonical JSON");
const cj = readJson(join(protocolDir, "vectors", "canonical-json.json"));
for (const vector of cj.vectors) {
  try {
    const text = canonicalJson(vector.input);
    const digest = sha256Prefixed(Buffer.from(text, "utf8"));
    if (text === vector.canonical && digest === vector.sha256) ok(vector.name);
    else fail(vector.name, `text ${text === vector.canonical ? "matches" : "differs"}, digest ${digest === vector.sha256 ? "matches" : "differs"}`);
  } catch (error) {
    fail(vector.name, error.message);
  }
}
const refusedInputs = {
  undefined_value: { a: undefined },
  non_integer_number: { n: 1.5 },
  non_finite_number: { n: Number.POSITIVE_INFINITY },
  unsafe_integer: { n: Number.MAX_SAFE_INTEGER + 2 },
  unsupported_type: { d: new Date(0) },
  cycle: (() => {
    const o = {};
    o.self = o;
    return o;
  })(),
};
for (const refused of cj.refused) {
  const input = "input" in refused ? refused.input : refusedInputs[refused.reason];
  try {
    canonicalJson(input);
    fail(`refused: ${refused.name}`, "encoded instead of refusing");
  } catch (error) {
    if (error instanceof CanonicalJsonError && error.reason === refused.reason) ok(`refused: ${refused.name} → ${refused.reason}`);
    else fail(`refused: ${refused.name}`, `expected ${refused.reason}, got ${error.reason ?? error.message}`);
  }
}

section("vectors: workflow steps");
const ws = readJson(join(protocolDir, "vectors", "workflow-steps.json"));
for (const vector of ws.vectors) {
  try {
    const steps = orderedSteps(vector.slotTag, vector.steps);
    const order = steps.map((s) => s.stepId);
    if (vector.refuse) fail(vector.name, `expected refusal ${vector.refuse}`);
    else if (order.join() === vector.expectedOrder.join()) ok(vector.name);
    else fail(vector.name, `order ${order.join(", ")}`);
  } catch (error) {
    if (vector.refuse && error.reason === vector.refuse) ok(`${vector.name} → ${vector.refuse}`);
    else fail(vector.name, error.message);
  }
}

section("vectors: assignment");
const as = readJson(join(protocolDir, "vectors", "assignment.json"));
for (const c of as.cases) {
  try {
    const result = assignArm({ salt: c.salt, subject: c.subject, arms: c.arms });
    const e = c.expected;
    if (result.subjectHash === e.subjectHash && result.bucket === e.bucket && result.arm === e.arm) ok(c.name);
    else fail(c.name, `got ${JSON.stringify(result)}, expected ${JSON.stringify(e)}`);
  } catch (error) {
    fail(c.name, error.message);
  }
}
for (const r of as.refused) {
  try {
    assignArm({ salt: r.salt, subject: "user-1", arms: r.arms });
    fail(`refused: ${r.name}`, "assigned instead of refusing");
  } catch (error) {
    if (error instanceof AssignmentError && error.reason === r.reason) ok(`refused: ${r.name} → ${r.reason}`);
    else fail(`refused: ${r.name}`, `expected ${r.reason}, got ${error.reason ?? error.message}`);
  }
}

section("vectors: live step and rollout holds (4.2.0)");
for (const c of readJson(join(protocolDir, "vectors", "live-step.json")).cases) {
  const got = liveRampStep(c.plan, { at: c.at, atStepIndex: c.atStepIndex });
  if (got.index === c.expected.index && got.weightBps === c.expected.weightBps) ok(`live step: ${c.name}`);
  else fail(`live step: ${c.name}`, `${JSON.stringify(got)} ≠ ${JSON.stringify(c.expected)}`);
}
const holdValidate = ajv.getSchema("https://airprompter.com/protocol/4/manifest.schema.json#/$defs/rolloutHold");
for (const c of readJson(join(protocolDir, "vectors", "ramp.json")).holds) {
  const nowMs = Date.parse(c.now);
  const observation = newestHoldRead(c.reads, { nowMs, leaseSeconds: c.leaseSeconds });
  const wrong = c.experiments.flatMap((experiment) => {
    const got = heldRampStep({ experiment, nowMs, observation, autoAdvance: c.localAutoAdvance, lastIndex: c.lastSteps[experiment.experimentId] ?? null });
    const expected = c.expected[experiment.experimentId];
    // Every hold a read carries is the wire shape the three carriers share.
    for (const read of c.reads) for (const hold of read.holds) if (!holdValidate(hold)) return [`${read.carrier} hold ${JSON.stringify(hold)} fails the schema`];
    return got.step === expected.step && got.weightBps.join() === expected.weightBps.join() ? [] : [`${experiment.experimentId}: ${JSON.stringify(got)} ≠ ${JSON.stringify(expected)}`];
  });
  if (wrong.length === 0) ok(`holds: ${c.name}`);
  else fail(`holds: ${c.name}`, wrong.join("; "));
}

section("vectors: variant rules (4.4.0)");
const variantVectors = readJson(join(protocolDir, "vectors", "variants.json"));
if (variantVectors.cases.length >= 30) ok(`variants.json carries ${variantVectors.cases.length} cases (at least 30)`);
else fail("variants.json", `${variantVectors.cases.length} cases, fewer than 30`);
for (const c of variantVectors.cases) {
  const got = resolveVariant(c.slot, c.tags, c.capabilities ?? []);
  if (got.variantId === c.expect.variantId && got.pin.versionId === c.expect.versionId) ok(`variant: ${c.name}`);
  else fail(`variant: ${c.name}`, `${got.variantId} ${got.pin.versionId} ≠ ${c.expect.variantId} ${c.expect.versionId}`);
}

section("vectors: ramp plan (S9)");
const rp = readJson(join(protocolDir, "vectors", "ramp.json"));
for (const c of rp.cases) {
  try {
    validateRamp(c.ramp, c.arms.length);
    const disabled = new Set(c.directives.filter((d) => d.kind === "disable" && d.scope === "arm").map((d) => d.arm));
    const check = (nowText, expectedWeights, assignments, field) => {
      const nowMs = Date.parse(nowText);
      const weights = rampWeightsAt(c.arms, c.ramp, nowMs);
      if (expectedWeights && weights.join() !== expectedWeights.join()) throw new Error(`weights at ${nowText}: ${weights.join()} ≠ ${expectedWeights.join()}`);
      const arms = effectiveArms({ arms: c.arms, ramp: c.ramp, disabledArms: disabled, nowMs });
      for (const entry of assignments) {
        const result = assignArm({ salt: c.salt, subject: entry.subject, arms });
        if (result.bucket !== entry.bucket || result.arm !== entry[field]) throw new Error(`${entry.subject}: ${result.arm}/${result.bucket} ≠ ${entry[field]}/${entry.bucket}`);
      }
    };
    if (c.hosts) {
      check(c.hosts.hostA.now, c.hosts.hostA.weightBps, c.expected.assignments, "hostA");
      check(c.hosts.hostB.now, c.hosts.hostB.weightBps, c.expected.assignments, "hostB");
      const disagreements = c.expected.assignments.filter((e) => e.hostA !== e.hostB).length;
      if (disagreements !== c.expected.disagreements) throw new Error(`${disagreements} disagreements, expected ${c.expected.disagreements}`);
      if (c.expected.assignments.some((e) => e.hostA === "candidate" && e.hostB === "control")) throw new Error("a subject moved from candidate back to control");
    } else {
      check(c.now, c.expected.weightBps, c.expected.assignments, "arm");
    }
    ok(c.name);
  } catch (error) {
    fail(c.name, error.message);
  }
}
for (const r of rp.refused) {
  try {
    validateRamp(r.ramp, r.arms.length);
    fail(`refused: ${r.name}`, "accepted instead of refusing");
  } catch (error) {
    if (error instanceof AssignmentError && error.reason === r.reason) ok(`refused: ${r.name} → ${r.reason}`);
    else fail(`refused: ${r.name}`, `expected ${r.reason}, got ${error.reason ?? error.message}`);
  }
}

section("vectors: trust chain (root metadata)");
// A case with `reader` holds only for a reader with (`has`) or without (`lacks`) those capabilities. The reference
// verifier (trust.mjs) implements none, so it is the reader without every capability; the SDKs run the `has` cases.
const forThisReader = (c) => (c.reader?.has ?? []).length === 0;
const trustPath = process.env.TRUST_VECTORS ?? join(protocolDir, "vectors", "manifest-verify.json");
const tv = readJson(trustPath);
const verdictMatches = (result, expected) => result.ok === expected.ok && (expected.ok ? (expected.signingKeyId === undefined || result.signingKeyId === expected.signingKeyId) && (expected.generation === undefined || result.generation === expected.generation) : result.reason === expected.reason);
for (const c of tv.rootMetadata) {
  const trusted = c.trustedRoot ?? trustedRootFromPinnedKey({ purpose: c.purpose, environment: c.environment, pinnedRootJwk: c.pinnedRoot });
  const result = verifyRootMetadata({ candidate: c.candidate, trusted, now: c.now });
  if (verdictMatches(result, c.expected)) ok(c.name);
  else fail(c.name, `got ${JSON.stringify(result)}, expected ${JSON.stringify(c.expected)}`);
}

section("vectors: trust chain (manifests)");
for (const c of readJson(join(protocolDir, "vectors", "manifest-verify.json")).digests) {
  if (releaseDigest(c.slots) === c.releaseDigest) ok(`digest: ${c.name}`);
  else fail(`digest: ${c.name}`, releaseDigest(c.slots));
}
for (const c of readJson(join(protocolDir, "vectors", "manifest-verify.json")).manifests.filter((entry) => entry.frozenTags)) {
  if (sameList(frozenTags(c.manifest.payload), c.frozenTags)) ok(`frozen: ${c.name}`);
  else fail(`frozen: ${c.name}`, frozenTags(c.manifest.payload).join(", "));
}
for (const c of readJson(join(protocolDir, "vectors", "manifest-verify.json")).manifests.filter((entry) => entry.frozenRuns)) {
  for (const entry of c.frozenRuns) {
    if (sameList(frozenTags(c.manifest.payload, entry.tags), entry.frozenTags)) ok(`frozen: ${c.name}: ${entry.name}`);
    else fail(`frozen: ${c.name}: ${entry.name}`, frozenTags(c.manifest.payload, entry.tags).join(", "));
  }
}
section("vectors: heartbeat readers");
for (const c of readJson(join(protocolDir, "vectors", "heartbeat-readers.json")).cases) {
  const writer = ajv.getSchema("https://airprompter.com/protocol/4/heartbeat.schema.json#/$defs/request")(c.document);
  if (writer === c.writerSchema && c.reader === "accepted") ok(`heartbeat reader: ${c.name}`);
  else fail(`heartbeat reader: ${c.name}`, `writer schema ${writer}, expected ${c.writerSchema}`);
}
for (const c of readJson(join(protocolDir, "vectors", "manifest-verify.json")).carriers) {
  const carried = [...carriedHashes(c.payload)].sort(([a], [b]) => (a < b ? -1 : 1));
  const optional = [...optionalHashes(c.payload)].sort();
  if (JSON.stringify(carried) === JSON.stringify(c.carried) && JSON.stringify(optional) === JSON.stringify(c.optional)) ok(`carried: ${c.name}`);
  else fail(`carried: ${c.name}`, JSON.stringify({ carried, optional }));
}
for (const c of readJson(join(protocolDir, "vectors", "manifest-verify.json")).manifests.filter((entry) => entry.servableTags && forThisReader(entry))) {
  const tags = servableSlots(c.manifest.payload).map((slot) => slot.tag);
  if (sameList(tags, c.servableTags) && servableExperiments(c.manifest.payload).every((experiment) => !c.skippedTags.includes(experiment.tag))) ok(`servable slots: ${c.name}`);
  else fail(`servable slots: ${c.name}`, tags.join(", "));
}
for (const c of tv.manifests.filter(forThisReader)) {
  const payloads = c.payloads ? new Map(c.payloads.map((p) => [p.contentHash, Buffer.from(p.bytes, "base64url")])) : null;
  const result = verifyManifest({
    manifest: c.manifest,
    root: c.root,
    now: c.now,
    scope: c.scope,
    storedGeneration: c.storedGeneration,
    carrying: c.carrying === true,
    absentRequires: c.absentRequires === true,
    payloads,
    countersignRoot: c.countersignRoot ?? null,
    requireCountersign: c.requireCountersign ?? false,
  });
  if (verdictMatches(result, c.expected)) ok(c.name);
  else fail(c.name, `got ${JSON.stringify(result)}, expected ${JSON.stringify(c.expected)}`);
}
const refusalEnum = readJson(join(schemaDir, "heartbeat.schema.json")).$defs.request.properties.refusal.enum;
for (const reason of new Set([...tv.rootMetadata, ...tv.manifests].filter((c) => !c.expected.ok).map((c) => c.expected.reason))) {
  if (refusalEnum.includes(reason)) ok(`refusal ${reason} is reportable on heartbeat`);
  else fail(`refusal ${reason} is reportable on heartbeat`, "missing from heartbeat.schema.json refusal enum");
}

section("vectors: spool (buckets, minutes, names, rotation, windows)");
const sp = readJson(join(protocolDir, "vectors", "spool.json"));
if (sp.latencyBuckets.edges.join() === LATENCY_BUCKET_EDGES_MS.join() && sp.segmentMaxBytes === SEGMENT_MAX_BYTES) ok("edges and the segment cap match the schema and the format");
else fail("edges and the segment cap", "vector disagrees with latency-buckets.json / spool-format.md");
{
  const wrong = sp.latencyBuckets.cases.filter((c) => latencyBucketIndex(c.latencyMs) !== c.bucket);
  if (wrong.length === 0) ok(`${sp.latencyBuckets.cases.length} latency values bucket as expected`);
  else fail("latency buckets", wrong.map((c) => `${c.latencyMs} ms → ${latencyBucketIndex(c.latencyMs)}, expected ${c.bucket}`).join("; "));
}
for (const c of sp.minutes) {
  if (minuteOf(c.epochMs) === c.minute && epochMinute(c.epochMs) === c.epochMinute) ok(`minute: ${c.name}`);
  else fail(`minute: ${c.name}`, `${minuteOf(c.epochMs)} / ${epochMinute(c.epochMs)}`);
}
for (const c of sp.segmentNames) {
  const name = segmentName(c.instanceId, epochMinute(c.epochMs), c.n);
  if (name === c.name) ok(`segment name ${c.name}`);
  else fail(`segment name ${c.name}`, name);
}
for (const c of sp.rotation) {
  const planner = new SegmentPlanner(c.instanceId);
  const got = c.appends.map((a) => planner.append(a.epochMs, a.lineBytes));
  const mismatch = got.findIndex((g, i) => g.segment !== c.appends[i].segment || g.rotated !== c.appends[i].rotated);
  if (mismatch === -1) ok(`rotation: ${c.name}`);
  else fail(`rotation: ${c.name}`, `append ${mismatch}: got ${JSON.stringify(got[mismatch])}, expected ${JSON.stringify({ segment: c.appends[mismatch].segment, rotated: c.appends[mismatch].rotated })}`);
}
const windowValidate = validatorFor("telemetry-window");
const spoolRowValidate = validatorFor("spool-rows");
const windowKey = (row) => JSON.stringify([row.minute, row.tag, row.artifactId ?? null, row.versionId, row.arm, row.model, row.status, row.errorClass ?? null, row.audienceIds ?? null, row.outcomeRunMinute ?? null, row.step ?? null]);
const sortRows = (rows) => [...rows].sort((a, b) => (windowKey(a) < windowKey(b) ? -1 : 1));
// Key-order-insensitive equality (rows carry non-integer sums, so not the protocol's canonical form).
const stable = (value) => (Array.isArray(value) ? value.map(stable) : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, stable(value[k])])) : value);
const sameJson = (a, b) => JSON.stringify(stable(a)) === JSON.stringify(stable(b));
for (const c of sp.windows) {
  const aggregator = new WindowAggregator({ instanceId: c.instanceId, instanceClass: c.instanceClass, sdk: c.sdk });
  const refusals = [];
  for (const event of c.events) {
    if (event.kind === "observe") aggregator.observe(event.at, event.observation);
    else if (event.kind === "recordRun") aggregator.recordRun(event.at, event.run);
    else if (event.kind === "recordStep") aggregator.recordStep(event.at, event.step);
    else if (event.kind === "feedback") aggregator.outcomes(event.at, event.feedback);
    else if (event.kind === "refusal") refusals.push({ type: "refusal", v: 1, at: new Date(event.at).toISOString(), instanceId: c.instanceId, reason: event.reason, generation: event.generation, tag: event.tag ?? null });
    else if (event.kind === "close") aggregator.close(event.at);
  }
  const got = sortRows(aggregator.emitted);
  const expected = sortRows(c.expectedWindows);
  const gotSteps = sortRows(aggregator.emittedSteps);
  const expectedSteps = sortRows(c.expectedSteps);
  if (got.length === expected.length && got.every((row, i) => sameJson(row, expected[i])) && sameJson(gotSteps, expectedSteps) && sameJson(refusals, c.expectedRefusals)) ok(`windows: ${c.name}`);
  else fail(`windows: ${c.name}`, `got ${JSON.stringify(got)} / ${JSON.stringify(gotSteps)} / ${JSON.stringify(refusals)}\n       expected ${JSON.stringify(expected)} / ${JSON.stringify(expectedSteps)} / ${JSON.stringify(c.expectedRefusals)}`);
  for (const row of c.expectedWindows) {
    if (!windowValidate(row)) fail(`windows: ${c.name} row validates against telemetry-window`, ajv.errorsText(windowValidate.errors));
    if (!spoolRowValidate(row)) fail(`windows: ${c.name} row validates against spool-rows`, ajv.errorsText(spoolRowValidate.errors));
  }
  for (const row of c.expectedSteps) if (!spoolRowValidate(row)) fail(`windows: ${c.name} step row validates against spool-rows`, ajv.errorsText(spoolRowValidate.errors));
  for (const row of c.expectedRefusals) {
    if (!spoolRowValidate(row)) fail(`windows: ${c.name} refusal validates against spool-rows`, ajv.errorsText(spoolRowValidate.errors));
  }
}
// AIR-2607: an unpaired UTF-16 surrogate has no UTF-8 form, and the service refuses it at ingest (malformed_utf16). The
// schemas refuse it in a row's step, versionId, model and sdk; a paired surrogate (one astral character) stays valid.
{
  const windowRow = sp.windows.flatMap((c) => c.expectedWindows)[0];
  const stepRow = sp.windows.flatMap((c) => c.expectedSteps)[0];
  if (!windowRow || !stepRow) fail("lone surrogates", "the spool vectors carry no window row or no step row to vary");
  else {
    const cases = [
      ["window", windowRow, "versionId", windowValidate],
      ["window", windowRow, "model", windowValidate],
      ["window", windowRow, "sdk", windowValidate],
      ["step", stepRow, "step", spoolRowValidate],
      ["step", stepRow, "versionId", spoolRowValidate],
      ["step", stepRow, "model", spoolRowValidate],
      ["step", stepRow, "sdk", spoolRowValidate],
    ];
    for (const [kind, row, field, validate] of cases) {
      for (const [label, value, valid] of [["a lone high surrogate", "ver\uD800x", false], ["a lone low surrogate", "\uDC00", false], ["a reversed pair", "a\uDC00\uD800", false], ["a paired surrogate", "ver_\u{1F600}", true]]) {
        const accepted = validate({ ...row, [field]: value });
        if (accepted === valid) ok(`lone surrogates: a ${kind} row's ${field} with ${label} is ${valid ? "accepted" : "refused"}`);
        else fail(`lone surrogates: a ${kind} row's ${field} with ${label}`, accepted ? "accepted" : ajv.errorsText(validate.errors));
      }
    }
  }
}
for (const c of sp.tolerance) {
  const got = inspectLines(c);
  const sortStripped = (entry) => ({ ...entry, stripped: [...entry.stripped].sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)) });
  if (sameJson(sortStripped(got), sortStripped(c.expected))) ok(`tolerance: ${c.name}`);
  else fail(`tolerance: ${c.name}`, JSON.stringify(got));
}
// AIR-2576 (4.6.0): a reader on 4.5.0, the platform's included, takes a row carrying settingsLeftOffRuns as the
// row it already knew: the field is stripped and counted, never a refusal, and every other field reads as before.
{
  const leftOff = sp.windows.find((c) => c.name.startsWith("settings left off: a measure")).expectedWindows.find((row) => row.settingsLeftOffRuns !== undefined);
  const { settingsLeftOffRuns: _measure, ...asBefore } = leftOff;
  const lines = [JSON.stringify(leftOff), JSON.stringify({ ...leftOff, settingsLeftOffRuns: leftOff.count + 5 })];
  const got = inspectLines({ instanceId: leftOff.instanceId, lines, nowMs: Date.parse(leftOff.minute), windowFields: WINDOW_FIELDS_4_5_0 });
  const want = { rows: [asBefore, asBefore], invalid: [], skipped: [], stripped: [{ line: 1, field: "settingsLeftOffRuns" }, { line: 2, field: "settingsLeftOffRuns" }] };
  if (sameJson(got, want)) ok("tolerance: a reader on 4.5.0 strips settingsLeftOffRuns and keeps the row, even a value it could not have checked");
  else fail("tolerance: a reader on 4.5.0 strips settingsLeftOffRuns", JSON.stringify(got));
}
for (const c of sp.invalidArtifactIds) {
  try {
    new WindowAggregator({ instanceId: "i-invalid", instanceClass: "resident", sdk: "conformance/1" }).observe(Date.parse("2026-09-12T14:03:10Z"), { tag: "a.b", artifactId: c.artifactId, versionId: "v1", arm: "none", model: "m", status: "ok", latencyMs: 1 });
    fail(`windows: ${c.name} artifact identity refused`, "accepted");
  } catch (error) {
    if (String(error).includes(c.reason)) ok(`windows: ${c.name} artifact identity refused`);
    else fail(`windows: ${c.name} artifact identity refused`, String(error));
  }
}
{
  // Content never has a field in a window: the whole vector file, serialised, carries none of the strings a leak would.
  const text = JSON.stringify(sp.windows.map((c) => [c.expectedWindows, c.expectedSteps, c.expectedRefusals]));
  const forbiddenKeys = ["prompt", "text", "userId", "subject", "runRef", "message", "stack", "freeText"];
  const leaked = forbiddenKeys.filter((key) => text.includes(`"${key}"`));
  if (leaked.length === 0) ok("no window or refusal row carries a content-bearing field");
  else fail("content-bearing field in a row", leaked.join(", "));
}

section("vectors: feedback catalogue");
const fb = readJson(join(protocolDir, "vectors", "feedback.json"));
const feedbackSchema = validatorFor("feedback-signals");
for (const c of fb.cases) {
  const got = normalizeFeedback(c.signals);
  if (sameJson(got, c.expected)) ok(`feedback: ${c.name}`);
  else fail(`feedback: ${c.name}`, `got ${JSON.stringify(got)}, expected ${JSON.stringify(c.expected)}`);
  // The schema and the normaliser agree on what is entirely valid: a payload the schema accepts is never wholly rejected, and vice versa.
  const schemaAccepts = feedbackSchema(c.signals);
  const wholly = Object.keys(c.expected.rejected).length === 0 && Object.keys(c.signals).length > 0;
  const partiallyValidCorrected = Object.values(c.expected.rejected).every((r) => r === "needs_slot_enum") && Object.keys(c.expected.rejected).length > 0;
  if (schemaAccepts === (wholly || partiallyValidCorrected) || Object.keys(c.signals).length === 0) ok(`feedback: ${c.name} — schema and normaliser agree`);
  else fail(`feedback: ${c.name} — schema and normaliser agree`, `schema ${schemaAccepts ? "accepts" : "refuses"}, normaliser rejects ${JSON.stringify(c.expected.rejected)}`);
}

section("vectors: run references (spool-format.md)");
{
  const rr = fb.runRef;
  for (const c of rr.keys) {
    if (runRefKeyFrom(c.secret, c.agentId, c.target).toString("hex") === c.keyHex) ok(`run reference key: ${c.name}`);
    else fail(`run reference key: ${c.name}`);
  }
  const key = Buffer.from(rr.keyHex, "hex");
  for (const c of rr.tokens) {
    if (sameJson(parseRunRef(c.token, [key]), c.facts)) ok(`run reference parses: ${c.name}`);
    else fail(`run reference parses: ${c.name}`, JSON.stringify(parseRunRef(c.token, [key])));
    if (c.token.length > rr.bounds.readMaxTokenLength) fail(`run reference size: ${c.name}`, String(c.token.length));
    if (c.mintRefused) {
      try {
        mintRunRef(c.facts, key);
        fail(`run reference mint refused: ${c.name}`);
      } catch (error) {
        if (String(error).includes("run_ref_facts_invalid")) ok(`run reference mint refused: ${c.name}`);
        else fail(`run reference mint refused: ${c.name}`, String(error));
      }
    } else if (mintRunRef(c.facts, key) === c.token && c.token.length <= rr.bounds.maxTokenLength) ok(`run reference mints: ${c.name}`);
    else fail(`run reference mints: ${c.name}`);
  }
  for (const c of rr.mintRefused) {
    try {
      mintRunRef(c.facts, key);
      fail(`run reference mint refused: ${c.name}`);
    } catch (error) {
      if (String(error).includes("run_ref_facts_invalid")) ok(`run reference mint refused: ${c.name}`);
      else fail(`run reference mint refused: ${c.name}`, String(error));
    }
  }
  const previous = Buffer.from(rr.rotation.previousKeyHex, "hex");
  if (sameJson(parseRunRef(rr.rotation.token, [key, previous]), rr.rotation.facts) && parseRunRef(rr.rotation.token, [key]) === null) ok(rr.rotation.name);
  else fail(rr.rotation.name);
  for (const c of rr.refused) {
    if (parseRunRef(c.token, [key]) === null) ok(`run reference refused: ${c.name}`);
    else fail(`run reference refused: ${c.name}`);
  }
}

section("vectors: output checks (checks.md)");
const ck = readJson(join(protocolDir, "vectors", "checks.json"));
const checkSchema = validatorFor("manifest#/$defs/outputCheck");
for (const c of ck.evaluations) {
  const got = evaluateChecks(c.checks, c.input);
  if (sameJson(got, c.expected)) ok(`checks: ${c.name}`);
  else fail(`checks: ${c.name}`, `got ${JSON.stringify(got)}, expected ${JSON.stringify(c.expected)}`);
}
for (const c of ck.patterns) {
  const got = patternRefusal(c.pattern);
  if (got === c.refusal) ok(`checks: pattern ${JSON.stringify(c.pattern).slice(0, 40)} → ${c.refusal ?? "accepted"}`);
  else fail(`checks: pattern ${JSON.stringify(c.pattern).slice(0, 40)}`, `got ${got}, expected ${c.refusal}`);
}

// ---------------------------------------------------------------------------
section("vectors: OpenTelemetry mapping (S13, docs/telemetry.md)");
const otel = readJson(join(protocolDir, "vectors", "otel-mapping.json"));
const protocolVersion = readFileSync(join(protocolDir, "VERSION"), "utf8").trim();
if (otel.protocol !== protocolVersion) fail("otel-mapping.json protocol", `${otel.protocol} vs ${protocolVersion}`);
if (sameJson(otel.explicitBoundsSeconds, LATENCY_BUCKET_EDGES_MS.slice(0, -1).map((e) => e / 1000))) ok("otel: the histogram's bounds are the spool's buckets in seconds, the last bucket the overflow");
else fail("otel: the histogram's bounds are the spool's buckets in seconds", JSON.stringify(otel.explicitBoundsSeconds));
for (const c of otel.cases) {
  const got = spoolRowsToOtlp(c.rows, { resource: c.resource });
  if (sameJson(got, c.expected)) ok(`otel: ${c.name}`);
  else fail(`otel: ${c.name}`, `the reference's request differs from the vector`);
  // Nothing in the request is prompt text or an end-user identifier: every attribute key is from the documented set.
  const keys = new Set(JSON.stringify(got).match(/"key":"([^"]+)"/g)?.map((m) => m.slice(7, -1)) ?? []);
  const allowed = new Set(["service.instance.id", "airprompter.instance.class", "telemetry.sdk.name", "telemetry.sdk.version", "gen_ai.request.model", "airprompter.prompt.tag", "airprompter.prompt.version", "airprompter.prompt.arm", "airprompter.status", "airprompter.usage.source", "airprompter.tools.reported", "error.type", "gen_ai.token.type", "airprompter.check.outcome", "airprompter.feedback.signal", "airprompter.refusal.reason", "airprompter.generation", ...Object.keys(c.resource)]);
  const strangers = [...keys].filter((k) => !allowed.has(k));
  if (strangers.length === 0) ok(`otel: ${c.name} — every attribute key is a documented one`);
  else fail(`otel: ${c.name} — every attribute key is a documented one`, strangers.join(", "));
}
for (const c of ck.declarations) {
  const got = checksRefusals(c.checks);
  if (sameJson(got, c.refusals)) ok(`checks: declaration — ${c.name}`);
  else fail(`checks: declaration — ${c.name}`, `got ${JSON.stringify(got)}, expected ${JSON.stringify(c.refusals)}`);
  // The manifest schema accepts exactly the projections of well-formed checks.
  for (const projected of projectChecks(c.checks.filter((check) => !checksRefusals([check]).length))) {
    if (checkSchema(projected)) ok(`checks: schema accepts ${projected.name}`);
    else fail(`checks: schema accepts ${projected.name}`, JSON.stringify(checkSchema.errors));
  }
}
{
  const got = projectChecks(ck.projection.checks);
  if (sameJson(got, ck.projection.expected)) ok(`checks: ${ck.projection.name}`);
  else fail(`checks: ${ck.projection.name}`, `got ${JSON.stringify(got)}`);
}

// ---------------------------------------------------------------------------
section("examples/spool-writer: the reference writers without the SDK (D66) pass the spool vectors");
{
  // TypeScript: in-process through the same vectors as the reference, then one case through a real directory.
  const example = await import("../examples/spool-writer/typescript/spool-writer.mjs");
  const drive = (writer, c) => {
    for (const event of c.events) {
      if (event.kind === "observe") writer.observe(event.observation, event.at);
      else if (event.kind === "recordRun") writer.recordRun(event.run, event.at);
      else if (event.kind === "recordStep") writer.recordStep(event.step, event.at);
      else if (event.kind === "feedback") writer.feedback(event.feedback, event.at);
      else if (event.kind === "close") writer.close(event.at);
    }
  };
  const wrongBuckets = sp.latencyBuckets.cases.filter((c) => example.latencyBucketIndex(c.latencyMs) !== c.bucket);
  if (wrongBuckets.length === 0 && sp.minutes.every((c) => example.minuteOf(c.epochMs) === c.minute) && sp.segmentNames.every((c) => example.segmentName(c.instanceId, example.epochMinute(c.epochMs), c.n) === c.name)) ok("spool-writer.mjs: buckets, minutes, segment names");
  else fail("spool-writer.mjs: buckets, minutes, segment names");
  for (const c of sp.rotation) {
    const writer = new example.SpoolWriter({ instanceId: c.instanceId });
    const got = c.appends.map((a) => writer.planSegment(a.epochMs, a.lineBytes));
    const mismatch = got.findIndex((g, i) => g.segment !== c.appends[i].segment || g.rotated !== c.appends[i].rotated);
    if (mismatch === -1) ok(`spool-writer.mjs rotation: ${c.name}`);
    else fail(`spool-writer.mjs rotation: ${c.name}`, `append ${mismatch}: got ${JSON.stringify(got[mismatch])}`);
  }
  for (const c of sp.windows) {
    const writer = new example.SpoolWriter({ instanceId: c.instanceId, instanceClass: c.instanceClass, sdk: c.sdk });
    drive(writer, c);
    const got = sortRows(writer.emitted);
    const expected = sortRows([...c.expectedWindows, ...c.expectedSteps]);
    if (got.length === expected.length && got.every((row, i) => sameJson(row, expected[i]))) ok(`spool-writer.mjs windows: ${c.name}`);
    else fail(`spool-writer.mjs windows: ${c.name}`, `got ${JSON.stringify(got)}\n       expected ${JSON.stringify(expected)}`);
    for (const row of writer.emitted) if (!spoolRowValidate(row)) fail(`spool-writer.mjs windows: ${c.name} row validates against spool-rows`, ajv.errorsText(spoolRowValidate.errors));
  }
  for (const c of sp.invalidArtifactIds) {
    try {
      new example.SpoolWriter({ instanceId: "i-invalid" }).observe({ tag: "a.b", artifactId: c.artifactId, versionId: "v1", model: "m", latencyMs: 1 }, 0);
      fail(`spool-writer.mjs: ${c.name} artifact identity refused`, "accepted");
    } catch (error) {
      if (String(error).includes(c.reason)) ok(`spool-writer.mjs: ${c.name} artifact identity refused`);
      else fail(`spool-writer.mjs: ${c.name} artifact identity refused`, String(error));
    }
  }
  const { mkdtempSync, readdirSync: listDir, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "ap-spool-example-"));
  try {
    const c = sp.windows[0];
    drive(new example.SpoolWriter({ dir, instanceId: c.instanceId, instanceClass: c.instanceClass, sdk: c.sdk }), c);
    const files = listDir(dir).sort();
    const rows = files.flatMap((f) => readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)));
    if (files.length > 0 && files.every((f) => f.endsWith(".ndjson")) && sameJson(sortRows(rows), sortRows([...c.expectedWindows, ...c.expectedSteps]))) ok(`spool-writer.mjs: a sealed segment (${files[0]}) reads back as the expected rows`);
    else fail("spool-writer.mjs: sealed segment", `files ${files.join(", ")}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // Python: its own checker, standard library only.
  const { spawnSync } = await import("node:child_process");
  const py = spawnSync("python3", [join(here, "..", "examples", "spool-writer", "python", "check_vectors.py"), join(protocolDir, "vectors", "spool.json")], { encoding: "utf8" });
  if (py.status === 0) ok(`spool_writer.py: ${py.stdout.trim()}`);
  else fail("spool_writer.py", (py.stderr || py.stdout || `exit ${py.status}`).trim().split("\n").slice(-3).join(" | "));
}

// ---------------------------------------------------------------------------
section("datastore layout and records (datastore-format.md)");
{
  const ds = readJson(join(protocolDir, "vectors", "datastore.json"));
  const recordValidate = validatorFor("datastore-record");
  for (const c of ds.keys) {
    const k = datastoreKeys(c.prefix, c.key);
    const got = { releasesPrefix: k.releasesPrefix, release: k.release(c.generation), latest: k.latest, edge: k.edge, control: k.control, disables: k.disables };
    if (JSON.stringify(got) === JSON.stringify(c.expect)) ok(`keys: ${c.name}`);
    else fail(`keys: ${c.name}`, JSON.stringify(got));
  }
  for (const c of ds.records) {
    const text = encodeRecord(c.fields);
    if (text !== c.text) fail(`record: ${c.name} encodes canonically`, text);
    else if (!recordValidate(JSON.parse(text))) fail(`record: ${c.name} validates`, ajv.errorsText(recordValidate.errors));
    else {
      try {
        decodeRecord(text, c.fields.kind, c.fields.kind === "release" ? c.fields.generation : undefined);
        ok(`record: ${c.name}`);
      } catch (error) {
        fail(`record: ${c.name} decodes`, error.message);
      }
    }
  }
  for (const c of ds.refused) {
    try {
      decodeRecord(c.text, c.kind, c.keyGeneration);
      fail(`refused: ${c.name}`, "decoded");
    } catch (error) {
      if (error.code === c.code) ok(`refused: ${c.name} (${c.code})`);
      else fail(`refused: ${c.name}`, `${error.code}: ${error.message}`);
    }
  }
}

// ---------------------------------------------------------------------------
console.log(failures === 0 ? "\nconformance: all checks passed" : `\nconformance: ${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
