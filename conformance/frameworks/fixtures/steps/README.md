# Steps fixtures

The no-code step (AIR-2559, AIR-2406): `createAutomationClient` from
`@airprompter/agent-sdk/frameworks/steps`, the core the Zapier app and the n8n
node build on (`../../drivers/steps.mjs`). The first four cases, with the
same release and step program, are in `../zapier` and `../n8n`, run through
each platform's own step code on the SDK version each integration pins. The
rest are the core's own (AIR-2406, AIR-2565). They are written language-neutral so
a Python Steps core can run them unchanged (`../../README.md` › The Steps
core's own vectors).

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
- `feedback-rate-run-later-ts` (AIR-2318): Rate run (`{ "op": "rateRun" }`,
  the client's `rateRun`) two minutes after Report run counted the run. The
  thumbs and the rating land in a feedback-only row on the run's own minute
  (`count` 0), so the run still counts once. A forged reference, and a Rate
  run with neither a thumbs nor a rating, are refused and write nothing.
- `root-pin-prod-ts`: with no root passed in, the client verifies against the
  Production root its build pins (`pinnedRoot`, the key id of the root minted
  on 2026-11-27). It reads that root from `<baseUrl>/roots/prod/root.json`.
  The harness's root does not chain to it, so nothing is served, and the
  step is `refused`, not `unreachable` (AIR-2565). With the harness's root
  passed in, the same URL is read and the step serves.
- `stored-copy-unreachable-ts`: AirPrompter stops answering after the first
  Get prompt. The stored copy serves the same version and arm for the same
  Subject, with `servedFrom: "stored"`. A second storage (another connection,
  nothing stored yet) fails `unreachable`. Back online, the stored-served run
  reports onto its row.
- `lease-runs-out-ts`: the lease (`leaseSeconds`, 3600 s) runs from the last
  time AirPrompter answered, and an unchanged answer (304) renews it too.
  Online, each Get prompt answers a lease an hour from now. Unreachable, the
  stored copy serves until the hour since the last contact is up, then refuses
  with `lease_expired`. The next contact serves again. A run served before
  the lease ran out still reports: the lease gates serving, never a report.
- `rollout-diff-ts`: the rollout poll against the cursor it is handed. The
  first poll is the baseline (`current` per slot), and the same generation
  again answers no event. Each later generation (`releases`, published in
  order) answers `new_version`, `ab_started`, `ab_ended`, `rolled_back` (a
  lower version ordinal), `removed`, `disabled` and `enabled`, and the split's
  signed ramp stepping on the clock inside one generation answers its dial-up
  (`dial:20-80`), each with its summary sentence. Get prompt serves a
  published version at once and refuses a disabled slot.
- `split-invocation-another-worker-ts`: a Report run on another storage (a
  worker that has stored nothing) after AirPrompter published a new version
  lands on the version and arm Get prompt served. A Report run while
  AirPrompter is unreachable is refused `unreachable` and recorded nowhere,
  and its retry lands once: two rows in all.
- `root-refused-ts` (AIR-2565): the root URL serves a stranger's root
  document (`{ "op": "rootDocument", "serve": "foreign" }`), one that does
  not descend from the root the client trusts. With nothing stored the step
  is `refused`, which a platform does not retry, never `unreachable`: retrying
  cannot make the root verify. Once the release's own root is served again
  the step serves. A refused root document never stops a verified stored
  copy, which serves with `servedFrom: "stored"`. AirPrompter not answering at
  all, on a connection with nothing stored, stays `unreachable`.
