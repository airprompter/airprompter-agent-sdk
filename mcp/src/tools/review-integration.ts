/**
 * `review_integration`: checks pasted code (and, if given, its manifest) against the SDK's rules and the framework
 * hygiene rules in `mcp/knowledge/rules/`. Each finding names its rule, severity, line, why and fix. The review is a
 * heuristic over text: the result says so, lists the rules it checked, the rules that do not apply to this language
 * or framework, and the rules it could not check (a manifest rule with no manifest). It never reads a path: the
 * coding agent pastes the code.
 *
 * @example
 * ```ts
 * import { reviewIntegration } from "./review-integration.js";
 *
 * const { structured } = reviewIntegration.run({ code: agentTs, manifest: packageJson }, ctx);
 * structured.findings.map((f) => `${f.ruleId}:${f.line}`); // ["langchain.middleware-last:12"]
 * ```
 */

import { z } from "zod";

import { detectFromCode, detectStack } from "../knowledge/detect.js";
import { reviewCode } from "../review/engine.js";
import { MAX_CODE, MAX_MANIFEST, badInput, clip, languageSchema, sdkVersion, sdkVersionSchema, versionLine } from "./common.js";
import { versionMismatchSchema } from "./plan-integration.js";
import { defineTool } from "./types.js";

export const reviewIntegration = defineTool({
  name: "review_integration",
  title: "Review an AirPrompter SDK integration",
  category: "Check an integration",
  example: "Check my AirPrompter integration before I open the pull request",
  description:
    "Check my AirPrompter integration. Paste the changed code (≤ 64 Ki characters) and optionally its package.json / pyproject.toml: returns findings by rule (root pinned in source, one start, a stream read inside its run, middleware last, no Agent key in code or logs, run reference kept server-side, exact pins on one version, no prompt text in graph state, tracing content off…), each SDK-required or recommended with severity, line, why and fix, plus the rules it could not check. A heuristic, not a proof. Read-only.",
  inputSchema: {
    code: z.string().min(1).max(MAX_CODE).describe("The source to review, pasted (never a path)"),
    language: languageSchema.optional().describe("Detected from the code when omitted"),
    framework: z.string().max(64).optional().describe("A framework id; detected from the imports when omitted"),
    manifest: z.string().max(MAX_MANIFEST).optional().describe("package.json, pyproject.toml, requirements or a lockfile excerpt, pasted (at most 16 Ki characters)"),
    filename: z.string().max(256).optional().describe("The file's name, for the report only: shown when it is a plain path (letters, digits, . / _ - @ +), at most 128 characters"),
  },
  outputSchema: {
    sdkVersion: sdkVersionSchema,
    language: languageSchema,
    frameworks: z.array(z.string()),
    heuristic: z.literal(true),
    findings: z.array(z.object({ ruleId: z.string(), severity: z.enum(["error", "warning", "info"]), label: z.enum(["sdk-required", "recommended"]), title: z.string(), line: z.number().int(), excerpt: z.string(), why: z.string(), fix: z.string(), source: z.string() })),
    counts: z.record(z.string(), z.number().int()).describe("Matches per rule, including those past the caps (3 per rule, 50 in all)"),
    truncated: z.boolean(),
    checked: z.array(z.string()),
    notApplicable: z.array(z.string()),
    couldNotCheck: z.array(z.object({ ruleId: z.string(), reason: z.string() })),
    versionMismatch: versionMismatchSchema.optional(),
    note: z.string(),
  },
  run(input, ctx) {
    const { knowledge } = ctx;
    const frameworks = [...new Set(knowledge.guides.map((g) => g.framework))].sort();
    if (input.framework && !frameworks.includes(input.framework)) return badInput(knowledge, "No framework with that id.", frameworks);
    const detected = detectFromCode(knowledge, input.code, input.language);
    const inUse = input.framework ? [input.framework, ...detected.frameworks.filter((f) => f !== input.framework)] : detected.frameworks;
    const report = reviewCode(knowledge.rules, { code: input.code, language: detected.language, frameworks: inUse, manifest: input.manifest });
    const stack = input.manifest ? detectStack(knowledge, [{ content: input.manifest }]) : undefined;
    const note = "Heuristic: each rule reads the pasted text (comments blanked) with patterns, not a parser, and sees no other file. A clean result is not proof; a finding can be a false positive. Check each against the cited source.";
    // A file name is shown only when it looks like one (no spaces, no prose), after control characters are dropped.
    const cleaned = input.filename?.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "").slice(0, 128);
    const filename = cleaned && /^[\w./@+-]{1,128}$/.test(cleaned) ? cleaned : undefined;
    const quote = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").replace(/`/g, "'");
    const lines = [versionLine(knowledge), "", `# Review${filename ? ` of ${filename}` : ""}: ${detected.language}, frameworks ${inUse.join(", ") || "none detected"}`, ""];
    if (stack?.mismatch) lines.push(`**Version:** ${stack.mismatch.message}`, "");
    if (report.findings.length === 0) lines.push("No findings from the rules that ran.", "");
    for (const f of report.findings) lines.push(`- **${f.severity}** (${f.label}) \`${f.ruleId}\` line ${f.line}: ${f.title}`, `  - \`${quote(f.excerpt)}\``, `  - Why: ${f.why}`, `  - Fix: ${f.fix} (${f.source})`);
    if (report.truncated) lines.push("", `Truncated: at most 3 findings per rule and 50 in all. Matches per rule: ${Object.entries(report.counts).map(([id, n]) => `${id} ${n}`).join(", ")}.`);
    lines.push("", `Checked: ${report.checked.join(", ") || "none"}`);
    if (report.couldNotCheck.length) lines.push(`Could not check: ${report.couldNotCheck.map((c) => `${c.ruleId} (${c.reason})`).join("; ")}`);
    lines.push(`Not applicable here: ${report.notApplicable.length} rules (other languages or frameworks, or the manifest says the rule's package is absent or older).`, "", note);
    return {
      text: clip(lines.join("\n")).text,
      structured: { sdkVersion: sdkVersion(knowledge), language: detected.language, frameworks: inUse, heuristic: true as const, ...report, ...(stack?.mismatch ? { versionMismatch: stack.mismatch } : {}), note },
    };
  },
});
