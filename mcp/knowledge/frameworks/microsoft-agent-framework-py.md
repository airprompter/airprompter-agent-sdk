---
id: microsoft-agent-framework-py
framework: microsoft-agent-framework
name: Microsoft Agent Framework (agent-framework)
language: python
kind: fallback
aliases:
  - microsoft agent framework
  - agent framework
packages:
  - agent-framework
  - agent-framework-core
  - agent_framework
hookPoint: "no adapter: instrument the client underneath, or place the slot by hand at the framework's instructions seam"
runRef: inside ap.run, read the run's reference after the call
streaming: Read the run's updates to the end inside the run.
files:
  - role: root
    path: py/root/airprompter_root.py
    title: app/airprompter_root.py (the composition root)
  - role: after
    path: py/fallback-py/framework_seam.py
    title: place by hand at the framework's instructions seam
  - role: after
    path: py/fallback-py/client.py
    title: or instrument the client the framework calls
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
citations:
  - CONTRIBUTING.md#adding-a-framework-adapter
  - sdk-typescript/packages/sdk/src/frameworks/contract.ts
  - sdk-python/packages/agent/src/airprompter_agent/frameworks/contract.py
docs:
  - CONTRIBUTING.md#adding-a-framework-adapter
related: []
verifiedAgainst:
  - "downloaded with pip download / npm pack --no-deps on 2026-12-07 and read, not run: agent-framework-core 1.26.0 (_agents.py Agent(instructions=, middleware=); _middleware.py ChatMiddleware, chat_middleware)"
---

## Summary

No AirPrompter adapter yet. Agent takes `instructions` and a `middleware` list (ChatMiddleware, @chat_middleware): place the slot inside the run and pass the approved text as instructions.

## The framework's seam

Agent(instructions=..., middleware=[...]) with ChatMiddleware / @chat_middleware around each chat call.

## Steps

1. There is no AirPrompter adapter for this framework yet, and none is invented here.
2. If the framework lets you hand it the OpenAI or Anthropic client it calls, instrument that client with a slot (airprompter_agent.frameworks.openai / .anthropic / .litellm) and run the framework inside `with ap.run(...)`.
3. Otherwise place by hand at the framework's instructions seam: inside `with ap.run(...) as run`, `placed = run.place(slot)`; when placed.kind == "approved" pass placed.instructions and placed.model to the framework, then `run.record_model_call(slot, model=placed.model, latency_ms=..., usage=normalize_usage(result))`; otherwise run your own prompt and model unchanged.
4. To write a real adapter, read the adapter contract (airprompter_agent.frameworks.contract) and the CONTRIBUTING checklist.

## Traps

- None known.
