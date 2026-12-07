/**
 * `get_framework_guide`: one framework in one language, in full. The framework's own seam and where AirPrompter plugs
 * into it, the adapter's signature from the signatures table (`ap` first, then what it wraps, then `slot` or `slots`),
 * the steps, the traps, streaming, the
 * adapter's options as read from its source, the review rules that apply, the files (before, after, the composition
 * root, a test), where every upstream fact was verified, and the docs to read next.
 *
 * @example
 * ```ts
 * import { getFrameworkGuide } from "./get-framework-guide.js";
 *
 * getFrameworkGuide.run({ id: "langgraph-py" }, ctx);
 * getFrameworkGuide.run({ framework: "langgraph", language: "typescript", includeCode: false }, ctx);
 * ```
 */

import { z } from "zod";

import { guideFor, installLine } from "../knowledge/detect.js";
import { MAX_ID, badInput, fence, languageSchema, promiseOf, sdkVersion, sdkVersionSchema, signatureOf, snippetLanguage, snippetSchema, unknownId, versionLine } from "./common.js";
import { defineTool } from "./types.js";

export const getFrameworkGuide = defineTool({
  name: "get_framework_guide",
  title: "Get a framework guide",
  category: "Learn how a framework fits",
  example: "How does AirPrompter fit into LangGraph in Python?",
  description:
    "How does AirPrompter fit into LangGraph in Python (or LangChain, Mastra, the AI SDK, OpenAI Agents, Pydantic AI…)? Returns one framework's guide for the installed SDK version: the framework's seam and where the adapter plugs in, steps, the adapter's signature and options read from its source, traps, streaming, the rules that apply, and before/after code with a test. Give an id (e.g. langgraph-py) or a framework and a language. Read-only.",
  inputSchema: {
    id: z.string().max(MAX_ID).optional().describe("A guide id, e.g. langchain-ts or langgraph-py"),
    framework: z.string().max(64).optional().describe("A framework id (langchain, langgraph, openai, …) when no guide id is given"),
    language: languageSchema.optional().describe("With framework: which language"),
    includeCode: z.boolean().optional().describe("Include the files' code (default true)"),
  },
  outputSchema: {
    sdkVersion: sdkVersionSchema,
    id: z.string(),
    framework: z.string(),
    name: z.string(),
    language: languageSchema,
    kind: z.enum(["adapter", "fallback"]),
    summary: z.string(),
    seam: z.string(),
    adapter: z.object({ import: z.string(), entry: z.string(), signature: z.string().optional(), options: z.array(z.object({ name: z.string(), optional: z.boolean(), doc: z.string().optional() })), hookPoint: z.string(), runRef: z.string(), promise: z.enum(["inside", "outside"]), source: z.string() }).optional(),
    install: z.string(),
    steps: z.array(z.string()),
    traps: z.array(z.string()),
    streaming: z.string(),
    rules: z.array(z.object({ id: z.string(), title: z.string(), severity: z.string() })),
    files: z.array(snippetSchema),
    citations: z.array(z.string()),
    docs: z.array(z.string()),
    related: z.array(z.string()),
    verifiedAgainst: z.array(z.string()),
  },
  run(input, ctx) {
    const { knowledge } = ctx;
    const ids = knowledge.guides.map((g) => g.id).sort();
    let guide = input.id ? knowledge.guides.find((g) => g.id === input.id) : undefined;
    if (input.id && !guide) return unknownId(knowledge, "framework guide", input.id, ids);
    if (!guide) {
      if (!input.framework) return badInput(knowledge, "Give a guide id, or a framework and a language.", ids);
      const matches = knowledge.guides.filter((g) => g.framework === input.framework);
      if (matches.length === 0) return unknownId(knowledge, "framework", input.framework, [...new Set(knowledge.guides.map((g) => g.framework))].sort());
      guide = input.language ? guideFor(knowledge, input.framework, input.language) : matches.length === 1 ? matches[0] : undefined;
      if (!guide) return badInput(knowledge, `${input.framework} has guides in more than one language, or none in ${input.language ?? "that language"}. Pick an id.`, matches.map((g) => g.id));
    }
    const fact = guide.adapter ? [...knowledge.facts.typescript.adapters, ...knowledge.facts.python.adapters].find((a) => a.id === guide!.adapter) : undefined;
    const version = guide.language === "typescript" ? knowledge.facts.sdkVersion.typescript : knowledge.facts.sdkVersion.python;
    const install = installLine(guide.language, version, fact?.extra ? { extras: [fact.extra] } : {});
    const rules = guide.rules.map((id) => knowledge.rules.find((r) => r.id === id)).filter((r) => r !== undefined).map((r) => ({ id: r.id, title: r.title, severity: r.severity }));
    const withCode = input.includeCode !== false;
    const files = guide.files.map((f) => ({ role: f.role, path: f.path, title: f.title, language: snippetLanguage(f.path), code: withCode ? (knowledge.snippets.get(f.path) ?? "") : "" }));
    const signature = fact ? signatureOf(knowledge, guide.language, fact.adapter) : undefined;
    const adapter = fact ? { import: fact.import, entry: fact.entry, ...(signature ? { signature } : {}), options: fact.options.map((o) => ({ name: o.name, optional: o.optional, ...(o.doc ? { doc: o.doc } : {}) })), hookPoint: guide.hookPoint, runRef: guide.runRef, promise: promiseOf(knowledge, fact.import), source: fact.source } : undefined;

    const lines = [versionLine(knowledge), "", `# ${guide.name} — ${guide.language === "typescript" ? "TypeScript" : "Python"} (${guide.id})`, "", guide.summary, "", `**The framework's seam.** ${guide.seam}`, ""];
    if (adapter) {
      const opts = adapter.options.map((o) => `\`${o.name}${o.optional ? "?" : ""}\`${o.doc ? ` ${o.doc}` : ""}`).join("; ");
      lines.push(`**Adapter.** \`${adapter.signature ?? adapter.entry}\` from \`${adapter.import}\` (${adapter.promise} the 1.0 promise). ${knowledge.facts.adapterSignatures.rule.split(" CONTRIBUTING")[0]} Hook point: ${adapter.hookPoint}. Run reference: ${adapter.runRef}. Options: ${opts}.`, "");
    } else lines.push("**No adapter yet.** Use the client-level fallback below; never an invented adapter API.", "");
    lines.push(`**Install:** \`${install}\``, "", "## Steps", "", ...guide.steps.map((s, i) => `${i + 1}. ${s}`), "");
    if (guide.traps.length) lines.push("## Traps", "", ...guide.traps.map((t) => `- ${t}`), "");
    lines.push(`**Streaming.** ${guide.streaming}`, "", `**Rules that apply:** ${rules.map((r) => r.id).join(", ")}`, "");
    if (withCode) for (const f of files) lines.push(`## ${f.title} — ${f.path}`, "", fence(f.language, f.code), "");
    lines.push(`**Verified against:** ${guide.verifiedAgainst.join("; ") || "the SDK's own source"}`, `**Docs ids:** ${guide.docs.join(", ")}`, `**Related guides:** ${guide.related.join(", ") || "none"}`);
    if (guide.kind === "fallback") lines.push("**Writing a real adapter:** the adapter contract tool returns the contract and the checklist.");
    return {
      text: lines.join("\n"),
      structured: { sdkVersion: sdkVersion(knowledge), id: guide.id, framework: guide.framework, name: guide.name, language: guide.language, kind: guide.kind, summary: guide.summary, seam: guide.seam, ...(adapter ? { adapter } : {}), install, steps: guide.steps, traps: guide.traps, streaming: guide.streaming, rules, files, citations: guide.citations, docs: guide.docs, related: guide.related, verifiedAgainst: guide.verifiedAgainst },
    };
  },
});
