---
id: langchain-py
framework: langchain
name: LangChain (create_agent)
language: python
kind: adapter
adapter: langchain-py
aliases:
  - langchain
  - lang chain
packages:
  - langchain
hookPoint: create_agent middleware, listed last
runRef: "the agent's result: result[\"airprompter_run_ref\"]"
streaming: "`agent.stream(...)` / `astream(...)` inside `with ap.run(...)` joins that run; read the whole stream inside the block."
files:
  - role: root
    path: py/root/airprompter_root.py
    title: app/airprompter_root.py (the composition root)
  - role: root
    path: py/root/airprompter_dev.py
    title: app/airprompter_dev.py (the local loop's root; only the dev entry imports it)
  - role: before
    path: py/langchain-py/agent_before.py
    title: before
  - role: after
    path: py/langchain-py/agent.py
    title: app/agent.py (after)
  - role: main
    path: py/langchain-py/main.py
    title: app/main.py (production entry)
  - role: main
    path: py/langchain-py/dev.py
    title: app/dev.py (dev entry)
  - role: test
    path: py/langchain-py/test_agent.py
    title: tests/test_agent.py (offline)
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
  - langchain.middleware-last
  - hygiene.one-source-of-truth
citations:
  - sdk-python/README.md#langchain
  - sdk-python/packages/agent/src/airprompter_agent/frameworks/langchain.py
  - examples/langchain-python/agent.py
  - examples/langchain-python/README.md#make-it-your-agent
  - docs/telemetry.md#rate-a-run
docs:
  - sdk-python/README.md#langchain
  - sdk-python/README.md#one-request-one-run
  - examples/langchain-python/README.md#make-it-your-agent
related:
  - langgraph-py
  - langchain-ts
verifiedAgainst:
  - "conformance/frameworks/pins.mjs py pins (the versions CI tests): langchain==1.4.8 (create_agent parameters model, tools, system_prompt, middleware, state_schema, context_schema, checkpointer, name; langchain.agents.middleware AgentMiddleware, dynamic_prompt, before_model, after_model, wrap_model_call, ModelFallbackMiddleware, HumanInTheLoopMiddleware; ModelRequest.override), langchain-core==1.7.4"
---

## Summary

One middleware in create_agent's middleware list, listed last. Each agent.invoke is one run on the approved prompt, the release's model and its sealed settings, however many model and tool calls it makes.

## The framework's seam

LangChain 1.x: create_agent(model, tools, system_prompt=, middleware=, context_schema=, state_schema=, checkpointer=, name=). Middleware hooks: before_agent, before_model, wrap_model_call, wrap_tool_call, after_model, after_agent (decorators @before_model, @after_model, @wrap_model_call, @dynamic_prompt). Per-request data goes in invoke(..., context=...), read as runtime.context.

## Steps

1. Install `airprompter-agent[langchain]` pinned exactly (`==`).
2. Start `ap` once in the composition root (app/airprompter_root.py) and pass it to the function that builds the agent.
3. Add `airprompter(ap, slots="support.reply")` as the LAST entry of `middleware=`. The first entry is outermost: listed before ModelFallbackMiddleware, a fallback model would receive the approved text.
4. Give the agent a `name=`: the step on the run's rows, and the key of a `slots` map.
5. Pass the run's input in `context={"airprompter": {"subject": user_id, "tags": ..., "variables": ...}}`, or `input=lambda context, state: RunInput(...)`, read again before each model call.
6. Read `result["airprompter_run_ref"]`, keep it on your server, and send `ap.feedback(ref, thumbs="up")` when the user rates the answer.
7. Use `ainvoke` when a variable source is a coroutine: sync `invoke` runs sync sources only.
8. Call `ap.stop()` before the process exits (atexit, your server's shutdown hook).

## Traps

- Python takes keyword arguments: `airprompter(ap, slots=..., input=..., model_for=...)`.
- Listed before ModelFallbackMiddleware, the fallback model would get the approved text: keep AirPrompter last.
- A provider error is raised as is (LangChain does not wrap it in Python) and reaches the row when the idle sweep ends the run.
- Interrupts: a pause and a resume in the same process are one run; after the idle sweep or on another host the resume is a new run on the same subject.
- The middleware writes only `airprompter_run_ref` into graph state. Keep prompt text and clients out of state.
- One source of truth: no LangSmith `pull_prompt` / hub prompt beside the SDK.
