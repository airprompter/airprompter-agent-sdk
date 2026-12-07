/**
 * `list_frameworks`: every framework this server has a guide for, in both languages, with the adapter's import and
 * entry (from the generated facts), its hook point, where the run reference comes back, how streaming works, and
 * whether the subpath is inside the 1.0 promise. Frameworks with no adapter are listed as fallbacks, never with an
 * invented import.
 *
 * @example
 * ```ts
 * import { listFrameworks } from "./list-frameworks.js";
 *
 * const { structured } = listFrameworks.run({ language: "python" }, ctx);
 * structured.frameworks.map((f) => f.id); // ["anthropic-py", "claude-agent-sdk-py", …]
 * ```
 */

import { z } from "zod";

import type { AdapterFact } from "../knowledge/types.js";
import { languageSchema, promiseOf, sdkVersion, sdkVersionSchema, versionLine } from "./common.js";
import { defineTool } from "./types.js";

export const listFrameworks = defineTool({
  name: "list_frameworks",
  title: "List the frameworks the SDK supports",
  category: "Learn how a framework fits",
  example: "Which agent frameworks does the AirPrompter SDK work with?",
  description:
    "Which frameworks does the AirPrompter Agent SDK support, and how does each plug in? Lists every framework with a guide (TypeScript and Python): the adapter's import and entry, its hook point, where the run reference comes back, streaming, and whether it is inside the SDK's 1.0 promise. Frameworks with no adapter yet (Claude Agent SDK, CrewAI, Google ADK, LlamaIndex, Microsoft Agent Framework) are listed as fallbacks. Read-only.",
  inputSchema: {
    language: languageSchema.optional().describe("Only this language"),
    kind: z.enum(["all", "adapter", "fallback"]).optional().describe("Adapters the SDK ships, fallbacks, or both (default)"),
  },
  outputSchema: {
    sdkVersion: sdkVersionSchema,
    frameworks: z.array(
      z.object({
        id: z.string(),
        framework: z.string(),
        name: z.string(),
        language: languageSchema,
        kind: z.enum(["adapter", "fallback"]),
        import: z.string().optional(),
        entry: z.string().optional(),
        hookPoint: z.string(),
        runRef: z.string(),
        streaming: z.string(),
        promise: z.enum(["inside", "outside", "no adapter"]),
      }),
    ),
  },
  run(input, ctx) {
    const { knowledge } = ctx;
    const adapters = new Map<string, AdapterFact>([...knowledge.facts.typescript.adapters, ...knowledge.facts.python.adapters].map((a) => [a.id, a]));
    const frameworks = knowledge.guides
      .filter((g) => !input.language || g.language === input.language)
      .filter((g) => !input.kind || input.kind === "all" || g.kind === input.kind)
      .sort((a, b) => (a.language === b.language ? (a.id < b.id ? -1 : 1) : a.language === "typescript" ? -1 : 1))
      .map((g) => {
        const fact = g.adapter ? adapters.get(g.adapter) : undefined;
        return {
          id: g.id,
          framework: g.framework,
          name: g.name,
          language: g.language,
          kind: g.kind,
          ...(fact ? { import: fact.import, entry: fact.entry } : {}),
          hookPoint: fact?.hookPoint ?? "no adapter: instrument the client underneath, or place the slot by hand at the framework's instructions seam",
          runRef: fact?.runRef ?? "inside ap.run, read the run's reference after the call",
          streaming: g.streaming,
          promise: fact ? promiseOf(knowledge, fact.import) : ("no adapter" as const),
        };
      });
    const lines = [versionLine(knowledge), "", "| id | framework | language | import → entry | promise |", "| --- | --- | --- | --- | --- |"];
    for (const f of frameworks) lines.push(`| ${f.id} | ${f.name} | ${f.language} | ${f.import ? `\`${f.import}\` → \`${f.entry}\`` : "fallback (no adapter)"} | ${f.promise} |`);
    lines.push("", "Pass an id to the framework guide for the seam, the wiring, the traps and the code.");
    return { text: lines.join("\n"), structured: { sdkVersion: sdkVersion(knowledge), frameworks } };
  },
});
