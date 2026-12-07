---
id: openai-py
framework: openai
name: OpenAI client (openai)
language: python
kind: adapter
adapter: openai-py
aliases:
  - openai
packages:
  - openai
hookPoint: "client proxy: every Chat Completions and Responses call, sync and async"
runRef: "with ap.run(...) as run: read run.run_ref after the call"
streaming: create(stream=True) inside `with ap.run(...)`, iterated there.
files:
  - role: root
    path: py/root/airprompter_root.py
    title: app/airprompter_root.py (the composition root)
  - role: before
    path: py/openai-py/reply_before.py
    title: before
  - role: after
    path: py/openai-py/reply.py
    title: after
rules:
  - sdk.root-pinned
  - sdk.start-once
  - sdk.no-start-per-request
  - sdk.no-key-literal
  - sdk.key-not-logged
  - sdk.run-ref-server-side
  - sdk.feedback-no-ratings-or-text
  - sdk.pin-exact
  - sdk.one-version
  - hygiene.no-inline-prompt
  - sdk.stream-inside-run
citations:
  - sdk-python/README.md#use-with-your-framework
  - sdk-python/packages/agent/src/airprompter_agent/frameworks/openai.py
docs:
  - sdk-python/README.md#use-with-your-framework
  - sdk-python/README.md#quick-start
related:
  - anthropic-py
  - litellm-py
  - openai-ts
verifiedAgainst:
  - The SDK's own adapter source and README
---

## Summary

instrument(OpenAI(), ap, slot=...) (or AsyncOpenAI) puts the approved instructions, the release's model and sealed settings on every Chat Completions and Responses call, measured into the run.

## The framework's seam

The OpenAI client: chat.completions.create and responses.create, sync and async.

## Steps

1. Install `airprompter-agent[openai]` pinned exactly.
2. Instrument the client once with its slot and inject it.
3. Call it inside `with ap.run(subject=user_id) as run:` (or `async with`); read `run.run_ref` after the call.
4. Another model id needs `model_for=`.
5. With a slot, stream with `create(stream=True)` inside the block.

## Traps

- `slot=` (singular).
- A `.stream()` helper passes through unmeasured.
- An instrumented AsyncOpenAI places with place_async.
