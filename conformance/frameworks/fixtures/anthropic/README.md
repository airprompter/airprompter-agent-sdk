# Anthropic fixtures

The real Anthropic client, TypeScript (`../../drivers/anthropic.mjs`,
`@anthropic-ai/sdk` 0.129.0) and Python (`drivers/anthropic.py`, anthropic
2.14.0), over a recorded transport: Messages, plain and streamed.

Each fixture is a developer's program (`agent.clients`, `agent.steps`, read by
`drivers/program.mjs` and `drivers/program.py`): one instrumented client per slot, each step called
until the model stops asking for tools, inside `ap.run` unless `"scope":
"none"`. `modelFor` maps the release's model id to the id the client sends; a
`null` declines. `"baseline": true` runs the same program on a bare client
too, so a passthrough proves its request left as written: the same URL,
method, headers (a fresh idempotency key aside) and body (`untouched`).
`agent.feedback` files signals on the run's last reference afterwards. A
call's `settings`, when named, must match exactly.

What these encode, from AIR-2231's contract (decided on AIR-2233):

- A direct client sees the application's tool loop as model calls only, so a
  tool loop's row counts no tools (`toolsReported` false).
- With no `modelFor`, a caller asking for another model than the release's
  declines the slot (`model_unresolved`): approved text never runs on a model
  the release did not pin. The cases that prove the text and the model reach
  the wire pass `modelFor` as the identity; `model-same-id` names the
  release's model itself.
- A row's `tokens.input` is the uncached count: OpenAI's `prompt_tokens`
  include the cached ones and are split; Anthropic's `input_tokens` do not.
  A turn's `usage.input` is the provider's own field.

- anthropic 2.14 for Python takes no `temperature`, `top_p` or `top_k`
  keyword and raises `TypeError` before sending. A sealed temperature is left
  off, with one `adapter_inference_unsupported` log, and the call goes out
  with the rest of the placement (AIR-2558). `settings-py.json` holds the
  same sealed block as `settings-ts.json`. `client-refuses-setting-py.json`
  proves the log is once for two calls and that both calls are counted in
  the run. TypeScript 0.129 sends its params object as given, so
  `client-refuses-setting-ts.json` shows the same release's temperature on
  the wire and nothing logged.
- From Anthropic API version `2026-10-21` the Messages API refuses every
  sampling parameter on every model (AIR-2567). A client that sends it (set
  in the client spec's `headers`, the client's default headers) gets the
  sealed temperature left off with reason `client`, logged once for two
  calls: `client-refuses-setting-api-version-ts.json` and `-py.json`. 2.14
  sends that version by default and its signature refuses the keyword too, so
  the Python log is the same either way.
- Slot mode logs every sealed setting it leaves off, whatever the reason
  (AIR-2567): `settings-ts.json` logs top-p withheld beside the temperature
  (`one_sampling_parameter`); `settings-py.json` logs that and the
  temperature 2.14 refuses (`client`), in one log.
