---
id: openai-ts
framework: openai
name: OpenAI client (openai)
language: typescript
kind: adapter
adapter: openai-ts
aliases:
  - openai
packages:
  - openai
hookPoint: "client proxy: every Chat Completions and Responses call"
runRef: inside ap.run(input, (run) => …), read run.runRef after the call
streaming: "create({ stream: true }) inside ap.run, read there; .stream() helpers pass through unmeasured."
files:
  - role: root
    path: ts/root/airprompter.ts
    title: src/airprompter.ts (the composition root)
  - role: before
    path: ts/openai-ts/reply.before.ts
    title: before
  - role: after
    path: ts/openai-ts/reply.ts
    title: after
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
  - sdk.stream-inside-run
citations:
  - sdk-typescript/README.md#use-with-your-framework
  - sdk-typescript/packages/sdk/src/frameworks/openai.ts
docs:
  - sdk-typescript/README.md#use-with-your-framework
  - sdk-typescript/README.md#quick-start
related:
  - anthropic-ts
  - ai-sdk-ts
  - openai-py
verifiedAgainst:
  - The SDK's own adapter source and README (the adapter reads the client's documented request and response shapes; it imports no openai API)
---

## Summary

instrument(new OpenAI(), ap, { slot }) puts the approved instructions, the release's model and sealed settings on every Chat Completions and Responses call, and measures each into the run.

## The framework's seam

The OpenAI client itself: chat.completions.create and responses.create. The adapter is a proxy over the client you construct; the `openai` package is never imported by the SDK.

## Steps

1. Install the SDK pinned exactly beside `openai`.
2. Instrument the client once where you build it, with the slot it serves, and inject the instrumented client.
3. Call it inside `ap.run({ subject }, (run) => …)`: every call in the function joins one run; read `run.runRef` after the call.
4. Name the release's model (or none) on the call; another id (an Azure deployment, a gateway alias) needs `modelFor`, or the slot declines (model_unresolved) and your call goes out as written.
5. With a slot, stream with `create({ stream: true })` inside the run; a `.stream()` helper answers synchronously and passes through unmeasured.

## Traps

- `slot` (singular) here; framework middlewares take `slots`.
- Without a slot the client only measures, inside `ap.attribute(rendered, fn)`.
- Instrumenting a client twice is once: the first slot stays.
