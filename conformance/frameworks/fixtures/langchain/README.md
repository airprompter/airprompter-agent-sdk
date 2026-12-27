# LangChain fixtures

`createAgent` / `create_agent` with the AirPrompter middleware listed last,
over the real `ChatOpenAI` and a recorded fetch (TypeScript,
`../../drivers/langchain.mjs`) or `httpx` transport (Python,
`../../../../examples/conformance-adapter/python/drivers/langchain.py`). The
run input rides on the invocation's context. Each kind has a twin per
language with the same release, agent and expectations, recorded from
`langchain` 1.6.1 (TypeScript) and `langchain` 1.4.8 (Python); nothing is
exempt.

`fixture.agent`, in both drivers: `slots` (a slot, or a map from agent name
to slot); `name`; `model` and `modelParams` (the caller's model and its
constructor options); `systemPrompt`; `tools`; `agents` (nested agents by
key, invoked from a tool and sharing the one middleware); `promptTools` (the
`tools` option as given, name to `{ slot, description }`); `modelFor`;
`tagsFrom` (state keys a custom `input` reads as tags); `stream`;
`checkpointer` with `resume` (`{ value, advanceMs? }`: resumed on its thread
after the clock moves); `runs` (one invocation per entry, each overriding the
agent's fields); `baseline` (the same program without the middleware, so a
passthrough is judged byte for byte); `feedback`. A tool is a name (answers
"found it"), or `{ name, sets }` (writes state keys), `{ name, agent }`,
`{ name, interrupt: true }` or `{ name, raises: true }`.

What LangChain itself does that the fixtures pin: the system message is not
in graph state, so the canary checkpoint holds only the run reference the
middleware wrote; a resume re-enters at the interrupted node without
`before_agent`; and `max_tokens` reaches the OpenAI wire as
`max_completion_tokens`.
