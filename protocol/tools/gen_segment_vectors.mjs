/** Deterministic review-owned sealed-segment vectors (4.8.0, audiences.md › Segments). Every expected answer is written
 * here by hand, never computed by an implementation under test; manifests are signed with the published test keys,
 * and their releaseDigest covers the block (canonical-json.md).
 *
 * Usage:
 *   $ node protocol/tools/gen_segment_vectors.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";
import { canonicalJson, releaseDigest, sha256Prefixed } from "../../conformance/reference.mjs";
import { jwkThumbprint, publicJwkOf, signBytes } from "../../conformance/trust.mjs";

const PROTOCOL = readFileSync(new URL("../VERSION", import.meta.url), "utf8").trim();
// The published test keys of gen_trust_vectors.mjs and gen_audience_vectors.mjs: deliberately public test material.
const signer = { kty: "EC", crv: "P-256", x: "2MDfMOVEz8pM_m7u_O9zMlr4T2GHN_tlpj9pfVMGdyo", y: "ym9DiH-4GitdO8-tBC3sZePPU-bEV9Hc0kYOen_IYho", d: "suiXAnwPf-Gk1JvX1m2PHRVKuL0iSXfIakwiFef6b5g" };
const rootSigner = { kty: "EC", crv: "P-256", x: "kHE8TI-jnQoL1Gb2fyooDgcvVUJGUQQwPXzfX1MGiK4", y: "-7-BQROtrrTIaS5tnbfiS72az-XDBzbph57mB8MT1jU", d: "hUxny0ocprVEGy2YVbwSFp3-SDNGSaZ2CEtyPISSNx8" };
const signerId = jwkThumbprint(signer);
const rootSignerId = jwkThumbprint(rootSigner);

// Ids: `aud_` and 22 characters. Segment ids start with an upper-case letter and observation ids with `o`, so every
// segment id sorts before every observation id (UTF-16: `A`–`Z` < `_` < `a`–`z`); the expected lists below are
// written in that order by hand.
const id = (label) => {
  const value = `aud_${label.padEnd(22, "0")}`;
  if (!/^aud_[A-Za-z0-9_-]{22}$/.test(value)) throw new Error(`segment_vector_id: ${label}`);
  return value;
};
const PLAN = { ent: id("Pe"), pro: id("Pp"), unknown: id("Pu") };
const SIZE = { small: id("Sa"), mid: id("Sb"), large: id("Sc"), unknown: id("Su") };
const DELTA = { neg: id("Dn"), zero: id("Dz"), pos: id("Dp"), unknown: id("Du") };
const OBS = { a: id("oa"), b: id("ob"), c: id("oc"), d: id("od") };

const values = (key, unknownId, buckets) => ({ key, match: "values", unknownId, buckets: buckets.map(([bucketId, list]) => ({ id: bucketId, values: list })) });
const range = (key, unknownId, buckets) => ({ key, match: "range", unknownId, buckets: buckets.map(([bucketId, bounds]) => ({ id: bucketId, range: bounds })) });

// The block the cases share: plan by value, company size by range. Buckets in canonical order (by id), values sorted.
const plan = values("plan", PLAN.unknown, [[PLAN.ent, ["enterprise"]], [PLAN.pro, ["pro", "team"]]]);
const size = range("company_size", SIZE.unknown, [[SIZE.small, { gte: 1, lt: 11 }], [SIZE.mid, { gte: 11, lt: 1001 }], [SIZE.large, { gte: 1001 }]]);
const block = { attributes: [size, plan] };
const delta = range("delta", DELTA.unknown, [[DELTA.neg, { lt: 0 }], [DELTA.pos, { gte: 1 }], [DELTA.zero, { gte: 0, lt: 1 }]]);
// Eight attributes, one bucket each, every run in bucket `K<n>`: the most a block may hold.
const eight = { attributes: Array.from({ length: 8 }, (_, n) => values(`k${n}`, id(`U${n}`), [[id(`K${n}`), ["v"]]])) };
const eightTags = Object.fromEntries(Array.from({ length: 8 }, (_, n) => [`k${n}`, "v"]));
const six = { attributes: eight.attributes.slice(0, 6) };

const m = (bucketId, unknown = false) => ({ id: bucketId, unknown });
const c = (name, segments, tags, expected, observationIds) => ({ name, ...(segments === undefined ? {} : { segments }), tags, ...(observationIds ? { observationIds } : {}), expected: { valid: expected.valid ?? true, segments: expected.segments ?? {}, audienceIds: expected.audienceIds } });
const malformed = (name, segments, observationIds = []) => c(name, segments, { plan: "pro" }, { valid: false, audienceIds: observationIds }, observationIds.length ? observationIds : undefined);

const cases = [
  // values: exact, unlisted, missing, case, no trim.
  c("values: a listed value is its bucket", block, { plan: "team", company_size: "5" }, { segments: { plan: m(PLAN.pro), company_size: m(SIZE.small) }, audienceIds: [PLAN.pro, SIZE.small] }),
  c("values: the other bucket", block, { plan: "enterprise", company_size: "5" }, { segments: { plan: m(PLAN.ent), company_size: m(SIZE.small) }, audienceIds: [PLAN.ent, SIZE.small] }),
  c("values: an unlisted value is Unknown", block, { plan: "free", company_size: "5" }, { segments: { plan: m(PLAN.unknown, true), company_size: m(SIZE.small) }, audienceIds: [PLAN.unknown, SIZE.small] }),
  c("values: a missing tag is Unknown", block, { company_size: "5" }, { segments: { plan: m(PLAN.unknown, true), company_size: m(SIZE.small) }, audienceIds: [PLAN.unknown, SIZE.small] }),
  c("values: matching is case sensitive", block, { plan: "Team", company_size: "5" }, { segments: { plan: m(PLAN.unknown, true), company_size: m(SIZE.small) }, audienceIds: [PLAN.unknown, SIZE.small] }),
  c("values: a value is not trimmed", block, { plan: " pro", company_size: "5" }, { segments: { plan: m(PLAN.unknown, true), company_size: m(SIZE.small) }, audienceIds: [PLAN.unknown, SIZE.small] }),
  c("values: an empty value is not listed", block, { plan: "", company_size: "5" }, { segments: { plan: m(PLAN.unknown, true), company_size: m(SIZE.small) }, audienceIds: [PLAN.unknown, SIZE.small] }),
  c("no tags at all: every attribute is Unknown", block, {}, { segments: { plan: m(PLAN.unknown, true), company_size: m(SIZE.unknown, true) }, audienceIds: [PLAN.unknown, SIZE.unknown] }),
  // range: gte inclusive, lt exclusive, fractional, -0, exponent, words.
  c("range: gte is inclusive", block, { plan: "pro", company_size: "11" }, { segments: { plan: m(PLAN.pro), company_size: m(SIZE.mid) }, audienceIds: [PLAN.pro, SIZE.mid] }),
  c("range: lt is exclusive", block, { plan: "pro", company_size: "1001" }, { segments: { plan: m(PLAN.pro), company_size: m(SIZE.large) }, audienceIds: [PLAN.pro, SIZE.large] }),
  c("range: just under lt", block, { plan: "pro", company_size: "1000" }, { segments: { plan: m(PLAN.pro), company_size: m(SIZE.mid) }, audienceIds: [PLAN.pro, SIZE.mid] }),
  c("range: a fractional tag value", block, { plan: "pro", company_size: "10.5" }, { segments: { plan: m(PLAN.pro), company_size: m(SIZE.small) }, audienceIds: [PLAN.pro, SIZE.small] }),
  c("range: a fractional value just past a bound", block, { plan: "pro", company_size: "1001.01" }, { segments: { plan: m(PLAN.pro), company_size: m(SIZE.large) }, audienceIds: [PLAN.pro, SIZE.large] }),
  c("range: below every bucket is Unknown", block, { plan: "pro", company_size: "0" }, { segments: { plan: m(PLAN.pro), company_size: m(SIZE.unknown, true) }, audienceIds: [PLAN.pro, SIZE.unknown] }),
  c("range: an open upper bucket takes a large value", block, { plan: "pro", company_size: "9007199254740991" }, { segments: { plan: m(PLAN.pro), company_size: m(SIZE.large) }, audienceIds: [PLAN.pro, SIZE.large] }),
  c("range: a word is Unknown", block, { plan: "pro", company_size: "large" }, { segments: { plan: m(PLAN.pro), company_size: m(SIZE.unknown, true) }, audienceIds: [PLAN.pro, SIZE.unknown] }),
  c("range: an exponent is Unknown", block, { plan: "pro", company_size: "1e3" }, { segments: { plan: m(PLAN.pro), company_size: m(SIZE.unknown, true) }, audienceIds: [PLAN.pro, SIZE.unknown] }),
  c("range: a leading plus is Unknown", block, { plan: "pro", company_size: "+5" }, { segments: { plan: m(PLAN.pro), company_size: m(SIZE.unknown, true) }, audienceIds: [PLAN.pro, SIZE.unknown] }),
  c("range: an empty value is Unknown", block, { plan: "pro", company_size: "" }, { segments: { plan: m(PLAN.pro), company_size: m(SIZE.unknown, true) }, audienceIds: [PLAN.pro, SIZE.unknown] }),
  c("range: a trailing dot is Unknown", block, { plan: "pro", company_size: "5." }, { segments: { plan: m(PLAN.pro), company_size: m(SIZE.unknown, true) }, audienceIds: [PLAN.pro, SIZE.unknown] }),
  c("range: -0 is zero, so it is in [0, 1) and not below 0", { attributes: [delta] }, { delta: "-0" }, { segments: { delta: m(DELTA.zero) }, audienceIds: [DELTA.zero] }),
  c("range: 0 is in [0, 1)", { attributes: [delta] }, { delta: "0" }, { segments: { delta: m(DELTA.zero) }, audienceIds: [DELTA.zero] }),
  c("range: a negative fraction is below 0", { attributes: [delta] }, { delta: "-0.5" }, { segments: { delta: m(DELTA.neg) }, audienceIds: [DELTA.neg] }),
  c("range: a fraction under 1 is in [0, 1)", { attributes: [delta] }, { delta: "0.999" }, { segments: { delta: m(DELTA.zero) }, audienceIds: [DELTA.zero] }),
  c("range: a negative exponent is Unknown", { attributes: [delta] }, { delta: "-1e-3" }, { segments: { delta: m(DELTA.unknown, true) }, audienceIds: [DELTA.unknown] }),
  // Several attributes, and tags the block does not name.
  c("multiple attributes each take their own bucket", { attributes: [size, delta, plan] }, { plan: "enterprise", company_size: "250", delta: "3" }, { segments: { plan: m(PLAN.ent), company_size: m(SIZE.mid), delta: m(DELTA.pos) }, audienceIds: [DELTA.pos, PLAN.ent, SIZE.mid] }),
  c("multiple attributes, one Unknown", { attributes: [size, delta, plan] }, { plan: "enterprise", company_size: "many", delta: "3" }, { segments: { plan: m(PLAN.ent), company_size: m(SIZE.unknown, true), delta: m(DELTA.pos) }, audienceIds: [DELTA.pos, PLAN.ent, SIZE.unknown] }),
  c("tags the block does not name change nothing", block, { plan: "pro", company_size: "5", region: "eu-west-1" }, { segments: { plan: m(PLAN.pro), company_size: m(SIZE.small) }, audienceIds: [PLAN.pro, SIZE.small] }),
  c("buckets are matched whatever their order", { attributes: [{ ...size, buckets: [...size.buckets].reverse() }, { ...plan, buckets: [...plan.buckets].reverse() }] }, { plan: "team", company_size: "1001" }, { segments: { plan: m(PLAN.pro), company_size: m(SIZE.large) }, audienceIds: [PLAN.pro, SIZE.large] }),
  // The union with observation ids, and the cap of 8.
  c("no block: only the observation ids", undefined, { plan: "pro" }, { audienceIds: [OBS.a, OBS.b] }, [OBS.b, OBS.a]),
  c("the union with observation ids, sorted", block, { plan: "pro", company_size: "5" }, { segments: { plan: m(PLAN.pro), company_size: m(SIZE.small) }, audienceIds: [PLAN.pro, SIZE.small, OBS.a, OBS.c] }, [OBS.c, OBS.a]),
  c("an id in both lists counts once", block, { plan: "pro", company_size: "5" }, { segments: { plan: m(PLAN.pro), company_size: m(SIZE.small) }, audienceIds: [PLAN.pro, SIZE.small, OBS.a] }, [OBS.a, PLAN.pro]),
  c("eight attributes: every run carries eight ids", eight, eightTags, { segments: Object.fromEntries(Array.from({ length: 8 }, (_, n) => [`k${n}`, m(id(`K${n}`))])), audienceIds: [id("K0"), id("K1"), id("K2"), id("K3"), id("K4"), id("K5"), id("K6"), id("K7")] }),
  c("the cap: eight segment ids leave no room for an observation id", eight, eightTags, { segments: Object.fromEntries(Array.from({ length: 8 }, (_, n) => [`k${n}`, m(id(`K${n}`))])), audienceIds: [id("K0"), id("K1"), id("K2"), id("K3"), id("K4"), id("K5"), id("K6"), id("K7")] }, [OBS.a, OBS.b]),
  c("the cap: six segment ids and the two lowest of four observation ids", six, eightTags, { segments: Object.fromEntries(Array.from({ length: 6 }, (_, n) => [`k${n}`, m(id(`K${n}`))])), audienceIds: [id("K0"), id("K1"), id("K2"), id("K3"), id("K4"), id("K5"), OBS.a, OBS.b] }, [OBS.d, OBS.c, OBS.b, OBS.a]),
  c("the cap keeps Unknown ids too: they are segment ids", six, {}, { segments: Object.fromEntries(Array.from({ length: 6 }, (_, n) => [`k${n}`, m(id(`U${n}`), true)])), audienceIds: [id("U0"), id("U1"), id("U2"), id("U3"), id("U4"), id("U5"), OBS.a, OBS.b] }, [OBS.c, OBS.b, OBS.a]),
  // What a 4.8.0 reader cannot read is measured as nothing; the rest of the block still is.
  c("an unknown match: that attribute is measured as nothing", { attributes: [{ key: "plan", match: "prefix", unknownId: PLAN.unknown, buckets: [{ id: PLAN.pro, prefix: "pr" }] }, size] }, { plan: "pro", company_size: "5" }, { segments: { company_size: m(SIZE.small) }, audienceIds: [SIZE.small] }),
  c("an unknown bucket member: that attribute is measured as nothing", { attributes: [{ ...plan, buckets: [{ ...plan.buckets[0], weight: 2 }, plan.buckets[1]] }, size] }, { plan: "pro", company_size: "5" }, { segments: { company_size: m(SIZE.small) }, audienceIds: [SIZE.small] }),
  c("an unknown attribute member: that attribute is measured as nothing", { attributes: [{ ...plan, caseFold: true }, size] }, { plan: "pro", company_size: "5" }, { segments: { company_size: m(SIZE.small) }, audienceIds: [SIZE.small] }),
  c("an unknown range bound: that attribute is measured as nothing", { attributes: [plan, { ...size, buckets: [{ id: SIZE.small, range: { gte: 1, lte: 10 } }, size.buckets[1], size.buckets[2]] }] }, { plan: "pro", company_size: "5" }, { segments: { plan: m(PLAN.pro) }, audienceIds: [PLAN.pro] }),
  c("an unknown member on the block is ignored", { ...block, laterMember: { kept: true } }, { plan: "pro", company_size: "5" }, { segments: { plan: m(PLAN.pro), company_size: m(SIZE.small) }, audienceIds: [PLAN.pro, SIZE.small] }),
  c("an unknown match with the other member's shape is still unread", { attributes: [{ ...plan, match: "Values" }] }, { plan: "pro" }, { audienceIds: [] }),
  // Malformed blocks: schema_invalid in a manifest; here, nothing is measured.
  malformed("malformed: no attributes", { attributes: [] }),
  malformed("malformed: not an object", null),
  malformed("malformed: nine attributes", { attributes: [...eight.attributes, values("k8", id("U8"), [[id("K8"), ["v"]]])] }),
  malformed("malformed: seventeen buckets", { attributes: [values("n", id("Un"), Array.from({ length: 17 }, (_, n) => [id(`B${n}`), [`v${n}`]]))] }),
  malformed("malformed: no buckets", { attributes: [values("plan", PLAN.unknown, [])] }),
  malformed("malformed: sixty-five values", { attributes: [values("n", id("Un"), [[id("B0"), Array.from({ length: 65 }, (_, n) => `v${n}`)]])] }),
  malformed("malformed: an empty values list", { attributes: [values("plan", PLAN.unknown, [[PLAN.pro, []]])] }),
  malformed("malformed: a value repeated in one bucket", { attributes: [values("plan", PLAN.unknown, [[PLAN.pro, ["pro", "pro"]]])] }),
  malformed("malformed: buckets overlap on a value", { attributes: [values("plan", PLAN.unknown, [[PLAN.ent, ["enterprise", "team"]], [PLAN.pro, ["pro", "team"]]])] }),
  malformed("malformed: ranges overlap", { attributes: [range("company_size", SIZE.unknown, [[SIZE.small, { gte: 1, lt: 12 }], [SIZE.mid, { gte: 11, lt: 1001 }]])] }),
  malformed("malformed: two ranges open below overlap", { attributes: [range("company_size", SIZE.unknown, [[SIZE.small, { lt: 5 }], [SIZE.mid, { lt: 10 }]])] }),
  malformed("malformed: a range inside another", { attributes: [range("company_size", SIZE.unknown, [[SIZE.small, { gte: 1 }], [SIZE.mid, { gte: 5, lt: 6 }]])] }),
  malformed("malformed: gte equal to lt", { attributes: [range("company_size", SIZE.unknown, [[SIZE.small, { gte: 5, lt: 5 }]])] }),
  malformed("malformed: gte above lt", { attributes: [range("company_size", SIZE.unknown, [[SIZE.small, { gte: 6, lt: 5 }]])] }),
  malformed("malformed: a range with no bound", { attributes: [range("company_size", SIZE.unknown, [[SIZE.small, {}]])] }),
  malformed("malformed: a fractional bound", { attributes: [range("company_size", SIZE.unknown, [[SIZE.small, { gte: 1.5 }]])] }),
  malformed("malformed: a bound past the safe integers", { attributes: [range("company_size", SIZE.unknown, [[SIZE.small, { lt: 9007199254740992 }]])] }),
  malformed("malformed: a string bound", { attributes: [range("company_size", SIZE.unknown, [[SIZE.small, { gte: "1" }]])] }),
  malformed("malformed: a bucket without its match's member", { attributes: [{ ...plan, buckets: [{ id: PLAN.pro, range: { gte: 1 } }] }] }),
  malformed("malformed: a bucket id repeated across attributes", { attributes: [plan, values("tier", id("Tu"), [[PLAN.pro, ["gold"]]])] }),
  malformed("malformed: an unknownId that is also a bucket id", { attributes: [values("plan", PLAN.pro, [[PLAN.pro, ["pro"]]])] }),
  malformed("malformed: an id that is not an aud_ id", { attributes: [values("plan", PLAN.unknown, [["plan-pro", ["pro"]]])] }),
  malformed("malformed: two attributes with one key", { attributes: [plan, values("plan", id("Tu"), [[id("Tg"), ["gold"]]])] }),
  malformed("malformed: an empty key", { attributes: [values("", PLAN.unknown, [[PLAN.pro, ["pro"]]])] }),
  malformed("malformed: a match that is not a string", { attributes: [{ ...plan, match: 1 }] }),
  malformed("malformed: a value with a control character", { attributes: [values("plan", PLAN.unknown, [[PLAN.pro, ["pro\n"]]])] }),
  malformed("malformed: a value over 256 characters", { attributes: [values("plan", PLAN.unknown, [[PLAN.pro, ["p".repeat(257)]]])] }),
  malformed("malformed: an id in another shape is still checked under an unknown match", { attributes: [{ key: "plan", match: "prefix", unknownId: PLAN.unknown, buckets: [{ id: "plan-pro", prefix: "pr" }] }] }),
  malformed("malformed: the observation ids still count alone", { attributes: [] }, [OBS.a]),
];

// Every hand-written id list is sorted and at most 8: a sanity check on the vectors, not an answer.
for (const entry of cases) {
  const list = entry.expected.audienceIds;
  if (list.length > 8 || list.some((value, i) => i > 0 && !(list[i - 1] < value))) throw new Error(`segment_vector_order: ${entry.name}`);
}

// ------------------------------------------------------------------------------------------- manifests
const slotOf = (versionId, text) => ({ tag: "support.reply", kind: "prompt", artifactId: "art_support.reply", versionId, versionOrdinal: 1, contentHash: sha256Prefixed(Buffer.from(text, "utf8")), byteLength: Buffer.byteLength(text), model: "claude-sonnet-5", variables: [] });
const base = slotOf("ver_base", "base text");
const candidate = slotOf("ver_candidate", "candidate");
const defined = (value) => Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined));
// The release digest covers the block as carried (canonical-json.md); an arm's uses the manifest's block unchanged.
const payload = (segments, overrides = {}) => defined({ protocol: PROTOCOL, organizationId: "org_1", agentId: "agt_1", target: "prod", generation: 1, releaseDigest: releaseDigest([base], segments), issuedAt: "2026-10-05T02:23:52.295Z", leaseSeconds: 3600, applyPolicy: "auto", requireCountersign: false, slots: [base], directives: [], segments, ...overrides });
const withExperiment = (segments) => payload(segments, { experiments: [{ tag: "support.reply", experimentId: "exp_1", salt: "AAECAwQFBgcICQoLDA0ODw", subjectKey: "request", arms: [{ arm: "control", weightBps: 5000, releaseDigest: releaseDigest([base], segments), overrides: [] }, { arm: "candidate", weightBps: 5000, releaseDigest: releaseDigest([candidate], segments), overrides: [candidate] }] }] });
const signedRoot = { type: "root", protocol: PROTOCOL, purpose: "platform", environment: "prod", version: 1, expires: "2027-12-11T00:00:00Z", keys: { [rootSignerId]: { keyType: "ecdsa-p256", scheme: "ES256", publicKey: publicJwkOf(rootSigner) }, [signerId]: { keyType: "ecdsa-p256", scheme: "ES256", publicKey: publicJwkOf(signer) } }, roles: { root: { keyIds: [rootSignerId], threshold: 1 }, targets: { keyIds: [signerId], threshold: 1 } } };
const root = { signed: signedRoot, signatures: [{ keyId: rootSignerId, alg: "ES256", sig: signBytes(Buffer.from(canonicalJson(signedRoot), "utf8"), rootSigner) }] };
const sign = (p) => ({ payload: p, signatures: [{ keyId: signerId, alg: "ES256", sig: signBytes(Buffer.from(canonicalJson(p), "utf8"), signer) }] });
const manifestCase = (name, p, expected, schemaOk) => ({ name, manifest: sign(p), root, now: "2026-10-05T03:00:00Z", scope: { organizationId: "org_1", agentId: "agt_1", target: "prod" }, storedGeneration: 0, payloads: null, expected, schemaOk });
const accepted = { ok: true };
const schemaInvalid = { ok: false, reason: "schema_invalid" };

const manifests = [
  manifestCase("a manifest with a segments block loads", payload(block), accepted, true),
  manifestCase("a manifest without one loads, its digest the bare pins'", payload(undefined), accepted, true),
  manifestCase("an experiment beside a segments block loads; each arm's digest covers the manifest's block", withExperiment(block), accepted, true),
  manifestCase("eight attributes load", payload(eight), accepted, true),
  manifestCase("an unknown match loads: that attribute is measured as nothing", payload({ attributes: [{ key: "plan", match: "prefix", unknownId: PLAN.unknown, buckets: [{ id: PLAN.pro, prefix: "pr" }] }, size] }), accepted, false),
  manifestCase("an unknown bucket member loads: that attribute is measured as nothing", payload({ attributes: [{ ...plan, buckets: [{ ...plan.buckets[0], weight: 2 }, plan.buckets[1]] }, size] }), accepted, false),
  manifestCase("an unknown member on the block loads", payload({ ...block, laterMember: 1 }), accepted, false),
  // Overlap is beyond JSON Schema: the schema takes it and every reader refuses it.
  manifestCase("buckets overlapping on a value are schema_invalid", payload({ attributes: [values("plan", PLAN.unknown, [[PLAN.ent, ["enterprise", "team"]], [PLAN.pro, ["pro", "team"]]])] }), schemaInvalid, true),
  manifestCase("overlapping ranges are schema_invalid", payload({ attributes: [range("company_size", SIZE.unknown, [[SIZE.small, { gte: 1, lt: 12 }], [SIZE.mid, { gte: 11, lt: 1001 }]])] }), schemaInvalid, true),
  manifestCase("an id repeated across the block is schema_invalid", payload({ attributes: [plan, values("tier", id("Tu"), [[PLAN.pro, ["gold"]]])] }), schemaInvalid, true),
  manifestCase("gte not below lt is schema_invalid", payload({ attributes: [range("company_size", SIZE.unknown, [[SIZE.small, { gte: 5, lt: 5 }]])] }), schemaInvalid, true),
  manifestCase("an empty attributes list is schema_invalid", payload({ attributes: [] }), schemaInvalid, false),
  manifestCase("nine attributes are schema_invalid", payload({ attributes: [...eight.attributes, values("k8", id("U8"), [[id("K8"), ["v"]]])] }), schemaInvalid, false),
  manifestCase("a bucket without its match's member is schema_invalid", payload({ attributes: [{ ...plan, buckets: [{ id: PLAN.pro, range: { gte: 1 } }] }] }), schemaInvalid, false),
  manifestCase("a null block is schema_invalid", payload(undefined, { segments: null }), schemaInvalid, false),
  (() => {
    const entry = manifestCase("a block changed after signing fails the signature", payload(block), { ok: false, reason: "signature_invalid" }, true);
    entry.manifest.payload = { ...entry.manifest.payload, segments: { attributes: [plan] } };
    return entry;
  })(),
];

const vectors = { $comment: "Generated by protocol/tools/gen_segment_vectors.mjs. Expected answers are written there by hand. See audiences.md › Segments.", protocol: PROTOCOL, cases, manifests };
writeFileSync(new URL("../vectors/segments.json", import.meta.url), `${JSON.stringify(vectors, null, 2)}\n`);
console.log(`${cases.length} cases, ${manifests.length} manifests`);
