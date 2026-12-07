/**
 * A generic rule engine for `review_integration`. Rules are data (`mcp/knowledge/rules/*.json`): each names the
 * languages and frameworks it applies to, what it reads (the pasted code or the pasted manifest), and one check
 * (`RuleCheck`): a forbidden pattern, a required companion, a pattern near a context, a count, an item's place in a
 * list, or how many distinct values a pattern captures. This file knows no rule by name, so adding a rule is a JSON
 * file with a failing and a passing fixture, and the fixture test proves it.
 *
 * Every check is a heuristic over text, never a parse: the result says so, and names the rules it could not check
 * (a manifest rule with no manifest pasted) apart from the ones that do not apply (another language or framework).
 *
 * @example
 * ```ts
 * import { reviewCode } from "./engine.js";
 *
 * const report = reviewCode(knowledge.rules, { code, language: "typescript", frameworks: ["langchain"] });
 * for (const finding of report.findings) console.log(finding.ruleId, finding.line, finding.fix);
 * ```
 */

import type { Language, Rule, RuleCheck, Severity } from "../knowledge/types.js";

export interface ReviewInput {
  code: string;
  language: Language;
  frameworks: readonly string[];
  manifest?: string | undefined;
}

export interface Finding {
  ruleId: string;
  severity: Severity;
  title: string;
  line: number;
  excerpt: string;
  why: string;
  fix: string;
  source: string;
}

export interface ReviewReport {
  findings: Finding[];
  checked: string[];
  notApplicable: string[];
  couldNotCheck: Array<{ ruleId: string; reason: string }>;
}

const SEVERITY_ORDER: Record<Severity, number> = { error: 0, warning: 1, info: 2 };

/** The 1-based line of a character offset. */
function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

const lineText = (text: string, line: number) => (text.split("\n")[line - 1] ?? "").trim().slice(0, 200);
const re = (source: string, flags = "gm") => new RegExp(source, flags);

/** The offsets a check flags in `text` (empty: the rule passes). */
export function runCheck(check: RuleCheck, text: string): number[] {
  switch (check.kind) {
    case "forbid": {
      if (check.unless && re(check.unless, "m").test(text)) return [];
      const lines = text.split("\n");
      const hits: number[] = [];
      for (const match of text.matchAll(re(check.pattern))) {
        const line = lineAt(text, match.index);
        if (check.unlessLine && re(check.unlessLine, "m").test(lines[line - 1] ?? "")) continue;
        hits.push(match.index);
      }
      return hits;
    }
    case "require": {
      const when = re(check.when, "m").exec(text);
      if (!when) return [];
      return re(check.require, "m").test(text) ? [] : [when.index];
    }
    case "near": {
      const lines = text.split("\n");
      const hits: number[] = [];
      for (const match of text.matchAll(re(check.pattern))) {
        const line = lineAt(text, match.index) - 1;
        const window = lines.slice(Math.max(0, line - check.before), line + check.after + 1).join("\n");
        if (!re(check.context, "m").test(window)) continue;
        if (check.unlessNear && re(check.unlessNear, "m").test(window)) continue;
        hits.push(match.index);
      }
      return hits;
    }
    case "count-max": {
      const matches = [...text.matchAll(re(check.pattern))];
      return matches.length > check.max ? [matches[check.max]!.index] : [];
    }
    case "position-in-list": {
      const hits: number[] = [];
      for (const match of text.matchAll(re(check.list))) {
        const body = match[1] ?? "";
        const items = splitList(body);
        const at = items.findIndex((item) => re(check.item, "m").test(item));
        if (at === -1) continue;
        const ok = check.position === "first" ? at === 0 : at === items.length - 1;
        if (!ok) hits.push(match.index + match[0].indexOf(body) + body.indexOf(items[at]!));
      }
      return hits;
    }
    case "distinct-max": {
      const values = new Map<string, number>();
      for (const match of text.matchAll(re(check.pattern))) if (match[1] !== undefined && !values.has(match[1])) values.set(match[1], match.index);
      return values.size > check.max ? [[...values.values()][check.max]!] : [];
    }
  }
}

/** The top-level items of a list literal's body, split on commas outside brackets, parentheses, braces and strings. */
export function splitList(body: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let current = "";
  for (const char of body) {
    if (quote) {
      if (char === quote) quote = undefined;
    } else if (char === '"' || char === "'" || char === "`") quote = char;
    else if ("([{".includes(char)) depth += 1;
    else if (")]}".includes(char)) depth -= 1;
    if (char === "," && depth === 0 && !quote) {
      if (current.trim()) items.push(current.trim());
      current = "";
    } else current += char;
  }
  if (current.trim()) items.push(current.trim());
  return items;
}

/** Whether a rule applies to this input at all. */
export function applies(rule: Rule, input: ReviewInput): boolean {
  if (!rule.appliesTo.languages.includes(input.language)) return false;
  if (!rule.appliesTo.frameworks.includes("*") && !rule.appliesTo.frameworks.some((f) => input.frameworks.includes(f))) return false;
  if (rule.onlyIf && !re(rule.onlyIf, "m").test(input.code)) return false;
  return true;
}

/** Runs every rule that applies; findings sorted by severity, then line. */
export function reviewCode(rules: readonly Rule[], input: ReviewInput): ReviewReport {
  const report: ReviewReport = { findings: [], checked: [], notApplicable: [], couldNotCheck: [] };
  for (const rule of rules) {
    if (!applies(rule, input)) {
      report.notApplicable.push(rule.id);
      continue;
    }
    const text = rule.target === "manifest" ? input.manifest : input.code;
    if (text === undefined || text.trim() === "") {
      report.couldNotCheck.push({ ruleId: rule.id, reason: "it reads the manifest (package.json, pyproject.toml, requirements or a lockfile excerpt), and none was passed" });
      continue;
    }
    report.checked.push(rule.id);
    for (const offset of runCheck(rule.check, text)) {
      const line = lineAt(text, offset);
      report.findings.push({ ruleId: rule.id, severity: rule.severity, title: rule.title, line, excerpt: lineText(text, line), why: rule.rationale, fix: rule.fix, source: rule.source });
    }
  }
  report.findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.line - b.line || (a.ruleId < b.ruleId ? -1 : 1));
  return report;
}
