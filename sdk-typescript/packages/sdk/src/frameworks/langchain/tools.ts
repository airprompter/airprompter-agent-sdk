/**
 * Prompt tools: `airprompter(ap, { slots, tools: { billing_help: { slot, description } } })`. Each tool is one prompt of
 * the agent in AirPrompter, contributed through the `tools` a LangChain middleware may carry; the caller writes no tool
 * function and no second agent. Calling it runs `createAgent` once more, on the parent request's own model, with the
 * parent's middleware bound to the tool's slot, after the tool's own `middleware`. So the version, the arm, the model rules, the settings and the rows are
 * the ones every governed agent has, inside the parent's run.
 *
 * One thing differs from an agent of its own: a tool has no prompt of the caller's to fall back to. A slot that cannot be
 * placed never reaches a model; the parent's model reads an error result instead (`PromptToolError`), and the event
 * `adapter_prompt_tool_failed` says why, in ids and reasons only. No refusal comes before the prompt's agent is entered: it
 * stops at its next model call, also for wrong arguments or no model to run on. The call may be a resume, and the answer a
 * human gave must reach the question it was given to, never the next one: a middleware that asks after its model call gets
 * it, with an empty message. The refusal itself is thrown right after that, before any other middleware could ask about the
 * empty message.
 *
 * @example
 *   const middleware = airprompter(ap, { slots: "support-routing", tools: { billing_help: { slot: "billing-reply", description: "Helps with a charge." } } });
 */

import { AIMessage, HumanMessage, MiddlewareError, ToolMessage, createAgent, createMiddleware, tool } from "langchain";
import type { AgentMiddleware } from "langchain";
import type { ClientTool, ServerTool } from "@langchain/core/tools";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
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

/** One prompt tool call: its thread, if any, its own id, and those of its message and its run. */
export interface CallKey {
  thread: unknown;
  call: string | undefined;
  message: string | undefined;
  run: string | undefined;
}

interface Held {
  message: string | undefined;
  run: string | undefined;
  model: object | undefined;
  /** Dropped from here on. */
  until: number;
  /** Asked for and not started by then, it is taken to wait on an approval. */
  waits: number;
}

/**
 * The models whose answers asked for prompt tool calls not yet answered, for every middleware on one `ap`, so an agent built
 * anew per request finds its own. A call's model goes at its agent's next model call or end, or after an hour. Of the calls
 * that wait on an approval, only the newest `most` are kept: one that paused inside its tool waits at once, one whose tool has
 * not started after `graceMs` is taken to wait. A call in progress is never dropped for the limit. An approval that may
 * outlive this needs `toolModel`.
 */
export class CallerModels {
  /** By thread and call id, the last touched last. */
  private readonly held = new Map<string, Held[]>();
  /** Those of them no tool is running for, with their ids, the oldest first: the limit is on the second alone. */
  private readonly asked = new Map<Held, string>();
  private readonly waiting = new Map<Held, string>();
  constructor(private readonly most = 1000, private readonly forMs = 3_600_000, private readonly graceMs = 300_000) {}

  get size(): number {
    let size = 0;
    for (const entries of this.held.values()) size += entries.length;
    return size;
  }

  /** The entries of one call. A middleware may have rewritten its message under another id, so the run is enough; the message's own id tells two apart. */
  private found(now: number, key: CallKey): Held[] {
    const { message, run } = key;
    const near = (this.held.get(idOf(key)) ?? []).filter((each) => each.until > now && ((run !== undefined && each.run === run) || (message !== undefined && each.message === message)));
    const own = near.filter((each) => message !== undefined && each.message === message);
    return own.length > 0 ? own : near;
  }

  private put(now: number, key: CallKey, entries: Held[], paused = false): void {
    const id = idOf(key);
    this.remove(id, [...entries, ...(this.held.get(id) ?? []).filter(({ until }) => until <= now)]);
    const kept = this.held.get(id) ?? [];
    this.held.delete(id);
    this.held.set(id, [...kept, ...entries]);
    for (const each of entries) {
      Object.assign(each, { until: now + this.forMs, waits: now + this.graceMs });
      (paused ? this.waiting : this.asked).set(each, id);
    }
    for (const [old, each] of this.held) {
      if (each.at(-1)!.until > now) break;
      this.remove(old, each);
    }
    for (const [each, old] of this.asked) {
      if (each.waits > now) break;
      this.asked.delete(each);
      this.waiting.set(each, old);
    }
    for (const [each, old] of this.waiting) {
      if (this.waiting.size <= this.most) break;
      this.remove(old, [each]);
    }
  }

  private running(entries: Held[]): void {
    for (const each of entries) {
      this.asked.delete(each);
      this.waiting.delete(each);
    }
  }

  private remove(id: string, entries: Held[]): void {
    this.running(entries);
    const left = (this.held.get(id) ?? []).filter((each) => !entries.includes(each));
    if (left.length > 0) this.held.set(id, left);
    else this.held.delete(id);
  }

  keep(now: number, key: CallKey, model: object): void {
    const { message, run } = key;
    const same = this.found(now, key).find((each) => each.message === message && each.run === run);
    // One id for two models: neither is certain, so neither is used.
    if (same && same.model !== model) same.model = undefined;
    this.put(now, key, [same ?? { message, run, model, until: 0, waits: 0 }]);
  }

  /** The model, for a tool call that starts now, or undefined when there is none or more than one: a key never crosses to another customer's call. */
  start(now: number, key: CallKey): object | undefined {
    const found = this.found(now, key);
    this.running(found);
    return found.every(({ model }) => model === found[0]!.model) ? found[0]?.model : undefined;
  }

  /** The tool call left: `paused` on an approval inside it, which its model is kept for, or done. */
  stop(now: number, key: CallKey, model: object, paused: boolean): void {
    const found = this.found(now, key);
    if (found.length === 0 && paused) found.push({ message: key.message, run: key.run, model, until: 0, waits: 0 });
    if (found.length > 0) this.put(now, key, found, paused);
  }

  drop(now: number, key: CallKey): void {
    this.remove(idOf(key), this.found(now, key));
  }
}

const idOf = ({ thread, call }: CallKey) => JSON.stringify([thread, call]);
const callers = new WeakMap<AgentRuntime, CallerModels>();
export function callersOf(ap: AgentRuntime): CallerModels {
  if (!callers.has(ap)) callers.set(ap, new CallerModels());
  return callers.get(ap)!;
}

/** Stands in for the model of a refused call, so the prompt's agent can be built and resumed. Whoever asks it, a middleware of the prompt's own included, gets the refusal. */
class NoModel extends BaseChatModel {
  constructor(private readonly call?: ToolCall) {
    super({});
  }

  _llmType(): string {
    return "airprompter-no-model";
  }

  override bindTools(): never {
    this.call!.stopped = this.call!.refused;
    throw new PromptToolError(this.call!.refused!);
  }

  async _generate(): Promise<never> {
    return this.bindTools();
  }
}

/** One call of a prompt tool, on the middleware that serves it: its variables, and the model calls it has left. */
export class ToolCall {
  readonly fill: SlotFill;
  readonly request: string;
  /** Why it may ask no model at all. */
  readonly refused: string | undefined;
  /** Why its latest try stopped before a model. */
  stopped: string | undefined;
  /** One of the prompt's own tools was called, so a failure may leave something done. Unset until a hook of this call has looked: a resumed call that fails before that counts as acted. */
  acted: boolean | undefined;
  /** A human's answer may still wait in this step: until the agent starts, or a step is done. */
  resuming = true;
  private left: number;
  private refusals: number;
  constructor(spec: PromptTool, given: unknown, model: object | undefined) {
    const texts = [REQUEST, ...Object.keys(spec.arguments ?? {})].map((key) => [key, isMap(given) && Object.hasOwn(given, key) ? given[key] : undefined] as const);
    const { [REQUEST]: request, ...values } = Object.fromEntries(texts.filter(([, text]) => typeof text === "string")) as Record<string, string>;
    this.refused = texts.some(([, text]) => typeof text !== "string") ? "arguments_invalid" : model ? undefined : "caller_model_unknown";
    this.request = request ?? "";
    this.fill = { values, wins: spec.modelWins ?? [], retries: true };
    this.left = this.refusals = spec.maxModelCalls ?? 10;
  }

  /** An error, or on a resume an empty message in place of the model's: an error would skip an `interrupt()` that one of the prompt's middleware raises after its model call, which a human may have answered. `settle` throws it then. */
  refuse(reason: string): AIMessage {
    this.stopped = reason;
    this.refusals -= 1;
    // Not for ever: a middleware may ask again while the answer is empty.
    if (this.resuming && this.refusals >= 0) return new AIMessage("");
    throw new PromptToolError(reason);
  }

  settle(): void {
    this.resuming = false;
    if (this.stopped) throw new PromptToolError(this.stopped);
  }

  /** What the prompt's tools did before this process resumed the call: as its last model call noted, and since then any tool answer but a human's rejection, which LangChain marks. One it did not mark, or a human's own answer, counts as an action: better one warning too many. */
  see(state: { messages?: unknown; _airprompterActed?: unknown }): void {
    this.acted = this.acted === true || state._airprompterActed === true || ((state.messages ?? []) as unknown[]).some((message) => ToolMessage.isInstance(message) && !(message.status === "error" && message.additional_kwargs?.["lc_source"] === "hitl_interrupt_decision"));
  }

  spend(): AIMessage | undefined {
    this.stopped = undefined;
    if (this.refused || this.left <= 0) return this.refuse(this.refused ?? "model_call_limit");
    this.left -= 1;
    return undefined;
  }
}

/** In the state of the prompt's own agent alone: one of its tools was called. A middleware may shorten the messages that show it. The `_` keeps it out of what the agent answers. */
export const actedSchema = z.object({ _airprompterActed: z.boolean().optional() });

/** First in the prompt's agent, so it knows what the prompt's tools did before another middleware can fail. It adds no step to a model turn. */
const witness = (call: ToolCall): AgentMiddleware =>
  createMiddleware({
    name: "AirPrompterWitness",
    stateSchema: actedSchema,
    // A new call: a resume does not come here.
    beforeAgent: () => {
      call.acted = call.resuming = false;
    },
    wrapModelCall: (request, handler) => {
      call.see(request.state);
      return handler(request);
    },
  }) as unknown as AgentMiddleware;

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

/** A prompt tool's one log line: ids and reasons, never text. */
function sayFailed(ap: AgentRuntime, name: string, { slot }: PromptTool, reason: string, extra: Record<string, unknown> = {}): void {
  const { runId } = (ap.currentRun() ?? {}) as { runId?: string };
  ap.log({ event: ADAPTER_EVENTS.promptToolFailed, adapter: "langchain", slot, method: "tool", tool: name, reason, ...(runId ? { runId } : {}), ...extra });
}

/** What the parent's model reads in place of an answer. Returned, not thrown: a tool that fails never fails its agent, and the provider's words stay out of the conversation. */
const refusal = (name: string, reason: string, id: string | undefined, acted = false) =>
  new ToolMessage({ content: `${name} could not answer (${reason}). ${acted ? "Some of its actions may have run: check before you call it again." : "No action is confirmed. Do not say that anything was done; tell the user this could not be completed now."}`, name, status: "error", tool_call_id: id ?? "" });

/** The model a prompt tool call runs on, or none, with what the log adds. */
export interface CallModel {
  model?: object | undefined;
  why?: Record<string, unknown>;
}

/** The LangChain tool for one prompt. The parent middleware lists it as built with no `on`, and runs each call on one built with the model it runs on. */
export function buildTool(ap: AgentRuntime, name: string, spec: PromptTool, forTool: (slot: string, call: ToolCall) => AgentMiddleware, on?: CallModel): ClientTool {
  const agentFor = (model: object, first: AgentMiddleware[] = [], last: AgentMiddleware[] = []) => createAgent({ model: model as never, tools: [...(spec.tools ?? [])], middleware: [...first, ...(spec.middleware ?? []), ...last] as AgentMiddleware[], name });
  // What LangChain refuses in them fails here, never a call that may hold a human's answer.
  if (!on && (spec.tools?.length || spec.middleware?.length)) agentFor(new NoModel());
  const texts = { [REQUEST]: "What to do, with every detail needed: this is all the tool sees of the conversation.", ...spec.arguments };
  // The schema is for the model. A call checks its arguments itself: LangChain would refuse them before the prompt's agent is entered.
  const schema = on ? z.any() : z.object(Object.fromEntries(Object.entries(texts).map(([key, text]) => [key, z.string().describe(text)])));
  const run = async (given: unknown, config: { context?: unknown; signal?: AbortSignal; recursionLimit?: number; toolCall?: { id?: string } } | undefined) => {
    const call = new ToolCall(spec, given, on?.model);
    try {
      // Built per call: it holds this call's variables. No system prompt of its own, and no checkpointer, so LangGraph
      // hands it the parent's and an interrupt inside it resumes.
      const agent = agentFor(call.refused ? new NoModel(call) : on!.model!, [witness(call)], [forTool(spec.slot, call)]);
      // Every model call it may make, with a step for each hook of each middleware around it; or the caller's limit, if higher.
      const hooks = 2 * ((spec.middleware?.length ?? 0) + 2);
      const recursionLimit = Math.max(config?.recursionLimit ?? 0, ((spec.maxModelCalls ?? 10) + 1) * (hooks + 2) + hooks);
      const { messages } = (await agent.invoke({ messages: [new HumanMessage(call.request)] }, { tags: [`airprompter:tool:${name}`], runName: name, recursionLimit, ...(config?.context !== undefined ? { context: config.context } : {}), ...(config?.signal ? { signal: config.signal } : {}) } as never)) as unknown as { messages: Array<{ text: string }> };
      if (call.stopped) throw new PromptToolError(call.stopped);
      const { text } = messages.at(-1)!;
      if (!isText(text)) throw new PromptToolError("empty_answer");
      return text;
    } catch (error) {
      // An interrupt on its way up (the tool runs again on resume), or the caller's own abort.
      if (isBubbleUp(error) || config?.signal?.aborted) throw error;
      let cause: unknown = error;
      while (MiddlewareError.isInstance(cause)) cause = cause.cause;
      // Refused, whatever one of the prompt's own middleware made of it, or of a model that is not there.
      const refused = call.stopped ?? call.refused;
      const { reason, errorClass } = refused ? new PromptToolError(refused) : (cause as Error | null)?.name === "PromptToolError" ? (cause as PromptToolError) : new PromptToolError("call_failed", classifyError(cause));
      const acted = call.acted !== false;
      sayFailed(ap, name, spec, reason, { acted, ...(errorClass ? { errorClass } : {}), ...(reason === "caller_model_unknown" ? on?.why : {}) });
      return refusal(name, reason, config?.toolCall?.id, acted);
    }
  };
  return tool(run as never, { name, description: spec.description, schema: schema as never, ...(spec.returnDirect ? { returnDirect: true } : {}) }) as unknown as ClientTool;
}
