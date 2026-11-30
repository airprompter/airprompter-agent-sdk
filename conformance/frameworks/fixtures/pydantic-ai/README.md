# Pydantic AI fixtures

A real Pydantic AI `Agent` with the `AirPrompter` capability in its
`capabilities`, on the real `OpenAIChatModel` over a recorded `httpx`
transport (`../../../../examples/conformance-adapter/python/drivers/pydantic_ai.py`).
Pydantic AI runs every tool loop, the agents a tool runs, and the
deferred-tool pause itself. Python only: Pydantic AI has no TypeScript
package. Recorded from `pydantic-ai-slim` 2.65.0 with `openai` 3.60.0;
nothing is exempt.

`agent`: `slots` (one slot, or a map from agent name to slot); `name`;
`model` (the caller's model id, `gpt-5` by default) and `modelSettings`;
`instructions` (the caller's own, "The caller's own prompt." by default) and
`systemPrompt`; `tools`; `agents` (agents a tool runs, by key, each `{ name,
instructions?, tools? }`, sharing the one capability); `modelFor` (the
release's id to the id of a model the driver builds on the same transport,
`null` to decline); `tagsFrom` (keys a tool writes into `deps` that the
custom `input` reads as tags); `mode` (`run`, the default; `stream`, which
runs `run_stream_events`; `deferred`, which approves every deferred tool and
continues with the run's history after `resume.advanceMs` on the fake
clock); `runs` (one `agent.run` per entry, each overriding the agent's
fields); `baseline` (the same program with no capability on a second
transport, so a passthrough is judged byte for byte); `feedback`. A tool is
a name (answers "found it"), or `{ name, sets }` (writes `deps`), `{ name,
agent }` (runs a nested agent), `{ name, approve: true }` (needs approval),
`{ name, raises: true }` or `{ name, retry: true }` (raises `ModelRetry`).

What Pydantic AI itself does that the fixtures pin:

- `OpenAIChatModel` sends the instructions as one system message, and drops
  `temperature` and `top_p` while a reasoning model reasons (`gpt-5` does by
  default): `settings` runs on `gpt-4.1`, and `settings-reasoning` holds the
  drop logged as left off.
- `max_tokens` reaches the OpenAI wire as `max_completion_tokens`, and
  `thinking` as `reasoning_effort`.
- The history renders the instructions sent into `ModelRequest.instructions`.
  `canary-checkpoint` checks what AirPrompter writes, each response's
  `metadata`, which holds the reference only; the rendered text is the
  framework's own record in the customer's history.
- An approved deferred tool runs before the continuing run's first model
  call, so after the sweep its count lands on the new run
  (`interrupted-after-sweep`).
