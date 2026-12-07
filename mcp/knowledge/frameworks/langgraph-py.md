---
id: langgraph-py
framework: langgraph
name: LangGraph (a hand-built graph)
language: python
kind: adapter
adapter: langgraph-py
aliases:
  - langgraph
  - lang graph
packages:
  - langgraph
hookPoint: a wrapped chat model in the graph's nodes; ap.run around graph.invoke
runRef: run.run_ref of the run you opened with ap.open_run (or ap.run)
streaming: graph.stream(...) / astream(...) inside `with ap.run(...)`, read to the end inside the block.
files:
  - role: root
    path: py/root/airprompter_root.py
    title: app/airprompter_root.py (the composition root)
  - role: before
    path: py/langgraph-py/graph_before.py
    title: before
  - role: after
    path: py/langgraph-py/graph.py
    title: app/graph.py (after)
  - role: after
    path: py/langgraph-py/service.py
    title: app/service.py (runs, interrupts, streaming)
  - role: main
    path: py/langgraph-py/main.py
    title: app/main.py (production entry)
  - role: test
    path: py/langgraph-py/test_graph.py
    title: tests/test_graph.py (offline)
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
  - hygiene.no-prompt-in-state
  - langgraph.inject-through-context
citations:
  - sdk-python/README.md#langgraph
  - sdk-python/packages/agent/src/airprompter_agent/frameworks/langgraph.py
  - examples/langgraph-python/agent.py
  - examples/langgraph-python/README.md#make-it-your-agent
docs:
  - sdk-python/README.md#langgraph
  - sdk-python/README.md#one-request-one-run
related:
  - langchain-py
  - langgraph-ts
verifiedAgainst:
  - "conformance/frameworks/pins.mjs py pins (the versions CI tests): langgraph==1.2.19 (StateGraph(state_schema, context_schema, ...), MessagesState, START, END; langgraph.runtime.Runtime; langgraph.types interrupt, Command(resume=); langgraph.checkpoint.memory InMemorySaver; langgraph.prebuilt ToolNode, tools_condition)"
---

## Summary

A graph wired by hand has no middleware list, so AirPrompter is its chat model: wrap the model your nodes call with airprompter_chat_model, slots keyed by node name, and put `with ap.run(...)` around graph.invoke so the request is one run.

## The framework's seam

StateGraph(state_schema, context_schema=...) with nodes `(state, runtime: Runtime[Context])`; per-request data goes in invoke(..., context=...) and is read as runtime.context — never checkpointed. compile(checkpointer=InMemorySaver()) persists state per configurable thread_id. interrupt(...) pauses; Command(resume=...) continues. langgraph.json names graphs for LangGraph Platform (a recommended layout: my_agent/agent.py with utils/nodes.py, state.py, tools.py).

## Steps

1. Install `airprompter-agent[langgraph]` pinned exactly (`==`).
2. Start `ap` once in the composition root and pass it to the function that builds the graph.
3. Wrap the chat model the nodes call: `airprompter_chat_model(ap, ChatOpenAI(model=...), slots={"agent": "support.reply"})`, then `.bind_tools(tools)` on the wrapper.
4. Key `slots` by node name; the node is the run's step. An unmapped node passes through on your own prompt.
5. Put clients and the user's id in `context_schema` (a dataclass) and pass `context=` to invoke; keep only ids in checkpointed state.
6. Wrap each request: `with ap.run(subject=user_id, conversation_id=thread_id): graph.invoke(input, {"configurable": {"thread_id": thread_id}}, context=...)`.
7. A graph that interrupts owns its run: `run = ap.open_run(RunInput(subject=...))`, `with ap.with_run(run): graph.invoke(...)`, then `run.end()`, or on `__interrupt__` keep `run.run_ref` and `run.end(interrupted=True)`. Resume under `ap.open_run(RunInput(..., resume=ref))` with `Command(resume=...)` and end that run.
8. invoke / stream place with sync variable sources only; use ainvoke / astream with a coroutine source.
9. For langgraph.json, the module it names exports the compiled graph built by the same factory the tests call, with the `ap` your process started.

## Traps

- Argument order: Python `airprompter_chat_model(ap, model, slots=...)`; TypeScript `airprompterChatModel(ap, options, baseModel)`.
- `slots` maps node names.
- Tools are counted from the tool results after the last AI message each model call receives; a tool batch no model call follows is not counted.
- A coroutine variable source cannot run under sync invoke/stream: that slot passes through as variables_unfilled.
- AirPrompter writes nothing into graph state.
