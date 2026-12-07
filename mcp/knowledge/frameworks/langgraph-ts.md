---
id: langgraph-ts
framework: langgraph
name: LangGraph (a hand-built graph)
language: typescript
kind: adapter
adapter: langgraph-ts
aliases:
  - langgraph
  - lang graph
packages:
  - "@langchain/langgraph"
hookPoint: a wrapped chat model in the graph's nodes; ap.run around graph.invoke
runRef: run.runRef of the run you opened with ap.openRun (or ap.run)
streaming: graph.stream(...) inside ap.run, read to the end there; `messages` mode streams the bare model's tokens.
files:
  - role: root
    path: ts/root/airprompter.ts
    title: src/airprompter.ts (the composition root)
  - role: before
    path: ts/langgraph-ts/graph.before.ts
    title: before
  - role: after
    path: ts/langgraph-ts/graph.ts
    title: src/graph.ts (after)
  - role: after
    path: ts/langgraph-ts/service.ts
    title: src/service.ts (runs, interrupts, streaming)
  - role: main
    path: ts/langgraph-ts/main.ts
    title: src/main.ts (production entry)
  - role: main
    path: ts/root/lifecycle.ts
    title: src/lifecycle.ts (one shutdown path)
  - role: test
    path: ts/langgraph-ts/graph.test.ts
    title: test/graph.test.ts (fake control plane)
rules:
  - sdk.root-pinned
  - sdk.start-once
  - sdk.no-start-per-request
  - sdk.no-instanceof-errors
  - sdk.open-union-default
  - sdk.no-key-literal
  - sdk.key-not-logged
  - sdk.run-ref-server-side
  - sdk.feedback-no-ratings-or-text
  - sdk.pin-exact
  - sdk.one-version
  - hygiene.no-inline-prompt
  - hygiene.no-prompt-in-state
  - langgraph.inject-through-context
citations:
  - sdk-typescript/README.md#langgraph
  - sdk-typescript/packages/sdk/src/frameworks/langgraph.ts
  - examples/langgraph-typescript/agent.ts
  - examples/langgraph-typescript/README.md#make-it-your-agent
docs:
  - sdk-typescript/README.md#langgraph
  - sdk-typescript/README.md#runs
related:
  - langchain-ts
  - langgraph-py
verifiedAgainst:
  - "sdk-typescript/package-lock.json pins (the versions CI tests): @langchain/langgraph@1.7.5 (StateGraph(fields, contextSchema), Annotation, MessagesAnnotation, Command, interrupt, MemorySaver, START, END, getConfig; @langchain/langgraph/prebuilt ToolNode, toolsCondition; the run config's `context`)"
---

## Summary

A graph wired by hand has no middleware list, so AirPrompter is its chat model: wrap the model your nodes call with airprompterChatModel, slots keyed by node name, and put ap.run around graph.invoke so the request is one run.

## The framework's seam

new StateGraph(stateSchema, contextSchema) with nodes `(state, config) => update`; per-request data (clients, the user) goes in invoke's `context` and is read from `config.context` — runtime only, never checkpointed. compile({ checkpointer }) persists state per `configurable.thread_id`. `interrupt(...)` pauses; `new Command({ resume })` continues. graph.stream returns before the graph runs.

## Steps

1. Install the SDK pinned exactly beside `@langchain/core` (and `langchain` when the release's model must be built with initChatModel).
2. Start `ap` once in the composition root and pass it to the function that builds the graph.
3. Wrap the chat model the nodes call: `airprompterChatModel(ap, { slots: { agent: "support.reply" } }, new ChatOpenAI({ model }))`. Note the argument order: options, then the base model (Python is model, then slots). Call `.bindTools(tools)` on the wrapper, as before.
4. Key `slots` by node name (the node is the run's step); an unmapped node passes through on your own prompt. `default` covers the rest.
5. Put per-request clients and the user's id in LangGraph's `context` (a context schema), not in state; keep only ids (never prompt text or a client) in checkpointed state.
6. Wrap each request: `await ap.run({ subject: userId, conversationId: threadId }, () => graph.invoke(input, { configurable: { thread_id }, context }))`. With no run open, each model call is its own one-call run (logged once as run_scope_missing).
7. A graph that interrupts owns its run: `const run = ap.openRun(input)`, `await ap.withRun(run, () => graph.invoke(...))`, then `run.end()`, or on `__interrupt__` keep `run.runRef` and `run.end({ interrupted: true })`. Resume with `ap.openRun({ ...input, resume: savedRef })` around `graph.invoke(new Command({ resume }), config)` and end that run.
8. Stream inside the run: `graph.stream` returns before the graph runs, so read it all inside `ap.run`.
9. For a langgraph.json deployment (LangGraph Platform), export the compiled graph from a module that builds it with the `ap` your server started; the graph factory is the same function the tests call.

## Traps

- Argument order differs by language: TypeScript `airprompterChatModel(ap, options, baseModel)`, Python `airprompter_chat_model(ap, model, slots=...)`.
- `slots` maps NODE names here (LangChain's middleware maps agent names).
- A hand-built graph gives the model no tool hook: tools are counted from the ToolMessages after the last AI message a call receives, once per tool_call_id; a tool batch no model call follows is not counted.
- In `messages` stream mode the tokens are the bare model's.
- AirPrompter writes nothing into graph state; the system message goes to the provider only.
- After the idle sweep, or on another host, a resume is a new run on the same subject.
