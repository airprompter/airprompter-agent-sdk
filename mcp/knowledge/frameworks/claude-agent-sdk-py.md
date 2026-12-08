---
id: claude-agent-sdk-py
framework: claude-agent-sdk
name: Claude Agent SDK (claude-agent-sdk)
language: python
kind: fallback
aliases:
  - claude agent sdk
  - claude-agent-sdk
packages:
  - claude-agent-sdk
  - claude_agent_sdk
hookPoint: "no adapter: instrument the client underneath, or place the slot by hand at the framework's instructions seam"
runRef: inside ap.run, read the run's reference after the call
streaming: Iterate query(...) to the end inside `async with ap.run(...)`.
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
  - sdk-python/README.md#one-request-one-run
related:
  - claude-agent-sdk-ts
  - anthropic-py
verifiedAgainst:
  - "downloaded with pip download / npm pack --no-deps on 2026-12-07 and read, not run: claude-agent-sdk 0.2.190 (types.py: ClaudeAgentOptions.system_prompt, ResultMessage.usage; query.py query(); client.py ClaudeSDKClient)"
---

## Summary

No AirPrompter adapter yet. Place the slot by hand and pass the approved text as ClaudeAgentOptions(system_prompt=...), then record the ResultMessage's usage.

## The framework's seam

query(prompt=..., options=ClaudeAgentOptions(system_prompt=..., model=...)) or ClaudeSDKClient. The SDK drives the Claude Code runtime, so client instrumentation does not apply; ResultMessage carries `usage`.

## Steps

1. There is no AirPrompter adapter for this framework yet, and none is invented here.
2. If the framework lets you hand it the OpenAI or Anthropic client it calls, instrument that client with a slot (airprompter_agent.frameworks.openai / .anthropic / .litellm) and run the framework inside `with ap.run(...)`.
3. Otherwise place by hand at the framework's instructions seam: inside `with ap.run(...) as run`, `placed = run.place(slot)`; when placed.kind == "approved" pass placed.instructions and placed.model to the framework, then `run.record_model_call(slot, model=placed.model, latency_ms=..., usage=normalize_usage(result))`; otherwise run your own prompt and model unchanged.
4. To write a real adapter, read the adapter contract (airprompter_agent.frameworks.contract) and the CONTRIBUTING checklist.

## Traps

- A resumed session keeps the system prompt of its first request.
