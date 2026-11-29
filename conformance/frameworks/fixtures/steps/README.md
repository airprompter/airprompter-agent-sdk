# Steps fixtures

The no-code step (AIR-2559): `createAutomationClient` from
`@airprompter/agent-sdk/frameworks/steps`, the core the Zapier app and the n8n
node build on (`../../drivers/steps.mjs`). The same four cases, with the same
release and step program, are in `../zapier` and `../n8n`, run through each
platform's own step code on the SDK version each integration pins.

A step fixture is a program (`../../drivers/step-program.mjs`): a list of step
invocations, each a Get prompt or a Report run, as a Zap or an n8n workflow
runs them. The model runs in the platform's own AI step, so nothing reaches a
provider (`recorded.turns` is a placeholder and `calls` is empty). Each call
starts a fresh agent and pulls the release from the host's AirPrompter (the
harness's sealed release, served as the service would, with the CI kit's
fake control plane behind the heartbeat and the upload). The rows are what
the steps uploaded. `results.steps` is what each step answered.

- `passthrough-reasons-ts`: Get prompt places the run. On the release's A/B
  split a Subject is sticky on its arm. The approved text is rendered with the
  step's variables, with the pinned model and settings. A step has no caller's
  prompt to pass through, so each passthrough reason is the step's own error:
  an absent slot, a workflow slot, a disabled slot, and a required variable
  left empty. None of them writes a run row.
- `report-run-one-per-report-ts`: three Get prompts and two Report runs make
  two rows. Each row is on the version and arm Get prompt served, with its
  usage or error class. The unreported Get prompt writes nothing.
- `feedback-run-reference-ts`: thumbs and a rating land on the reported
  run's row. A forged reference and a rating out of range are refused.
- `root-pin-prod-ts`: with no root passed in, the client verifies against the
  Production root its build pins (`pinnedRoot`, the key id of the root minted
  on 2026-11-27). It reads that root from `<baseUrl>/roots/prod/root.json`.
  The harness's root does not chain to it, so nothing is served. With the
  harness's root passed in, the same URL is read and the step serves.
