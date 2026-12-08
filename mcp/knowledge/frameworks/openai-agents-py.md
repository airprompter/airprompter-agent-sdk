---
id: openai-agents-py
framework: openai-agents
name: OpenAI Agents SDK (openai-agents)
language: python
kind: adapter
adapter: openai-agents-py
aliases:
  - openai agents
  - agents sdk
  - openai-agents
packages:
  - openai-agents
  - agents
hookPoint: a governed copy of the agent and every agent it hands off to (wrapped Model)
runRef: "with ap.run(...) as run: run.run_ref after Runner.run"
streaming: held_stream(run, Runner.run_streamed(...)) inside `with ap.run(...) as run`, iterated after.
files:
  - role: root
    path: py/root/airprompter_root.py
    title: app/airprompter_root.py (the composition root)
  - role: before
    path: py/openai-agents-py/agents_before.py
    title: before
  - role: after
    path: py/openai-agents-py/support_agents.py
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
  - openai-agents.govern-before-as-tool
  - openai-agents.trace-sensitive-off
  - openai-agents.no-runconfig-model
  - hygiene.one-source-of-truth
citations:
  - sdk-python/README.md#openai-agents-sdk
  - sdk-python/packages/agent/src/airprompter_agent/frameworks/openai_agents.py
  - examples/openai-agents-python/agent.py
docs:
  - sdk-python/README.md#openai-agents-sdk
related:
  - openai-agents-ts
verifiedAgainst:
  - "conformance/frameworks/pins.mjs py pins (the versions CI tests): openai-agents==0.24.0 (Agent fields instructions, prompt; Runner, RunConfig with model and trace_include_sensitive_data defaulting from OPENAI_AGENTS_TRACE_INCLUDE_SENSITIVE_DATA='true'; RunContextWrapper, RunState, ModelSettings)"
---

## Summary

govern_agent(ap, entry_agent, slots=...) returns a governed copy of the agent and every agent it hands off to; run it with Runner inside `with ap.run(...)` and one request is one run.

## The framework's seam

Agent(name=, instructions=, model=, handoffs=, prompt=); instructions may be a function of (RunContextWrapper, agent). Runner.run / run_streamed with RunConfig; RunConfig.model wins over every agent's model. RunConfig.trace_include_sensitive_data defaults to the env var OPENAI_AGENTS_TRACE_INCLUDE_SENSITIVE_DATA, itself defaulting to true.

## Steps

1. Install `airprompter-agent[openai-agents]` pinned exactly. Outside the 1.0 promise while openai-agents is 0.x.
2. Govern the entry agent once: `govern_agent(ap, triage, slots={...})`.
3. Give each agent its own model. Never set `RunConfig(model=...)`: in this SDK it wins over every agent's model, so the wrapped model never runs (ungoverned, unmeasured).
4. Run inside `with ap.run(subject=user_id) as run:` and read `run.run_ref` after Runner.run.
5. Turn tracing's sensitive data off: `RunConfig(trace_include_sensitive_data=False)` or `OPENAI_AGENTS_TRACE_INCLUDE_SENSITIVE_DATA=false`.
6. Streams: `held_stream(run, Runner.run_streamed(...))` inside the block holds the run until the events finish.

## Traps

- RunConfig.model runs ungoverned (TypeScript is the other way round).
- Govern before `.as_tool()`.
- Hosted tools are not counted.
- Don't set the agent's `prompt=` beside the SDK: two sources of truth.
