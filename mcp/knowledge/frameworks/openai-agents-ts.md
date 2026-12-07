---
id: openai-agents-ts
framework: openai-agents
name: OpenAI Agents SDK (@openai/agents)
language: typescript
kind: adapter
adapter: openai-agents-ts
aliases:
  - openai agents
  - agents sdk
  - openai-agents
packages:
  - "@openai/agents"
hookPoint: a governed copy of the agent and every agent it hands off to (wrapped Model)
runRef: inside ap.run(…), the session's runRef after run(…)
streaming: "run(governed, input, { stream: true }) consumed inside ap.run, or returned through heldStream(session, …)."
files:
  - role: root
    path: ts/root/airprompter.ts
    title: src/airprompter.ts (the composition root)
  - role: before
    path: ts/openai-agents-ts/agents.before.ts
    title: before
  - role: after
    path: ts/openai-agents-ts/agents.ts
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
  - openai-agents.govern-before-as-tool
  - openai-agents.trace-sensitive-off
  - hygiene.one-source-of-truth
citations:
  - sdk-typescript/README.md#openai-agents-sdk
  - sdk-typescript/packages/sdk/src/frameworks/openai-agents.ts
  - examples/openai-agents-typescript/agent.ts
docs:
  - sdk-typescript/README.md#openai-agents-sdk
related:
  - openai-agents-py
verifiedAgainst:
  - "sdk-typescript/package-lock.json pins (the versions CI tests): @openai/agents@0.22.0 (Agent, run, Runner, RunState, tool exports; AgentOptions instructions function and prompt; RunConfig traceIncludeSensitiveData, defaulted to true in run.mjs)"
---

## Summary

governAgent(ap, entryAgent, { slots }) returns a governed copy of the agent and every agent it hands off to; run it with your usual runner inside ap.run and one request is one run across agents, tools and handoffs.

## The framework's seam

new Agent({ name, instructions, model, handoffs, tools }); `instructions` may be a function of (runContext, agent). `prompt` (a Responses-hosted prompt) is a second source of truth beside the SDK. Runner / run(agent, input, { stream }); RunConfig.traceIncludeSensitiveData defaults to true. agent.asTool() makes an agent a tool.

## Steps

1. Install the SDK pinned exactly beside `@openai/agents`. Outside the 1.0 promise while @openai/agents is 0.x: pin exactly.
2. Govern the entry agent once, at build time: `governAgent(ap, triage, { slots: { triage: "support.triage", billing: "support.billing" } })`.
3. Give each agent its own `model`; a custom model provider you give your Runner goes in `modelProvider` too.
4. Run the governed copy inside `ap.run(...)`; read the session's `runRef` after the run.
5. Turn tracing's sensitive data off: `new Runner({ traceIncludeSensitiveData: false })` (it defaults to true and records the text sent in its spans).
6. Agents as tools: govern first, then `governed.asTool(...)`. A stream returned out of ap.run goes through `heldStream(session, run(..., { stream: true }))`.

## Traps

- Govern before `.asTool()`: `sub.asTool()` on the original runs ungoverned (logged once as slot_unreached).
- Hosted tools (web search, file search) fire no hook and are not counted.
- Don't also set the agent's `prompt` (a Responses-hosted prompt): two sources of truth.
- Approvals (needsApproval): open the run yourself (openRun/withRun) and keep runRef while interruptions are pending.
