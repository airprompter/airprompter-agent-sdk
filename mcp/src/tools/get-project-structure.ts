/**
 * `get_project_structure`: where each file of an SDK integration goes, for a new app, an existing codebase, a
 * serverless function or a worker, in TypeScript or Python. Each line is marked SDK-required (the SDK's own rules:
 * the root pinned in source, one start, stop before exit) or recommended (the structure we teach: one composition
 * root, adapters injected, tests on the fake control plane).
 *
 * @example
 * ```ts
 * import { getProjectStructure } from "./get-project-structure.js";
 *
 * const { structured } = getProjectStructure.run({ kind: "serverless", language: "typescript" }, ctx);
 * structured.files.filter((f) => f.required).map((f) => f.path);
 * ```
 */

import { z } from "zod";

import { fence, languageSchema, sdkVersion, sdkVersionSchema, snippetLanguage, snippetSchema, unknownId, versionLine } from "./common.js";
import { defineTool } from "./types.js";

const KINDS = ["new-app", "existing-codebase", "serverless", "worker"] as const;

export const getProjectStructure = defineTool({
  name: "get_project_structure",
  title: "Get the project structure for an SDK integration",
  category: "Structure the project",
  example: "How should I structure an app that uses the AirPrompter SDK?",
  description:
    "How should I structure an app or agent that uses the AirPrompter Agent SDK? Returns the file tree and each file's responsibility for a new app, an existing codebase, a serverless function or a queue worker, in TypeScript or Python, each line marked SDK-required or recommended: one composition-root module owns `ap`, adapters are injected through the framework's context or DI, prompts are never built inline, tests use the SDK's testing kit. Read-only.",
  inputSchema: {
    kind: z.enum(KINDS).describe("new-app, existing-codebase, serverless or worker"),
    language: languageSchema,
    includeCode: z.boolean().optional().describe("Include the example files' code (default true)"),
  },
  outputSchema: {
    sdkVersion: sdkVersionSchema,
    kind: z.enum(KINDS),
    language: languageSchema,
    title: z.string(),
    summary: z.string(),
    principles: z.array(z.string()),
    tree: z.string(),
    files: z.array(z.object({ path: z.string(), role: z.string(), required: z.boolean(), why: z.string() })),
    examples: z.array(snippetSchema),
    citations: z.array(z.string()),
  },
  run(input, ctx) {
    const { knowledge } = ctx;
    const structure = knowledge.structures.find((s) => s.id === input.kind);
    if (!structure) return unknownId(knowledge, "structure", input.kind, knowledge.structures.map((s) => s.id));
    const layout = structure.layouts[input.language];
    const width = Math.max(...layout.map((l) => l.path.length));
    const tree = layout.map((l) => `${l.path.padEnd(width)}  ${l.required ? "[SDK-required]" : "[recommended] "}  ${l.role}`).join("\n");
    const withCode = input.includeCode !== false;
    const examples = structure.files[input.language].map((f) => ({ role: f.role, path: f.path, title: f.title, language: snippetLanguage(f.path), code: withCode ? (knowledge.snippets.get(f.path) ?? "") : "" }));
    const lines = [versionLine(knowledge), "", `# ${structure.title} (${input.language === "typescript" ? "TypeScript" : "Python"})`, "", structure.summary, "", fence("text", tree), "", "## Why each line", "", ...layout.map((l) => `- \`${l.path}\` (${l.required ? "SDK-required" : "recommended"}): ${l.why}`), "", "## Principles", "", ...structure.principles.map((p) => `- ${p}`), ""];
    if (withCode) for (const e of examples) lines.push(`## ${e.title} — ${e.path}`, "", fence(e.language, e.code), "");
    lines.push("For one framework's wiring, ask for its framework guide; to check a file, send it for review.");
    return { text: lines.join("\n"), structured: { sdkVersion: sdkVersion(knowledge), kind: structure.id, language: input.language, title: structure.title, summary: structure.summary, principles: structure.principles, tree, files: layout, examples, citations: structure.citations } };
  },
});
