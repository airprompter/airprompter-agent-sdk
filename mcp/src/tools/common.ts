/**
 * What every tool shares: the SDK version line each result carries, the error answer for an unknown id (with the
 * valid ids), the bounds on text a caller may send, and small formatting helpers for the text channel. Pure.
 *
 * @example
 * ```ts
 * import { unknownId, versionLine } from "./common.js";
 *
 * if (!guide) return unknownId(ctx.knowledge, "guide", input.id, ctx.knowledge.guides.map((g) => g.id));
 * const text = `${versionLine(ctx.knowledge)}\n\n…`;
 * ```
 */

import { z } from "zod";

import type { Knowledge, Language } from "../knowledge/types.js";
import type { ToolError } from "./types.js";

/**
 * 64 Ki characters (UTF-16 code units, as JSON Schema's maxLength counts): the most code or manifest text one call
 * takes. Over HTTP the body cap is in bytes (128 KiB), so text that is mostly multi-byte reaches it first.
 */
export const MAX_CODE = 64 * 1024;
/** 16 Ki characters: the manifest that may ride beside reviewed code. */
export const MAX_MANIFEST = 16 * 1024;
export const MAX_ID = 300;
export const MAX_TEXT_OUT = 24_000;

export const languageSchema = z.enum(["typescript", "python"]);
export const sdkVersionSchema = z.object({ typescript: z.string(), python: z.string(), protocol: z.string() }).describe("The AirPrompter Agent SDK version this content is for, in each language's spelling, and the protocol it speaks");
export const nextCallSchema = z.object({ tool: z.string(), arguments: z.record(z.string(), z.unknown()), why: z.string() });
export const snippetSchema = z.object({ role: z.string(), path: z.string(), title: z.string(), language: z.string(), code: z.string() });

export function sdkVersion(knowledge: Knowledge) {
  return { typescript: knowledge.facts.sdkVersion.typescript, python: knowledge.facts.sdkVersion.python, protocol: knowledge.facts.protocolVersion };
}

export function versionLine(knowledge: Knowledge): string {
  const v = knowledge.facts.sdkVersion;
  return `Content is for the AirPrompter Agent SDK ${v.typescript} (Python ${v.python}), protocol ${knowledge.facts.protocolVersion}.`;
}

export function unknownId(knowledge: Knowledge, what: string, given: string, valid: readonly string[]): ToolError {
  const list = [...valid];
  return {
    isError: true,
    // The id the caller gave is not repeated: what a caller sends never comes back as text a model reads as guidance.
    text: `${versionLine(knowledge)}\n\nNo ${what} with that id (${given.length} characters). Valid ${what} ids: ${list.join(", ")}.`,
    structured: { error: `unknown_${what.replace(/\s+/g, "_")}`, validIds: list, sdkVersion: { typescript: knowledge.facts.sdkVersion.typescript, python: knowledge.facts.sdkVersion.python } },
  };
}

export function badInput(knowledge: Knowledge, message: string, valid?: readonly string[]): ToolError {
  return {
    isError: true,
    text: `${versionLine(knowledge)}\n\n${message}${valid ? ` Valid: ${valid.join(", ")}.` : ""}`,
    structured: { error: "invalid_input", ...(valid ? { validIds: [...valid] } : {}), sdkVersion: { typescript: knowledge.facts.sdkVersion.typescript, python: knowledge.facts.sdkVersion.python } },
  };
}

export const fence = (language: Language | string, code: string) => `\`\`\`${language === "typescript" ? "ts" : language === "python" ? "python" : language}\n${code.trimEnd()}\n\`\`\``;

/** Text past `max` characters is cut at a line end and says so. */
export function clip(text: string, max = MAX_TEXT_OUT): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  const cut = text.lastIndexOf("\n", max);
  return { text: `${text.slice(0, cut > max / 2 ? cut : max)}\n…`, truncated: true };
}

/** Whether a specifier or module is inside the 1.0 promise (`docs/stability.md`). */
export function promiseOf(knowledge: Knowledge, specifier: string): "inside" | "outside" {
  return knowledge.facts.stability.inside.includes(specifier) ? "inside" : "outside";
}

export const snippetLanguage = (path: string) => (path.endsWith(".py") ? "python" : path.endsWith(".ts") ? "typescript" : path.split(".").pop() ?? "text");

/** An adapter's call as the signatures table states it: `instrument(ap, client, { slot })`, `instrument(ap, client, slot=...)`. */
export function signatureOf(knowledge: Knowledge, language: Language, adapter: string): string | undefined {
  const row = knowledge.facts.adapterSignatures[language][adapter];
  if (!row) return undefined;
  const option = language === "typescript" ? `{ ${row.option}${row.required ? "" : "?"}, … }` : `${row.option}=…${row.required ? "" : " (optional)"}, …`;
  return `${row.entry}(${[...row.positional, option].join(", ")})`;
}
