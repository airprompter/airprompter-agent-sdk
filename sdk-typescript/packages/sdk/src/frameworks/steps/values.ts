/**
 * A typed slot variable's value, read and normalised before the render (protocol 4.5.0, `protocol/variable-values.md`).
 * The type governs how a value is asked for and checked, never what is sent: every value is still rendered as text.
 * A value that reads is normalised, never refused (`"150 "` → `150`, `True` → `yes`, `29 Nov 2026` → `2026-11-29`).
 * One that cannot be read fails with a message that names the variable and never repeats the value. The vectors
 * (`protocol/vectors/variable-values.json`) are the rule. The AirPrompter service's run-start check runs the same ones.
 *
 * @example
 * ```ts
 * normalizeVariableValue("number", " 1,500.50 ");  // { ok: true, text: "1500.5" }
 * normalizeVariableValue("boolean", "TRUE");       // { ok: true, text: "yes" }
 * normalizeVariableValue("date", "03/04/2026");    // { ok: false, reason: "date_ambiguous" }
 * normalizeVariableValue("text", "   ");          // { ok: true, absent: true }: not given; a default applies
 * variableValueMessage("launch", "date_ambiguous"); // "launch needs a date written as YYYY-MM-DD: …"
 * ```
 */

import type { SlotVariableType } from "../../core/index.js";

export type VariableType = SlotVariableType;

/** The nine types, in the order `variable-values.md` lists them. */
export const VARIABLE_TYPES: readonly VariableType[] = ["text", "long_text", "number", "integer", "boolean", "date", "datetime", "email", "url"];

export type VariableValueRefusal = "number" | "integer" | "boolean" | "date" | "date_ambiguous" | "datetime" | "email" | "url";

export type VariableValueOutcome = { ok: true; text: string; absent?: undefined } | { ok: true; absent: true; text?: undefined } | { ok: false; reason: VariableValueRefusal };

const SPACE = /^[ \t\n\r\f\v ]+|[ \t\n\r\f\v ]+$/g;
const strip = (text: string): string => text.replace(SPACE, "");

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};
const WEEKDAY = String.raw`(?:(?:mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)(?:day|nesday|sday|urday)?\.?,?\s+)?`;
const TIME = String.raw`(\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?\s*([Zz]|[+-]\d{2}(?::?\d{2})?)?`;
const ISO_DATE_TIME = new RegExp(String.raw`^(\d{4})-(\d{2})-(\d{2})[Tt ]${TIME}$`);
const DAY_MONTH_YEAR = new RegExp(String.raw`^${WEEKDAY}(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)\.?,?\s+(\d{4})$`);
const MONTH_DAY_YEAR = new RegExp(String.raw`^${WEEKDAY}([a-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$`);

/** The exact decimal text of a number: no float, so every digit is kept. `null` when it is not one. */
function numberText(text: string): string | null {
  let s = text;
  if (/^[+-]?\d{1,3}(,\d{3})+(\.\d*)?$/.test(s)) s = s.replace(/,/g, "");
  const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(s);
  if (!m || !(m[2] || m[3])) return null;
  const exp = Number(m[4] ?? "0");
  if (Math.abs(exp) > 308) return null;
  const whole0 = m[2] ?? "";
  let digits = whole0 + (m[3] ?? "");
  let point = whole0.length + exp;
  if (point < 0) {
    digits = "0".repeat(-point) + digits;
    point = 0;
  }
  if (point > digits.length) digits += "0".repeat(point - digits.length);
  const whole = digits.slice(0, point).replace(/^0+/, "") || "0";
  const frac = digits.slice(point).replace(/0+$/, "");
  const out = whole + (frac ? `.${frac}` : "");
  return m[1] === "-" && out !== "0" ? `-${out}` : out;
}

const leap = (year: number): boolean => year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
const pad = (n: number, width: number): string => String(n).padStart(width, "0");

function ymd(year: number, month: number, day: number): string | null {
  if (!(year >= 1 && year <= 9999 && month >= 1 && month <= 12)) return null;
  const days = [31, leap(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
  return day >= 1 && day <= days ? `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}` : null;
}

/** `T…` from a time match's five groups, or `null` when a field is out of range. */
function timePart(hh: string, mm: string, ss: string | undefined, fraction: string | undefined, zone: string | undefined): string | null {
  if (Number(hh) > 23 || Number(mm) > 59 || (ss !== undefined && Number(ss) > 59)) return null;
  let out = `T${hh}:${mm}:${ss ?? "00"}${fraction ?? ""}`;
  if (zone) {
    if (zone.toUpperCase() === "Z") return `${out}Z`;
    const zh = zone.slice(1, 3);
    const zm = zone.slice(3).replace(/^:/, "") || "00";
    if (Number(zh) > 23 || Number(zm) > 59) return null;
    out += `${zone[0]}${zh}:${zm}`;
  }
  return out;
}

function readDate(s: string): { date: string | null; ambiguous: boolean } {
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s);
  if (m) return { date: ymd(Number(m[1]), Number(m[2]), Number(m[3])), ambiguous: false };
  m = ISO_DATE_TIME.exec(s);
  if (m) return { date: timePart(m[4]!, m[5]!, m[6], m[7], m[8]) ? ymd(Number(m[1]), Number(m[2]), Number(m[3])) : null, ambiguous: false };
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(s);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    const year = Number(m[3]);
    if (a > 12 && b <= 12) return { date: ymd(year, b, a), ambiguous: false };
    if (b > 12 && a <= 12) return { date: ymd(year, a, b), ambiguous: false };
    if (a === b) return { date: ymd(year, a, b), ambiguous: false };
    return { date: null, ambiguous: a <= 12 && b <= 12 };
  }
  const lower = s.toLowerCase();
  m = DAY_MONTH_YEAR.exec(lower);
  if (m && MONTHS[m[2]!] !== undefined) return { date: ymd(Number(m[3]), MONTHS[m[2]!]!, Number(m[1])), ambiguous: false };
  m = MONTH_DAY_YEAR.exec(lower);
  if (m && MONTHS[m[1]!] !== undefined) return { date: ymd(Number(m[3]), MONTHS[m[1]!]!, Number(m[2])), ambiguous: false };
  return { date: null, ambiguous: false };
}

const EMAIL = /^[^\s@<>()[\],;:"]+@[^\s@<>()[\],;:".]+(\.[^\s@<>()[\],;:".]+)+$/;
const LINK = /^[Hh][Tt][Tt][Pp][Ss]?:\/\/[^\s/?#@]+(?:@[^\s/?#@]+)?(?:[/?#]\S*)?$/;

/** Read one value as `type` (absent: `text`). See `protocol/variable-values.md`. */
export function normalizeVariableValue(type: VariableType | undefined, value: string): VariableValueOutcome {
  if (strip(value) === "") return { ok: true, absent: true };
  const kind = type ?? "text";
  if (kind === "text" || kind === "long_text") return { ok: true, text: value };
  const s = strip(value);
  switch (kind) {
    case "number": {
      const n = numberText(s);
      return n !== null ? { ok: true, text: n } : { ok: false, reason: "number" };
    }
    case "integer": {
      const n = numberText(s);
      return n !== null && !n.includes(".") ? { ok: true, text: n } : { ok: false, reason: "integer" };
    }
    case "boolean": {
      const word = s.toLowerCase();
      if (word === "yes" || word === "true" || word === "1") return { ok: true, text: "yes" };
      if (word === "no" || word === "false" || word === "0") return { ok: true, text: "no" };
      return { ok: false, reason: "boolean" };
    }
    case "date": {
      const { date, ambiguous } = readDate(s);
      return date ? { ok: true, text: date } : { ok: false, reason: ambiguous ? "date_ambiguous" : "date" };
    }
    case "datetime": {
      const m = ISO_DATE_TIME.exec(s);
      if (m) {
        const date = ymd(Number(m[1]), Number(m[2]), Number(m[3]));
        const time = timePart(m[4]!, m[5]!, m[6], m[7], m[8]);
        return date && time ? { ok: true, text: date + time } : { ok: false, reason: "datetime" };
      }
      const { date, ambiguous } = readDate(s);
      return date ? { ok: true, text: `${date}T00:00:00` } : { ok: false, reason: ambiguous ? "date_ambiguous" : "datetime" };
    }
    case "email":
      return EMAIL.test(s) ? { ok: true, text: s } : { ok: false, reason: "email" };
    case "url":
      return LINK.test(s) ? { ok: true, text: s } : { ok: false, reason: "url" };
    default:
      // A type a later minor adds: rendered as given, as text is. A reader that knows `variable_details` knows these nine.
      return { ok: true, text: value };
  }
}

const NEEDS: Record<VariableValueRefusal, string> = {
  number: "a number, like 150 or 2.5",
  integer: "a whole number, like 150",
  boolean: "yes or no (true/false and 1/0 also work)",
  date: "a date, like 2026-11-29",
  date_ambiguous: "a date written as YYYY-MM-DD: day and month could be read either way",
  datetime: "a date and time, like 2026-11-29T14:30:00Z",
  email: "an email address, like name@example.com",
  url: "a link starting with https:// or http://",
};

/** The plain message for a value that cannot be read. It names the variable and never repeats the value. */
export const variableValueMessage = (name: string, reason: VariableValueRefusal): string => `${name} needs ${NEEDS[reason]}.`;

/** Any value a platform hands over, as the text the check reads: a number or boolean as written, a date as ISO text. */
export function valueText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "" : value.toISOString();
  if (value !== null && typeof value === "object" && typeof (value as { toJSON?: unknown }).toJSON === "function") {
    const json = (value as { toJSON(): unknown }).toJSON();
    if (typeof json === "string") return json;
  }
  return JSON.stringify(value) ?? "";
}
