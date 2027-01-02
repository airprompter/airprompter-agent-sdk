/**
 * A LangChain tool as `start({ reportTools: true })` reports it: its name,
 * its description and the names of its inputs.
 *
 * @example
 * ```ts
 * described(refundOrder); // { name: "refund_order", description: "Refund an order.", inputs: ["order_id"] }
 * ```
 */

import { toJsonSchema } from "@langchain/core/utils/json_schema";

type Described = { name: string; description?: string | undefined; inputs?: string[] | undefined };
type ToolLike = { name?: string; type?: string; description?: string; schema?: unknown; function?: ToolLike; parameters?: unknown; input_schema?: unknown };

/** The names the model fills; none when the schema cannot be said as JSON, and the tool is still listed. */
function inputsOf(schema: unknown): string[] | undefined {
  if (typeof schema !== "object" || schema === null) return undefined;
  try {
    return Object.keys((toJsonSchema(schema as never) as { properties?: object }).properties ?? {});
  } catch {
    return undefined;
  }
}

export function described(tool: unknown): Described {
  const entry = tool as ToolLike;
  // A provider's format may nest it. A tool the provider hosts (web search) may have only a type; its other fields can
  // hold a server's address or a key, so nothing else of it is read.
  const given = typeof entry.function === "object" && entry.function !== null ? entry.function : entry;
  return { name: (given.name ?? entry.type) as string, description: given.description, inputs: inputsOf(given.schema ?? given.parameters ?? given.input_schema) };
}

/** The runtimes that have said a tool of theirs could not be described: once each, not at every model call. */
const said = new WeakSet<object>();

/** Each tool that can be described; one that cannot is left out alone. */
export function allDescribed(tools: readonly unknown[], ap: { log(event: Record<string, unknown>): void }): Described[] {
  return tools.flatMap((tool) => {
    try {
      return [described(tool)];
    } catch (error) {
      // Its text may quote the customer's code: the class alone is logged.
      if (!said.has(ap)) ap.log({ event: "tool_not_described", error: (error as Error | null)?.name });
      said.add(ap);
      return [];
    }
  });
}
