/**
 * The shapes of everything the server knows: the SDK facts `scripts/build-knowledge.mjs` generates from the
 * repository, the docs sections it splits out, and the curated content under `mcp/knowledge/` (framework guides,
 * project-structure recipes, review rules). Types only: no I/O, no MCP, so the knowledge layer can be tested and
 * reused without a server.
 *
 * @example
 * ```ts
 * import type { Guide, Knowledge } from "./types.js";
 *
 * const langchain: Guide | undefined = knowledge.guides.find((guide) => guide.id === "langchain-ts");
 * ```
 */

export type Language = "typescript" | "python";
export const LANGUAGES: readonly Language[] = ["typescript", "python"];

/** One option an adapter's entry takes, read from its source. */
export interface AdapterOption {
  name: string;
  optional: boolean;
  doc?: string;
}

/** An adapter the SDK ships, as the generator read it. */
export interface AdapterFact {
  id: string;
  adapter: string;
  framework: string;
  language: Language;
  import: string;
  entry: string;
  source: string;
  options: AdapterOption[];
  hookPoint: string;
  runRef: string;
  optionsType?: string;
  positional?: string[];
  peers?: Record<string, string>;
  extra?: string;
  extraRequires?: string[];
}

export interface SubpathFact {
  specifier: string;
  source: string;
  values: string[];
  types: string[];
}

export interface ModuleFact {
  module: string;
  source: string;
  all: string[];
}

export interface SdkFacts {
  sdkVersion: { typescript: string; python: string };
  protocolVersion: string;
  floors: { node: string; python: string };
  typescript: { name: string; version: string; node: string; subpaths: SubpathFact[]; peers: Record<string, string>; satellites: string[]; adapters: AdapterFact[] };
  python: { name: string; version: string; python: string; modules: ModuleFact[]; extras: Record<string, string[]>; adapters: AdapterFact[] };
  stability: { source: string; inside: string[]; outside: string[] };
  examples: Array<{ path: string; language: Language | "none"; files: string[] }>;
  cli: { source: string; distribution: string; releases: string; commands: Array<{ command: string; summary: string }>; exitCodes: Array<{ code: number; meaning: string }> };
  contract: Record<Language, { source: string; import: string; text: string }>;
  env: Array<{ name: string; readBy: string; source: string }>;
}

export interface DocSection {
  id: string;
  path: string;
  anchor: string;
  title: string;
  level: number;
  text: string;
}

/** A snippet file a guide or a structure shows, relative to `mcp/knowledge/snippets/`. */
export interface SnippetRef {
  role: "root" | "before" | "after" | "main" | "test";
  path: string;
  title: string;
}

/** A curated framework guide: one framework in one language. */
export interface Guide {
  id: string;
  framework: string;
  name: string;
  language: Language;
  kind: "adapter" | "fallback";
  /** The generated adapter fact this guide teaches (`AdapterFact.id`); a fallback guide has none. */
  adapter?: string;
  summary: string;
  /** The framework's own seam, and where AirPrompter plugs into it. */
  seam: string;
  /** Package names that identify the framework in a manifest or an import. */
  packages: string[];
  steps: string[];
  traps: string[];
  streaming: string;
  files: SnippetRef[];
  rules: string[];
  citations: string[];
  docs: string[];
  related: string[];
  /** Where each upstream fact this guide states was checked. */
  verifiedAgainst: string[];
}

export interface StructureLine {
  path: string;
  role: string;
  required: boolean;
  why: string;
}

export interface Structure {
  id: "new-app" | "existing-codebase" | "serverless" | "worker";
  title: string;
  summary: string;
  principles: string[];
  layouts: Record<Language, StructureLine[]>;
  files: Record<Language, SnippetRef[]>;
  citations: string[];
}

export type Severity = "error" | "warning" | "info";

/** A review rule's check, as data. Every pattern is a JavaScript regular expression source. */
export type RuleCheck =
  /** A match is a finding, unless its line matches `unlessLine` or the code matches `unless`. */
  | { kind: "forbid"; pattern: string; unlessLine?: string; unless?: string }
  /** Where `when` matches, `require` must match somewhere in the code. */
  | { kind: "require"; when: string; require: string }
  /** A `pattern` match with `context` within the window around it is a finding, unless `unlessNear` is in the window too. */
  | { kind: "near"; pattern: string; context: string; before: number; after: number; unlessNear?: string }
  /** More than `max` matches is a finding at the first one past it. */
  | { kind: "count-max"; pattern: string; max: number }
  /** In each list `list` captures (group 1), an item matching `item` must be at `position`. */
  | { kind: "position-in-list"; list: string; item: string; position: "first" | "last" }
  /** The distinct values `pattern` captures (group 1) must number at most `max`. */
  | { kind: "distinct-max"; pattern: string; max: number };

export interface RuleFixture {
  language: Language;
  code: string;
}

export interface Rule {
  id: string;
  title: string;
  severity: Severity;
  /** What the rule reads: the pasted code, or the pasted manifest. */
  target: "code" | "manifest";
  appliesTo: { languages: Language[]; frameworks: string[] };
  /** Applies only when the code matches this (e.g. the framework is in use); otherwise not applicable. */
  onlyIf?: string;
  rationale: string;
  fix: string;
  source: string;
  limits: string;
  check: RuleCheck;
  fixtures: { failing: RuleFixture; passing: RuleFixture };
}

export interface Knowledge {
  facts: SdkFacts;
  docs: DocSection[];
  guides: Guide[];
  structures: Structure[];
  rules: Rule[];
  /** Snippet text by its path under `mcp/knowledge/snippets/`. */
  snippets: ReadonlyMap<string, string>;
}
