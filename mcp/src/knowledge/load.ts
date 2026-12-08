/**
 * Loads what the server knows, once per process: the generated SDK facts and docs sections, and the curated guides,
 * structures, rules and snippets, all imported as JSON modules from `src/generated/` (built by
 * `scripts/build-knowledge.mjs`). Nothing is read from disk at run time, so the package works bundled into one file
 * (a Lambda), and never reads a path a caller names. Every curated item is validated on load, so a malformed guide
 * fails the first test that touches it, not a customer's call.
 *
 * @example
 * ```ts
 * import { loadKnowledge } from "./load.js";
 *
 * const knowledge = loadKnowledge();
 * console.log(knowledge.facts.sdkVersion.typescript, knowledge.guides.length);
 * ```
 */

import { z } from "zod";

import curated from "../generated/knowledge.json" with { type: "json" };
import docsJson from "../generated/sdk-docs.json" with { type: "json" };
import factsJson from "../generated/sdk-facts.json" with { type: "json" };
import type { DocSection, Guide, Knowledge, Rule, SdkFacts, Structure } from "./types.js";

const language = z.enum(["typescript", "python"]);
const snippetRef = z.object({ role: z.enum(["root", "before", "after", "main", "test"]), path: z.string().min(1), title: z.string().min(1) }).strict();

const guideSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    framework: z.string().min(1),
    name: z.string().min(1),
    language,
    kind: z.enum(["adapter", "fallback"]),
    adapter: z.string().optional(),
    summary: z.string().min(1),
    seam: z.string().min(1),
    aliases: z.array(z.string().min(2)).min(1),
    packages: z.array(z.string()),
    hookPoint: z.string().min(1),
    runRef: z.string().min(1),
    steps: z.array(z.string()).min(1),
    traps: z.array(z.string()),
    streaming: z.string().min(1),
    files: z.array(snippetRef),
    rules: z.array(z.string()),
    citations: z.array(z.string()),
    docs: z.array(z.string()),
    related: z.array(z.string()),
    verifiedAgainst: z.array(z.string()),
  })
  .strict();

const structureLine = z.object({ path: z.string().min(1), role: z.string().min(1), why: z.string().min(1) }).strict();
const invariant = z.object({ invariant: z.string().min(1), why: z.string().min(1), source: z.string().min(1) }).strict();
const structureSchema = z
  .object({
    id: z.enum(["new-app", "existing-codebase", "serverless", "worker"]),
    title: z.string().min(1),
    summary: z.string().min(1),
    principles: z.array(z.string()).min(1),
    sdkRequired: z.array(invariant).min(1),
    recommended: z.object({ typescript: z.array(structureLine).min(1), python: z.array(structureLine).min(1) }).strict(),
    files: z.object({ typescript: z.array(snippetRef), python: z.array(snippetRef) }).strict(),
    citations: z.array(z.string()),
  })
  .strict();

const fixture = z.object({ language, code: z.string().min(1), manifest: z.string().optional() }).strict();
const check = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("forbid"), pattern: z.string(), unlessLine: z.string().optional(), unless: z.string().optional() }).strict(),
  z.object({ kind: z.literal("require"), when: z.string(), require: z.string(), unless: z.string().optional() }).strict(),
  z.object({ kind: z.literal("near"), pattern: z.string(), context: z.string(), before: z.number().int().min(0), after: z.number().int().min(0), unlessNear: z.string().optional() }).strict(),
  z.object({ kind: z.literal("count-max"), pattern: z.string(), max: z.number().int().min(0) }).strict(),
  z.object({ kind: z.literal("position-in-list"), list: z.string(), item: z.string(), itemAlias: z.string().optional(), position: z.enum(["first", "last"]) }).strict(),
  z.object({ kind: z.literal("distinct-max"), pattern: z.string(), max: z.number().int().min(1) }).strict(),
]);
const ruleSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/),
    title: z.string().min(1),
    severity: z.enum(["error", "warning", "info"]),
    target: z.enum(["code", "manifest"]),
    appliesTo: z.object({ languages: z.array(language).min(1), frameworks: z.array(z.string()).min(1) }).strict(),
    onlyIf: z.string().optional(),
    requiresPackage: z.object({ name: z.string().min(1), atLeast: z.string().regex(/^\d+\.\d+\.\d+/) }).strict().optional(),
    label: z.enum(["sdk-required", "recommended"]),
    verifiedAgainst: z.string().optional(),
    rationale: z.string().min(1),
    fix: z.string().min(1),
    source: z.string().min(1),
    limits: z.string().min(1),
    check,
    fixtures: z.object({ failing: fixture, passing: fixture }).strict(),
  })
  .strict();

function parseAll<T>(what: string, items: readonly unknown[], schema: z.ZodType<T>): T[] {
  return items.map((item, i) => {
    const parsed = schema.safeParse(item);
    if (!parsed.success) throw new Error(`knowledge ${what}[${i}] (${(item as { id?: string }).id ?? "?"}): ${parsed.error.message}`);
    return parsed.data;
  });
}

/** The curated content as the generator bundled it (`curated`), validated. Tests pass their own bundle. */
export function readKnowledge(bundle: { guides: unknown[]; structures: unknown[]; rules: unknown[]; snippets: Record<string, string> } = curated, facts: SdkFacts = factsJson as unknown as SdkFacts, docs: DocSection[] = (docsJson as { sections: DocSection[] }).sections): Knowledge {
  const guides = parseAll("guides", bundle.guides, guideSchema) as Guide[];
  const structures = parseAll("structures", bundle.structures, structureSchema) as Structure[];
  const rules = parseAll("rules", bundle.rules, ruleSchema) as Rule[];
  const snippets = new Map(Object.entries(bundle.snippets));
  for (const item of [...guides.flatMap((g) => g.files), ...structures.flatMap((s) => [...s.files.typescript, ...s.files.python])]) {
    if (!snippets.has(item.path)) throw new Error(`knowledge: snippet ${item.path} is named but not in knowledge/snippets/`);
  }
  for (const rule of rules) for (const source of regexSources(rule)) new RegExp(source, "m"); // a bad pattern fails here, at load
  return { facts, docs, guides, structures, rules, snippets };
}

function regexSources(rule: Rule): string[] {
  const c = rule.check;
  const sources = [rule.onlyIf ?? ""];
  if (c.kind === "forbid") sources.push(c.pattern, c.unlessLine ?? "", c.unless ?? "");
  if (c.kind === "require") sources.push(c.when, c.require, c.unless ?? "");
  if (c.kind === "near") sources.push(c.pattern, c.context, c.unlessNear ?? "");
  if (c.kind === "count-max" || c.kind === "distinct-max") sources.push(c.pattern);
  if (c.kind === "position-in-list") sources.push(c.list, c.item, c.itemAlias ?? "");
  return sources.filter(Boolean);
}

let cached: Knowledge | undefined;

/** This package's knowledge, read once. */
export function loadKnowledge(): Knowledge {
  cached ??= readKnowledge();
  return cached;
}

/** The framework ids the knowledge covers (adapters and fallbacks), sorted. */
export function frameworkIds(knowledge: Knowledge = loadKnowledge()): readonly string[] {
  return Object.freeze([...new Set(knowledge.guides.map((guide) => guide.framework))].sort());
}
