---
id: anthropic-ts
framework: anthropic
name: Anthropic client (@anthropic-ai/sdk)
language: typescript
kind: adapter
adapter: anthropic-ts
aliases:
  - anthropic
packages:
  - "@anthropic-ai/sdk"
hookPoint: "client proxy: every Messages call"
runRef: inside ap.run(input, (run) => …), read run.runRef after the call
streaming: "create({ stream: true }) inside ap.run."
files:
  - role: root
    path: ts/root/airprompter.ts
    title: src/airprompter.ts (the composition root)
  - role: before
    path: ts/anthropic-ts/reply.before.ts
    title: before
  - role: after
    path: ts/anthropic-ts/reply.ts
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
  - sdk-typescript/packages/sdk/src/frameworks/anthropic.ts
docs:
  - sdk-typescript/README.md#use-with-your-framework
related:
  - openai-ts
  - anthropic-py
verifiedAgainst:
  - The SDK's own adapter source and README (no @anthropic-ai/sdk API is imported)
---

## Summary

instrument(ap, new Anthropic(), { slot }) puts the approved text in `system`, the release's model and sealed settings on every Messages call, and measures each into the run.

## The framework's seam

The Anthropic client's messages.create. The adapter is a proxy over the client you construct.

## Steps

1. Install the SDK pinned exactly beside `@anthropic-ai/sdk`.
2. Instrument the client once with its slot and inject it.
3. Call it inside `ap.run(...)`; read `run.runRef` after the call.
4. A Bedrock or Vertex id, or a gateway alias, needs `modelFor`.
5. With a slot, stream with `create({ stream: true })`; `messages.stream()` passes through unmeasured.

## Traps

- The approved text replaces `system` whole: your own system blocks and their cache_control do not go out.
- A client sending anthropic-version 2026-10-21 or later refuses sampling parameters: the sealed temperature and top-p are left off and logged (adapter_inference_unsupported, reason client).
