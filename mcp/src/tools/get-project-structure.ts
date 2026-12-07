/**
 * `get_project_structure`: an SDK integration's shape for a new app, an existing codebase, a serverless function or a
 * worker, in TypeScript or Python, in two lists kept apart. `sdkRequired` holds the invariants the SDK itself
 * requires (the root pinned in source, one start, stop before exit or `ap.invoke`, exact pins…), each with the docs
 * section that states it. `recommended` holds the layout we teach (one composition-root module, a dev twin, factories
 * given `ap`, tests through the same factory): file names are never requirements.
 *
 * @example
 * ```ts
 * import { getProjectStructure } from "./get-project-structure.js";
 *
 * const { structured } = getProjectStructure.run({ kind: "serverless", language: "typescript" }, ctx);
 * structured.sdkRequired.map((r) => r.source);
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
    "How should I structure an app or agent that uses the AirPrompter Agent SDK? For a new app, an existing codebase, a serverless function or a queue worker, in TypeScript or Python: the SDK-required invariants (each with the docs section that states it) apart from the recommended layout (one composition-root module owns `ap`, a dev twin only the dev entry imports, adapters injected through the framework's context or DI, tests on the SDK's testing kit). Read-only.",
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
    sdkRequired: z.array(z.object({ invariant: z.string(), why: z.string(), source: z.string() })),
    recommended: z.object({ tree: z.string(), files: z.array(z.object({ path: z.string(), role: z.string(), why: z.string() })), principles: z.array(z.string()) }),
    examples: z.array(snippetSchema),
    citations: z.array(z.string()),
  },
  run(input, ctx) {
    const { knowledge } = ctx;
    const structure = knowledge.structures.find((s) => s.id === input.kind);
    if (!structure) return unknownId(knowledge, "structure", input.kind, knowledge.structures.map((s) => s.id));
    const layout = structure.recommended[input.language];
    const width = Math.max(...layout.map((l) => l.path.length));
    const tree = layout.map((l) => `${l.path.padEnd(width)}  ${l.role}`).join("\n");
    const withCode = input.includeCode !== false;
    const examples = structure.files[input.language].map((f) => ({ role: f.role, path: f.path, title: f.title, language: snippetLanguage(f.path), code: withCode ? (knowledge.snippets.get(f.path) ?? "") : "" }));
    const lines = [versionLine(knowledge), "", `# ${structure.title} (${input.language === "typescript" ? "TypeScript" : "Python"})`, "", structure.summary, "", "## SDK-required", "", ...structure.sdkRequired.map((r) => `- ${r.invariant} ${r.why} (${r.source})`), "", "## Recommended layout", "", fence("text", tree), "", ...layout.map((l) => `- \`${l.path}\`: ${l.why}`), "", ...structure.principles.map((p) => `- ${p}`), ""];
    if (withCode) for (const e of examples) lines.push(`## ${e.title} — ${e.path}`, "", fence(e.language, e.code), "");
    lines.push("For one framework's wiring, ask for its framework guide; to check a file, send it for review.");
    return { text: lines.join("\n"), structured: { sdkVersion: sdkVersion(knowledge), kind: structure.id, language: input.language, title: structure.title, summary: structure.summary, sdkRequired: structure.sdkRequired, recommended: { tree, files: layout, principles: structure.principles }, examples, citations: structure.citations } };
  },
});
