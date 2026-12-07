---
id: ai-sdk-ts
framework: ai-sdk
name: Vercel AI SDK (ai)
language: typescript
kind: adapter
adapter: ai-sdk-ts
aliases:
  - vercel ai
  - ai sdk
  - ai-sdk
packages:
  - ai
hookPoint: language-model middleware in wrapLanguageModel
runRef: inside ap.run(input, (run) => …), read run.runRef after the call
streaming: streamText inside ap.run, reading textStream (or the full stream) to the end there.
files:
  - role: root
    path: ts/root/airprompter.ts
    title: src/airprompter.ts (the composition root)
  - role: before
    path: ts/ai-sdk-ts/reply.before.ts
    title: before
  - role: after
    path: ts/ai-sdk-ts/reply.ts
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
  - sdk.stream-inside-run
  - ai-sdk.telemetry-content-off
  - ai-sdk.no-experimental-telemetry
citations:
  - sdk-typescript/README.md#use-with-your-framework
  - sdk-typescript/packages/sdk/src/frameworks/ai-sdk.ts
  - examples/ai-sdk/agent.ts
  - examples/ai-sdk/README.md#make-it-your-agent
docs:
  - sdk-typescript/README.md#use-with-your-framework
  - examples/ai-sdk/README.md#make-it-your-agent
related:
  - openai-ts
verifiedAgainst:
  - "sdk-typescript/package-lock.json pins (the versions CI tests): ai@7.0.183 (wrapLanguageModel, generateText, streamText, ToolLoopAgent exports; `telemetry` option with recordInputs/recordOutputs 'Enabled by default'; experimental_telemetry marked deprecated)"
---

## Summary

airprompterMiddleware(ap, { slot }) in wrapLanguageModel: one middleware covers every provider the AI SDK does, placing the approved text, model and settings and measuring each call.

## The framework's seam

wrapLanguageModel({ model, middleware }) with a language-model middleware (transformParams, wrapGenerate, wrapStream). Telemetry is the `telemetry` call option (experimental_telemetry is its deprecated alias); its recordInputs and recordOutputs are on by default. ToolLoopAgent takes prepareCall and runtimeContext.

## Steps

1. Install the SDK pinned exactly beside `ai` (the middleware is structural; it works on AI SDK 5 to 7).
2. Wrap your provider model once: `wrapLanguageModel({ model: openai("gpt-5-mini"), middleware: airprompterMiddleware(ap, { slot }) })`, and inject the base model so tests can pass a mock.
3. Call generateText / streamText inside `ap.run(...)`; with no run open each call is a one-call run.
4. Consume a streamText stream inside the run: streamText returns before the model is called.
5. If you turn on AI SDK telemetry, set `recordInputs: false` and `recordOutputs: false`, so the approved text and user content stay out of your traces.
6. On AI SDK 6, pass `version: "v3"` so the middleware's type matches that release; AI SDK 5 and 7 take the default.

## Traps

- `slot` (singular).
- The middleware wraps the model, not the tools: a run row counts no tool calls and says so.
- `experimental_telemetry` is deprecated in AI SDK 7: use `telemetry`.
- A reasoning effort is a provider option the SDK cannot name for every provider: reported, not sent.
