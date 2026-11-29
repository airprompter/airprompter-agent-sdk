# Mastra

A support agent built with Mastra's `Agent`, with one tool,
`lookup_order`, and AirPrompter's processor on the approved prompt
`support.reply`. The whole agent is [`agent.ts`](agent.ts), and these are
the lines that add AirPrompter, one processor in both lists:

```ts
const airprompter = airprompterProcessor(ap, { slots: "support.reply" });
// …and in new Agent({ … }):
inputProcessors: [airprompter],
outputProcessors: [airprompter],
```

With it, every step carries the release's system text and settings in
place of the agent's `instructions`, and the whole request, every step and
tool call in it, counts as one run against one version. The same object
goes in both lists, first in `inputProcessors`, because Mastra shares a
request's state only within one processor. The user's id rides on the
request's `RequestContext` as `airprompter.subject`.

The code names the release's model, `openai/gpt-5-mini`: the processor
does not swap models unless you pass `modelFor`, and a step on another
model runs your own prompt.

You need **Node 22.13 or later (Mastra's own floor)** and an OpenAI API key. You do not need an
AirPrompter account: the prompt comes from a local registry.

## Run it

1. **Get the code and the CLI.** The agent reads its prompt from
   [`../prompts/`](../prompts/), so clone the repository (or copy this
   folder and `prompts/` beside it):

   ```sh
   git clone --depth 1 https://github.com/airprompter/airprompter-agent-sdk
   cd airprompter-agent-sdk/examples/mastra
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

4. **Change the prompt.** Edit the text of `../prompts/support/reply.md` and
   save. The registry signs a new version, and the next `npm start` runs on
   it. Your code does not change. (If you change its `model:` line, change
   the model in `agent.ts` with it.)

`package.json` pins `@airprompter/agent-sdk` and the Mastra packages to
exact versions. The SDK is a release candidate, so keep the exact pin when
you copy it ([Pins](../README.md#pins)).

## How CI checks it

The `examples` job in [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)
runs this folder unchanged with [`../ci/run.mjs`](../ci/run.mjs). It serves
`../prompts/` with the CLI built from the same commit, and points the agent
at [`../ci/fake-provider.mjs`](../ci/fake-provider.mjs), which plays a
recorded tool loop through `OPENAI_BASE_URL`. Mastra's model router reads it. No
provider key is used. The job checks that every model call carried the
approved prompt and `gpt-5-mini`, and that the spool holds one run with
`count: 1` and the four tool calls. The job's Node 20 leg skips this
example, which is below Mastra's floor. Every week `wrap-latest.yml`
runs it again against the newest Mastra releases, and as published.

To run the same check yourself, from the repository root:

```sh
(cd sdk-typescript && npm ci) && (cd cli && npm ci)
node examples/ci/run.mjs mastra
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
  `rootUrl`. The SDK verifies production releases from `1.0.0-rc.5` on.
- **The target.** `organizationId`, `agentId` and `target` name your agent
  and the environment it runs in, such as `prod`, as the console shows them.
- **The subject.** Put your user's id under `airprompter.subject` in place
  of `"customer-42"`, so each user stays on one version and an A/B split
  spreads across your users.

In a long-running server, start the agent once and drop `await
ap.syncNow()`: the agent polls for new versions on its own. Call
`ap.stop()` when the server shuts down.

Your OpenAI key stays yours. AirPrompter never sees it, or your messages.
