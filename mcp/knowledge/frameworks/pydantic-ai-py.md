---
id: pydantic-ai-py
framework: pydantic-ai
name: Pydantic AI
language: python
kind: adapter
adapter: pydantic-ai-py
aliases:
  - pydantic ai
  - pydantic-ai
  - pydanticai
packages:
  - pydantic-ai-slim
  - pydantic-ai
  - pydantic_ai
hookPoint: a capability in Agent(capabilities=[...])
runRef: "each response's metadata: result.response.metadata[\"airprompter_run_ref\"]"
streaming: agent.run_stream(...) inside `with ap.run(...)`; its final response carries no reference, so read run.run_ref.
files:
  - role: root
    path: py/root/airprompter_root.py
    title: app/airprompter_root.py (the composition root)
  - role: before
    path: py/pydantic-ai-py/agent_before.py
    title: before
  - role: after
    path: py/pydantic-ai-py/agent.py
    title: after
  - role: test
    path: py/pydantic-ai-py/test_agent.py
    title: "a test with AirPrompter offline (nothing served: your own prompt runs)"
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
  - pydantic-ai.instructions-not-system-prompt
citations:
  - sdk-python/README.md#pydantic-ai
  - sdk-python/packages/agent/src/airprompter_agent/frameworks/pydantic_ai.py
  - examples/pydantic-ai-python/agent.py
docs:
  - sdk-python/README.md#pydantic-ai
related: []
verifiedAgainst:
  - "conformance/frameworks/pins.mjs py pins (the versions CI tests): pydantic-ai-slim==2.65.0 (Agent parameters instructions, system_prompt, deps_type, name, capabilities; Agent.instructions and Agent.system_prompt decorators; Agent.instrument_all(InstrumentationSettings | bool); InstrumentationSettings(include_content=); pydantic_ai.models.test.TestModel)"
---

## Summary

One capability, AirPrompter(ap, slots=..., input=...), in Agent(capabilities=[...]): each agent.run is one run on the approved instructions, model and settings; the run reference rides on each response's metadata.

## The framework's seam

Agent(model, name=, deps_type=, instructions=, system_prompt=, capabilities=); @agent.instructions functions run per request (preferred over system_prompt, which stays in message history). Dependencies travel in `deps` and are read from RunContext. Agent.instrument_all(InstrumentationSettings(include_content=False)) keeps content out of OpenTelemetry.

## Steps

1. Install `airprompter-agent[pydantic-ai]` pinned exactly, plus your provider's extra (`pydantic-ai-slim[openai]`).
2. Add `AirPrompter(ap, slots="support.reply", input=lambda ctx: RunInput(subject=ctx.deps.user_id))` to `capabilities=`.
3. Put the user and clients in `deps`, not module globals.
4. Use `instructions=` (or @agent.instructions) for your own fallback text, not `system_prompt=`.
5. Read `result.response.metadata["airprompter_run_ref"]`; after run_stream read `run.run_ref` inside `with ap.run(...)`.
6. If you instrument Pydantic AI with OpenTelemetry, use InstrumentationSettings(include_content=False).

## Traps

- Durable execution (Temporal, DBOS, Prefect) is not supported: the capability does nothing there and logs durable_execution_unsupported.
- A FallbackModel candidate gets your own request, unmeasured.
- A history you save holds the approved text (Pydantic AI renders it into ModelRequest.instructions): your record, in your process.
