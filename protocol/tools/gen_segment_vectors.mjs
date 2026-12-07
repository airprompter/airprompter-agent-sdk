/** Deterministic review-owned sealed-segment vectors (4.8.0, audiences.md › Segments). Every expected answer is written
 * here by hand, never computed by an implementation under test. Nothing here is signed, so the file regenerates byte
 * for byte (CI diffs it); the signed manifests with a block live in manifest-verify.json (gen_trust_vectors.mjs).
 *
 * Usage:
 *   $ node protocol/tools/gen_segment_vectors.mjs [out.json]   # default: protocol/vectors/segments.json
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const PROTOCOL = readFileSync(new URL("../VERSION", import.meta.url), "utf8").trim();

// Ids: canonical `aud_` ids, the base64url of 16 bytes, as AirPrompter mints them (22 characters whose last carries 4
// zero bits). Each starts with its label, the rest filled from a hash of the label and closed with `A`, so the ids look
// minted and still sort by label. Segment ids start with an upper-case letter and observation ids with `o`, so every
// segment id sorts before every observation id (UTF-16: `A`–`Z` < `_` < `a`–`z`); the expected lists below are written
// in that order by hand.
const id = (label) => {
  const body = `${label}${createHash("sha256").update(`segment-vector:${label}`).digest("base64url")}`.slice(0, 21) + "A";
  const bytes = Buffer.from(body, "base64url");
  if (!/^[A-Za-z0-9_-]{22}$/.test(body) || bytes.length !== 16 || bytes.toString("base64url") !== body) throw new Error(`segment_vector_id: ${label}`);
  return `aud_${body}`;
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
const c = (name, segments, tags, expected, observationIds) => ({ name, ...(segments === undefined ? {} : { segments }), tags, ...(observationIds ? { observationIds } : {}), expected: { readable: expected.readable ?? true, segments: expected.segments ?? {}, audienceIds: expected.audienceIds } });
// A fault in the block as a whole: nothing is measured, and a reader logs segments_unreadable.
const blockUnreadable = (name, segments, observationIds = []) => c(name, segments, { plan: "pro", company_size: "5" }, { readable: false, audienceIds: observationIds }, observationIds.length ? observationIds : undefined);
// A fault in one attribute: that attribute alone goes unread. Beside it a readable attribute (sharing no key or id)
// is still measured, so the case shows the fault stays in its attribute.
const attributeUnreadable = (name, attribute) => {
  const beside = attribute.key === "company_size" ? plan : size;
  const measured = beside === plan ? { plan: m(PLAN.pro) } : { company_size: m(SIZE.small) };
  return c(name, { attributes: [attribute, beside] }, { plan: "pro", company_size: "5" }, { readable: false, segments: measured, audienceIds: Object.values(measured).map((entry) => entry.id) });
};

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
  // What a 4.8.0 reader cannot read is measured as nothing (readable: false, logged); the rest of the block still is.
  c("an unknown match: that attribute is measured as nothing", { attributes: [{ key: "plan", match: "later_match", unknownId: PLAN.unknown, buckets: [{ id: PLAN.pro, later_match: "pr" }] }, size] }, { plan: "pro", company_size: "5" }, { readable: false, segments: { company_size: m(SIZE.small) }, audienceIds: [SIZE.small] }),
  c("an unknown bucket member: that attribute is measured as nothing", { attributes: [{ ...plan, buckets: [{ ...plan.buckets[0], laterBucketMember: 2 }, plan.buckets[1]] }, size] }, { plan: "pro", company_size: "5" }, { readable: false, segments: { company_size: m(SIZE.small) }, audienceIds: [SIZE.small] }),
  c("an unknown attribute member: that attribute is measured as nothing", { attributes: [{ ...plan, laterAttributeMember: true }, size] }, { plan: "pro", company_size: "5" }, { readable: false, segments: { company_size: m(SIZE.small) }, audienceIds: [SIZE.small] }),
  c("an unknown range bound: that attribute is measured as nothing", { attributes: [plan, { ...size, buckets: [{ id: SIZE.small, range: { gte: 1, laterBound: 10 } }, size.buckets[1], size.buckets[2]] }] }, { plan: "pro", company_size: "5" }, { readable: false, segments: { plan: m(PLAN.pro) }, audienceIds: [PLAN.pro] }),
  c("an unknown member on the block is ignored", { ...block, laterMember: { kept: true } }, { plan: "pro", company_size: "5" }, { segments: { plan: m(PLAN.pro), company_size: m(SIZE.small) }, audienceIds: [PLAN.pro, SIZE.small] }),
  c("an unknown match with the other member's shape is still unread", { attributes: [{ ...plan, match: "Values" }] }, { plan: "pro" }, { readable: false, audienceIds: [] }),
  // A reader takes null and an empty attributes list as no block (a writer omits the block instead).
  c("an empty attributes list is no block: only the observation ids", { attributes: [] }, { plan: "pro" }, { audienceIds: [OBS.a] }, [OBS.a]),
  c("a null block is no block", null, { plan: "pro" }, { audienceIds: [] }),
  // Segments only drive measurement: what a reader cannot read, it does not measure, and the release is served.
  // A fault in the block as a whole: nothing is measured.
  blockUnreadable("block: not an object", "plan"),
  blockUnreadable("block: no attributes list", { laterMember: [] }),
  blockUnreadable("block: nine attributes", { attributes: [...eight.attributes, values("k8", id("U8"), [[id("K8"), ["v"]]])] }),
  blockUnreadable("block: a bucket id repeated across attributes", { attributes: [plan, values("tier", id("Tu"), [[PLAN.pro, ["gold"]]]), size] }),
  blockUnreadable("block: an unknownId that is also a bucket id", { attributes: [values("plan", PLAN.pro, [[PLAN.pro, ["pro"]]]), size] }),
  blockUnreadable("block: an id repeated across attributes even when one of them is unreadable", { attributes: [{ ...plan, match: "later_match" }, values("tier", id("Tu"), [[PLAN.pro, ["gold"]]])] }),
  blockUnreadable("block: two attributes with one key", { attributes: [plan, values("plan", id("Tu"), [[id("Tg"), ["gold"]]]), size] }),
  blockUnreadable("block: the observation ids still count alone", "plan", [OBS.a]),
  // A fault in one attribute: that attribute alone goes unread.
  attributeUnreadable("attribute: seventeen buckets", values("n", id("Un"), Array.from({ length: 17 }, (_, n) => [id(`B${"abcdefghijklmnopq"[n]}`), [`v${n}`]]))),
  attributeUnreadable("attribute: no buckets", values("plan", PLAN.unknown, [])),
  attributeUnreadable("attribute: sixty-five values", values("n", id("Un"), [[id("B0"), Array.from({ length: 65 }, (_, n) => `v${n}`)]])),
  attributeUnreadable("attribute: an empty values list", values("plan", PLAN.unknown, [[PLAN.pro, []]])),
  attributeUnreadable("attribute: a value repeated in one bucket", values("plan", PLAN.unknown, [[PLAN.pro, ["pro", "pro"]]])),
  attributeUnreadable("attribute: buckets overlap on a value", values("plan", PLAN.unknown, [[PLAN.ent, ["enterprise", "team"]], [PLAN.pro, ["pro", "team"]]])),
  attributeUnreadable("attribute: ranges overlap", range("company_size", SIZE.unknown, [[SIZE.small, { gte: 1, lt: 12 }], [SIZE.mid, { gte: 11, lt: 1001 }]])),
  attributeUnreadable("attribute: two ranges open below overlap", range("company_size", SIZE.unknown, [[SIZE.small, { lt: 5 }], [SIZE.mid, { lt: 10 }]])),
  attributeUnreadable("attribute: a range inside another", range("company_size", SIZE.unknown, [[SIZE.small, { gte: 1 }], [SIZE.mid, { gte: 5, lt: 6 }]])),
  attributeUnreadable("attribute: gte equal to lt", range("company_size", SIZE.unknown, [[SIZE.small, { gte: 5, lt: 5 }]])),
  attributeUnreadable("attribute: gte above lt", range("company_size", SIZE.unknown, [[SIZE.small, { gte: 6, lt: 5 }]])),
  attributeUnreadable("attribute: a range with no bound", range("company_size", SIZE.unknown, [[SIZE.small, {}]])),
  attributeUnreadable("attribute: a fractional bound", range("company_size", SIZE.unknown, [[SIZE.small, { gte: 1.5 }]])),
  attributeUnreadable("attribute: a bound past the safe integers", range("company_size", SIZE.unknown, [[SIZE.small, { lt: 9007199254740992 }]])),
  attributeUnreadable("attribute: a string bound", range("company_size", SIZE.unknown, [[SIZE.small, { gte: "1" }]])),
  attributeUnreadable("attribute: a bucket without its match's member", { ...plan, buckets: [{ id: PLAN.pro, range: { gte: 1 } }] }),
  attributeUnreadable("attribute: a bucket with both values and range", { ...plan, buckets: [{ id: PLAN.pro, values: ["pro"], range: { gte: 1 } }] }),
  attributeUnreadable("attribute: a range bucket with both range and values", { ...size, buckets: [{ id: SIZE.small, range: { gte: 1, lt: 11 }, values: ["5"] }] }),
  attributeUnreadable("attribute: an id that is not an aud_ id", values("plan", PLAN.unknown, [["plan-pro", ["pro"]]])),
  attributeUnreadable("attribute: an unknownId that is not an aud_ id", values("plan", "plan-unknown", [[PLAN.pro, ["pro"]]])),
  attributeUnreadable("attribute: an empty key", values("", PLAN.unknown, [[PLAN.pro, ["pro"]]])),
  attributeUnreadable("attribute: a match that is not a string", { ...plan, match: 1 }),
  attributeUnreadable("attribute: a value with a control character", values("plan", PLAN.unknown, [[PLAN.pro, ["pro\n"]]])),
  attributeUnreadable("attribute: a value over 256 characters", values("plan", PLAN.unknown, [[PLAN.pro, ["p".repeat(257)]]])),
  attributeUnreadable("attribute: not an object", "plan"),
];

// Every hand-written id list is sorted and at most 8: a sanity check on the vectors, not an answer.
for (const entry of cases) {
  const list = entry.expected.audienceIds;
  if (list.length > 8 || list.some((value, i) => i > 0 && !(list[i - 1] < value))) throw new Error(`segment_vector_order: ${entry.name}`);
}

// ------------------------------------------------------------------------------------------- by_segment
// A branch is a set of canonical ids, at most one per attribute, matched with AND: for each id, the slot's segments
// (attribute key → id) hold it under its own attribute. In the customer's code a branch is one string, its ids joined
// by `&` (`key`); each case carries both, the `ids` and the `key`, except the key-only cases (a malformed key has no id
// list). Refused `segment_key_invalid` only for what the code shows alone: an id that is not a canonical `aud_` id, a
// branch with no ids, an id twice in a branch, branches naming different numbers of ids, two branches with one id set.
// With a block, what depends on it (an id no readable attribute holds, two ids of one attribute, branches naming
// different attribute sets) sets branches aside, never checked further: the call answers from the rest, else the
// default, and `reasons` is the sorted set a host logs `by_segment_ignored` with. Expected answers by hand:
// `{ value, reasons? }` (absent: none), or `{ refused: "segment_key_invalid" }`.
const REGION = { eu: id("Re"), us: id("Rs"), unknown: id("Ru") };
const region = values("region", REGION.unknown, [[REGION.eu, ["eu"]], [REGION.us, ["us"]]]);
const three = { attributes: [size, plan, region] };
const STALE = id("Px"); // a canonical id the served block does not hold (retired, or from another release)
const NON_CANONICAL = `${PLAN.ent.slice(0, -1)}B`; // 22 characters whose last carries a set padding bit: not 16 bytes
const b = (ids, value) => ({ ids, key: ids.join("&"), value });
const k = (key, value) => ({ key, value });
const value = (v, reasons) => ({ value: v, ...(reasons ? { reasons } : {}) });
const refused = { refused: "segment_key_invalid" };
const by = (name, block_, segments, branches, expected, fallback = "default") => ({ name, ...(block_ === undefined ? {} : { block: block_ }), ...(segments === undefined ? {} : { segments }), branches, default: fallback, expected });
const runEntSmall = { company_size: SIZE.small, plan: PLAN.ent };
const planBranches = [b([PLAN.ent], "enterprise"), b([PLAN.pro], "pro")];
const comboBranches = [b([PLAN.ent, SIZE.large], "enterprise and large"), b([PLAN.ent, SIZE.small], "enterprise and small"), b([PLAN.pro, SIZE.large], "pro and large")];
// The reasons, sorted (UTF-16), as a set: no precedence.
const NOT_IN_BLOCK = "id_not_in_block";
const REPEATED = "attribute_repeated";
const DIFFER = "attribute_sets_differ";
const planOnlyEnterprise = values("plan", PLAN.unknown, [[PLAN.ent, ["enterprise"]]]);

const bySegment = [
  // One attribute.
  by("one attribute: the run's segment is a branch", block, runEntSmall, planBranches, value("enterprise")),
  by("one attribute: the run's segment is no branch", block, { company_size: SIZE.small, plan: PLAN.unknown }, planBranches, value("default")),
  by("one attribute: Unknown is a branch id like any other", block, { company_size: SIZE.small, plan: PLAN.unknown }, [b([PLAN.unknown], "ask for the plan"), ...planBranches], value("ask for the plan")),
  by("one attribute: the other attribute does not matter", block, { company_size: SIZE.large, plan: PLAN.pro }, planBranches, value("pro")),
  by("an id matches only under its own attribute's key", block, { company_size: PLAN.ent, plan: PLAN.pro }, planBranches, value("pro")),
  // AND combinations.
  by("two attributes: the run is in both ids of a branch", block, { company_size: SIZE.large, plan: PLAN.ent }, comboBranches, value("enterprise and large")),
  by("two attributes: a partial match falls to default", block, { company_size: SIZE.mid, plan: PLAN.ent }, comboBranches, value("default")),
  by("two attributes: Unknown in a combination", block, { company_size: SIZE.unknown, plan: PLAN.ent }, [b([PLAN.ent, SIZE.unknown], "enterprise, size unknown"), ...comboBranches], value("enterprise, size unknown")),
  by("three attributes: the run is in all three ids of a branch", three, { company_size: SIZE.large, plan: PLAN.ent, region: REGION.eu }, [b([PLAN.ent, SIZE.large, REGION.us], "us"), b([PLAN.ent, SIZE.large, REGION.eu], "eu"), b([PLAN.pro, SIZE.small, REGION.eu], "small eu")], value("eu")),
  by("three attributes: two of three is no match", three, { company_size: SIZE.mid, plan: PLAN.ent, region: REGION.eu }, [b([PLAN.ent, SIZE.large, REGION.eu], "eu"), b([PLAN.pro, SIZE.mid, REGION.eu], "pro eu")], value("default")),
  by("a subset of the block's attributes: the third does not matter", three, { company_size: SIZE.small, plan: PLAN.pro, region: REGION.us }, [b([REGION.us, PLAN.pro], "pro us"), b([REGION.eu, PLAN.pro], "pro eu")], value("pro us")),
  // Order is immaterial: of the branches, and of the ids in a branch.
  by("branch order is immaterial", block, { company_size: SIZE.large, plan: PLAN.ent }, [...comboBranches].reverse(), value("enterprise and large")),
  by("id order inside a branch is immaterial", block, { company_size: SIZE.large, plan: PLAN.ent }, comboBranches.map((branch) => b([...branch.ids].reverse(), branch.value)), value("enterprise and large")),
  // Values are returned as given: null, false, 0 and an object are values, never "no match".
  by("a matching branch's null is the value", block, runEntSmall, [b([PLAN.ent], null), b([PLAN.pro], "pro")], value(null)),
  by("a matching branch's false is the value", block, runEntSmall, [b([PLAN.ent], false), b([PLAN.pro], true)], value(false), true),
  by("a matching branch's 0 is the value", block, runEntSmall, [b([PLAN.ent], 0), b([PLAN.pro], 1)], value(0), 2),
  by("a matching branch's object is the value", block, runEntSmall, [b([PLAN.ent], { model: "claude-opus-5", tools: ["crm"] }), b([PLAN.pro], { model: "claude-sonnet-5", tools: [] })], value({ model: "claude-opus-5", tools: ["crm"] }), { model: "claude-haiku-5", tools: [] }),
  by("no match: a null default is the value", block, { company_size: SIZE.small, plan: PLAN.unknown }, planBranches, value(null), null),
  by("no match: an object default is the value", block, { company_size: SIZE.small, plan: PLAN.unknown }, [b([PLAN.ent], { tools: ["crm"] })], value({ tools: [] }), { tools: [] }),
  // Refused when the call is made, whatever the block: only what the code shows alone.
  by("a key that is not an aud_ id: a label", block, runEntSmall, [b(["enterprise"], "enterprise")], refused),
  by("a key that is not an aud_ id: too short", block, runEntSmall, [b(["aud_Pe"], "enterprise")], refused),
  by("a key that is not a canonical aud_ id: not 16 bytes", block, runEntSmall, [b([NON_CANONICAL], "enterprise"), b([PLAN.pro], "pro")], refused),
  by("a key that is not an aud_ id is refused with no block too", undefined, runEntSmall, [b(["plan:enterprise"], "enterprise")], refused),
  by("a branch with no ids (the empty key)", block, runEntSmall, [b([], "everyone")], refused),
  by("one id twice in a branch", block, runEntSmall, [b([PLAN.ent, PLAN.ent], "enterprise")], refused),
  by("branches naming different numbers of ids", block, runEntSmall, [b([PLAN.ent], "enterprise"), b([PLAN.ent, SIZE.small], "enterprise and small")], refused),
  by("branches naming different numbers of ids are refused with no block too", undefined, undefined, [b([STALE], "retired"), b([PLAN.ent, SIZE.small], "enterprise and small")], refused),
  by("two branches with one id set", block, runEntSmall, [b([PLAN.ent], "first"), b([PLAN.ent], "second")], refused),
  by("two branches with one id set in another order", block, runEntSmall, [b([PLAN.ent, SIZE.small], "first"), b([SIZE.small, PLAN.ent], "second")], refused),
  by("two branches with one id set are refused with no block too", undefined, undefined, [b([STALE], "first"), b([STALE], "second")], refused),
  // Malformed keys, as the customer writes them: no id list to give, so these run on the key alone.
  by("a key with a trailing &", block, runEntSmall, [k(`${PLAN.ent}&`, "enterprise")], refused),
  by("a key with a leading &", block, runEntSmall, [k(`&${PLAN.ent}`, "enterprise")], refused),
  by("a key with && between ids", block, runEntSmall, [k(`${PLAN.ent}&&${SIZE.small}`, "enterprise and small")], refused),
  by("a key with spaces around &", block, runEntSmall, [k(`${PLAN.ent} & ${SIZE.small}`, "enterprise and small")], refused),
  // Faults that depend on the served block: set aside, never refused, so a deploy never makes a call throw.
  by("mixed attribute sets: one branch names plan, another size: default", block, runEntSmall, [b([PLAN.ent], "enterprise"), b([SIZE.small], "small")], value("default", [DIFFER])),
  by("mixed attribute sets with no segments: default, still noted", block, undefined, [b([PLAN.ent], "enterprise"), b([SIZE.large], "large")], value("default", [DIFFER])),
  by("two ids of one attribute: that branch is set aside", block, runEntSmall, [b([PLAN.ent, PLAN.pro], "enterprise or pro")], value("default", [REPEATED])),
  by("two ids of one attribute: the other branches still match", block, runEntSmall, [b([PLAN.ent, PLAN.pro], "enterprise or pro"), b([PLAN.ent, SIZE.small], "enterprise and small")], value("enterprise and small", [REPEATED])),
  by("a bucket id and its attribute's Unknown in one branch: set aside", block, runEntSmall, [b([PLAN.ent, PLAN.unknown], "enterprise or unknown")], value("default", [REPEATED])),
  by("an id not in the served block never matches, even when the run's segments carry it", block, { company_size: SIZE.small, plan: STALE }, [b([STALE], "retired"), ...planBranches], value("default", [NOT_IN_BLOCK])),
  by("a branch with an id not in the block is set aside; the others still match", block, runEntSmall, [b([STALE], "retired"), ...planBranches], value("enterprise", [NOT_IN_BLOCK])),
  by("a set-aside branch takes no part in the attribute-set check", block, runEntSmall, [b([STALE, SIZE.small], "retired"), b([PLAN.ent, SIZE.small], "enterprise and small"), b([PLAN.pro, SIZE.small], "pro and small")], value("enterprise and small", [NOT_IN_BLOCK])),
  by("a set-aside branch is not checked further: an id not in the block beside two ids of one attribute", three, { company_size: SIZE.small, plan: PLAN.ent, region: REGION.eu }, [b([STALE, PLAN.ent, PLAN.pro], "retired"), b([PLAN.ent, SIZE.small, REGION.eu], "enterprise small eu")], value("enterprise small eu", [NOT_IN_BLOCK])),
  by("every reason at once, as a sorted set", three, runEntSmall, [b([STALE, PLAN.ent], "retired"), b([PLAN.ent, PLAN.pro], "enterprise or pro"), b([PLAN.ent, SIZE.small], "enterprise and small"), b([PLAN.ent, REGION.eu], "enterprise eu")], value("default", [REPEATED, DIFFER, NOT_IN_BLOCK])),
  by("an id of an attribute the reader cannot read is not in the block", { attributes: [{ ...plan, match: "later_match" }, size] }, { company_size: SIZE.small }, planBranches, value("default", [NOT_IN_BLOCK])),
  by("an id of an attribute the reader cannot read is not in the block when no attribute is measured", { attributes: [{ ...plan, match: "later_match" }] }, undefined, planBranches, value("default", [NOT_IN_BLOCK])),
  by("a block unreadable as a whole holds no id", "plan", runEntSmall, planBranches, value("default", [NOT_IN_BLOCK])),
  by("a block unreadable as a whole (an id repeated) holds no id", { attributes: [plan, values("tier", id("Tu"), [[PLAN.pro, ["gold"]]])] }, runEntSmall, planBranches, value("default", [NOT_IN_BLOCK])),
  // A deploy changes the block under the same call: it never throws. One that adds an attribute: before it, the branch
  // naming the new attribute is set aside; after it, the attribute sets differ and the call gives the default. One that
  // drops a segment: only that branch is set aside, and the call answers from the rest, else the default.
  by("a deploy adds an attribute: before it, the branch naming the new attribute is set aside", block, runEntSmall, [b([PLAN.ent, REGION.eu], "enterprise eu"), b([PLAN.ent, SIZE.small], "enterprise and small")], value("enterprise and small", [NOT_IN_BLOCK])),
  by("a deploy adds an attribute: after it, the attribute sets differ and the call gives the default", three, { company_size: SIZE.small, plan: PLAN.ent, region: REGION.eu }, [b([PLAN.ent, REGION.eu], "enterprise eu"), b([PLAN.ent, SIZE.small], "enterprise and small")], value("default", [DIFFER])),
  by("a deploy drops a segment: the rest still answer", { attributes: [size, planOnlyEnterprise] }, runEntSmall, planBranches, value("enterprise", [NOT_IN_BLOCK])),
  by("a deploy drops a segment: a run in no remaining branch gets the default", { attributes: [size, planOnlyEnterprise] }, { company_size: SIZE.small, plan: PLAN.unknown }, planBranches, value("default", [NOT_IN_BLOCK])),
  // No block, no segments, no branches: the default, nothing set aside.
  by("no block: default", undefined, runEntSmall, planBranches, value("default")),
  by("a null block: default", null, runEntSmall, planBranches, value("default")),
  by("an empty attributes list: default", { attributes: [] }, runEntSmall, planBranches, value("default")),
  by("absent segments: default", block, undefined, planBranches, value("default")),
  by("empty segments: default", block, {}, planBranches, value("default")),
  by("no branches: default", block, runEntSmall, [], value("default")),
];

// ------------------------------------------------------------------------------------------- segment of a variant
// A segment rule seals under the variant id `s` + the lowercase, unpadded RFC 4648 base32 of the 16 bytes its `aud_` id
// encodes (AirPrompter's agentSegmentVariantId). The served `segment` is decoded from the variant id alone, with no
// block lookup (so a retired id, or one of a block the reader cannot read, still decodes): `aud_` + the base64url of
// those 16 bytes, else null ("default", or not such an encoding of exactly 16 bytes).
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
const variantIdOf = (audienceId) => {
  if (!/^aud_[A-Za-z0-9_-]{21}[AQgw]$/.test(audienceId)) throw new Error(`segment_variant_not_canonical: ${audienceId}`);
  let out = "";
  for (const byte of Buffer.from(audienceId.slice(4), "base64url")) out += byte.toString(2).padStart(8, "0");
  const bits = out.padEnd(130, "0");
  return `s${Array.from({ length: 26 }, (_, n) => BASE32[parseInt(bits.slice(n * 5, n * 5 + 5), 2)]).join("")}`;
};
// Two hand-written pairs anchor the encoder: AirPrompter's documented all-zero id, and all-ones (`_` is 63 in base64url
// and `7` is 31 in base32; the last character of each carries the zero padding bits: `w` is 48, `4` is 28).
const ZERO = { id: `aud_${"A".repeat(22)}`, variantId: `s${"a".repeat(26)}` };
const ONES = { id: `aud_${"_".repeat(21)}w`, variantId: `s${"7".repeat(25)}4` };
if (variantIdOf(ZERO.id) !== ZERO.variantId) throw new Error("segment_variant_anchor: zero");
if (variantIdOf(ONES.id) !== ONES.variantId) throw new Error("segment_variant_anchor: ones");
const ov = (name, variantId, segment) => ({ name, variantId, expected: { segment } });
const segmentOfVariant = [
  ov("all zero bytes", ZERO.variantId, ZERO.id),
  ov("all one bytes", ONES.variantId, ONES.id),
  ov("a minted id", variantIdOf(PLAN.ent), PLAN.ent),
  ov("another minted id", variantIdOf(SIZE.unknown), SIZE.unknown),
  ov("default", "default", null),
  ov("a hand-written variant id", "enterprise", null),
  ov("s and 25 characters: not 16 bytes", variantIdOf(PLAN.ent).slice(0, 26), null),
  ov("s and 27 characters: not 16 bytes", `${variantIdOf(PLAN.ent)}a`, null),
  ov("upper case is not the alphabet", variantIdOf(PLAN.ent).toUpperCase(), null),
  ov("1 is not in the alphabet", `${variantIdOf(PLAN.ent).slice(0, 10)}1${variantIdOf(PLAN.ent).slice(11)}`, null),
  ov("padding bits that are not zero", `s${"a".repeat(25)}b`, null),
  ov("padding characters", `${variantIdOf(PLAN.ent)}======`, null),
  ov("no s prefix", variantIdOf(PLAN.ent).slice(1), null),
  ov("the empty string", "", null),
];

// ------------------------------------------------------------------------------------------- the writer's schema
// `manifest.schema.json#/$defs/segments` describes what a writer emits, checked on the bare block. A reader loads every
// one of these blocks either way (audiences.md › What a reader cannot read): the schema is not the reading rule.
const sb = (name, block_, schemaOk) => ({ name, block: block_, schemaOk });
const schema = [
  sb("the shared block", block, true),
  sb("eight attributes", eight, true),
  sb("buckets overlapping on a value: the schema cannot see it", { attributes: [values("plan", PLAN.unknown, [[PLAN.ent, ["enterprise", "team"]], [PLAN.pro, ["pro", "team"]]])] }, true),
  sb("overlapping ranges: the schema cannot see it", { attributes: [range("company_size", SIZE.unknown, [[SIZE.small, { gte: 1, lt: 12 }], [SIZE.mid, { gte: 11, lt: 1001 }]])] }, true),
  sb("an id repeated across the block: the schema cannot see it", { attributes: [plan, values("tier", id("Tu"), [[PLAN.pro, ["gold"]]])] }, true),
  sb("gte not below lt: the schema cannot see it", { attributes: [range("company_size", SIZE.unknown, [[SIZE.small, { gte: 5, lt: 5 }]])] }, true),
  sb("an unknown match", { attributes: [{ key: "plan", match: "later_match", unknownId: PLAN.unknown, buckets: [{ id: PLAN.pro, later_match: "pr" }] }, size] }, false),
  sb("an unknown bucket member", { attributes: [{ ...plan, buckets: [{ ...plan.buckets[0], laterBucketMember: 2 }, plan.buckets[1]] }, size] }, false),
  sb("an unknown member on the block", { ...block, laterMember: 1 }, false),
  sb("an empty attributes list (a writer omits the block)", { attributes: [] }, false),
  sb("nine attributes", { attributes: [...eight.attributes, values("k8", id("U8"), [[id("K8"), ["v"]]])] }, false),
  sb("a bucket without its match's member", { attributes: [{ ...plan, buckets: [{ id: PLAN.pro, range: { gte: 1 } }] }] }, false),
  sb("a bucket with both values and range", { attributes: [{ ...plan, buckets: [{ id: PLAN.pro, values: ["pro"], range: { gte: 1 } }] }, size] }, false),
  sb("null (a writer omits the block)", null, false),
];

const vectors = { $comment: "Generated by protocol/tools/gen_segment_vectors.mjs. Expected answers are written there by hand. See audiences.md › Segments.", protocol: PROTOCOL, cases, bySegment, segmentOfVariant, schema };
const out = process.argv[2] ?? new URL("../vectors/segments.json", import.meta.url);
writeFileSync(out, `${JSON.stringify(vectors, null, 2)}\n`);
console.log(`${cases.length} cases, ${bySegment.length} by_segment cases, ${segmentOfVariant.length} segment-of-variant cases, ${schema.length} schema blocks`);
