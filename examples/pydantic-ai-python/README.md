# Pydantic AI (Python)

A support agent built with Pydantic AI's `Agent`, with one tool,
`lookup_order`, on the approved prompt `support.reply`. The whole agent is
[`agent.py`](agent.py), and this is the one line that adds AirPrompter:

```python
capabilities=[AirPrompter(ap, slots="support.reply", input=lambda ctx: RunInput(subject=ctx.deps))]
```

`support.run_sync(…)` then runs on the release's instructions and model in
place of your own, and the whole request counts as one run against one
version, however many model and tool calls it makes. The run reference rides
on the result: `result.response.metadata["airprompter_run_ref"]`.

Two things to know, from the adapter's README:

- **Several agents.** With an agent that runs another from a tool, give both
  the capability and map agent names to slots
  (`slots={"triage": "support.triage", "support": "support.reply"}`): the
  nested agent joins the run, with one row for each slot.
- **What it replaces.** Your agent's `instructions`, its
  `@agent.instructions` functions, `instructions=` on the run and
  `system_prompt` all give way to the approved text; instructions a toolset
  or another capability contributes under an id stay. A fallback model
  (`ModelFallback`) gets your own prompt back, never the approved text.

You need **Python 3.11 or later** and an OpenAI API key. You do not need an
AirPrompter account: the prompt comes from a local registry.

## Run it

1. **Get the code and the CLI.** The agent reads its prompt from
   [`../prompts/`](../prompts/), so clone the repository (or copy this
   folder and `prompts/` beside it):

   ```sh
   git clone --depth 1 https://github.com/airprompter/airprompter-agent-sdk
   cd airprompter-agent-sdk/examples/pydantic-ai-python
   ```

   Then install the `airprompter` CLI, which is not on PyPI:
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
   python3 -m venv .venv
   .venv/bin/pip install .
   OPENAI_API_KEY=sk-… AIRPROMPTER_AGENT_KEY=apa_dev_local .venv/bin/python agent.py
   ```

   `pip install .` installs the pinned packages in
   [`pyproject.toml`](pyproject.toml) and nothing of this folder's own.
   (On Windows the venv's Python is `.venv\Scripts\python`.)
   `apa_dev_local` is the local registry's fixed key. The agent looks up
   order A-1001 and prints its reply.

4. **Change the prompt.** Edit `../prompts/support/reply.md` and save. The
   registry signs a new version, and the next run is on it. Your code does
   not change.

`pyproject.toml` pins `airprompter-agent` and `pydantic-ai-slim` to exact
versions. The SDK is in beta (0.x, where a minor is breaking), so keep the exact pin
when you copy it ([Pins](../README.md#pins)).

## How CI checks it

The `examples` job in [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)
runs this folder unchanged with [`../ci/run.mjs`](../ci/run.mjs), on Python
3.11 and 3.13. It serves `../prompts/` with the CLI built from the same
commit, installs the SDK's wheel built from that commit before `pip install
.`, and points the agent at
[`../ci/fake-provider.mjs`](../ci/fake-provider.mjs), which plays a recorded
tool loop through `OPENAI_BASE_URL`. No provider key is used. The job checks that every model call carried the
approved prompt and the release's model, `gpt-5-mini`, though `agent.py`
names `gpt-5-nano`, and that the spool holds one run with `count: 1` and
the four tool calls. Every week
`wrap-latest.yml` runs it again against the newest Pydantic AI release,
and as published.

To run the same check yourself, from the repository root:

```sh
(cd sdk-typescript && npm ci) && (cd cli && npm ci)
PYTHON=python3 node examples/ci/run.mjs pydantic-ai-python
```

## Make it your agent

Four things change:

- **The key.** `AIRPROMPTER_AGENT_KEY` holds your agent's Agent key from the
  AirPrompter console, never `apa_dev_local`. Keep it out of your code.
- **The root.** This line replaces `base_url`, `root` and `sync`, and the
  `registry` line above the call goes:

  ```python
  root={"pinned": {"kty": "EC", "crv": "P-256", "x": "hYhEFO-xyNoWyt5x0BgshEmNXPN1_mzDLISlT4nTDzE", "y": "OTbj5sdj8qKiIPzCsrdD297_vlNqahPTZWGgoa9cOtE"}},
  ```

  It pins AirPrompter's production root. The agent reads the keys that
  sign each release from that root's document,
  `https://api.airprompter.com/roots/prod/root.json`, by default; the local
  registry's root has no default, which is why `agent.py` names its
  `root_url`. The SDK verifies production releases from `0.4.8` on.
- **The target.** `organization_id`, `agent_id` and `target` name your agent
  and the environment it runs in, such as `prod`, as the console shows them.
- **The subject.** Pass your user's id as `deps` (or read it from your own
  deps in `input`) in place of `"customer-42"`, so each user stays on one
  version and an A/B split spreads across your users.

In a long-running server, start the agent once and drop `ap.sync_now()`:
the agent polls for new versions on its own. Call `ap.stop()` when the
server shuts down. In async code, use `await support.run(...)`.

Your OpenAI key stays yours. AirPrompter never sees it, or your messages.
