/**
 * A generic rule engine for `review_integration`. Rules are data (`mcp/knowledge/rules/*.yaml`): each names the
 * languages and frameworks it applies to, what it reads (the pasted code or the pasted manifest), an optional
 * package-version condition read from the manifest, and one check (`RuleCheck`): a forbidden pattern, a required
 * companion, a pattern near a context, a count, an item's place in a list, or how many distinct values a pattern
 * captures. This file knows no rule by name, so adding a rule is a YAML file with a failing and a passing fixture.
 *
 * Every check is a heuristic over text, never a parse. Comments (and Python docstrings) are blanked before matching,
 * keeping every offset, so a comment can neither satisfy nor trip a rule; excerpts come from that blanked text, with
 * Agent keys and key literals redacted. The output is bounded whatever the input:
 * at most `MAX_PER_RULE` findings per rule and `MAX_FINDINGS` in all, with the counts per rule beside them; a rule
 * stops after 1000 matches, and line numbers come from a binary search over line starts computed once.
 *
 * @example
 * ```ts
 * import { reviewCode } from "./engine.js";
 *
 * const report = reviewCode(knowledge.rules, { code, language: "typescript", frameworks: ["langchain"] });
 * for (const finding of report.findings) console.log(finding.ruleId, finding.line, finding.fix);
 * ```
 */

import { readPackages } from "../knowledge/detect.js";
import type { Language, Rule, RuleCheck, Severity } from "../knowledge/types.js";
import { compareVersions } from "../knowledge/versions.js";

export const MAX_PER_RULE = 3;
export const MAX_FINDINGS = 50;
/** A rule stops looking after this many matches: enough to count, bounded on hostile input. */
export const MAX_MATCHES = 1000;

export interface ReviewInput {
  code: string;
  language: Language;
  frameworks: readonly string[];
  manifest?: string | undefined;
}

export interface Finding {
  ruleId: string;
  severity: Severity;
  label: Rule["label"];
  title: string;
  line: number;
  excerpt: string;
  why: string;
  fix: string;
  source: string;
}

export interface ReviewReport {
  findings: Finding[];
  /** Matches per rule that found any (counted up to 1000), including those past the caps. */
  counts: Record<string, number>;
  truncated: boolean;
  checked: string[];
  notApplicable: string[];
  couldNotCheck: Array<{ ruleId: string; reason: string }>;
}

const SEVERITY_ORDER: Record<Severity, number> = { error: 0, warning: 1, info: 2 };

/** Line starts, computed once per text; `lineOf` finds an offset's 1-based line by binary search. */
export class Lines {
  readonly starts: number[] = [0];
  constructor(readonly text: string) {
    for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) this.starts.push(i + 1);
  }
  lineOf(offset: number): number {
    let lo = 0;
    let hi = this.starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.starts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  }
  /** Lines `from`..`to` (1-based, inclusive, clamped) as one string. */
  slice(from: number, to: number): string {
    const a = this.starts[Math.max(0, from - 1)] ?? this.text.length;
    const b = to >= this.starts.length ? this.text.length : this.starts[to]! - 1;
    return this.text.slice(a, Math.max(a, b));
  }
}

const re = (source: string, flags = "gm") => new RegExp(source, flags);

/**
 * A string literal: an unterminated triple quote first (it runs to the end), then a closed triple quote, then
 * ' " `; escaped characters stay inside.
 */
export const STRING_LITERAL = /("""|''')(?:\\[\s\S]|(?!\1)[\s\S])*(?:\1|$)|(["'`])(?:\\[\s\S]|(?!\2)[\s\S])*\2/g;

/** Where the literal starting at `at` ends (after its closing quote, or at the end of the line when unterminated). */
function literalEnd(line: string, at: number): number {
  const triple = line.startsWith('"""', at) || line.startsWith("'''", at);
  const quote = triple ? line.slice(at, at + 3) : line[at]!;
  let i = at + quote.length;
  while (i < line.length) {
    if (line[i] === "\\") i += 2;
    else if (line.startsWith(quote, i)) return i + quote.length;
    else i += 1;
  }
  return line.length;
}

/** One string literal on a line, and what encloses it: a call's arguments, an index, or anything else. */
interface Literal {
  from: number;
  to: number;
  quote: string;
  closed: boolean;
  content: string;
  within: "call" | "index" | "other";
}

/** Every literal on the line, with its enclosing bracket read outside literals (a call or an index follows a name). */
function literalsOf(line: string): Literal[] {
  const out: Literal[] = [];
  const stack: Array<Literal["within"]> = [];
  for (let i = 0; i < line.length; ) {
    const c = line[i]!;
    if (c === '"' || c === "'" || c === "`") {
      const to = literalEnd(line, i);
      const text = line.slice(i, to);
      const quote = text.startsWith('"""') || text.startsWith("'''") ? text.slice(0, 3) : c;
      const closed = text.length >= quote.length * 2 && text.endsWith(quote);
      out.push({ from: i, to, quote, closed, content: text.slice(quote.length, closed ? -quote.length : undefined), within: stack.at(-1) ?? "other" });
      i = to;
      continue;
    }
    if (c === "(" || c === "[") {
      const before = line.slice(0, i).trimEnd().at(-1) ?? "";
      stack.push(/[\w$)\]]/.test(before) ? (c === "(" ? "call" : "index") : "other");
    } else if (c === "{") stack.push("other");
    else if (")]}".includes(c)) stack.pop();
    i += 1;
  }
  return out;
}

/**
 * A literal that names rather than holds a key: an argument or an index (`environ["NAME"]`, `getenv("K", …)`) that is
 * short or an upper-case env name. A value given to a key is never kept, upper-case or not.
 */
const keepLiteral = (literal: Literal) => literal.within !== "other" && (literal.content.length <= 7 || /^[A-Z][A-Z0-9_]*$/.test(literal.content));

/** Where a key's value starts: after `apiKey:`, `api_key =`, `api_key: str =`, `AIRPROMPTER_API_KEY =`, `agentKey:` … */
const KEY_VALUE = /(?:api|agent)[_-]?key\w*\s*(?::\s*[\w.[\]]+\s*)?(?<![=!<>])[:=](?!=)\s*/gi;

/** Where the value expression starting at `start` ends: the next top-level `,`, `;`, `)` or `}`, literals skipped. */
function valueEnd(line: string, start: number, byStart: ReadonlyMap<number, Literal>): number {
  let depth = 0;
  for (let i = start; i < line.length; i += 1) {
    const literal = byStart.get(i);
    if (literal) {
      i = literal.to - 1;
      continue;
    }
    const c = line[i]!;
    if ("([{".includes(c)) depth += 1;
    else if (")]}".includes(c)) {
      if (depth === 0) return i;
      depth -= 1;
    } else if ((c === "," || c === ";") && depth === 0) return i;
  }
  return line.length;
}

function redactLine(line: string): string {
  const literals = literalsOf(line);
  const byStart = new Map(literals.map((l) => [l.from, l]));
  // Literals are in order and disjoint: whether an offset falls inside one is a binary search.
  const inside = (at: number) => {
    let lo = 0;
    let hi = literals.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const l = literals[mid]!;
      if (at <= l.from) hi = mid - 1;
      else if (at >= l.to) lo = mid + 1;
      else return true;
    }
    return false;
  };
  const starts = (pattern: RegExp) => [...line.matchAll(pattern)].filter((m) => !inside(m.index!)).map((m) => m.index! + m[0].length);
  const ranges: Array<[number, number]> = [];
  const names = new Set<string>();
  for (const start of starts(KEY_VALUE)) {
    const end = valueEnd(line, start, byStart);
    ranges.push([start, end]);
    // A value that is a bare name (`apiKey: key`): that name's own value on the line is the key too (once per name).
    const name = line.slice(start, end).trim();
    if (/^[A-Za-z_$][\w$]*$/.test(name) && !names.has(name) && names.size < 8) {
      names.add(name);
      for (const at of starts(new RegExp(`(?<![\\w$.])${name}\\s*(?::\\s*[\\w.[\\]]+\\s*)?(?<![=!<>])[:=](?!=)\\s*`, "g"))) ranges.push([at, valueEnd(line, at, byStart)]);
    }
  }
  // No value position (the key is a call argument, a log line, a quoted name): every literal on the line is suspect.
  let chosen = literals;
  if (ranges.length > 0) {
    // One sweep over the sorted ranges and the ordered literals.
    ranges.sort((x, y) => x[0] - y[0]);
    chosen = [];
    let r = 0;
    let reach = -1;
    for (const literal of literals) {
      while (r < ranges.length && ranges[r]![0] <= literal.from) reach = Math.max(reach, ranges[r++]![1]);
      if (literal.from < reach) chosen.push(literal);
    }
  }
  let out = line;
  for (const literal of [...chosen].reverse()) {
    if (keepLiteral(literal)) continue;
    out = `${out.slice(0, literal.from)}${literal.quote}…redacted${literal.closed ? literal.quote : ""}${out.slice(literal.to)}`;
  }
  return out;
}

/**
 * An excerpt never repeats a key. Agent keys (`apa_…`) are replaced anywhere. On a line that names an API or Agent
 * key (`apiKey`, `ApiKey`, `api_key`, `API_KEY`, `agentKey`, `"x-api-key"`, …), the literals in each value given to
 * such a name are replaced (up to the next top-level `,`, `;`, `)` or `}`), and those given to a bare name that value
 * refers to; with no value position on the line, every literal on it is. Kept: short or upper-case-name arguments and
 * indexes (`environ["AIRPROMPTER_AGENT_KEY"]`, `getenv("K", …)`'s first argument), and the rest of the line.
 */
export function redact(text: string): string {
  return text
    .split("\n")
    .map((line) => (/api[_-]?key|agent[_-]?key/i.test(line) ? redactLine(line) : line))
    .join("\n")
    .replace(/apa_[A-Za-z0-9_-]{6,}/g, "apa_…redacted");
}
const blank = (s: string) => s.replace(/[^\n]/g, " ");

/** The code with comments (and Python docstrings) replaced by spaces: same length, same line breaks. */
export function blankComments(code: string, language: Language): string {
  const out: string[] = [];
  let i = 0;
  const n = code.length;
  if (language === "typescript") {
    while (i < n) {
      const c = code[i]!;
      if (c === "/" && code[i + 1] === "/") {
        const end = code.indexOf("\n", i);
        const stop = end === -1 ? n : end;
        out.push(blank(code.slice(i, stop)));
        i = stop;
      } else if (c === "/" && code[i + 1] === "*") {
        const end = code.indexOf("*/", i + 2);
        const stop = end === -1 ? n : end + 2;
        out.push(blank(code.slice(i, stop)));
        i = stop;
      } else if (c === '"' || c === "'" || c === "`") {
        let j = i + 1;
        while (j < n && code[j] !== c && !(c !== "`" && code[j] === "\n")) j += code[j] === "\\" ? 2 : 1;
        out.push(code.slice(i, Math.min(n, j + 1)));
        i = j + 1;
      } else {
        out.push(c);
        i += 1;
      }
    }
    return out.join("");
  }
  let statementStart = true;
  while (i < n) {
    const c = code[i]!;
    if (code.startsWith('"""', i) || code.startsWith("'''", i)) {
      const quote = code.slice(i, i + 3);
      const end = code.indexOf(quote, i + 3);
      const stop = end === -1 ? n : end + 3;
      // A triple-quoted string that starts a statement is a docstring: blanked. One in an expression is a string.
      out.push(statementStart ? blank(code.slice(i, stop)) : code.slice(i, stop));
      i = stop;
      statementStart = false;
    } else if (c === "#") {
      const end = code.indexOf("\n", i);
      const stop = end === -1 ? n : end;
      out.push(blank(code.slice(i, stop)));
      i = stop;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && code[j] !== c && code[j] !== "\n") j += code[j] === "\\" ? 2 : 1;
      out.push(code.slice(i, Math.min(n, j + 1)));
      i = j + 1;
      statementStart = false;
    } else {
      out.push(c);
      if (c === "\n") statementStart = true;
      else if (c !== " " && c !== "\t") statementStart = false;
      i += 1;
    }
  }
  return out.join("");
}

function* matches(pattern: string, text: string): Generator<RegExpMatchArray> {
  let count = 0;
  for (const match of text.matchAll(re(pattern))) {
    yield match;
    if (++count >= MAX_MATCHES) return;
  }
}

/** A flagged place: its offset, and for a list finding the offset of the misplaced item (the excerpt runs to its line). */
export interface Hit {
  at: number;
  to?: number;
}

/** The places a check flags in `text` (empty: the rule passes), at most 1000. */
export function runCheck(check: RuleCheck, text: string, lines = new Lines(text)): Hit[] {
  return runCheckOffsets(check, text, lines).map((h) => (typeof h === "number" ? { at: h } : h));
}

function runCheckOffsets(check: RuleCheck, text: string, lines: Lines): Array<number | Hit> {
  switch (check.kind) {
    case "forbid": {
      if (check.unless && re(check.unless, "m").test(text)) return [];
      const hits: number[] = [];
      for (const match of matches(check.pattern, text)) {
        if (check.unlessLine) {
          const line = lines.lineOf(match.index!);
          if (re(check.unlessLine, "m").test(lines.slice(line, line))) continue;
        }
        hits.push(match.index!);
      }
      return hits;
    }
    case "require": {
      const when = re(check.when, "m").exec(text);
      if (!when) return [];
      if (check.unless && re(check.unless, "m").test(text)) return [];
      return re(check.require, "m").test(text) ? [] : [when.index];
    }
    case "near": {
      const hits: number[] = [];
      for (const match of matches(check.pattern, text)) {
        const line = lines.lineOf(match.index!);
        const window = lines.slice(line - check.before, line + check.after);
        if (!re(check.context, "m").test(window)) continue;
        if (check.unlessNear && re(check.unlessNear, "m").test(window)) continue;
        hits.push(match.index!);
      }
      return hits;
    }
    case "count-max": {
      const found = [...matches(check.pattern, text)];
      return found.length > check.max ? found.slice(check.max).map((m) => m.index!) : [];
    }
    case "position-in-list": {
      const aliases = new Set(check.itemAlias ? [...matches(check.itemAlias, text)].map((m) => m[1]).filter((a): a is string => a !== undefined) : []);
      // `self.ap` / `this.ap` and an alias under the same prefix are the item too.
      const isItem = (item: string) => re(check.item, "m").test(item) || aliases.has(item.trim().replace(/^(?:self|this)\./, ""));
      const hits: Hit[] = [];
      for (const match of matches(check.list, text)) {
        const body = match[1] ?? "";
        const items = splitList(body);
        const at = items.findIndex(isItem);
        if (at === -1) continue;
        const ok = check.position === "first" ? at === 0 : at === items.length - 1;
        // The call or list's own line, through the misplaced item's line: the excerpt shows what is wrong.
        if (!ok) hits.push({ at: match.index!, to: match.index! + match[0].indexOf(body) + Math.max(0, body.indexOf(items[at]!)) });
      }
      return hits;
    }
    case "distinct-max": {
      const values = new Map<string, number>();
      for (const match of matches(check.pattern, text)) if (match[1] !== undefined && !values.has(match[1])) values.set(match[1], match.index!);
      return values.size > check.max ? [...values.values()].slice(check.max) : [];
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

/** Whether a rule applies to this input's language, frameworks and code (the manifest condition is separate). */
export function applies(rule: Rule, input: ReviewInput, code = input.code): boolean {
  if (!rule.appliesTo.languages.includes(input.language)) return false;
  if (!rule.appliesTo.frameworks.includes("*") && !rule.appliesTo.frameworks.some((f) => input.frameworks.includes(f))) return false;
  if (rule.onlyIf && !re(rule.onlyIf, "m").test(code)) return false;
  return true;
}

/** The manifest condition: "yes", "no", or why it could not be checked. */
export function packageCondition(rule: Rule, manifest: string | undefined): "yes" | "no" | string {
  if (!rule.requiresPackage) return "yes";
  const { name, atLeast } = rule.requiresPackage;
  if (manifest === undefined || manifest.trim() === "") return `it applies only to ${name} ${atLeast} or later, read from the manifest, and none was passed`;
  const found = readPackages(manifest).find((p) => p.name.toLowerCase() === name.toLowerCase());
  if (!found) return "no";
  const version = /(\d+(?:\.\d+){0,2}(?:-?(?:alpha|beta|rc)\.?\d+)?)/i.exec(found.spec)?.[1];
  if (!version) return `${name}'s version in the manifest could not be read`;
  const parts = version.split("-")[0]!.split(".").length;
  const order = compareVersions(parts < 3 ? version.replace(/^(\d+(?:\.\d+)?)/, (m) => `${m}${".0".repeat(3 - parts)}`) : version, atLeast);
  if (order === undefined) return `${name}'s version in the manifest could not be read`;
  return order >= 0 ? "yes" : "no";
}

/** Runs every rule that applies; findings sorted by severity, then line, and capped. */
export function reviewCode(rules: readonly Rule[], input: ReviewInput): ReviewReport {
  const report: ReviewReport = { findings: [], counts: {}, truncated: false, checked: [], notApplicable: [], couldNotCheck: [] };
  const code = blankComments(input.code, input.language);
  const codeLines = new Lines(code);
  const manifestLines = input.manifest ? new Lines(input.manifest) : undefined;
  const all: Finding[] = [];
  for (const rule of rules) {
    if (!applies(rule, input, code)) {
      report.notApplicable.push(rule.id);
      continue;
    }
    const condition = packageCondition(rule, input.manifest);
    if (condition === "no") {
      report.notApplicable.push(rule.id);
      continue;
    }
    if (condition !== "yes") {
      report.couldNotCheck.push({ ruleId: rule.id, reason: condition });
      continue;
    }
    const onManifest = rule.target === "manifest";
    if (onManifest && !manifestLines) {
      report.couldNotCheck.push({ ruleId: rule.id, reason: "it reads the manifest (package.json, pyproject.toml, requirements or a lockfile excerpt), and none was passed" });
      continue;
    }
    report.checked.push(rule.id);
    const lines = onManifest ? manifestLines! : codeLines;
    const hits = runCheck(rule.check, lines.text, lines);
    if (hits.length === 0) continue;
    report.counts[rule.id] = hits.length;
    if (hits.length > MAX_PER_RULE) report.truncated = true;
    for (const hit of hits.slice(0, MAX_PER_RULE)) {
      const line = lines.lineOf(hit.at);
      const last = hit.to === undefined ? line : Math.min(lines.lineOf(hit.to), line + 5);
      all.push({ ruleId: rule.id, severity: rule.severity, label: rule.label, title: rule.title, line, excerpt: redact(lines.slice(line, last).split("\n").map((l) => l.trim()).join(" ").slice(0, 400)).slice(0, 160), why: rule.rationale, fix: rule.fix, source: rule.source });
    }
  }
  all.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.line - b.line || (a.ruleId < b.ruleId ? -1 : 1));
  if (all.length > MAX_FINDINGS) report.truncated = true;
  report.findings = all.slice(0, MAX_FINDINGS);
  return report;
}
