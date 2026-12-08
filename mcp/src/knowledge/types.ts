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
  optionsType?: string;
  positional?: string[];
  peers?: Record<string, string>;
  extra?: string;
  extraRequires?: string[];
}

export interface AdapterSignature {
  module: string;
  entry: string;
  positional: string[];
  option: "slot" | "slots";
  required: boolean;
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
  /** The SDK release this content ships with (`airprompter.knowledgeFor` in mcp/package.json), in each spelling. */
  sdkVersion: { typescript: string; python: string };
  /** The release whose adapters take `ap` first, and the first this server is published with (`airprompter.signatureChange`). */
  signatureChange: { typescript: string; python: string };
  /** Every published legacy 0.x release, npm's and PyPI's (`airprompter.legacyVersions`); they sort below the candidates. */
  legacyVersions: string[];
  /** The published 1.0.0 candidates, listed (`airprompter.rcLine`), in each spelling; they sort below `renumberedFrom`. */
  rcLine: { typescript: string[]; python: string[] };
  /** The first version of the renumbered line (`airprompter.renumberedFrom`), in each spelling. */
  renumberedFrom: { typescript: string; python: string };
  /** The version the SDK packages on this branch carry: the last release, until the lockstep bump. */
  sdkPackageVersion: { typescript: string; python: string };
  /** AirPrompter's production root key, as both SDKs pin it (HOSTED_ROOTS.prod). */
  productionRoot: { kty: string; crv: string; x: string; y: string; sources: string[] };
  protocolVersion: string;
  floors: { node: string; python: string };
  typescript: { name: string; version: string; node: string; subpaths: SubpathFact[]; peers: Record<string, string>; satellites: string[]; adapters: AdapterFact[] };
  python: { name: string; version: string; python: string; modules: ModuleFact[]; extras: Record<string, string[]>; adapters: AdapterFact[] };
  stability: { source: string; inside: string[]; outside: string[] };
  examples: Array<{ path: string; language: Language | "none"; files: string[] }>;
  cli: { source: string; distribution: string; releases: string; commands: Array<{ command: string; summary: string }>; exitCodes: Array<{ code: number; meaning: string }> };
  contract: Record<Language, { source: string; import: string; text: string }>;
  /** conformance/frameworks/adapter-signatures.json: every entry point's positional arguments and its one slot option. */
  adapterSignatures: { source: string; rule: string; see: string; typescript: Record<string, AdapterSignature>; python: Record<string, AdapterSignature> };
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
  /** Words in a customer's request that name the framework ("vercel ai", "lang graph"). */
  aliases: string[];
  /** Package names that identify the framework in a manifest or an import. */
  packages: string[];
  /** Where the adapter (or, for a fallback, your own code) plugs into the framework. */
  hookPoint: string;
  /** Where the run reference comes back. */
  runRef: string;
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

/** An SDK rule every layout of this kind must keep, with the docs section that states it. */
export interface StructureInvariant {
  invariant: string;
  why: string;
  source: string;
}

/** A recommended file and what it is for: the layout we teach, never a requirement. */
export interface StructureLine {
  path: string;
  role: string;
  why: string;
}

export interface Structure {
  id: "new-app" | "existing-codebase" | "serverless" | "worker";
  title: string;
  summary: string;
  principles: string[];
  sdkRequired: StructureInvariant[];
  recommended: Record<Language, StructureLine[]>;
  files: Record<Language, SnippetRef[]>;
  citations: string[];
}

export type Severity = "error" | "warning" | "info";

/** A review rule's check, as data. Every pattern is a JavaScript regular expression source. */
export type RuleCheck =
  /** A match is a finding, unless its line matches `unlessLine` or the code matches `unless`. */
  | { kind: "forbid"; pattern: string; unlessLine?: string; unless?: string }
  /** Where `when` matches, `require` must match somewhere in the code, unless the code matches `unless`. */
  | { kind: "require"; when: string; require: string; unless?: string }
  /** A `pattern` match with `context` within the window around it is a finding, unless `unlessNear` is in the window too. */
  | { kind: "near"; pattern: string; context: string; before: number; after: number; unlessNear?: string }
  /** More than `max` matches is a finding at the first one past it. */
  | { kind: "count-max"; pattern: string; max: number }
  /**
   * In each list `list` captures (group 1), an item matching `item` must be at `position`. `itemAlias` (group 1)
   * names variables bound to such an item (`const p = airprompterProcessor(…)`), which count as the item too.
   */
  | { kind: "position-in-list"; list: string; item: string; itemAlias?: string; position: "first" | "last" }
  /** The distinct values `pattern` captures (group 1) must number at most `max`. */
  | { kind: "distinct-max"; pattern: string; max: number };

export interface RuleFixture {
  language: Language;
  code: string;
  /** The manifest pasted beside the code, for a rule with `requiresPackage`. */
  manifest?: string;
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
  /**
   * Applies only when the pasted manifest names this package at or above `atLeast` (a release whose behaviour the rule
   * describes). With no manifest the rule could not be checked; with the package absent or older it does not apply.
   */
  requiresPackage?: { name: string; atLeast: string };
  /** SDK-required (the SDK's own rules) or recommended (the structure and hygiene we teach). */
  label: "sdk-required" | "recommended";
  /** Where an upstream fact the rule relies on was checked. */
  verifiedAgainst?: string;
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
