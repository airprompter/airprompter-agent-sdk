# LiteLLM fixtures

The real `litellm` (1.111.0) over its real OpenAI path, with the provider
client passed as `client=` (LiteLLM's own option) on a recorded
`httpx.MockTransport` (`examples/conformance-adapter/python/drivers/litellm.py`),
so `expect.calls` is what the provider was sent.

Most fixtures run `instrument(litellm, ap, slot=...)` (AIR-2545), the
adapter's leading pattern, on the same program as the openai fixtures, and
carry the openai Python twins' expectations: LiteLLM's module functions take
and answer the Chat Completions shapes, and the instrument is the same proxy.

- `streaming-in-run-py.json`: a sync `stream=True` call inside `ap.run`,
  measured to its end at call time. No metadata, no wait for LiteLLM's
  logger. LiteLLM asks an OpenAI-compatible provider for a stream's usage
  itself (`stream_options`), so the run has its tokens without the call site
  asking; that is why LiteLLM has no `streaming-no-usage` case.
- `streaming-async-py.json` (`agent.async`): `acompletion`, plain and
  streamed, inside `async with ap.run`, placed with `place_async`.
- `streaming-no-run-py.json`: no run open, so each call is a one-call run.
- `settings-anthropic-py.json`: a Claude model behind an OpenAI-compatible
  gateway (`openai/claude-haiku-4-5`) gets one sampling parameter, the
  temperature, never top-p beside it (AIR-2567), logged once.
- `settings-py.json` runs on gpt-4.1: LiteLLM refuses `top_p` and `stop` for
  gpt-5 as unsupported by the model. The driver sets
  `LITELLM_LOCAL_MODEL_COST_MAP`, so that map is the pinned LiteLLM's, never
  fetched.
- `model-model-for-py.json`: `modelFor` answers `openai/gateway-gpt-5`;
  LiteLLM sends it without its provider prefix.
- LiteLLM owes no `handoff` (the ticket's list).

The callback fixtures (`agent.callback`) keep the callback's own case, a
stream marked with `litellm_metadata`, through `litellm.callbacks`:

- `streaming-callback-in-run-py.json`: `litellm_metadata((run, placed))` with
  `litellm_params(placed)` inside `ap.run`. LiteLLM logs the stream after it
  ends, on a worker thread without the caller's context; the callback finds
  the run by its reference, so it is that run's one model call.
- `streaming-callback-no-run-py.json`: a prompt rendered outside any run,
  marked with `litellm_metadata(rendered)`: one one-call row.
- `model-mismatch-callback-stream-py.json`: a call marked as the run's but
  sent under another model is not counted.
- One callback is registered for the process: LiteLLM copies
  `litellm.callbacks` into its own lists the first time it sees them, so a
  callback swapped in later is never called.
