/**
 * `search_sdk_docs`: ranked sections of the SDK's own docs and READMEs (split at build time from this repository),
 * each with its id, title and a snippet around the match. The ids feed the doc reader.
 *
 * @example
 * ```ts
 * import { searchSdkDocs } from "./search-sdk-docs.js";
 *
 * searchSdkDocs.run({ query: "how does rollback work", limit: 5 }, ctx).structured.results[0]?.id;
 * ```
 */

import { z } from "zod";

import { searchIndex } from "../knowledge/search.js";
import { sdkVersion, sdkVersionSchema, versionLine } from "./common.js";
import { defineTool } from "./types.js";

export const searchSdkDocs = defineTool({
  name: "search_sdk_docs",
  title: "Search the AirPrompter SDK docs",
  category: "Look something up in the SDK docs",
  example: "How do variables, rollback and the judge work in the agent SDK?",
  description:
    "How do variables, the judge, rollback, runs, feedback or the local dev registry work in the AirPrompter Agent SDK? Searches the SDK's own docs and READMEs for the installed version and returns ranked sections (id, title, a snippet). Read a section in full by its id. Read-only.",
  inputSchema: {
    query: z.string().min(1).max(500).describe("Words to look for"),
    limit: z.number().int().min(1).max(20).optional().describe("At most this many results (default 8)"),
    path: z.string().max(200).optional().describe("Only sections whose file path starts with this, e.g. docs/ or sdk-python/"),
  },
  outputSchema: {
    sdkVersion: sdkVersionSchema,
    query: z.string(),
    results: z.array(z.object({ id: z.string(), title: z.string(), path: z.string(), score: z.number(), snippet: z.string() })),
  },
  run(input, ctx) {
    const results = searchIndex(ctx.index, input.query, { limit: input.limit ?? 8, ...(input.path ? { pathPrefix: input.path } : {}) });
    const lines = [versionLine(ctx.knowledge), "", results.length ? `${results.length} sections for "${input.query}":` : `Nothing matched "${input.query}". Try other words, or a framework name.`, ""];
    for (const r of results) lines.push(`- **${r.title}** — id \`${r.id}\``, `  ${r.snippet}`);
    if (results.length) lines.push("", "Read one in full by passing its id to the doc reader.");
    return { text: lines.join("\n"), structured: { sdkVersion: sdkVersion(ctx.knowledge), query: input.query, results } };
  },
});
