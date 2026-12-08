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

/** One string literal on a line: where it is, its quote, its text, and whether it is an env accessor's first argument. */
interface Literal {
  from: number;
  to: number;
  quote: string;
  closed: boolean;
  content: string;
  envName: boolean;
}

/** `os.environ[`, `os.getenv(`, `environ.get(`, `process.env[`, `Deno.env.get(`, `ENV[`: where an env name is read. */
const ENV_ACCESSOR = /(?:\bos\.environ(?:\.get)?|\benviron(?:\.get)?|\bos\.getenv|\bgetenv|\bprocess\.env|\bDeno\.env\.get|\bimport\.meta\.env|\bENV)\s*$/;

/** Every literal on the line (a string prefix such as f, r or b stays outside it), in order. */
function literalsOf(line: string): Literal[] {
  const out: Literal[] = [];
  for (let i = 0; i < line.length; ) {
    const c = line[i]!;
    if (c === '"' || c === "'" || c === "`") {
      const to = literalEnd(line, i);
      const text = line.slice(i, to);
      const quote = text.startsWith('"""') || text.startsWith("'''") ? text.slice(0, 3) : c;
      const closed = text.length >= quote.length * 2 && text.endsWith(quote);
      const content = text.slice(quote.length, closed ? -quote.length : undefined);
      const before = line.slice(0, i).trimEnd();
      const opener = before.at(-1);
      const envName = (opener === "(" || opener === "[") && ENV_ACCESSOR.test(before.slice(0, -1)) && /^[A-Z][A-Z0-9_]*$/.test(content);
      out.push({ from: i, to, quote, closed, content, envName });
      i = to;
      continue;
    }
    i += 1;
  }
  return out;
}

/** Look-alike letters and dashes a key name could hide behind, mapped to ASCII (NFKC handles fullwidth forms). */
const CONFUSABLES: Record<string, string> = {
  а: "a", е: "e", о: "o", р: "p", с: "c", у: "y", х: "x", к: "k", і: "i", ј: "j", ѕ: "s", ԁ: "d", ɡ: "g", ɑ: "a",
  А: "A", Е: "E", О: "O", Р: "P", С: "C", Т: "T", Х: "X", К: "K", І: "I", Ј: "J", Ү: "Y", Υ: "Y",
  α: "a", ε: "e", ο: "o", ρ: "p", κ: "k", ι: "i", ν: "v", τ: "t", υ: "u", χ: "x", Α: "A", Ε: "E", Ο: "O", Ρ: "P", Κ: "K", Ι: "I", Τ: "T", Χ: "X",
  "‐": "-", "‑": "-", "‒": "-", "–": "-", "—": "-", "―": "-", "−": "-", "﹘": "-", "﹣": "-", "­": "-", "‗": "_",
};

/** The line as a key-name matcher reads it: each character NFKC-normalised and de-confused, offsets unchanged. */
export function skeleton(line: string): string {
  let out = "";
  for (const c of line) {
    const n = c.normalize("NFKC");
    const one = n.length === 1 ? n : c;
    const mapped = CONFUSABLES[one] ?? one;
    out += mapped.length === c.length ? mapped : c.length === 2 ? `${mapped}\u0000` : mapped.slice(0, 1);
  }
  return out;
}

/**
 * The names a credential goes by: an API or Agent key (any separator), an auth, access, refresh, id, session or AD
 * token, a private key, a password (pwd, passwd), credentials, a bearer, a secret, an Authorization header.
 * `max_tokens` and its kin are not among them.
 */
const KEY_NAME = String.raw`(?:(?:api|agent)[\s._-]?key|auth[_-]?token|(?:access|refresh|id|session|ad)[_-]?token\b|private[_-]?key|passw(?:or)?d|\bpwd\b|credentials?|\bauth\s*=|bearer|secret|authorization)`;

/** A key line: one that names a credential, in any case or spelling, after the skeleton. */
export const KEY_LINE = new RegExp(KEY_NAME, "i");

/**
 * Where a key's value starts: the name (quoted or bare, any case or separator, also as an index such as
 * `headers["x-api-key"]`) then `:`, `=`, `:=` or `,`.
 */
const KEY_VALUE = new RegExp(String.raw`${KEY_NAME}\w*["']?\s*(?:\]\s*(?:=(?!=)|:=)|(?::\s*[\w.[\]|]+(?:\s*\|\s*None)?\s*)?(?:=(?!=)|:=)|[:,])\s*`, "gi");

/** A URL carrying a user and password (`scheme://user:pass@host`). */
const URL_USERINFO = /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@"'`]*:[^\s/@"'`]+@/i;

/** Literal text with `_` escapes decoded (`\u005f`, `\x5f`, `\137`), to see an `apa_` key split or escaped. */
const unescapeUnderscore = (text: string) => text.replace(/\\(?:u005[fF]|u\{5[fF]\}|x5[fF]|137)/g, "_");

/**
 * Whether a line is a key line: it names a credential (also when the name is split across adjacent literals, as in
 * `"api" "_key"` or `"api" + "_key"`), holds a literal that starts with `apa_` in any case (`"apa_"` included), or
 * carries a URL with a user and password.
 */
function isKeyLine(line: string): boolean {
  const sk = skeleton(line);
  if (KEY_LINE.test(sk) || URL_USERINFO.test(sk)) return true;
  if (KEY_LINE.test(sk.replace(/["']\s*\+?\s*[rRbBuUfF]{0,2}["']/g, ""))) return true;
  return literalsOf(line).some((l) => /^apa_/i.test(unescapeUnderscore(l.content)));
}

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

/** A plain http(s) URL: no query, no fragment, no user or password. */
const isUrl = (content: string) => /^https?:\/\/[^\s?#"'`@]+$/.test(content);

/** A kept URL with every path segment of 16 characters or more that holds a digit or a dash replaced. */
const urlShape = (literal: Literal) => {
  const [scheme, , host, ...path] = literal.content.split("/");
  const segments = path.map((p) => (p.length >= 16 && /[\d-]/.test(p) ? "…redacted" : p));
  return `${literal.quote}${[scheme, "", host, ...segments].join("/")}${literal.closed ? literal.quote : ""}`;
};

/** An env name that reads as a credential's name (`AIRPROMPTER_AGENT_KEY`): the only kind kept inside a key value. */
const CREDENTIAL_ENV_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:KEY|TOKEN|SECRET|PASSWORD)$/;
const NOT_NAMES = new Set(["None", "null", "undefined", "true", "false", "True", "False", "or", "and", "not", "await", "new", "if", "else"]);

/**
 * Deny by default: on a key line, every literal is replaced except a plain http(s) URL, an env-shaped name read by an
 * env accessor (`environ["AIRPROMPTER_AGENT_KEY"]`, `getenv("K", …)`'s first argument), and a literal of 7 characters
 * or fewer outside every key value (`target="prod"`). A key value (after apiKey / api_key / api-key / agentKey /
 * agent_key and `:`, `=` or `,`, to the next top-level `,`, `)` or `}`) and the same-line assignment of every name it
 * uses are key values too. Unquoted values (`.env`, YAML, `--api-key <token>`) and comments are replaced as well.
 */
function redactLine(line: string): string {
  const sk = skeleton(line);
  const literals = literalsOf(line);
  const byStart = new Map(literals.map((l) => [l.from, l]));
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
  const ranges: Array<[number, number]> = [];
  const followed = new Set<string>();
  const follow = (from: number, to: number) => {
    // Every non-member name the value uses: its own assignment on this line holds the key too.
    let code = "";
    for (let i = from; i < to; i += 1) code += inside(i) || byStart.has(i) ? " " : line[i];
    for (const m of code.matchAll(/(?<![\w$.])[A-Za-z_$][\w$]*(?!\s*\()/g)) {
      const name = m[0];
      if (NOT_NAMES.has(name) || followed.has(name) || followed.size >= 16) continue;
      followed.add(name);
      for (const a of line.matchAll(new RegExp(`(?<![\\w$.])${name.replace(/\$/g, "\\$")}\\s*(?::\\s*[\\w.[\\]|]+\\s*)?(?:=(?!=)|:=)\\s*`, "g"))) {
        if (inside(a.index!)) continue;
        const start = a.index! + a[0].length;
        ranges.push([start, valueEnd(line, start, byStart)]);
      }
    }
  };
  for (const m of sk.matchAll(KEY_VALUE)) {
    if (inside(m.index!) && !byStart.has(m.index! - 1)) {
      // A quoted name ("api_key": …): the match starts inside its literal; the value is after it.
      const literal = literals.find((l) => m.index! > l.from && m.index! < l.to);
      if (!literal || !/^\s*["']?\s*(?:\]\s*(?:=(?!=)|:=)|[:=,])/.test(sk.slice(literal.to - 1))) continue;
    }
    const start = m.index! + m[0].length;
    const end = valueEnd(line, start, byStart);
    ranges.push([start, end]);
    follow(start, end);
  }
  const inRange = (at: number) => ranges.some(([a, b]) => at >= a && at < b);
  const edits: Array<[number, number, string]> = [];
  for (const literal of literals) {
    // On a line with no key value to fence off, the short-literal exception goes too: fragments can add up to a key.
    const outside = !inRange(literal.from);
    if (isUrl(literal.content) && outside) {
      const shaped = urlShape(literal);
      if (shaped !== line.slice(literal.from, literal.to)) edits.push([literal.from, literal.to, shaped]);
      continue;
    }
    const keep = (literal.envName && (outside || CREDENTIAL_ENV_NAME.test(literal.content))) || (literal.content.length <= 7 && outside && ranges.length > 0);
    if (!keep) edits.push([literal.from, literal.to, `${literal.quote}…redacted${literal.closed ? literal.quote : ""}`]);
  }
  // Unquoted values: `KEY=value` / `key: value` lines (.env, YAML, shell), and `--api-key <token>` / `--api-key=<token>`.
  // A whole-line `.env` assignment (`AIRPROMPTER_API_KEY=…`, no spaces) always; a `key: value` / `key = value` line
  // unless its value is plainly code (a name or a member chain with no digit or dash, as in `api_key = settings.key`).
  const bare = new RegExp(String.raw`^(\s*(?:export\s+)?["']?[\w.-]*${KEY_NAME}[\w.-]*["']?\s*[:=]\s*)` + /([^\s"'`({[\]]+?)(?=[,;]?\s*(?:#.*|\/\/.*)?$)/.source, "i").exec(sk);
  if (bare) {
    const envFile = /^\s*(?:export\s+)?[A-Za-z_][\w.-]*=\S/.test(sk);
    const code = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*!?$/.test(bare[2]!) && !/[\d-]/.test(bare[2]!) && bare[2]!.length <= 32;
    if (envFile || !code) edits.push([bare[1]!.length, bare[1]!.length + bare[2]!.length, "…redacted"]);
  }
  for (const m of sk.matchAll(/--(?:api|agent)[_-]?key(?:=|\s+)([^\s"'`,)\]]+)/gi)) {
    const at = m.index! + m[0].length - m[1]!.length;
    if (!inside(at)) edits.push([at, at + m[1]!.length, "…redacted"]);
  }
  // Inside a key value, an unquoted token that looks like a secret (8+ characters with a digit or a dash).
  for (const [a, b] of ranges) {
    for (const t of line.slice(a, b).matchAll(/[A-Za-z0-9_+/=.-]{8,}/g)) {
      const at = a + t.index!;
      if (!inside(at) && !byStart.has(at) && /[\d-]/.test(t[0]) && !/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(t[0])) edits.push([at, at + t[0].length, "…redacted"]);
    }
  }
  // A comment on a key line can carry the old key: its text goes.
  for (let i = 0; i < line.length; i += 1) {
    if (inside(i) || byStart.has(i)) continue;
    const hash = line[i] === "#" && (i === 0 || /\s/.test(line[i - 1]!));
    const slashes = line.startsWith("//", i) && !/:$/.test(line.slice(0, i));
    if (hash || slashes) {
      edits.push([i, line.length, `${hash ? "#" : "//"} …redacted`]);
      break;
    }
  }
  // Apply, outermost first, skipping any edit inside one already taken.
  edits.sort((x, y) => x[0] - y[0] || y[1] - x[1]);
  let out = "";
  let at = 0;
  for (const [from, to, text] of edits) {
    if (from < at) continue;
    out += line.slice(at, from) + text;
    at = to;
  }
  return out + line.slice(at);
}

/**
 * An excerpt never repeats a key. Agent keys (`apa_…`, any case), `Bearer` and `Basic` credentials, `sk-` keys, AWS
 * access key ids, JWTs, PEM private keys (across lines), GitHub, Slack, Google and Groq tokens, Azure `AccountKey=`
 * values, `token` / `key` / `sig` / `access_token` query values and URL passwords are replaced anywhere. A key line (`isKeyLine`: it names a credential after NFKC normalisation and look-alike mapping,
 * holds an `apa_` literal, or a URL with a password) is redacted deny-by-default (`redactLine`): what stays is the
 * code's shape, plain URLs and env names outside the key's value, and short literals outside it when it has one.
 */
export function redact(text: string): string {
  return text
    // A PEM block spans lines: replace it before the text is read line by line.
    .replace(/(-----BEGIN [A-Z ]*PRIVATE KEY-----)[\s\S]*?(-----END|$)/g, "$1…redacted$2")
    .split("\n")
    .map((line) => (isKeyLine(line) ? redactLine(line) : line))
    .join("\n")
    .replace(/apa_[A-Za-z0-9_-]{6,}/gi, "apa_…redacted")
    .replace(/\b(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1…redacted")
    .replace(/\bsk-(?:ant-)?[\w-]{8,}/g, "sk-…redacted")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "AKIA…redacted")
    .replace(/\beyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]+/g, "eyJ…redacted")
    .replace(/\b(gh[pousr]_|github_pat_|xox[abprs]-|GOCSPX-|ya29\.)[\w.-]{8,}/g, "$1…redacted")
    .replace(/\b(gsk_)[\w.-]{20,}/g, "$1…redacted")
    .replace(/(AccountKey=)[^;"']+/g, "$1…redacted")
    .replace(/([?&](?:token|key|sig|access_token)=)[^&#"'\s]+/g, "$1…redacted")
    .replace(/(\bBasic\s+)(?=[A-Za-z0-9+/=]*[\d+/=])[A-Za-z0-9+/=]{8,}/g, "$1…redacted")
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@"'`]*:)[^\s/@"'`]+@/gi, "$1…redacted@");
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

/**
 * A finding's excerpt: its line, or for a list finding the call's line through the misplaced item's (past 12 lines,
 * the first three, `…`, and the item's line), joined, redacted and cut to 160 characters.
 */
function excerptOf(lines: Lines, first: number, last: number): string {
  const all = lines.slice(first, last).split("\n");
  const kept = all.length <= 12 ? all : [...all.slice(0, 3), "…", all.at(-1)!];
  return redact(kept.map((l) => l.trim()).join(" ").slice(0, 400)).slice(0, 160);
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
      const last = hit.to === undefined ? line : lines.lineOf(hit.to);
      all.push({ ruleId: rule.id, severity: rule.severity, label: rule.label, title: rule.title, line, excerpt: excerptOf(lines, line, last), why: rule.rationale, fix: rule.fix, source: rule.source });
    }
  }
  all.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.line - b.line || (a.ruleId < b.ruleId ? -1 : 1));
  if (all.length > MAX_FINDINGS) report.truncated = true;
  report.findings = all.slice(0, MAX_FINDINGS);
  return report;
}
