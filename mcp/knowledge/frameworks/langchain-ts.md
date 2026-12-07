---
id: langchain-ts
framework: langchain
name: LangChain (createAgent)
language: typescript
kind: adapter
adapter: langchain-ts
aliases:
  - langchain
  - lang chain
packages:
  - langchain
hookPoint: createAgent middleware, listed last
runRef: "the agent's result: result.airprompter_run_ref"
streaming: "`agent.stream(...)` inside `ap.run(...)` joins that run; consume the stream inside it. Outside a run each agent invocation is its own run, opened and ended by the middleware's hooks."
files:
  - role: root
    path: ts/root/airprompter.ts
    title: src/airprompter.ts (the composition root)
  - role: root
    path: ts/root/airprompter.dev.ts
    title: src/airprompter.dev.ts (the local loop's root; only the dev entry imports it)
  - role: before
    path: ts/langchain-ts/agent.before.ts
    title: before
  - role: after
    path: ts/langchain-ts/agent.ts
    title: src/agent.ts (after)
  - role: after
    path: ts/langchain-ts/app.ts
    title: src/app.ts
  - role: main
    path: ts/langchain-ts/main.ts
    title: src/main.ts (production entry)
  - role: main
    path: ts/langchain-ts/dev.ts
    title: src/dev.ts (dev entry)
  - role: main
    path: ts/root/lifecycle.ts
    title: src/lifecycle.ts (one shutdown path)
  - role: test
    path: ts/langchain-ts/agent.test.ts
    title: test/agent.test.ts (fake control plane)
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
  - langchain.middleware-last
  - hygiene.one-source-of-truth
citations:
  - sdk-typescript/README.md#langchain
  - sdk-typescript/packages/sdk/src/frameworks/langchain.ts
  - examples/langchain-typescript/agent.ts
  - examples/langchain-typescript/README.md#make-it-your-agent
  - docs/telemetry.md#rate-a-run
docs:
  - sdk-typescript/README.md#langchain
  - sdk-typescript/README.md#runs
  - examples/langchain-typescript/README.md#make-it-your-agent
related:
  - langgraph-ts
  - langchain-py
verifiedAgainst:
  - "sdk-typescript/package-lock.json pins (the versions CI tests): langchain@1.6.8 (createAgent, createMiddleware, modelFallbackMiddleware, dynamicSystemPromptMiddleware exports; contextSchema, checkpointer, systemPrompt options; beforeAgent/beforeModel/wrapModelCall/wrapToolCall/afterModel/afterAgent hooks), @langchain/core@1.5.1"
---

## Summary

One middleware in createAgent's middleware list, listed last. The agent then runs on the approved prompt, the release's model and its sealed settings, and one request (every model call and tool in it) is one run.

## The framework's seam

LangChain 1.x agents are createAgent({ model, tools, systemPrompt, middleware, contextSchema, checkpointer }). Middleware is the seam: hooks beforeAgent, beforeModel, wrapModelCall, wrapToolCall, afterModel, afterAgent. AirPrompter's middleware uses them; per-request data goes in invoke's `context` (runtime context, not state).

## Steps

1. Install the SDK pinned exactly beside the framework peers (`langchain`, `@langchain/core`, `zod`).
2. Start `ap` once in the composition root (src/airprompter.ts) and pass it to the function that builds the agent; the agent module never starts or imports the agent itself.
3. Add `airprompter(ap, { slots: "support.reply" })` as the LAST entry of `middleware`. The list runs outermost first: anything after it (a fallback model, another middleware) would see the approved text and could send it to a model the release did not pin.
4. Give the agent a `name`: it is the step on the run's rows, and the key of a `slots` map when one middleware serves several agents.
5. Pass the run's input in `context`: `agent.invoke({ messages }, { context: { airprompter: { subject: userId, tags, variables } } })`. The subject keeps each user on one version; without it the thread_id, then the run id, stands in.
6. Read the run reference from the result (`result.airprompter_run_ref`), keep it on your server beside the answer, and send `ap.feedback(runRef, { thumbs })` when the user rates it.
7. To build the run input from your own context or state, pass `input: (context, state) => ({ subject: context.userId })` and list those keys in `contextSchema` / `stateSchema` (LangChain hands a middleware only the keys it declares).
8. Call `await ap.stop()` on shutdown.

## Traps

- TypeScript takes `slots` (one slot or a map by agent name); the direct-client adapters and the AI SDK take `slot`.
- A middleware after AirPrompter's (e.g. modelFallbackMiddleware) receives the approved text: keep AirPrompter last. Nothing enforces it for you.
- With any wrapModelCall middleware, LangChain wraps a thrown provider error in MiddlewareError; the provider's error is `e.cause`.
- A thrown model error reaches the console after the idle sweep (runIdleTimeoutMs, default 15 minutes): LangChain has no hook after one.
- Interrupts: a resume in the same process is the same run; after the idle sweep or on another host it is a new run that keeps its arm only if you pass the same `context`.
- The middleware writes only `airprompter_run_ref` into graph state (ids only). Never put prompt text or a client into state yourself.
- One source of truth: do not also pull the prompt from LangSmith's hub (pullPrompt) beside the SDK.
