/**
 * The one interface every tool implements. A tool is a name, a customer-language description, a zod input and output
 * shape, and a pure `run(input, ctx)` that answers from the knowledge in `ctx` alone: no I/O, no clock, no network,
 * no state between calls. `run` never throws for a caller's mistake: an unknown id or an input it cannot use comes
 * back as `{ isError: true }` with the valid choices, so the host shows the model what to do next. `server.ts` is
 * the only place these become MCP tools.
 *
 * @example
 * ```ts
 * import { z } from "zod";
 * import { defineTool } from "./types.js";
 *
 * export const echo = defineTool({
 *   name: "echo", title: "Echo", category: "Examples", example: "Say it back", description: "Says it back.",
 *   inputSchema: { text: z.string().max(100) }, outputSchema: { text: z.string() },
 *   run: (input) => ({ text: input.text, structured: { text: input.text } }),
 * });
 * ```
 */

import type { z } from "zod";

import type { SearchIndex } from "../knowledge/search.js";
import type { Knowledge } from "../knowledge/types.js";

export interface ToolContext {
  knowledge: Knowledge;
  /** The docs search index, built once per process from `knowledge.docs`. */
  index: SearchIndex;
}

/** A successful answer: the self-sufficient text channel and the structured content its output schema describes. */
export interface ToolAnswer<S> {
  text: string;
  structured: S;
  isError?: false;
}

/** A caller error: what was wrong and the valid choices, as text and as structured content. */
export interface ToolError {
  text: string;
  structured: { error: string; validIds?: string[]; sdkVersion: { typescript: string; python: string } };
  isError: true;
}

export type ToolResult<S> = ToolAnswer<S> | ToolError;

export interface ToolDefinition<I extends z.ZodRawShape = z.ZodRawShape, O extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  title: string;
  /** The customer category in `mcp/tool-inventory.json`. */
  category: string;
  /** A phrase a customer would say for this tool, never containing the tool's name. */
  example: string;
  description: string;
  inputSchema: I;
  outputSchema: O;
  run(input: z.infer<z.ZodObject<I>>, ctx: ToolContext): ToolResult<z.infer<z.ZodObject<O>>>;
}

/** Keeps a tool's input and output types tied to its schemas. */
export function defineTool<I extends z.ZodRawShape, O extends z.ZodRawShape>(tool: ToolDefinition<I, O>): ToolDefinition<I, O> {
  return tool;
}
