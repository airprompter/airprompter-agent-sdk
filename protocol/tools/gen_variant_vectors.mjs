/** Deterministic review-owned variant-rule vectors (protocol 4.4.0, audiences.md › Variant rules). Every expected answer
 * is written here by hand, never computed by an implementation under test. Each case is one slot with its `variants`,
 * the run's merged tags, the capabilities the reader implements, and the variant it serves: `variantId` ("default" for
 * the slot's own pin) and the served pin's `versionId`. Both SDKs and AirPrompter's domain `resolveVariant` run them.
 *
 * Usage:
 *   $ node protocol/tools/gen_variant_vectors.mjs [out.json]   # default: protocol/vectors/variants.json
 */
import { readFileSync, writeFileSync } from "node:fs";

const PROTOCOL = readFileSync(new URL("../VERSION", import.meta.url), "utf8").trim();

const is = (key, value) => ({ key, is: value });
const contains = (key, value) => ({ key, contains: value });
const oneOf = (key, ...values) => ({ key, in: values });
const range = (key, bounds) => ({ key, range: bounds });
const all = (...items) => ({ all: items });
const any = (...items) => ({ any: items });
const not = (item) => ({ not: item });

const TAG = "support.reply";
const hash = (digit) => `sha256:${digit.repeat(64)}`;
/** A prompt pin of `support.reply` at a version; the digit names its payload. */
const pin = (versionId, digit, extra = {}) => ({ tag: TAG, kind: "prompt", artifactId: "art_reply", versionId, versionOrdinal: Number(versionId.replace(/\D/g, "")) || 1, contentHash: hash(digit), byteLength: 32, model: "gpt-5-mini", variables: [], ...extra });
const rule = (variantId, when, versionId, digit, extra = {}) => ({ variantId, when, pin: pin(versionId, digit, extra) });
const slot = (...variants) => ({ ...pin("ver_1", "1"), ...(variants.length > 0 ? { variants } : {}) });
const BASE = "ver_1";
const c = (name, theSlot, tags, variantId, versionId, capabilities) => ({ name, slot: theSlot, tags, ...(capabilities ? { capabilities } : {}), expect: { variantId, versionId } });

const enterprise = rule("enterprise", oneOf("plan", "enterprise", "business"), "ver_7", "7");
const young = rule("young", range("age_band", { gte: 18, lt: 25 }), "ver_9", "9");
const unreadable = (variantId, versionId, digit) => rule(variantId, { key: "plan", later: "enterprise" }, versionId, digit);
const leaves = (count) => Array.from({ length: count }, (_, i) => is(`k${i}`, "v"));

const cases = [
  // No rules, no match.
  c("a slot without variants serves its own pin", slot(), { plan: "enterprise" }, "default", BASE),
  c("no tags: nothing matches, the slot's own pin", slot(enterprise), {}, "default", BASE),
  c("a value outside the rule: the slot's own pin", slot(enterprise), { plan: "free" }, "default", BASE),
  c("a missing key is false for every leaf, so the rule does not match", slot(enterprise, young), { region: "eu-west-1" }, "default", BASE),
  c("other tags around the matching one change nothing", slot(enterprise), { plan: "business", region: "eu-west-1", device_id: "device-042" }, "enterprise", "ver_7"),
  // Order.
  c("order matters: two matching rules, the first wins", slot(enterprise, young), { plan: "enterprise", age_band: "20" }, "enterprise", "ver_7"),
  c("order matters: the same two rules reversed, the other wins", slot(young, enterprise), { plan: "enterprise", age_band: "20" }, "young", "ver_9"),
  c("the first rule misses, the second matches", slot(enterprise, young), { plan: "free", age_band: "19" }, "young", "ver_9"),
  c("sixteen rules, only the last matches", slot(...Array.from({ length: 15 }, (_, i) => rule(`r${i}`, is("region", `r-${i}`), `ver_${i + 100}`, "a")), rule("last", is("region", "eu-west-1"), "ver_200", "b")), { region: "eu-west-1" }, "last", "ver_200"),
  // Leaves.
  c("is: the exact value matches", slot(rule("eu", is("region", "eu-west-1"), "ver_3", "3")), { region: "eu-west-1" }, "eu", "ver_3"),
  c("is: matching is case sensitive", slot(rule("eu", is("plan", "enterprise"), "ver_3", "3")), { plan: "Enterprise" }, "default", BASE),
  c("is: no Unicode normalization (composed is not decomposed)", slot(rule("cafe", is("venue", "café"), "ver_3", "3")), { venue: "café" }, "default", BASE),
  c("in: one of the values matches", slot(enterprise), { plan: "business" }, "enterprise", "ver_7"),
  c("in: a value not listed does not match", slot(enterprise), { plan: "team" }, "default", BASE),
  c("contains: the tag contains the value", slot(rule("admin", contains("roles", "admin"), "ver_4", "4")), { roles: "editor,admin" }, "admin", "ver_4"),
  c("range: gte is inclusive", slot(young), { age_band: "18" }, "young", "ver_9"),
  c("range: lt is exclusive", slot(young), { age_band: "25" }, "default", BASE),
  c("range: below the lower bound does not match", slot(young), { age_band: "17" }, "default", BASE),
  c("range: a fractional tag value is read as a decimal", slot(young), { age_band: "24.5" }, "young", "ver_9"),
  c("range: a word is false, not an error", slot(young), { age_band: "twenty" }, "default", BASE),
  c("range: an exponent is false", slot(young), { age_band: "2e1" }, "default", BASE),
  c("range: only an upper bound, a negative value matches", slot(rule("negative", range("balance", { lt: 0 }), "ver_5", "5")), { balance: "-12" }, "negative", "ver_5"),
  // Tag values are strings: a number or a boolean is written as one.
  c("a number written as a string matches is", slot(rule("tier7", is("tier", "7"), "ver_6", "6")), { tier: "7" }, "tier7", "ver_6"),
  c("a boolean written as a string matches is", slot(rule("beta", is("beta", "true"), "ver_6", "6")), { beta: "true" }, "beta", "ver_6"),
  c("a boolean written as a string never matches a range", slot(rule("beta", range("beta", { gte: 1 }), "ver_6", "6")), { beta: "true" }, "default", BASE),
  // Nested conditions.
  c("nested all(any, not): every part holds", slot(rule("vip", all(any(is("plan", "enterprise"), is("plan", "business")), not(is("region", "cn-north-1"))), "ver_8", "8")), { plan: "business", region: "eu-west-1" }, "vip", "ver_8"),
  c("nested all(any, not): the not part fails", slot(rule("vip", all(any(is("plan", "enterprise"), is("plan", "business")), not(is("region", "cn-north-1"))), "ver_8", "8")), { plan: "business", region: "cn-north-1" }, "default", BASE),
  c("any: one item is enough", slot(rule("either", any(is("plan", "enterprise"), range("seats", { gte: 50 })), "ver_8", "8")), { plan: "free", seats: "120" }, "either", "ver_8"),
  c("not around a missing key is true", slot(rule("no-region", not(is("region", "eu-west-1")), "ver_8", "8")), { plan: "free" }, "no-region", "ver_8"),
  c("depth 4, all(any(not(leaf))), is readable and matches", slot(rule("deep", all(any(not(is("region", "cn-north-1")))), "ver_8", "8")), { region: "eu-west-1" }, "deep", "ver_8"),
  // A rule this reader cannot read stops the walk on the slot's own pin.
  c("an unreadable when before a matching rule: the slot's own pin, never the later rule", slot(unreadable("later", "ver_11", "b"), enterprise), { plan: "enterprise" }, "default", BASE),
  c("a missed readable rule, then an unreadable one, then a matching one: the slot's own pin", slot(young, unreadable("later", "ver_11", "b"), enterprise), { plan: "enterprise", age_band: "40" }, "default", BASE),
  c("a matching rule before an unreadable one wins: the walk never reaches it", slot(enterprise, unreadable("later", "ver_11", "b")), { plan: "enterprise" }, "enterprise", "ver_7"),
  c("a tree past depth 4 is unreadable", slot(rule("too-deep", all(any(not(all(is("plan", "enterprise"))))), "ver_12", "c"), enterprise), { plan: "enterprise" }, "default", BASE),
  c("a tree past 32 leaves is unreadable", slot(rule("too-wide", all(all(...leaves(16)), all(...leaves(16)), is("plan", "enterprise")), "ver_12", "c"), enterprise), { plan: "enterprise" }, "default", BASE),
  c("a when that is not a condition at all is unreadable", slot({ variantId: "broken", when: "plan=enterprise", pin: pin("ver_12", "c") }, enterprise), { plan: "enterprise" }, "default", BASE),
  // A matching rule whose pin needs a capability this reader lacks falls back to the slot's own pin.
  c("a matching rule whose pin requires a capability the reader lacks: the slot's own pin", slot(rule("future", is("plan", "enterprise"), "ver_13", "d", { requires: ["later_slots"] })), { plan: "enterprise" }, "default", BASE, []),
  c("a matching rule whose pin requires a capability the reader has: the variant", slot(rule("held", is("plan", "enterprise"), "ver_13", "d", { requires: ["rollout_hold"] })), { plan: "enterprise" }, "held", "ver_13", ["rollout_hold"]),
  c("an unmet matching rule stops the walk: a later matching rule is not taken", slot(rule("future", is("plan", "enterprise"), "ver_13", "d", { requires: ["later_slots"] }), enterprise), { plan: "enterprise" }, "default", BASE, []),
  c("a non-matching rule with an unmet requires, then a matching readable rule: the later rule", slot(rule("future", is("plan", "free"), "ver_13", "d", { requires: ["later_slots"] }), enterprise), { plan: "enterprise" }, "enterprise", "ver_7", []),
];

if (cases.length < 30) throw new Error("variant_vector_contract: at least 30 cases");
const names = new Set(cases.map((entry) => entry.name));
if (names.size !== cases.length) throw new Error("variant_vector_contract: case names are unique");
const vectors = { $comment: "Generated by protocol/tools/gen_variant_vectors.mjs. Expected answers are written there by hand. See audiences.md › Variant rules.", protocol: PROTOCOL, cases };
const out = process.argv[2] ?? new URL("../vectors/variants.json", import.meta.url);
writeFileSync(out, `${JSON.stringify(vectors, null, 2)}\n`);
console.log(`${cases.length} variant cases`);
