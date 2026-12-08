/**
 * `get_adapter_contract`: for a framework with no AirPrompter adapter. The contract every adapter follows (read from
 * the header of `frameworks/contract.ts` and the docstring of `frameworks/contract.py` at build time), the
 * CONTRIBUTING checklist for a new adapter with its paths, the fallback that works today without one, and the
 * frameworks this server answers with the fallback.
 *
 * @example
 * ```ts
 * import { getAdapterContract } from "./get-adapter-contract.js";
 *
 * getAdapterContract.run({ language: "python" }, ctx).structured.contract[0]?.import; // "airprompter_agent.frameworks.contract"
 * ```
 */

import { z } from "zod";

import { LANGUAGES } from "../knowledge/types.js";
import { languageSchema, sdkVersion, sdkVersionSchema, versionLine } from "./common.js";
import { defineTool } from "./types.js";

const GUIDE_RULE = "A guide in mcp/knowledge/frameworks/<framework>-<ts|py>.json, with its snippets under mcp/knowledge/snippets/: the MCP drift test fails while an adapter has no guide.";

export const getAdapterContract = defineTool({
  name: "get_adapter_contract",
  title: "Get the adapter contract",
  category: "Support a framework with no adapter",
  example: "My framework isn't supported yet; how do I write an adapter for it?",
  description:
    "My framework isn't supported by the AirPrompter Agent SDK: how do I write an adapter, or what works today without one? Returns the adapter contract (the rules every adapter follows), the contribution checklist with the files to add, and the client-level fallback (instrument the OpenAI or Anthropic client underneath, or place the slot by hand). The contract is outside the SDK's 1.0 promise. Read-only.",
  inputSchema: {
    language: languageSchema.optional().describe("Only this language's contract"),
  },
  outputSchema: {
    sdkVersion: sdkVersionSchema,
    promise: z.literal("outside"),
    contract: z.array(z.object({ language: languageSchema, import: z.string(), source: z.string(), text: z.string() })),
    checklist: z.string(),
    guideRequirement: z.string(),
    fallback: z.array(z.string()),
    fallbackFrameworks: z.array(z.string()),
  },
  run(input, ctx) {
    const { knowledge } = ctx;
    const contract = LANGUAGES.filter((l) => !input.language || l === input.language).map((language) => ({ language, ...knowledge.facts.contract[language] }));
    const checklist = knowledge.docs.find((s) => s.id === "CONTRIBUTING.md#adding-a-framework-adapter")?.text ?? "See CONTRIBUTING.md › Adding a framework adapter.";
    const fallback = [
      "If the framework takes the OpenAI or Anthropic client you construct, instrument that client with a slot and run the framework inside ap.run.",
      "Otherwise place by hand inside ap.run: run.place(slot) → when approved, pass placed.instructions and placed.model to the framework's instructions seam → run.recordModelCall(slot, { model, latencyMs, usage }); else run your own prompt and model unchanged.",
      "Rate answers with ap.feedback(runRef, { thumbs }) from your server, as with any adapter.",
    ];
    const fallbackFrameworks = knowledge.guides.filter((g) => g.kind === "fallback").map((g) => g.id).sort();
    const lines = [versionLine(knowledge), "", "# The adapter contract (outside the 1.0 promise: pin the SDK exactly)", ""];
    for (const c of contract) lines.push(`## ${c.language === "typescript" ? "TypeScript" : "Python"}: \`${c.import}\` (${c.source})`, "", c.text, "");
    lines.push("## What a new adapter needs (CONTRIBUTING.md › Adding a framework adapter)", "", checklist, "", `- ${GUIDE_RULE}`, "", "## Today, with no adapter", "", ...fallback.map((f) => `- ${f}`), "", `Fallback guides: ${fallbackFrameworks.join(", ")}.`);
    return { text: lines.join("\n"), structured: { sdkVersion: sdkVersion(knowledge), promise: "outside" as const, contract, checklist, guideRequirement: GUIDE_RULE, fallback, fallbackFrameworks } };
  },
});
