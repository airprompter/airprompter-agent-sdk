/**
 * `read_sdk_doc`: one docs section in full, by the id search returned (`<path>#<anchor>`, or a file's path for its
 * introduction), with the ids of the sections around it and of same-titled sections in other files (the TypeScript
 * and Python READMEs mirror each other). Long sections are cut at a line end and say so.
 *
 * @example
 * ```ts
 * import { readSdkDoc } from "./read-sdk-doc.js";
 *
 * readSdkDoc.run({ id: "docs/telemetry.md#rate-a-run" }, ctx).structured.text;
 * ```
 */

import { z } from "zod";

import { MAX_ID, MAX_TEXT_OUT, clip, sdkVersion, sdkVersionSchema, unknownId, versionLine } from "./common.js";
import { defineTool } from "./types.js";

export const readSdkDoc = defineTool({
  name: "read_sdk_doc",
  title: "Read an SDK docs section",
  category: "Look something up in the SDK docs",
  example: "Show me the whole section on rating a run",
  description:
    "Show a section of the AirPrompter Agent SDK docs in full, by its id (e.g. docs/telemetry.md#rate-a-run or sdk-python/README.md#langgraph), for the installed SDK version, with the ids of related sections. Read-only.",
  inputSchema: {
    id: z.string().min(1).max(MAX_ID).describe("A section id from the docs search, or a file path for its introduction"),
    maxChars: z.number().int().min(1000).max(MAX_TEXT_OUT).optional().describe("Cut the text past this many characters (default and most 24000)"),
  },
  outputSchema: {
    sdkVersion: sdkVersionSchema,
    id: z.string(),
    title: z.string(),
    path: z.string(),
    text: z.string(),
    truncated: z.boolean(),
    related: z.array(z.string()),
  },
  run(input, ctx) {
    const { knowledge } = ctx;
    const at = knowledge.docs.findIndex((s) => s.id === input.id);
    if (at === -1) {
      const near = knowledge.docs.filter((s) => s.path === input.id.split("#")[0]).map((s) => s.id);
      return unknownId(knowledge, "docs section", input.id, near.length ? near : [...new Set(knowledge.docs.map((s) => s.path))].sort());
    }
    const section = knowledge.docs[at]!;
    const related = new Set<string>();
    for (const neighbour of [knowledge.docs[at - 1], knowledge.docs[at + 1]]) if (neighbour && neighbour.path === section.path) related.add(neighbour.id);
    for (const other of knowledge.docs) if (other.path !== section.path && other.title === section.title && section.level > 1) related.add(other.id);
    const { text, truncated } = clip(section.text, input.maxChars ?? MAX_TEXT_OUT);
    const lines = [versionLine(knowledge), "", `# ${section.title} (${section.id})`, "", text, "", `Related: ${[...related].join(", ") || "none"}`];
    return { text: lines.join("\n"), structured: { sdkVersion: sdkVersion(knowledge), id: section.id, title: section.title, path: section.path, text, truncated, related: [...related] } };
  },
});
