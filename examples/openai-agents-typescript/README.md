# OpenAI Agents SDK (TypeScript)

A support agent built with the OpenAI Agents SDK's `Agent`, with one tool,
`lookup_order`, governed by AirPrompter on the approved prompt
`support.reply`. The whole agent is [`agent.ts`](agent.ts), and this is the
one line that adds AirPrompter:

```ts
const governed = governAgent(ap, support, { slots: "support.reply" });
```

`runner.run(governed, …)` then runs a copy of your agent: every model call carries
the release's system text and model in place of your own, and `ap.run`
around it counts the whole request as one run against one version, however
many model and tool calls it makes. Your own agent is not changed.

Two things to know, from the adapter's README:

- **Handoffs.** `governAgent` governs the agent and every agent it can hand
  off to. With several agents, `slots` maps agent names to slots
  (`{ triage: "support.triage", support: "support.reply" }`), and the whole
  request is still one run, with one row for each slot.
- **Hosted tools are not counted.** OpenAI runs them, so no hook sees them;
  function tools such as `lookup_order` are counted. A custom `Runner`
  provider goes in `modelProvider` too, an agent is governed before
  `asTool`, and a stream is consumed inside `ap.run` or returned through
  `heldStream`.

The Agents SDK uploads traces to OpenAI by default, under your key;
AirPrompter reads none of them. Set `OPENAI_AGENTS_DISABLE_TRACING=1` to
turn that off.

You need **Node 22 or later** and an OpenAI API key. You do not need an
AirPrompter account: the prompt comes from a local registry.

## Run it

1. **Get the code and the CLI.** The agent reads its prompt from
   [`../prompts/`](../prompts/), so clone the repository (or copy this
   folder and `prompts/` beside it):

   ```sh
   git clone --depth 1 https://github.com/airprompter/airprompter-agent-sdk
   cd airprompter-agent-sdk/examples/openai-agents-typescript
   ```

   Then install the `airprompter` CLI, which is not on npm:
   [Before you start](../README.md#before-you-start-the-airprompter-cli).

2. **Serve the prompts.** From this folder, in its own terminal:

   ```sh
   airprompter dev ../prompts
   ```

   This serves `../prompts/` as a signed registry on
   `http://127.0.0.1:4180`. Each file is a slot, so `support/reply.md` is
   `support.reply`. The first run makes a dev root key in
   `../prompts/.airprompter-dev/`, which the agent pins. Leave it running.

3. **Run the agent.** In a second terminal, from this folder:

   ```sh
   npm install
   OPENAI_API_KEY=sk-… AIRPROMPTER_AGENT_KEY=apa_dev_local npm start
   ```

   `apa_dev_local` is the local registry's fixed key. The agent looks up
   order A-1001 and prints its reply.

4. **Change the prompt.** Edit `../prompts/support/reply.md` and save. The
   registry signs a new version, and the next `npm start` runs on it. Your
   code does not change.

`package.json` pins `@airprompter/agent-sdk` and the OpenAI Agents packages to
exact versions. The SDK is in beta (0.x, where a minor is breaking), so keep the exact pin
when you copy it ([Pins](../README.md#pins)).

## How CI checks it

The `examples` job in [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)
runs this folder unchanged with [`../ci/run.mjs`](../ci/run.mjs). It serves
`../prompts/` with the CLI built from the same commit, and points the agent
at [`../ci/fake-provider.mjs`](../ci/fake-provider.mjs), which plays a
recorded tool loop through `OPENAI_BASE_URL`, with
`OPENAI_AGENTS_DISABLE_TRACING=1` so the SDK's trace upload to OpenAI
stays off. No provider key is used. The
job checks that every model call carried the approved prompt and the
release's model, `gpt-5-mini`, though `agent.ts` names `gpt-5-nano`, and
that the spool holds one run with `count: 1`. Every week `wrap-latest.yml`
runs it again against the newest OpenAI Agents SDK releases, and as published.

To run the same check yourself, from the repository root:

```sh
(cd sdk-typescript && npm ci) && (cd cli && npm ci)
node examples/ci/run.mjs openai-agents-typescript
```

## Make it your agent

Four things change:

- **The key.** `AIRPROMPTER_AGENT_KEY` holds your agent's Agent key from the
  AirPrompter console, never `apa_dev_local`. Keep it out of your code.
- **The root.** This line replaces `baseUrl`, `root` and `sync`, and the
  `registry` constant above the call goes:

  ```ts
  root: { pinned: { kty: "EC", crv: "P-256", x: "hYhEFO-xyNoWyt5x0BgshEmNXPN1_mzDLISlT4nTDzE", y: "OTbj5sdj8qKiIPzCsrdD297_vlNqahPTZWGgoa9cOtE" } },
  ```

  It pins AirPrompter's production root. The agent reads the keys that
  sign each release from that root's document,
  `https://api.airprompter.com/roots/prod/root.json`, by default; the local
  registry's root has no default, which is why `agent.ts` names its
  `rootUrl`. The SDK verifies production releases from `0.4.8` on.
- **The target.** `organizationId`, `agentId` and `target` name your agent
  and the environment it runs in, such as `prod`, as the console shows them.
- **The subject.** Pass your user's id as `subject` in place of
  `"customer-42"`, so each user stays on one version and an A/B split
  spreads across your users.

In a long-running server, start the agent once and drop `await
ap.syncNow()`: the agent polls for new versions on its own. Call
`ap.stop()` when the server shuts down.

Your OpenAI key stays yours. AirPrompter never sees it, or your messages.
