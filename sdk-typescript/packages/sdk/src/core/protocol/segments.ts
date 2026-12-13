/**
 * Segments in your code (AIR-2683, `protocol/audiences.md` › Segments): `by_segment`, a value the customer's own code
 * branches on, chosen by the slot's sealed segments (it never picks the prompt: the slot's variant rules do). Pure and
 * SDK-local; `protocol/vectors/segments.json` › `bySegment` pins every answer.
 *
 * @example
 * ```ts
 * const index = segmentAttributeIndex(readSegments(manifest.payload.segments)); // id → { key, unknown }, or null
 * const { value, reasons } = bySegment({ plan: "aud_…" }, index, [{ ids: segmentKeyIds("aud_…&aud_…"), value: "eu-ent" }], "friendly");
 * ```
 */

import { types } from "node:util";
import type { SealedSegments } from "./assignment.js";

const isMapBrand = (value: unknown): value is ReadonlyMap<unknown, unknown> => types.isMap(value);
/** An object whose tag says `Object` but is a built-in brand underneath (a Map, Set or Date with a faked tag). */
const isOtherBrand = (value: unknown): boolean => types.isSet(value) || types.isDate(value) || types.isWeakMap(value) || types.isPromise(value);

/** The code (and message prefix) of the `TypeError` a `bySegment` call refuses with, for what its keys show alone. */
export const SEGMENT_KEY_INVALID = "segment_key_invalid";

/** A `TypeError` whose `code` is `segment_key_invalid`; `rule` names the rule broken and never echoes the caller's keys. */
const segmentKeyInvalid = (rule: string): TypeError => Object.assign(new TypeError(`${SEGMENT_KEY_INVALID}: ${rule}`), { code: SEGMENT_KEY_INVALID });

/** A canonical `aud_` id: the base64url of exactly 16 bytes, its last character carrying 4 zero bits. */
const SEGMENT_KEY_ID = /^aud_[A-Za-z0-9_-]{21}[AQgw]$/;

/** A `bySegment` key as the customer writes it: the branch's ids joined by `&` (outside the id alphabet). */
export const segmentKeyIds = (key: string): string[] => key.split("&");

/** The placing release's segment ids, each with its attribute key and whether it is that attribute's Unknown. */
export type SegmentIndex = ReadonlyMap<string, { readonly key: string; readonly unknown: boolean }>;

/**
 * The placing release's index over the attributes this reader can read (each `unknownId`, marked `unknown`, and every
 * bucket id). Null exactly when there is no block; empty when none of it is readable.
 */
export function segmentAttributeIndex(sealed: SealedSegments): SegmentIndex | null {
  if (sealed === null) return null;
  const index = new Map<string, { key: string; unknown: boolean }>();
  for (const attribute of sealed.attributes) {
    index.set(attribute.unknownId, Object.freeze({ key: attribute.key, unknown: true }));
    for (const id of attribute.values?.values() ?? []) index.set(id, Object.freeze({ key: attribute.key, unknown: false }));
    for (const span of attribute.spans) index.set(span[2], Object.freeze({ key: attribute.key, unknown: false }));
  }
  return index;
}

/**
 * A `bySegment` call's values as branches: a `Map` (by its brand, `util.types.isMap`) or a plain object (by its tag),
 * never by `instanceof`, so another realm's work too; each key split on `&`. Anything else (a Set, Date, WeakMap,
 * Promise, array, an object faking a tag), or a key that is not a string (a symbol included), is `segment_key_invalid`.
 */
export function segmentBranches<T>(values: unknown): Array<{ ids: string[]; value: T }> {
  const isMap = isMapBrand(values);
  if (!isMap && (Object.prototype.toString.call(values) !== "[object Object]" || isOtherBrand(values))) throw segmentKeyInvalid("values are not a mapping");
  if (!isMap && Object.getOwnPropertySymbols(values as object).length > 0) throw segmentKeyInvalid("a key is not a string");
  return (isMap ? [...(values as ReadonlyMap<unknown, T>)] : Object.entries(values as Record<string, T>)).map(([key, value]) => {
    if (typeof key !== "string") throw segmentKeyInvalid("a key is not a string");
    return { ids: segmentKeyIds(key), value };
  });
}

/** The keys a `by_segment_ignored` line names: each branch's ids sorted and joined by `&`, then sorted. Ids only. */
export const segmentLogKeys = (branches: ReadonlyArray<{ readonly ids: readonly string[] }>): string[] => branches.map((branch) => [...branch.ids].sort().join("&")).sort();

/** Why a `bySegment` call set branches aside, sorted. */
export type BySegmentReason = "attribute_repeated" | "attribute_sets_differ" | "id_not_in_block" | "unknown_segment";

/**
 * `by_segment` (audiences.md › Segments › Choosing a value by segment). `segments` is the slot's attribute key → id,
 * `index` its placing release's (`segmentAttributeIndex`; null: no block). Throws `segment_key_invalid`
 * for what the branches show alone: an id that is not a canonical `aud_` id, a branch with no ids, an id twice in a
 * branch, branches naming different numbers of ids, two branches with one id set. Then, with a block, a branch naming
 * an id no readable attribute holds, two ids of one attribute, or an attribute's Unknown, is set aside (the reason of
 * the first check it fails); when the rest name different attribute sets, every branch is. So Unknown always falls to
 * `fallback`. The value is the one branch the run is in (AND over its ids), else `fallback`.
 */
export function bySegment<T, D>(segments: Readonly<Record<string, string>> | undefined, index: SegmentIndex | null, branches: ReadonlyArray<{ readonly ids: readonly string[]; readonly value: T }>, fallback: D): { value: T | D; reasons: BySegmentReason[] } {
  const sets = new Set<string>();
  for (const branch of branches) {
    const ids = branch.ids;
    if (ids.length === 0) throw segmentKeyInvalid("a branch names no id");
    for (const id of ids) if (typeof id !== "string" || !SEGMENT_KEY_ID.test(id)) throw segmentKeyInvalid("a part is not a canonical aud_ id");
    if (new Set(ids).size !== ids.length) throw segmentKeyInvalid("a branch names an id twice");
    if (ids.length !== branches[0]!.ids.length) throw segmentKeyInvalid("branches name different numbers of ids");
    const set = [...ids].sort().join("&");
    if (sets.has(set)) throw segmentKeyInvalid("two branches name the same ids");
    sets.add(set);
  }
  if (index === null) return { value: fallback, reasons: [] };
  const keyOf = (id: string) => index.get(id)!.key;
  const reasons = new Set<BySegmentReason>();
  let kept = branches.filter((branch) => {
    if (!branch.ids.every((id) => index.has(id))) return reasons.add("id_not_in_block") && false;
    if (new Set(branch.ids.map(keyOf)).size !== branch.ids.length) return reasons.add("attribute_repeated") && false;
    if (branch.ids.some((id) => index.get(id)!.unknown)) return reasons.add("unknown_segment") && false;
    return true;
  });
  if (new Set(kept.map((branch) => branch.ids.map(keyOf).sort().join("\u0000"))).size > 1) {
    reasons.add("attribute_sets_differ");
    kept = [];
  }
  const held = (id: string) => segments !== undefined && Object.prototype.hasOwnProperty.call(segments, keyOf(id)) && segments[keyOf(id)] === id;
  const hit = kept.find((branch) => branch.ids.every(held));
  return { value: hit ? hit.value : fallback, reasons: [...reasons].sort() };
}
