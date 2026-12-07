---
id: anthropic-py
framework: anthropic
name: Anthropic client (anthropic)
language: python
kind: adapter
adapter: anthropic-py
aliases:
  - anthropic
packages:
  - anthropic
hookPoint: "client proxy: every Messages call, sync and async"
runRef: "with ap.run(...) as run: read run.run_ref after the call"
streaming: create(stream=True) inside the run.
files:
  - role: root
    path: py/root/airprompter_root.py
    title: app/airprompter_root.py (the composition root)
  - role: before
    path: py/anthropic-py/reply_before.py
    title: before
  - role: after
    path: py/anthropic-py/reply.py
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
  - sdk-python/packages/agent/src/airprompter_agent/frameworks/anthropic.py
  - examples/python-worker/worker.py
docs:
  - sdk-python/README.md#use-with-your-framework
related:
  - openai-py
  - anthropic-ts
verifiedAgainst:
  - The SDK's own adapter source and README
---

## Summary

instrument(Anthropic(), ap, slot=...) (or AsyncAnthropic) puts the approved text in `system`, the release's model and sealed settings on every Messages call, measured into the run.

## The framework's seam

The Anthropic client's messages.create, sync and async.

## Steps

1. Install `airprompter-agent[anthropic]` pinned exactly.
2. Instrument the client once with its slot and inject it.
3. Call it inside `with ap.run(...) as run:`.
4. A Bedrock or Vertex id needs `model_for=`.

## Traps

- The approved text replaces `system` whole.
- messages.stream() passes through unmeasured; use create(stream=True).
