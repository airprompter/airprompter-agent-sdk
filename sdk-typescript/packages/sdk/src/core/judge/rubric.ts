/**
 * The sealed judge rubric (protocol 4.7.0, `rubric_slots`, AIR-2177): an agent's success criteria as a slot of their
 * own, reviewed and signed into the release like a prompt. The slot is `{ tag, kind: "rubric", requires:
 * ["rubric_slots"], contentHash, byteLength }`, its tag `<graded slot>.rubric`; the bytes under `contentHash` are the
 * canonical JSON of `{ appliesTo, rubricId: "agent-judge-criteria@2", criteria: [{ id, text }] }`
 * (`protocol/schemas/rubric.schema.json`). A rubric is read, never placed.
 *
 * `rubricFor` decides which criteria grade a slot: while the slot is in an experiment and an arm carries a rubric
 * override for it, that override's (the candidate's), so ONE criteria set grades every arm and the comparison is fair;
 * else the top-level rubric slot; else none. A payload that is missing, unreadable or inconsistent is no rubric, never
 * a refusal: the judge then scores nothing (`judge_no_rubric`) and the release keeps serving.
 *
 * @example
 * ```ts
 * const rubric = rubricFor({ payload: manifest.payload, payloads }, "support.triage", (tag, reason) => log({ event: "judge_rubric_invalid", tag, reason }));
 * if (rubric) await askModel(judgePrompt(sealedJudgeRubric(rubric), finalText)); // the criteria texts, in order, then the protection lens
 * ```
 */

import { RUBRIC_KIND, rubricTagOf, servableRubricOverrides, servableRubrics, servableSlots } from "../protocol/assignment.js";
import type { ManifestPayload, ManifestSlot } from "../protocol/types.js";
import { PROTECTION_CRITERIA, type JudgeRubric } from "./index.js";

/** The one rubric document version this SDK reads; any other `rubricId` is no rubric. */
export const RUBRIC_ID = "agent-judge-criteria@2";
/** 1–7 criteria, ids `c1`…`c99` unique, each text 1–280 characters with something other than space, no control character. */
export const RUBRIC_LIMITS = { maxCriteria: 7, maxCriterionChars: 280 } as const;
const CRITERION_ID = /^c[1-9][0-9]?$/u;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;

/** A sealed rubric as the judge reads it. `contentHash`: the payload it was read from (set by `rubricFor`). */
export interface SealedRubric {
  appliesTo: string;
  rubricId: typeof RUBRIC_ID;
  criteria: ReadonlyArray<{ id: string; text: string }>;
  contentHash?: string;
}

/** The release a rubric is read from: the signed payload and the verified payload bytes it names. */
export interface RubricRelease {
  payload: Pick<ManifestPayload, "slots" | "experiments">;
  payloads: ReadonlyMap<string, Uint8Array>;
}

/**
 * Why a rubric payload is no rubric (`validateRubric`; from `rubricFor` also `payload_missing` when the bytes are not
 * held, `entry_inconsistent` when the entry is not a rubric slot named for the graded slot).
 */
export type RubricRefusal = "payload_missing" | "entry_inconsistent" | "not_json" | "shape_invalid" | "applies_to_mismatch" | "rubric_id_unknown" | "criteria_count" | "criterion_id_invalid" | "criterion_id_repeated" | "criterion_text_invalid";

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
// Blank: only white space, U+FEFF included (what `String.prototype.trim` strips); the Python twin names the same set.
const BLANK = /^[\s\ufeff]*$/u;

/**
 * A rubric document checked for `appliesTo`, with the reason when it is not one. The one reader of the format: the
 * judge (`parseRubric`) and a proposal writer (AIR-2229) both use it. It checks the document, not its encoding: a
 * writer emits the canonical JSON bytes (`canonicalBytes`), and checks `appliesTo` against the slot-tag pattern itself.
 */
export function validateRubric(bytes: Uint8Array, appliesTo: string): { ok: true; rubric: SealedRubric } | { ok: false; reason: RubricRefusal } {
  let document: unknown;
  try {
    // Fatal: bytes that are not UTF-8 are `not_json`, as in the Python twin, never U+FFFD substituted.
    document = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    return { ok: false, reason: "not_json" };
  }
  if (!isRecord(document) || !exactKeys(document, ["appliesTo", "criteria", "rubricId"])) return { ok: false, reason: "shape_invalid" };
  if (document.appliesTo !== appliesTo) return { ok: false, reason: "applies_to_mismatch" };
  if (document.rubricId !== RUBRIC_ID) return { ok: false, reason: "rubric_id_unknown" };
  const list = document.criteria;
  if (!Array.isArray(list) || list.length < 1 || list.length > RUBRIC_LIMITS.maxCriteria) return { ok: false, reason: "criteria_count" };
  const ids = new Set<string>();
  const criteria: Array<{ id: string; text: string }> = [];
  for (const entry of list) {
    if (!isRecord(entry) || !exactKeys(entry, ["id", "text"])) return { ok: false, reason: "shape_invalid" };
    const { id, text } = entry;
    if (typeof id !== "string" || !CRITERION_ID.test(id)) return { ok: false, reason: "criterion_id_invalid" };
    if (ids.has(id)) return { ok: false, reason: "criterion_id_repeated" };
    // Characters, not UTF-16 units: the Python twin and the schema count the same way.
    if (typeof text !== "string" || [...text].length < 1 || [...text].length > RUBRIC_LIMITS.maxCriterionChars || BLANK.test(text) || CONTROL.test(text)) return { ok: false, reason: "criterion_text_invalid" };
    ids.add(id);
    criteria.push({ id, text });
  }
  return { ok: true, rubric: { appliesTo, rubricId: RUBRIC_ID, criteria } };
}

/** The rubric document for `appliesTo`, or null when the bytes are not one (`validateRubric` says why). */
export function parseRubric(bytes: Uint8Array, appliesTo: string): SealedRubric | null {
  const checked = validateRubric(bytes, appliesTo);
  return checked.ok ? checked.rubric : null;
}

/** The rubric entry that grades `slotTag` in this release (the candidate's override first), or null. */
export function rubricEntryFor(payload: RubricRelease["payload"], slotTag: string): ManifestSlot | null {
  if (!servableSlots(payload).some((slot) => slot.tag === slotTag)) return null;
  const override = servableRubricOverrides(payload).find((entry) => entry.experiment.tag === slotTag);
  if (override) return override.override;
  return servableRubrics(payload).find((entry) => entry.appliesTo === slotTag)?.slot ?? null;
}

/**
 * The rubric that grades `slotTag` in this release, or null. `onInvalid` hears of a rubric entry whose payload is
 * missing, unreadable or inconsistent, with the reason (the caller logs `judge_rubric_invalid`); that slot then has no
 * rubric.
 */
export function rubricFor(release: RubricRelease, slotTag: string, onInvalid?: (tag: string, reason: RubricRefusal) => void): SealedRubric | null {
  const entry = rubricEntryFor(release.payload, slotTag);
  if (!entry) return null;
  const bytes = typeof entry.contentHash === "string" ? release.payloads.get(entry.contentHash) : undefined;
  if (entry.kind !== RUBRIC_KIND || entry.tag !== rubricTagOf(slotTag)) {
    onInvalid?.(entry.tag, "entry_inconsistent");
    return null;
  }
  if (!bytes) {
    onInvalid?.(entry.tag, "payload_missing");
    return null;
  }
  const checked = validateRubric(bytes, slotTag);
  if (!checked.ok) {
    onInvalid?.(entry.tag, checked.reason);
    return null;
  }
  return { ...checked.rubric, contentHash: entry.contentHash };
}

/** The judge rubric a sealed rubric reads as: its criteria texts in order, then the protection lens. */
export function sealedJudgeRubric(rubric: SealedRubric): JudgeRubric {
  return { name: "sealed", criteria: rubric.criteria.map((criterion) => criterion.text), protection: [...PROTECTION_CRITERIA] };
}

/** A `"sealed"` judgement that could not be placed on one slot: the run used several rubric-bearing slots and named none. */
export class JudgeError extends Error {
  constructor(readonly code: "judge_slot_required", message: string) {
    super(message);
    this.name = "JudgeError";
  }
}
