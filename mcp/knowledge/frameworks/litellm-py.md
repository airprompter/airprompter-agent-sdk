---
id: litellm-py
framework: litellm
name: LiteLLM
language: python
kind: adapter
adapter: litellm-py
aliases:
  - litellm
packages:
  - litellm
hookPoint: proxy over litellm.completion / acompletion; a callback for calls outside a run
runRef: "with ap.run(...) as run: read run.run_ref after the call"
streaming: llm.acompletion(..., stream=True) inside `async with ap.run(...)`, iterated there.
files:
  - role: root
    path: py/root/airprompter_root.py
    title: app/airprompter_root.py (the composition root)
  - role: before
    path: py/litellm-py/reply_before.py
    title: before
  - role: after
    path: py/litellm-py/reply.py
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
citations:
  - sdk-python/README.md#litellm
  - sdk-python/packages/agent/src/airprompter_agent/frameworks/litellm.py
docs:
  - sdk-python/README.md#litellm
related: []
verifiedAgainst:
  - "conformance/frameworks/pins.mjs py pins (the versions CI tests): litellm==1.111.0 (completion, acompletion)"
---

## Summary

instrument(ap, litellm, slot=...) wraps completion and acompletion on the module it returns: each call is placed and measured into the open run.

## The framework's seam

litellm.completion / acompletion; LiteLLM callbacks (litellm.callbacks) for calls outside any run.

## Steps

1. Install `airprompter-agent[litellm]` pinned exactly.
2. `llm = instrument(ap, litellm, slot="support.reply")` once; call `llm.completion(...)` inside `with ap.run(...)`.
3. A provider-prefixed id of the release's model (`openai/gpt-5` for `gpt-5`) runs on it; another id needs `model_for=`.
4. For calls you place yourself outside a run, register one AirPrompterLiteLLMCallback per process with `metadata=litellm_metadata(rendered)`.

## Traps

- Only completion/acompletion on the instrumented module are placed: calls on `litellm` itself, a Router or text_completion are not.
- A call with `fallbacks` declines (another model could answer).
- Don't use the callback to measure inside ap.run: LiteLLM logs after the call returns.
