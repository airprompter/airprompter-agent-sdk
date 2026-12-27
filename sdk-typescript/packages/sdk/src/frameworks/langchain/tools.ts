/**
 * Prompt tools: `airprompter(ap, { slots, tools: { billing_help: { slot, description } } })`. Each tool is one prompt of
 * the agent in AirPrompter, contributed through the `tools` a LangChain middleware may carry; the caller writes no tool
 * function and no second agent. Calling it runs `createAgent` once more, on the parent request's own model, with the
 * parent's middleware bound to the tool's slot, after the tool's own `middleware`. So the version, the arm, the model rules, the settings and the rows are
 * the ones every governed agent has, inside the parent's run.
 *
 * One thing differs from an agent of its own: a tool has no prompt of the caller's to fall back to. A slot that cannot be
 * placed never reaches a model; the parent's model reads an error result instead (`PromptToolError`), and the event
 * `adapter_prompt_tool_failed` says why, in ids and reasons only. The one failure that leaves the agent is a call with no
 * model to run on (`PromptToolModelError`): it can follow a human's approval, which an error result would spend.
 */

import { HumanMessage, MiddlewareError, ToolMessage, createAgent, tool } from "langchain";
import type { AgentMiddleware } from "langchain";
import type { ClientTool, ServerTool } from "@langchain/core/tools";
import { z } from "zod";
import { ADAPTER_EVENTS, classifyError } from "../contract.js";
import type { AgentRuntime, SlotFill } from "../contract.js";

/** One prompt of the agent, offered to the model as a tool named by its key in `tools`. */
export interface PromptTool {
  /** The prompt's slot in AirPrompter. One tool per slot, and never a slot in `slots`. */
  slot: string;
  /** Tells the model when to call the tool. It lives in your code: a release does not carry it. */
  description: string;
  /** Prompt variables the MODEL fills, each with a description for it. They join the tool's schema as required text and render fenced, as end-user text. The run's own variables and the registered sources win over them. */
  arguments?: Readonly<Record<string, string>>;
  /** Names from `arguments` whose model value wins over the run's variables and the sources. */
  modelWins?: readonly string[];
  /** LangChain tools this prompt may call. The parent agent's middleware does not see their calls: `middleware` does. */
  tools?: readonly (ClientTool | ServerTool)[];
  /** LangChain middleware around this prompt's own model and tool calls (approval, PII, limits, audit), before AirPrompter's. Typed by its name alone: LangChain's own type is exact about each one's schemas. */
  middleware?: ReadonlyArray<{ name: string }>;
  /** The tool's answer ends the agent's turn, as LangChain's `returnDirect`. */
  returnDirect?: boolean;
  /** Model calls one tool call may make, so its own tools cannot loop for ever. 10 by default. */
  maxModelCalls?: number;
}

/** The argument every prompt tool has: what the parent's model asks, sent as the user message. */
const REQUEST = "request";
/** What OpenAI and Anthropic both take as a tool name. */
const NAME = /^[a-zA-Z0-9_-]{1,64}$/;

/** Why a prompt tool gave no answer. It becomes the tool's error result, and never leaves the agent. */
export class PromptToolError extends Error {
  override readonly name = "PromptToolError";
  constructor(readonly reason: string, readonly errorClass?: string) {
    super(reason);
  }
}

/**
 * A prompt tool has no model to run on: its agent's model call was not seen in this process (a resume on another host, or long
 * after), and `toolModel` gave none. It leaves `invoke` (as the `cause` of a `MiddlewareError`), so the call stays pending in
 * the checkpoint with any approval it had: give `toolModel`, then resume the thread again the same way. Branch on `name`.
 */
export class PromptToolModelError extends Error {
  override readonly name = "PromptToolModelError";
  constructor(tool: string) {
    super(`airprompter: the prompt tool "${tool}" has no model to run on: the model call that asked for it was not made in this process. Pass toolModel to airprompter(...), then invoke the thread again with the same resume`);
  }
}

/**
 * The model whose answer asked for each prompt tool call, by the call itself (thread or run, message id, call id): two agents
 * in one run, or on one middleware, never lend each other a model, whose key may be another customer's. It outlives the run,
 * for an approval that takes hours, and is let go when the agent ends or by the oldest.
 */
export class CallerModels {
  private readonly held = new Map<string, object | null>();
  constructor(private readonly most = 10_000) {}

  keep(key: string, model: object): void {
    // One id for two models' calls (a gateway that numbers its messages): neither is certain, so neither is used.
    this.held.set(key, this.held.has(key) && this.held.get(key) !== model ? null : model);
    if (this.held.size > this.most) this.held.delete(this.held.keys().next().value!);
  }

  of(key: string): object | undefined {
    return this.held.get(key) ?? undefined;
  }

  drop(key: string): void {
    this.held.delete(key);
  }
}

/** One call of a prompt tool, on the middleware that serves it: its variables, and the model calls it has left. */
export class ToolCall {
  readonly fill: SlotFill;
  private left: number;
  constructor(spec: PromptTool, values: Readonly<Record<string, string>>) {
    this.fill = { values, wins: spec.modelWins ?? [], retries: true };
    this.left = spec.maxModelCalls ?? 10;
  }

  spend(): void {
    if (this.left <= 0) throw new PromptToolError("model_call_limit");
    this.left -= 1;
  }
}

const isText = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
const isMap = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The `tools` option, refused here in plain words rather than at a customer's request. */
export function checkTools(tools: unknown, slots: string | Readonly<Record<string, string>>): Array<[string, PromptTool]> {
  if (!isMap(tools)) throw new TypeError("airprompter: tools takes a map from each tool's name to its prompt: { slot, description }");
  const used = new Map((typeof slots === "string" ? [slots] : Object.values(slots)).map((slot) => [slot, "the agent itself (slots)"]));
  return Object.entries(tools).map(([name, spec]) => {
    const here = `airprompter: tools.${name}`;
    if (!NAME.test(name)) throw new TypeError(`airprompter: "${name}" is not a tool name: use 1 to 64 letters, digits, _ or -`);
    if (!isMap(spec) || !isText(spec.slot) || !isText(spec.description)) throw new TypeError(`${here} needs a slot and a description: the model picks the tool by its description`);
    if (used.has(spec.slot)) throw new TypeError(`${here} is on the slot "${spec.slot}", which ${used.get(spec.slot)} already uses: give each its own prompt`);
    used.set(spec.slot, `tools.${name}`);
    const { arguments: args = {}, modelWins = [], maxModelCalls = 1, middleware = [] } = spec;
    if (!isMap(args) || Object.hasOwn(args, REQUEST) || !Object.values(args).every((text) => typeof text === "string")) throw new TypeError(`${here}.arguments maps a variable's name to its description, and "${REQUEST}" is the tool's own argument`);
    if (!Array.isArray(modelWins) || !modelWins.every((given) => typeof given === "string" && Object.hasOwn(args, given))) throw new TypeError(`${here}.modelWins is a list of names from its arguments`);
    if ((middleware as Array<{ name: string }>).some((entry) => entry.name === "AirPrompter")) throw new TypeError(`${here}.middleware already ends with AirPrompter's own: leave airprompter(...) out`);
    if (!Number.isInteger(maxModelCalls) || (maxModelCalls as number) < 1) throw new TypeError(`${here}.maxModelCalls is a whole number from 1`);
    return [name, spec as unknown as PromptTool];
  });
}

/** An interrupt or a parent command is control flow on its way up, not a failure. */
export const isBubbleUp = (error: unknown): boolean => (error as { is_bubble_up?: unknown } | null)?.is_bubble_up === true;

/** The LangChain tool for one prompt. The parent middleware lists it as built with no `model`, and runs each call on one built with the model it runs on. */
export function buildTool(ap: AgentRuntime, name: string, spec: PromptTool, forTool: (slot: string, call: ToolCall) => AgentMiddleware, model?: object): ClientTool {
  const texts = { [REQUEST]: "What to do, with every detail needed: this is all the tool sees of the conversation.", ...spec.arguments };
  const schema = z.object(Object.fromEntries(Object.entries(texts).map(([key, text]) => [key, z.string().describe(text)])));
  const run = async (given: Record<string, string>, config: { context?: unknown; signal?: AbortSignal; toolCall?: { id?: string } } | undefined) => {
    try {
      const { [REQUEST]: request, ...values } = given;
      const own = forTool(spec.slot, new ToolCall(spec, values));
      // Built per call: it holds this call's variables. No system prompt of its own, and no checkpointer, so LangGraph
      // hands it the parent's and an interrupt inside it resumes.
      const agent = createAgent({ model: model as never, tools: [...(spec.tools ?? [])], middleware: [...(spec.middleware ?? []), own] as AgentMiddleware[], name });
      const { messages } = (await agent.invoke({ messages: [new HumanMessage(request!)] }, { tags: [`airprompter:tool:${name}`], runName: name, ...(config?.context !== undefined ? { context: config.context } : {}), ...(config?.signal ? { signal: config.signal } : {}) } as never)) as unknown as { messages: Array<{ text: string }> };
      const { text } = messages.at(-1)!;
      if (!isText(text)) throw new PromptToolError("empty_answer");
      return text;
    } catch (error) {
      // An interrupt on its way up (the tool runs again on resume), or the caller's own abort.
      if (isBubbleUp(error) || config?.signal?.aborted) throw error;
      let cause: unknown = error;
      while (MiddlewareError.isInstance(cause)) cause = cause.cause;
      const { reason, errorClass } = (cause as Error | null)?.name === "PromptToolError" ? (cause as PromptToolError) : new PromptToolError("call_failed", classifyError(cause));
      ap.log({ event: ADAPTER_EVENTS.promptToolFailed, adapter: "langchain", slot: spec.slot, method: "tool", tool: name, reason, ...(errorClass ? { errorClass } : {}) });
      // Returned, not thrown: a tool that fails never fails its agent, and the provider's words stay out of the conversation.
      return new ToolMessage({ content: `${name} could not answer (${reason}). Continue without it.`, name, status: "error", tool_call_id: config?.toolCall?.id ?? "" });
    }
  };
  return tool(run as never, { name, description: spec.description, schema, ...(spec.returnDirect ? { returnDirect: true } : {}) }) as unknown as ClientTool;
}
