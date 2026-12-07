---
id: claude-agent-sdk-ts
framework: claude-agent-sdk
name: Claude Agent SDK (@anthropic-ai/claude-agent-sdk)
language: typescript
kind: fallback
aliases:
  - claude agent sdk
  - claude-agent-sdk
packages:
  - "@anthropic-ai/claude-agent-sdk"
hookPoint: "no adapter: instrument the client underneath, or place the slot by hand at the framework's instructions seam"
runRef: inside ap.run, read the run's reference after the call
streaming: "query(...) is an async iterator: read it to the end inside ap.run."
files:
  - role: root
    path: ts/root/airprompter.ts
    title: src/airprompter.ts (the composition root)
  - role: after
    path: ts/fallback-ts/framework-seam.ts
    title: place by hand at the framework's instructions seam
  - role: after
    path: ts/fallback-ts/client.ts
    title: or instrument the client the framework calls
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
citations:
  - CONTRIBUTING.md#adding-a-framework-adapter
  - sdk-typescript/packages/sdk/src/frameworks/contract.ts
  - sdk-python/packages/agent/src/airprompter_agent/frameworks/contract.py
docs:
  - CONTRIBUTING.md#adding-a-framework-adapter
  - sdk-typescript/README.md#runs
related:
  - claude-agent-sdk-py
  - anthropic-ts
verifiedAgainst:
  - "downloaded with pip download / npm pack --no-deps on 2026-12-07 and read, not run: @anthropic-ai/claude-agent-sdk@0.3.337 (sdk.d.ts: query(), Options.systemPrompt, SDKResultMessage)"
---

## Summary

No AirPrompter adapter yet. Place the slot by hand and pass the approved text as the query's systemPrompt option, then record the result message's usage.

## The framework's seam

query({ prompt, options }) with `options.systemPrompt` (a string, a list, or a preset object) and `options.model`. The SDK drives the Claude Code runtime, not an Anthropic client you construct, so client instrumentation does not apply; the result message carries usage.

## Steps

1. There is no AirPrompter adapter for this framework yet, and none is invented here.
2. If the framework lets you hand it the OpenAI or Anthropic client it calls, instrument that client with a slot (@airprompter/agent-sdk/frameworks/openai or /anthropic) and run the framework inside ap.run: every model call is placed and measured.
3. Otherwise place by hand at the framework's instructions seam: inside ap.run, `const placed = await run.place(slot)`; when placed.kind is "approved", pass placed.instructions and placed.model to the framework, then `run.recordModelCall(slot, { model: placed.model, latencyMs, usage })`; otherwise run your own prompt and model unchanged.
4. To write a real adapter, read the adapter contract (@airprompter/agent-sdk/frameworks/contract) and the CONTRIBUTING checklist.

## Traps

- A resumed session keeps the system prompt of its first request: place once per session, not per turn.
