---
id: mastra-ts
framework: mastra
name: Mastra (@mastra/core)
language: typescript
kind: adapter
adapter: mastra-ts
aliases:
  - mastra
packages:
  - "@mastra/core"
hookPoint: one processor, first in inputProcessors and in outputProcessors
runRef: requestContext.get("airprompter.runRef") after agent.generate
streaming: agent.stream(...) inside ap.run, consumed there; outside a run, a stream you break out of early still finishes the run.
files:
  - role: root
    path: ts/root/airprompter.ts
    title: src/airprompter.ts (the composition root)
  - role: before
    path: ts/mastra-ts/agent.before.ts
    title: before
  - role: after
    path: ts/mastra-ts/agent.ts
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
  - mastra.processor-first
  - mastra.processor-both-lists
citations:
  - sdk-typescript/README.md#mastra
  - sdk-typescript/packages/sdk/src/frameworks/mastra.ts
  - examples/mastra/agent.ts
  - examples/mastra/README.md#make-it-your-agent
docs:
  - sdk-typescript/README.md#mastra
related: []
verifiedAgainst:
  - "sdk-typescript/package-lock.json pins (the versions CI tests): @mastra/core@1.86.0 (@mastra/core/agent Agent, @mastra/core/request-context RequestContext)"
---

## Summary

One processor, the same object first in inputProcessors and in outputProcessors: each step runs on the approved text, model and settings, and one generate or stream is one run across steps, tools and sub-agents.

## The framework's seam

new Agent({ id, name, instructions, model, tools, inputProcessors, outputProcessors }); per-request data travels in a RequestContext passed to generate/stream. AirPrompter reads and writes `airprompter.*` keys there.

## Steps

1. Install the SDK pinned exactly beside `@mastra/core`.
2. Create one processor per agent factory: `const p = airprompterProcessor(ap, { slots: "support.reply" })` (or a map by agent id).
3. List the same object FIRST in inputProcessors and in outputProcessors.
4. Per request: `new RequestContext([["airprompter.subject", userId]])`, passed to generate/stream; read `requestContext.get("airprompter.runRef")` after.
5. Give a sub-agent the same processor: it joins the parent's run.

## Traps

- Listed in inputProcessors alone, the run is never ended by a hook; the idle sweep ends it.
- A processor listed before it that adds an untagged system message loses it.
- Reuse a RequestContext for a new request and it opens a new run; give concurrent requests one each.
- Mastra's own snapshot of a suspended run keeps the approved system text in your Mastra storage.
