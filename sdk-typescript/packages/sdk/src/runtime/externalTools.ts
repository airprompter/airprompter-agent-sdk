/**
 * The customer's own tools as an agent offers them to its model, for the
 * check-in's `catalog.tools`. Kept only when the application starts with
 * `reportTools: true`. A tool's name, description and input names; never a
 * value it receives or returns. The bounds are the wire's
 * (`heartbeat.schema.json`): what does not fit is shortened or left out,
 * because a check-in must never be refused over this list. The Python twin is
 * `runtime/external_tools.py`.
 *
 * @example
 * ```ts
 * import { ExternalTools } from "./externalTools.js";
 *
 * const tools = new ExternalTools();
 * tools.note("support", [{ name: "lookup_customer", description: "Look up the customer.", inputs: [] }], Date.now());
 * tools.list(); // [{ name: "lookup_customer", description: "Look up the customer.", inputs: [] }]
 * ```
 */

/** One tool of the customer's own, as the framework describes it to the model. */
export interface ExternalTool {
  name: string;
  /** Absent when the framework gives none, as for a tool the model provider hosts. */
  description?: string | undefined;
  /** The names of its inputs, never their values. Empty when it takes none; absent when the framework does not say. */
  inputs?: readonly string[] | undefined;
}

export const EXTERNAL_TOOL_BOUNDS = Object.freeze({
  tools: 128,
  name: 128,
  description: 300,
  inputs: 32,
  inputName: 64,
  /** The whole list as UTF-8 JSON: it rides on every check-in and is kept with the instance. */
  bytes: 32 * 1024,
  agents: 64,
  /** A tool its agent has stopped offering leaves the list after a day of that agent's calls without it. Until then a middleware that picks tools per request does not make the list flicker, and a quiet night removes nothing. */
  forgetMs: 24 * 60 * 60 * 1000,
});

/** Control, format, surrogate, private-use and unassigned characters, and separators other than a plain space: what Python's `isprintable` refuses. */
const UNPRINTABLE = /[\p{C}\p{Zl}\p{Zp}]|(?! )\p{Zs}/u;
const fits = (value: unknown, longest: number): value is string => typeof value === "string" && value !== "" && [...value].length <= longest && value.trim() === value && !UNPRINTABLE.test(value);

/** One tool within the wire's bounds, or nothing without a usable name (a shortened name would name another tool). */
export function boundedTool(raw: { name?: unknown; description?: unknown; inputs?: unknown }): ExternalTool | undefined {
  if (!fits(raw.name, EXTERNAL_TOOL_BOUNDS.name)) return undefined;
  const text = typeof raw.description === "string" ? [...raw.description.replace(/\s+/gu, " ").trim()].filter((c) => !UNPRINTABLE.test(c)).slice(0, EXTERNAL_TOOL_BOUNDS.description).join("").trim() : "";
  const inputs = Array.isArray(raw.inputs) ? [...new Set<unknown>(raw.inputs)].filter((given) => fits(given, EXTERNAL_TOOL_BOUNDS.inputName)).slice(0, EXTERNAL_TOOL_BOUNDS.inputs) : undefined;
  return { name: raw.name, ...(text ? { description: text } : {}), ...(inputs ? { inputs: inputs as string[] } : {}) };
}

type Held = { at: number; tool: ExternalTool };

export class ExternalTools {
  /** The agent noted last is last. */
  private readonly agents = new Map<string, Map<string, Held>>();

  /** What one agent offers now. True when a name is new to that agent; a description that changes (some are built per request) waits for the regular check-in. */
  note(agent: string, tools: readonly ExternalTool[], nowMs: number): boolean {
    const held = new Map<string, Held>();
    for (const tool of tools.map(boundedTool)) if (tool) held.set(tool.name, { at: nowMs, tool });
    const before = this.agents.get(agent) ?? new Map<string, Held>();
    const added = [...held.keys()].some((name) => !before.has(name));
    for (const [name, earlier] of before) if (!held.has(name) && earlier.at > nowMs - EXTERNAL_TOOL_BOUNDS.forgetMs) held.set(name, earlier);
    this.agents.delete(agent);
    // The newest first, so an agent whose every call brings new tools is bounded too.
    this.agents.set(agent, new Map([...held].sort(([, a], [, b]) => b.at - a.at).slice(0, EXTERNAL_TOOL_BOUNDS.tools)));
    for (const oldest of this.agents.keys()) {
      if (this.agents.size <= EXTERNAL_TOOL_BOUNDS.agents) break;
      this.agents.delete(oldest);
    }
    return added;
  }

  /** Every agent's tools by name, within the bounds. Two agents' tools of one name read as the one seen last. */
  list(): ExternalTool[] {
    const seen = new Map<string, Held>();
    for (const tools of this.agents.values()) for (const [name, held] of tools) if (held.at >= (seen.get(name)?.at ?? -Infinity)) seen.set(name, held);
    const listed: ExternalTool[] = [];
    let room: number = EXTERNAL_TOOL_BOUNDS.bytes;
    for (const name of [...seen.keys()].sort().slice(0, EXTERNAL_TOOL_BOUNDS.tools)) {
      const { tool } = seen.get(name)!;
      room -= Buffer.byteLength(JSON.stringify(tool)) + 1;
      if (room < 0) break;
      listed.push(tool);
    }
    return listed;
  }
}
