---
id: google-adk-py
framework: google-adk
name: Google Agent Development Kit (google-adk)
language: python
kind: fallback
aliases:
  - google adk
  - adk
packages:
  - google-adk
  - google.adk
hookPoint: "no adapter: instrument the client underneath, or place the slot by hand at the framework's instructions seam"
runRef: inside ap.run, read the run's reference after the call
streaming: "Not covered: read the runner's events to the end inside the run."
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
  - "downloaded with pip download / npm pack --no-deps on 2026-12-07 and read, not run: google-adk 2.16.0 (agents/llm_agent.py LlmAgent.instruction: str | InstructionProvider, before_model_callback)"
---

## Summary

No AirPrompter adapter yet. LlmAgent takes `instruction` (a string or an InstructionProvider function) and a before_model_callback: place the slot in the run and return the approved text from the instruction provider.

## The framework's seam

LlmAgent(instruction=str | InstructionProvider, before_model_callback=..., model=...).

## Steps

1. There is no AirPrompter adapter for this framework yet, and none is invented here.
2. If the framework lets you hand it the OpenAI or Anthropic client it calls, instrument that client with a slot (airprompter_agent.frameworks.openai / .anthropic / .litellm) and run the framework inside `with ap.run(...)`.
3. Otherwise place by hand at the framework's instructions seam: inside `with ap.run(...) as run`, `placed = run.place(slot)`; when placed.kind == "approved" pass placed.instructions and placed.model to the framework, then `run.record_model_call(slot, model=placed.model, latency_ms=..., usage=normalize_usage(result))`; otherwise run your own prompt and model unchanged.
4. To write a real adapter, read the adapter contract (airprompter_agent.frameworks.contract) and the CONTRIBUTING checklist.

## Traps

- None known.
