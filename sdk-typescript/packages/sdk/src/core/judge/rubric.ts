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
 * const rubric = rubricFor({ payload: manifest.payload, payloads }, "support.triage", (tag) => log({ event: "judge_rubric_invalid", tag }));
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

/** A sealed rubric as the judge reads it. */
export interface SealedRubric {
  appliesTo: string;
  rubricId: typeof RUBRIC_ID;
  criteria: ReadonlyArray<{ id: string; text: string }>;
}

/** The release a rubric is read from: the signed payload and the verified payload bytes it names. */
export interface RubricRelease {
  payload: Pick<ManifestPayload, "slots" | "experiments">;
  payloads: ReadonlyMap<string, Uint8Array>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));

/** The rubric document for `appliesTo`, or null when the bytes are not one (not JSON, another shape, another slot). */
export function parseRubric(bytes: Uint8Array, appliesTo: string): SealedRubric | null {
  let document: unknown;
  try {
    document = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    return null;
  }
  if (!isRecord(document) || !exactKeys(document, ["appliesTo", "criteria", "rubricId"])) return null;
  if (document.appliesTo !== appliesTo || document.rubricId !== RUBRIC_ID) return null;
  const list = document.criteria;
  if (!Array.isArray(list) || list.length < 1 || list.length > RUBRIC_LIMITS.maxCriteria) return null;
  const ids = new Set<string>();
  const criteria: Array<{ id: string; text: string }> = [];
  for (const entry of list) {
    if (!isRecord(entry) || !exactKeys(entry, ["id", "text"])) return null;
    const { id, text } = entry;
    if (typeof id !== "string" || !CRITERION_ID.test(id) || ids.has(id)) return null;
    // Characters, not UTF-16 units: the Python twin and the schema count the same way.
    if (typeof text !== "string" || [...text].length < 1 || [...text].length > RUBRIC_LIMITS.maxCriterionChars || text.trim() === "" || CONTROL.test(text)) return null;
    ids.add(id);
    criteria.push({ id, text });
  }
  return { appliesTo, rubricId: RUBRIC_ID, criteria };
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
 * missing, unreadable or inconsistent (the caller logs `judge_rubric_invalid`); that slot then has no rubric.
 */
export function rubricFor(release: RubricRelease, slotTag: string, onInvalid?: (tag: string) => void): SealedRubric | null {
  const entry = rubricEntryFor(release.payload, slotTag);
  if (!entry) return null;
  const bytes = typeof entry.contentHash === "string" ? release.payloads.get(entry.contentHash) : undefined;
  const rubric = bytes && entry.kind === RUBRIC_KIND && entry.tag === rubricTagOf(slotTag) ? parseRubric(bytes, slotTag) : null;
  if (!rubric) onInvalid?.(entry.tag);
  return rubric;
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
