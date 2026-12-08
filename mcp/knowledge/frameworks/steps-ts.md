---
id: steps-ts
framework: steps
name: No-code automation steps (Zapier, n8n core)
language: typescript
kind: adapter
adapter: steps-ts
aliases:
  - zapier
  - n8n
packages: []
hookPoint: "a no-code automation step (Zapier, n8n): Get prompt, Report run"
runRef: Get Prompt's Run Reference output
streaming: "Not applicable: one invocation per step."
files:
  - role: after
    path: ts/steps-ts/step.ts
    title: "a step: get the prompt, report the run"
rules:
  - sdk.no-key-literal
  - sdk.key-not-logged
  - sdk.pin-exact
citations:
  - sdk-typescript/packages/sdk/src/frameworks/steps/index.ts
  - integrations/zapier/
  - integrations/n8n/
  - examples/README.md#no-code-platforms
docs:
  - examples/README.md#no-code-platforms
  - docs/telemetry.md#a-run-reported-by-a-later-step-reportrun
related: []
verifiedAgainst:
  - The SDK's own steps core (no third-party framework API)
---

## Summary

createAutomationClient for a no-code step that runs once per invocation: Get prompt (a signed copy kept in the platform's own storage), then Report run once. The core of the Zapier app and the n8n nodes.

## The framework's seam

A platform step with no warm process: the platform's own key-value storage holds the signed copy (a KvStore or a ReleaseDatastore).

## Steps

1. Use the Zapier app or the n8n nodes in integrations/ if you are on those platforms; use this core only to build a step for another platform.
2. Give the client the platform's storage through kvAutomationDatastore(...).
3. getPrompt({ slot, variables, subject }) → run served.prompt on served.model in the platform's AI step → reportRun({ runRef, inputTokens, outputTokens }) once.
4. A later thumbs goes through rateRun with the same runRef.

## Traps

- Outside the 1.0 promise for now; TypeScript only.
- MemoryKvStore keeps nothing between invocations: a real step uses the platform's storage.
