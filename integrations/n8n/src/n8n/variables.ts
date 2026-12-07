/**
 * Slot variables in the n8n resource mapper. Each variable's `type` (protocol 0.4.5, `protocol/variable-values.md`)
 * picks the field type n8n checks and converts, and its `choices` become options. An SDK speaking a protocol before 0.4.5 serves neither,
 * so every field is then a plain string. Values still reach AirPrompter as text: `variableText` turns a mapped number,
 * boolean or date into the text the SDK's Get prompt checks and normalises.
 *
 * @example
 * ```ts
 * variableField({ name: "launch", required: true, trust: "operator", type: "date" });
 * // { id: "launch", displayName: "launch", type: "dateTime", required: true, … }
 * variableText(DateTime.fromISO("2026-11-29")); // "2026-11-29T00:00:00.000+00:00", not "\"2026-…\""
 * ```
 */

import type { VariableInfo } from "@airprompter/agent-sdk/frameworks/steps";
import type { FieldType, ResourceMapperField } from "n8n-workflow";

/** A slot variable as the SDK serves it from protocol 0.4.5. */
export type TypedVariable = VariableInfo & { type?: string; choices?: string[] };

/** The n8n field type for each variable type. Integer and email stay number and string here: the SDK's Get prompt checks them. */
const N8N_TYPE: Record<string, FieldType> = {
  text: "string",
  long_text: "string",
  number: "number",
  integer: "number",
  boolean: "boolean",
  date: "dateTime",
  datetime: "dateTime",
  email: "string",
  url: "url",
};

export function variableField(variable: TypedVariable): ResourceMapperField {
  const choices = variable.choices && variable.choices.length > 0 ? variable.choices : null;
  return {
    id: variable.name,
    displayName: variable.trust === "end_user" ? `${variable.name} (end-user text)` : variable.name,
    required: variable.required,
    defaultMatch: false,
    canBeUsedToMatch: false,
    display: true,
    type: choices ? "options" : (N8N_TYPE[variable.type ?? "text"] ?? "string"),
    ...(choices ? { options: choices.map((choice) => ({ name: choice, value: choice })) } : {}),
    ...(variable.default !== undefined ? { defaultValue: variable.default } : {}),
  };
}

/** A mapped value as text: a string as is, a number or boolean as written, a date (JS or Luxon) as its ISO text. */
export function variableText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "" : value.toISOString();
  if (value !== null && typeof value === "object") {
    const iso = (value as { toISO?: () => unknown }).toISO;
    if (typeof iso === "function") {
      const text = iso.call(value);
      if (typeof text === "string") return text;
    }
    const json = (value as { toJSON?: () => unknown }).toJSON;
    if (typeof json === "function") {
      const text = json.call(value);
      if (typeof text === "string") return text;
    }
  }
  return JSON.stringify(value) ?? "";
}
