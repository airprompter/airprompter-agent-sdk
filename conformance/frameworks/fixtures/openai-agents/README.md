# OpenAI Agents SDK fixtures

`governAgent` over the real Runner and the real OpenAI provider (Responses
API), with the provider's HTTP answered from `recorded.turns`
(`../../drivers/openai-agents.mjs`, `../../../../examples/conformance-adapter/python/drivers/openai_agents.py`).
The Runner runs every tool loop and handoff itself; the recorded Responses
transport echoes `instructions` in each response, as OpenAI's does, so the
`canary-checkpoint` case proves the adapter strips the approved text from
the provider data a stored `RunState` keeps.

`agent` is the driver's program: the agents (`name`, `instructions`, `model`,
`tools`, `failing` tools, tools that need approval in `approve`, `handoffs`
as plain agent names or `{ "agent": name }` for a `handoff()` object), the
entry agent, `slots`, `modelFor` (the release's id to the id the provider
builds, `null` to decline), `setTags` (a tool that sets late tags on the run),
`baseline` (the same agents with no AirPrompter on a second transport, so a
passthrough is byte for byte), and `mode`:

| `mode` | What the application does |
|---|---|
| `run` (default) | `ap.run(input, () => run(governed, "hi"))` |
| `stream` | streams and consumes inside `ap.run` |
| `held` | returns the stream out of `ap.run` through `heldStream` (Python: `held_stream(run, result)`) and reads it after |
| `approval` | `openRun` + `withRun`, saves the `RunState` on the interruption, approves, resumes with `RunState.fromString(governed, …)` under the same reference, then `end()` |

The `tool-loop` case holds the SDK's default tool-failure text: a failed
function tool counts as an error only when the SDK reports that text, so a
release that changes it fails here, and in the weekly run on its newest
release.

Recorded from `@openai/agents` 0.21.0 (TypeScript) and `openai-agents`
0.24.0 (Python).
