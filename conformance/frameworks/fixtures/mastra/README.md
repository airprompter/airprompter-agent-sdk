# Mastra fixtures

Real `@mastra/core` 1.82.0 agents with one `airprompterProcessor` in both
processor lists, over a scripted `LanguageModelV2` per model id whose answers
are the fixture's turns, in order, across every agent
(`../../drivers/mastra.mjs`). Mastra runs the tool loop, the delegation to
sub-agents (its `agent-<id>` tools) and the approval pause itself; a pause
resumes from Mastra's own in-memory storage. The run input rides on the
request's `RequestContext`, and the run references are what the processor
wrote there. TypeScript only: Mastra has no Python package.

`agent`: `slots` (one slot, or a map by agent id), `modelFor` (release id to
the id of the model object the processor hands Mastra; `null` declines),
`agents` (the first is the one asked; each `{ id, model, instructions, tools,
agents }`, a tool a name or `{ name, fails, approval, setTags }`), `requests`
(`{ input, stream, system, modelSettings }`, one by default), `scope`
(`"run"`: inside `ap.run`), `resume` (approve the paused tool with the same
`RequestContext`, after `advanceMs` on the fake clock), `feedback`.

What these encode (proved against Mastra on AIR-2237):

- Mastra joins several system messages into one with a blank line between,
  and drops an exact duplicate; the driver splits them back.
- A sub-agent receives its parent's system messages. A mapped sub-agent's
  placement replaces them; one the map does not name gets the parent's own
  prompt back, so approved text never runs on an agent it was not placed on.
- A slot a map names but the release lacks never reaches a placement: the
  session answers it as `slot_not_in_release`.
- Mastra drops `temperature` and `topP` for OpenAI's reasoning models, so
  `settings` runs on `gpt-4.1`.
- After the idle sweep, a resume is a new run with the same run id, so its
  reference is re-minted.
