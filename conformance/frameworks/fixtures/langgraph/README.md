# LangGraph fixtures

A hand-built `StateGraph` over `MessagesAnnotation`, each node calling
`airprompterChatModel(ap, new ChatOpenAI(...), { slots, modelFor, now })`,
with a `ToolNode` loop for a node that has tools, over the real `ChatOpenAI`
and a recorded fetch (`../../drivers/langgraph.mjs`). `ap.run` around the
invocation is the run; a checkpointed graph that interrupts owns its run
(`ap.openRun`, parked with `end({ interrupted: true })`, reopened by its
reference on the resume), as the adapter's header says.

`agent.nodes` lists the graph's nodes in order (`{ name, systemPrompt?, tools?
}`), each node's own system prompt first in what it sends the model. A tool
`{ name, tags }` is the developer's `ap.currentRun().setTags(tags)` (late-tag).

What these encode (AIR-2244):

- The node name is the step and the slot map's key; an unmapped node passes
  through on its own prompt and logs `run_step_unmapped` once.
- Tools are counted from the `ToolMessage`s a model call receives after the
  last AI message, so a node's tool loop counts; `toolsReported` is true.
- Two nodes on two slots inside one `ap.run` are one run with two entries;
  `agentRun` sums to 1.

The `*-py.json` twins run the same graphs through
`examples/conformance-adapter/python/drivers/langgraph.py` (sync `invoke` and
`stream`, `ChatOpenAI` over a recorded `httpx` transport), with the same
expectations: recorded from `langgraph` 1.2.19, `langchain-core` 1.7.4,
`langgraph-prebuilt` 1.1.3, `langchain-openai` 1.7.3 and `langchain` 1.4.8. A
tool `{ name, tags }` is `ap.current_run().set_tags(tags)` there.
