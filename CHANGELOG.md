# Changelog

The SDKs and the CLI, by version. The five npm packages and the five Python
distributions move in lockstep: one version number, released together by
tag (`sdk-typescript/vX.Y.Z`, `sdk-python/vX.Y.Z`). The wire protocol has
its own version and its own [changelog](protocol/CHANGELOG.md); each SDK
entry names the protocol it speaks. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions follow [SemVer](https://semver.org/) — before 1.0, a minor bump
may change a public shape and says so here.

## Unreleased

### Typed slot variables in the Steps core, Zapier and n8n (protocol 4.4.0)
- **Both SDKs speak protocol 4.4.0 and implement `variable_details`.**
  - `SlotVariable` (and the Python twin) gains optional `type` and `choices`, both in the release digest when present.
  - The heartbeat lists `variable_details`.
  - A slot that `requires` it is absent for a 4.3 reader.
- **Steps core** (`@airprompter/agent-sdk/frameworks/steps`):
  - `slotVariables()` returns each variable's `type` and `choices` (the base pin's when arms disagree).
  - `getPrompt()` checks and normalises every given value with `normalizeVariableValue` (`protocol/variable-values.md`) before rendering. A value that reads is normalised, never refused: `"150 "` is `150`, `true` is `yes`, `29/11/2026` is `2026-11-29`. One that cannot be read fails with `invalid_input` and a plain message naming the variable, never repeating the value.
  - Values are still rendered as text.
  - `getPrompt`'s `variables` also takes numbers and booleans.
  - New exports: `normalizeVariableValue`, `VARIABLE_TYPES`, `VariableType`.
- **Zapier:** Get Prompt's variable fields take their type from the variable (`string`, `text`, `number`, `integer`, `boolean`, `datetime`) and offer its choices as a dropdown.
  - An untyped variable is now a one-line `string` field (it was `text`).
  - Takes effect when the app's SDK pin moves to this release.
- **n8n:** the Variables resource mapper takes each field's type (`string`, `number`, `boolean`, `dateTime`, `url`, or `options` with the choices).
  - A mapped date, number or boolean reaches the SDK as text (a Luxon date as its ISO text, not JSON with quotes).
  - Takes effect when the node's SDK pin moves to this release.
- Size budget `./frameworks/steps` 100 000 → 125 000 bytes (the value reader, ESM and CommonJS).

### LangGraph, for a graph wired by hand (AIR-2244)
- **New `@airprompter/agent-sdk/frameworks/langgraph`:** `airprompterChatModel(ap, { slots, modelFor?, now? }, model)`, a real `BaseChatModel`. Each node that calls it runs on the approved prompt, model and sealed settings for its slot (`slots` maps node names; the node is the step), and `ap.run` around `graph.invoke` makes the request one run. `bindTools` and `withStructuredOutput` delegate to the release's model at call time; `messages` stream mode yields the bare model's tokens. With no `ap.run`, each call is a one-call run (`run_scope_missing`, once). Tools are counted from the incoming `ToolMessage`s, once per `tool_call_id`. `@langchain/core` is an optional peer it already had; `langchain` loads only to build another model. Size budget `./frameworks/langgraph` 40 000 bytes. Conformance: every kind LangGraph owes, in both languages (`conformance/frameworks/fixtures/langgraph/`).
- **New `airprompter_agent.frameworks.langgraph`** (extra `langgraph`): `airprompter_chat_model(ap, model, slots=, model_for=, now=)`, the same chat model in Python, a pydantic `BaseChatModel` subclass with `_generate`, `_agenerate`, `_stream`, `_astream`, `bind_tools` and `with_structured_output` (a `RunnableLambda` with a sync and an async function). `invoke` and `stream` place with `place`, so a coroutine variable source under sync `invoke` passes through as `variables_unfilled`; `ainvoke` and `astream` use `place_async`. Every fixture was run for real against the pinned packages. Outside the 1.0 promise for now, as the TypeScript subpath.

### Mastra as an adapter (AIR-2237)
- **New subpath `@airprompter/agent-sdk/frameworks/mastra`**: `airprompterProcessor(ap, { slots, modelFor, now })` returns one processor for a Mastra agent's `inputProcessors` and `outputProcessors` (the same object in both, first in the input list). Each step gets the approved system text, the release's model (an object, or a router id Mastra resolves) and its sealed settings; one `generate` or `stream` is one run across every step, tool call and delegated sub-agent; each step's own usage is recorded once; tool calls are counted from the steps, a thrown tool as a failed call; a model error ends the run with its class without `errorProcessors`; a tool waiting for approval parks the run, its tools so far counted, and the resume continues it; an agent a tool calls with the same `requestContext` joins the run. Run input and the run reference ride on `requestContext` (`REQUEST_CONTEXT_KEYS`). `@mastra/core` (>=1.82 <2) is an optional peer and is never imported. Recorded conformance fixtures on `@mastra/core` 1.82.0 cover every kind Mastra owes. Size budget `./frameworks/mastra` 36 000 bytes.

### LangChain middleware in Python, and the TypeScript middleware on the adapter contract (AIR-2234)
- **New `airprompter_agent.frameworks.langchain`** (extra `[langchain]`): `create_agent(model, tools, middleware=[airprompter(ap, slots="support.reply")])`, listed last. One user request is one run however many model and tool calls it makes, on one version; `result["airprompter_run_ref"]` holds the final reference. Sync and async hooks (`before_agent`, `wrap_model_call`/`awrap_model_call`, `after_model`, `wrap_tool_call`/`awrap_tool_call`, `after_agent`). Sync `invoke` runs sync variable sources only (an async one is `variables_unfilled`); use `ainvoke`. Importing it without LangChain names the extra to install.
- **Both languages:** `slots` takes a map from each agent's `name` to its slot (an unmapped agent passes through unmeasured; the name is the step); `input(context, state)` builds the run's input and is read again before each model call, so a tag a classifier step wrote to state reaches a later slot; `modelFor` / `model_for`; `now`; the output text reaches declared checks when the model asked for no tool; `afterModel` / `after_model` saves the grown reference before an approval interrupt. TypeScript's `stateSchema` option names the state keys a custom `input` reads (LangChain hands a middleware only its own keys). The line a TypeScript developer writes does not change.
- **TypeScript:** `frameworks/langchain` imports only `frameworks/contract` and its framework; its lint exemption is gone, and so are its conformance exemptions: LangChain owes every fixture kind in both languages (`conformance/frameworks/fixtures/langchain/`, 15 per language, recorded against `langchain` 1.6.1 / Python 1.4.8). The Python pins (`langchain`, `langchain-core`, `langgraph`, `langgraph-prebuilt`, `langchain-openai`) come from the fixtures, so CI's frameworks lane and the weekly latest run install them.

### The OpenTelemetry exporter tells `toolsReported` rows apart (AIR-2616)
- **`@airprompter/agent-otel` and `airprompter-agent-otel` export `airprompter.tools.reported`** (boolean) on every window point. Two rows of one minute that differ only in `toolsReported` (tool calls seen or not) used to export identical attributes, so a collector saw one series twice. A dashboard that groups by the existing attributes is unchanged; one that matches the full attribute set sees the new key. `protocol/vectors/otel-mapping.json` pins it in both languages.

### A rollout waits at each step until AirPrompter clears it (protocol 4.2.0, AIR-2251)
- **Both SDKs speak protocol 4.2.0 and implement `rollout_hold`.** A hold-gated experiment's plan is walked only as far as the newest rollout hold this process read: the edge pointer's `holds`, the manifest answer's `x-agent-holds`, or the datastore edge record the puller now writes (`holds`, `holdsFetchedAt`). A host moves from step k to k+1 only on a read after step k+1's boundary whose hold allows it; with no read it serves step 0; a silent or unreachable registry keeps it where it is. Datastore holds count at `holdsFetchedAt` and are ignored past the manifest's `leaseSeconds`. An older read never replaces a newer one (one merge in the facade). A run reads its step once, at each slot's first place, so a clear reaches the next run.
- **The local switch:** `autoAdvance: "off"` (TypeScript) / `auto_advance="off"` (Python), at start or while running (`ap.setAutoAdvance` / `ap.set_auto_advance`), freezes each experiment at the step this process was serving and never walks further; one it never served gets its signed arm weights. Switching off never drops a host below a step it served. Default `"on"`. An experiment with `autoAdvance: false` is not walked either: it serves its signed arm weights.
- New on the core layer: `liveRampStep` / `live_ramp_step` (the one live-step function, proven by `protocol/vectors/live-step.json`), `heldRampStep` / `held_ramp_step`, `parseRolloutHolds` / `parse_rollout_holds`, and the types `RolloutHold`, `HoldObservation`, `AutoAdvance`, `HeldRampStep`. `effectiveArms` takes an optional `weightBps` (Python `weight_bps`): the step's weights already chosen. `status().ramps[i]` gains `holdGated`; its `step` is the step served. The heartbeat lists `rollout_hold`.
- The puller (`pullBundle`, `pullToDatastore`) keeps the holds it reads in its edge state on every answer; a pointer 304 re-reads them. `PullEdgeState` gains optional `holds` and `holdsFetchedAt` (Python `holds`, `holds_fetched_at`). `HydrationPlan` gains `edge`. The Steps core shows a hold-gated plan at step 0 (the manifest alone carries no hold).
- Size budgets: `.` 285 000 → 290 000 bytes, `./core` 315 000 → 325 000 (the new module). `agent.ts` line pin 2498 → 2551, `agent.py` 2637 → 2675.

- **Runnable framework examples** (AIR-2316): `examples/langchain-typescript/`, a LangChain support agent on the approved prompt `examples/prompts/support/reply.md`, run in CI unchanged against `airprompter dev` and a fake provider (`examples/ci/run.mjs`). For a release: `version-lockstep --set` now also moves the SDK pin in every `examples/*/package.json`, and the check fails while an example pins another version.

### The Steps core's own conformance vectors, language-neutral for a later Python port (AIR-2406)
- **Four more Steps fixtures**, so a Python Steps core can be held to the TypeScript core's results: `stored-copy` (AirPrompter unreachable: the stored copy serves the same version and arm, `servedFrom: "stored"`; a connection with nothing stored fails `unreachable`), `lease` (the 3600 s lease runs from the last time AirPrompter answered; past it the stored copy refuses with `lease_expired`; a report is never gated by it), `rollout` (the rollout poll's diff: baseline, nothing new, a new version, an A/B split starting, a dial-up step on its signed ramp, the split ending, a rollback, a removed slot, a slot disabled and enabled, each with the sentence a platform shows), and `split-invocation` (a report on another worker that has stored nothing yet, after a new version was published, lands on the version and arm Get prompt served; a report AirPrompter cannot take is refused and its retry lands once). With the existing `passthrough` (Get prompt, the arm chosen by Subject), they cover the vectors the owner named on 2026-11-16.
- **The step program grows host events**: `offline` / `online`, `advance` (the fake clock), `publish` (a later release, named in the fixture's new `releases` and sealed by the harness as the next generations, so every language is handed the same bytes), and `rolloutEvents`. A step can name a `storage`, another worker's platform storage. A driver that cannot give a step what it names fails the case by name. The answers are plain data and the core's error codes. The rollout event id and the cursor's digests are each SDK's own, so no fixture judges them.
- **The coverage rule** makes `stored-copy`, `lease`, `rollout` and `split-invocation` owed by the Steps core in each language it ships in. A Python `frameworks/steps` package owes them the day it lands. Zapier and n8n inherit them from the core they pin: their runtimes read the wall clock, so a lease cannot be run out under them.

### Conformance drivers for the Steps core, Zapier and n8n; a failed Get prompt no longer counts a run (AIR-2559)
- **The framework suite now holds the no-code steps.** `@airprompter/agent-sdk/frameworks/steps`, the Zapier app (`integrations/zapier`) and the n8n node (`integrations/n8n`) each have a `driveRun` driver and fixtures for every kind a step owes: `passthrough` (the placement Get prompt serves and each reason it does not), `report-run` (one run row per Report run, none for Get prompt), `feedback` (thumbs and a rating on the run reference; a forged reference refused), and `root-pin` (the Production root the build pins, read from `<baseUrl>/roots/prod/root.json`). Each integration runs compiled, on the SDK version its own package pins, so moving that pin re-records its fixtures. The coverage rule counts the Steps core and every `integrations/*` package like any shipped adapter, with no exemption. They run on every PR in the `frameworks` lane and the TypeScript SDK job.
- **Get prompt with a required variable left empty fails before the render.** The SDK counts a failed render as an error run row (`render_missing_variable`), so a failed Get prompt counted a run, against the counting ruling (Report run is the run's only count). The Steps client now checks the slot's required variables with `needs()` first and refuses with `invalid_input` as before, writing nothing. The integrations pick this up when they move past 1.0.0-rc.5; until then their `passthrough` fixtures record the row rc.5 writes.

### `airprompter dev` no longer misses a save when fs.watch drops an event (AIR-2268)
- **The served folder is also re-read every 500 ms.** `fs.watch` can drop events: a busy macOS `fseventsd`, network and container mounts. When it did, a save never became a generation and the server logged nothing. A re-read that finds a different release, or a different set of problems, now starts the same debounce a watch event does. A missed event costs at most about 700 ms more than a delivered one (one interval plus the debounce). An unchanged fingerprint still never promotes, and a re-read that finds nothing new logs nothing, so a bad file is reported once, not twice a second. The idle cost is one read of the folder per tick: a readdir per folder, a stat per entry, a read of each prompt file and `release.json`, and the release's SHA-256s.
- **Only settled saves are promoted.** Two reads, one debounce (200 ms) apart, must agree before anything is logged or promoted, on both paths. A save written in bursts is promoted once, whole; before, the reload could read it half-written. A writer that pauses for longer than 200 ms in the middle of a file can still be read half-written.
- **Nothing in the reload stops the server.** If `fs.watch` cannot start (`watch_unavailable`) or fails later (`watch_failed`, for example EPERM on Windows when the folder is deleted), the server keeps serving on re-reads alone. A served folder that is gone is logged once (`read_failed`). A promotion that throws is logged (`promote_failed`). In each case the last generation keeps serving. A file or subfolder that vanishes between the listing and the stat (an editor's temp file) is skipped instead of crashing the server. A prompt file that is a symlink to nothing is reported as a problem.
- `cli/test/devRescan.test.ts` drives the reload loop with the watcher silenced, hand-fired, failing, and unable to start.

### Every sealed setting an adapter leaves off is logged; Claude gets one sampling parameter through LiteLLM and none on API version 2026-10-21 (AIR-2567)
- **Slot mode logs every setting it leaves off.** The direct clients (`openai`, `anthropic`) in slot mode left off sealed settings for request-shape reasons (`shape`, `one_sampling_parameter`, `thinking`) without a log. Each is now in one `adapter_inference_unsupported` log with `settings: [{ setting, reason }]`, once per slot, method, model and settings, in both SDKs. TypeScript's `instrumentClient` now applies the sealed settings itself, as Python's does, so the adapter's `apply` receives a placement with empty `settings`.
- **Anthropic API version `2026-10-21` and later.** From that version the Messages API refuses `temperature`, `top_p` and `top_k` on every model. The `anthropic` adapters read the version the client sends (a call's `extra_headers` / `headers`, the client's `default_headers` / `defaultHeaders`, else the installed release's own default) and leave the sealed sampling settings off with reason `client`, logged once per slot, method and model, in slot and scope mode. Python's `anthropic` 2.14 sends that version by default; TypeScript's `@anthropic-ai/sdk` 0.129 sends `2023-06-01`. `instrument_client` / `instrumentClient` take a `refuses` rule for it; `refused_at_api_version` / `refusedAtApiVersion` are on the adapter contract.
- **`litellm_params` sends a Claude model one sampling parameter**: the temperature, never `top_p` beside it, as the Messages API takes. `litellm_params(placement, *, logger=None)` logs the drop once per slot and model (`{ setting: "topPBps", reason: "one_sampling_parameter" }`, with `model`) through `logger` (`ap.log`), else through the `AirPrompterLiteLLMCallback` in `litellm.callbacks`, so the documented setup logs it with nothing more at the call site. The once-set is `say_unsupported_once` on the adapter contract. LiteLLM's Anthropic path sends `anthropic-version: 2023-06-01`, so the API-version rule does not apply there.
- `adapter_inference_unsupported` carries `clientVersion`, the client package's version from its user agent, when it names one.
- The READMEs say what is left when a sealed setting fails the call with the provider's own 400 (`anthropic.BadRequestError`, `openai.BadRequestError`, LiteLLM's `UnsupportedParamsError`, `BadRequestError` from `@anthropic-ai/sdk`): a model AirPrompter's seal-time table (AIR-2564) does not know yet.
- Conformance: `anthropic/client-refuses-setting-api-version-{ts,py}.json`, `litellm/settings-anthropic-py.json`, and `anthropic/settings-{ts,py}.json` now expect the slot-mode log. TypeScript budgets: `/runtime` 250 000 bytes, `/frameworks/anthropic` 15 000.

### The client-refusal rule is an `accepted` argument on `apply_inference` / `applyInference` (AIR-2575)
- **`apply_inference(kind, params, inference, accepted=None)`** and **`applyInference(kind, params, inference, { accepted })`** take the keywords the client's method takes. A sealed setting whose parameter is not among them is left off, with any value the call site wrote under it, and reported as `{ setting, reason: "client" }`. An OpenAI chat client without `max_completion_tokens` but with `max_tokens` gets the cap as `max_tokens`. Without `accepted`, nothing changes. `apply_settings` / `applySettings` pass it through.
- The Python direct-client adapters now pass the keywords read from the method's signature into one `apply_inference` call. The second `apply_inference` pass and the cross-module private imports in `runtime/instrument.py` are gone. `instrument_client` now applies the sealed settings itself, so the `apply` it calls receives a placement with empty `settings`. Logging is unchanged.
- TypeScript adapters pass no `accepted`, because a TypeScript client sends its params object as given.
- `conformance/frameworks/vectors/apply-inference.json` holds 13 vectors that both SDKs' inference tests read: the shape, thinking and one-sampling rules, and the client rule.

### A sealed setting the installed Python client refuses no longer fails the call (AIR-2558)
- **`anthropic` 2.14 removed `temperature` and `top_p` from `messages.create` and `messages.stream`** and raises `TypeError` before sending any request when given one. A release sealing `temperatureMilli` made every call through the Python Anthropic adapter fail, against the contract's rule that an adapter never fails the customer's call. The Python direct-client adapters (`frameworks.openai`, `frameworks.anthropic`) now read the client method's own signature, once per method. A sealed setting whose keyword the method does not take is left off, and `adapter_inference_unsupported` is logged once per slot, method and model with `{ setting, reason: "client" }`. The call goes out with the rest of the placement and is recorded into the run: one request, never a retry.
  - A method that takes `**kwargs`, or whose signature cannot be read, is sent as before.
  - A keyword only the call site wrote stays the call site's.
  - An `openai` release older than `max_completion_tokens` gets the sealed cap as `max_tokens`: the same setting, applied, so nothing is logged.
  - Checked and not affected by this client-side refusal:
    - Python `openai` 3.60, which declares every sealed setting.
    - LiteLLM, which takes `**kwargs` and sends a request body, never a provider SDK method's keywords.
    - The TypeScript `openai` and `@anthropic-ai/sdk` clients, which send their params object as given; a test runs both.
    - The AI SDK, whose settings travel as a typed call-options object, and whose providers report an unsupported setting as a call warning (the `@ai-sdk/provider` spec).
  - `"client"` joins TypeScript's `InferenceUnsupportedReason`, so both SDKs share the vocabulary.
  - Not covered here: a value the provider refuses for a given model. Examples are newer Claude models refusing `temperature` other than 1 with a 400 (per `@anthropic-ai/sdk` 0.129's own docs), OpenAI reasoning models refusing sampling parameters, and LiteLLM's own `UnsupportedParamsError` for the same model rules. That is a separate decision.

### CLI release checksums name the bare file (AIR-2268)
- **Each CLI asset's `.sha256` is one line, `<hex>  <asset>`**, so `shasum -a 256 -c airprompter-linux-x64.sha256` (or `sha256sum -c`) works in the folder the asset was downloaded to. It used to name `dist/<asset>`, the path on the build runner, and the check failed with "No such file". `cli/scripts/checksum.mjs` writes it the same way on every platform; `cli/test/checksum.test.ts` checks the format and runs the platform's own checker on it, and the release job checks each `.sha256` beside its asset before uploading. The verify action reads only the digest, so it is unaffected.

### What 1.0 promises (AIR-2313, TypeScript)
- **Each layer subpath is a curated list.** `/core`, `/sync`, `/runtime` and `/telemetry` now resolve to `src/<layer>/public.ts`, not to the layer's barrel, which stays the internal surface the other layers import; `/testing` lists its names instead of `export *`. [docs/stability.md](docs/stability.md) says what the 1.0 promise covers and what sits outside it (`/frameworks/contract`, `/frameworks/steps`, a layer's other names, anything past the exports map), and `sdk-typescript/test/publicSurface.test.ts` pins every promised name, one per line, and fails on a type a promised signature reaches that no specifier exports.
- **Removed from the subpaths** (still in the SDK, no longer public; no shim, as before 1.0):
  - `/core`: `AGENT_ID`, `APBUNDLE_INFO`, `AUDIENCE_LIMITS`, `BOOLEAN_SIGNALS`, `bundlePayloadBytes`, `capabilitiesImplemented`, `capturedAudienceIds`, `carriedPayloads`, `CATALOGUE`, `CHECK_BOUNDS`, `checkRefusal`, `checksRefusals`, `copyAudienceTags`, `COUNT_SIGNALS`, `countOf`, `defaultOf`, `diffReleases`, `DIRECTIVE_KINDS`, `disabledFrom`, `estimateTokens`, `evaluateCheck`, `experimentConflict`, `frozenExperiment`, `fsFailureCode`, `instant`, `JUDGE_RUBRICS`, `judgePrompt`, `judgeSignalsOf`, `matchesAudience`, `mintRunRef`, `newRunId`, `optionalPayloads`, `orderedSteps`, `OUTCOME_NAME`, `outputTextOf`, `parseJudgeReply`, `parseRunRef`, `passBpsOf`, `patternRefusal`, `projectChecks`, `PROTECTION_CRITERIA`, `RAMP_MAX_STEPS`, `RAMP_MIN_STEP_MS`, `referencedPayloads`, `releaseDigestInput`, `ReleaseSlotDiff`, `ReleaseSnapshot`, `rubricFromPrompt`, `RUN_REF_MAX_ENTRIES`, `RUN_REF_MAX_TOKEN_LENGTH`, `RUN_REF_READ_MAX_ENTRIES`, `RUN_REF_READ_MAX_TOKEN_LENGTH`, `RunRefFacts`, `runRefKeyFrom`, `RUNTIME_SIGNALS`, `servableExperiments`, `servableOverrides`, `servableSlots`, `signBytes`, `SLOT_TAG`, `slotHashes`, `SlotReleaseChange`, `SlotReleaseState`, `snapshotInference`, `STEP_STATUSES`, `StepError`, `stepName`, `TARGET_SLUG`, `UNIT_SIGNALS`, `validateJsonSchema`, `validAudienceIds`, `validAudienceInstant`, `validAudienceKey`, `validAudienceLabel`, `validAudienceManifest`, `validAudienceMinute`, `validAudienceSelector`, `validStepName`, `valueAtPath`, `verifyBytes`, `WINDOW_STATUSES`.
  - `/sync`: `DATASTORE_FORMAT`, `datastoreKeys`, `DatastoreKeys`, `DatastoreRecord`, `DatastoreRecordError`, `DatastoreRecordErrorCode`, `decodeDatastoreRecord`, `decryptPayload`, `DEFAULT_MAX_POINTER_AGE_MS`, `encodeDatastoreRecord`, `encodeKeySegment`, `encryptPayload`, `generationOfReleaseKey`, `globalKeyOf`, `HydrationPlan`, `isDatastoreRecordError`, `jitteredDelayMs`, `payloadAad`, `requiredModelsMissing`, `resolveHydration`, `rolloutOf`, `STORE_FORMAT_VERSION`, `STORE_FORMATS_READ`, `StoreFile`, `unwrapWithRawKey`, `wrapWithRawKey`.
  - `/runtime`: `classifyError`, `classifyResult`, `DEFAULT_RUN_IDLE_TIMEOUT_MS`, `DEFAULT_SOURCE_MAX_BYTES`, `DEFAULT_SOURCE_TIMEOUT_MS`, `disabledFrom`, `fillAsync`, `FilledRender`, `FillPlan`, `fillSync`, `INFERENCE_KEYS`, `MAX_OPEN_RUNS`, `pinVerdict`, `PinVerdict`, `planFill`, `RunHost`, `RunRecorder`, `RunRegistry`, `supplied`, `temperatureOf`, `topPOf`, `unsourced`.
  - `/telemetry`: `backoffDelayMs`, `DAEMON_DISCOVERY_FILE`, `DAEMON_DISCOVERY_FORMAT`, `DAEMON_DISCOVERY_MAX_AGE_MS`, `DAEMON_DISCOVERY_REFRESH_MS`, `DaemonDiscovery`, `daemonDiscoveryPath`, `DiscoveryResult`, `DroppedRow`, `epochMinute`, `ErrorClass`, `EXPORTED_CAP_BYTES`, `GRANT_REFRESH_MARGIN_MS`, `LAST_UPLOAD_MARKER`, `LATENCY_BUCKET_EDGES_MS`, `latencyBucketIndex`, `MANIFEST_GRACE_MS`, `MANIFEST_NAME`, `MANIFEST_SUFFIX`, `manifestNameOf`, `minuteOf`, `multipartBody`, `Observation`, `OPEN_SEGMENT_NAME`, `OPEN_SEGMENT_RECLAIM_MS`, `PostOutcome`, `postSegment`, `QUARANTINE_CAP_BYTES`, `QUARANTINE_RETENTION_MS`, `readDaemonDiscovery`, `readSegmentManifest`, `RefusalRow`, `removeDaemonDiscovery`, `RowVerdict`, `SEGMENT_NAME`, `SegmentManifest`, `segmentName`, `segmentNameOfManifest`, `SegmentPlanner`, `sha256Hex`, `SPOOL_MANIFEST_FORMAT`, `SpoolRow`, `UPLOAD_BACKOFF_BASE_MS`, `UPLOAD_BACKOFF_CAP_MS`, `UploadOutcome`, `UploadSegment`, `UploadSink`, `validateSpoolRow`, `WindowRow`, `writeDaemonDiscovery`, `writeSegmentManifest` (the row schemas and `UploadSink` have one home, `/core`).
  - `/testing`: `PROTOCOL`, `newKey`, `rootDocument`.
  - `/frameworks/openai`, `/frameworks/anthropic`: `OPENAI_METHODS`, `ANTHROPIC_METHODS`; `/frameworks/ai-sdk`: `generateResultShape`.
  - `@internal`, so out of the declarations: `SlotStore#state` (the file's shape is `protocol/store-format.md`'s), `StoreHooks.beforeRename` (a crash-test seam), `DirectorySinkOptions.manifest` (the agent's plumbing for the daemon).
- **Newly nameable** (types promised signatures already used): on the root `FlushOutcome`, `HeartbeatReporterName`, `SpoolDirSource`; on `/core` `AssignmentRefusal`, `AudienceObservation`, `AudienceSnapshot`, `CanonicalJsonRefusal`, `JudgeResult`, `JudgeRubric`; on `/sync` `ApplyPolicyPin`, `StoreHooks`; on `/runtime` `RegisteredSource`, `RenderValues`, `VariableSourceRegistry` (a type); on `/telemetry` `OutcomeDimensions`, `SinkFaults`.
- **CommonJS declarations.** Each exports-map entry now names its own declarations per condition (`import` → `dist/esm/*.d.ts`, `require` → `dist/cjs/*.d.ts`, built as CommonJS), in the SDK and the four packages beside it, so a `module: Node16` CommonJS consumer no longer gets TS1479 (`scripts/install-alone.mjs` type-checks one).
- **One `ap.attribute` scope per process.** Its `AsyncLocalStorage` lives on `globalThis` under a 1.x key, so an ESM copy and a CommonJS copy of the SDK in one process share it.

### What 1.0 promises (AIR-2313, Python)
- **Each module's `__all__` is its promise**, one name per line, pinned in `PROMISE` in `sdk-python/tests/test_package_shape.py`; [docs/stability.md](docs/stability.md) gains the Python table. A layer's other names stay attributes for the layers above, named once in `_FOR_THE_LAYERS_ABOVE`; `tools/lint_imports.py` holds the satellites to `__all__`, refuses a module reached through a layer's package (`from airprompter_agent.core import protocol`), and lets only this distribution name `core._util`.
- **The root is the Python counterpart of TypeScript's**: the agent, its options and results, and the run's types, 30 names, loaded on first use (PEP 562), so `import airprompter_agent.core` or a datastore package never loads the agent.
- **`py.typed`** in every distribution, so type checkers read the annotations the promise covers. A layer's barrel no longer imports what nothing outside the layer uses.
- **New `airprompter_agent.testing`** (`MemoryFs`, `FakeClock`), the one home of the CI kit; `airprompter_agent.core.testing` is gone (no shim).
- **The satellites stop importing `core._util`**: the datastores carry their own `put` condition check and the OTLP exporter its own timestamp.
- **Private from rc.6, though rc.5's notes listed them as public:** `AirPrompterAgent.begin_observation` (rc.5: "`ap.begin_observation(attribution, model)` is public") is `_begin_observation` from rc.6, because it has no TypeScript twin; the adapters reach it through the contract. `Rendered.run_bound` and `WorkflowStep.run_bound` (rc.5 listed them as new fields) are `_run_bound` from rc.6, for the same reason: the LiteLLM adapter reads them, and nothing else should. No shim: a caller of either goes through `ap.run` and the adapters.
- **Removed from the public lists** (no shim, as before 1.0; a layer's package keeps a name only where a layer above or a test uses it):
  - `airprompter_agent`: `agent`, `APBUNDLE_INFO`, `AppliedInference`, `apply_inference`, `arm_for_bucket`, `assign_arm`, `Assignment`, `ASSIGNMENT_MODULUS`, `AssignmentError`, `backoff_delay_ms`, `bucket_from_hash`, `bundle_payload_bytes`, `BundleError`, `BundleRelease`, `BundleReleaseRefused`, `canonical_bytes`, `canonical_json`, `CanonicalJsonError`, `CHECK_BOUNDS`, `check_kv_store`, `check_refusal`, `checks_refusals`, `classify_error`, `classify_result`, `clear_datastore_rollback`, `create_encrypted_bundle`, `create_plaintext_bundle`, `custom_key_provider`, `DATASTORE_FORMAT`, `datastore_keys`, `DatastoreRecordError`, `DatastoreRollbackResult`, `decode_datastore_record`, `decrypt_payload`, `default_of`, `DEFAULT_SOURCE_MAX_BYTES`, `DEFAULT_SOURCE_TIMEOUT_SECONDS`, `default_state_dir`, `Delimiters`, `DirectorySink`, `Disabled`, `disabled_from`, `distribution_key_id`, `DistributionKey`, `encode_datastore_record`, `encrypt_payload`, `epoch_minute`, `ERROR_CLASSES`, `estimate_tokens`, `evaluate_check`, `evaluate_checks`, `file_key`, `FileKvStore`, `fill_async`, `fill_sync`, `Filled`, `FilledRender`, `FillPlan`, `generate_p256_jwk`, `generate_x25519_key_pair`, `golden_reports_meet`, `GOLDEN_SET_FORMAT`, `GOLDEN_SET_VERSION`, `GoldenCaseResult`, `GoldenInvocation`, `GoldenReport`, `GoldenSetError`, `GrantDecision`, `HOST_SPOOL_BUDGET_BYTES`, `HydrationPlan`, `INFERENCE_KEYS`, `inspect_segment`, `is_known_time_zone`, `is_variable_source_error`, `is_variable_source_required_error`, `jittered_delay_ms`, `judge_prompt`, `JUDGE_RUBRICS`, `judge_signals_of`, `JudgeResult`, `JudgeRubric`, `key_thumbprint`, `KeyProvider`, `kms`, `kv_release_datastore`, `KvEntry`, `KvReleaseDatastore`, `KvStore`, `KvStoreReport`, `LATENCY_BUCKET_EDGES_MS`, `latency_bucket_index`, `LoadedRelease`, `LoadedSlot`, `MemoryKvStore`, `MemoryReleaseDatastore`, `MemorySink`, `mint_run_ref`, `minute_of`, `MissingVariableError`, `new_run_id`, `normalize_feedback`, `normalize_usage`, `NormalizedFeedback`, `Observation`, `observe_call`, `observe_call_async`, `ObserveTarget`, `open_bundle`, `ordered_steps`, `os_keystore`, `output_text_of`, `parse_golden_set`, `parse_judge_reply`, `parse_run_ref`, `parse_window`, `pass_bps_of`, `PassResult`, `pattern_refusal`, `payload_aad`, `PayloadDecryptError`, `placeholders_of`, `plan_fill`, `post_segment`, `project_checks`, `PROTECTION_CRITERIA`, `prune_datastore`, `public_jwk_of`, `pull_to_datastore`, `PullToDatastoreResult`, `referenced_payloads`, `RegisteredSource`, `release_digest`, `release_digest_input`, `ReleaseControl`, `ReleaseDatastore`, `ReleaseKey`, `ReleaseReader`, `ReleaseResolver`, `ReleaseSlot`, `render_template`, `RenderValues`, `resolve_hydration`, `ResolveOutcome`, `rollback_datastore`, `rollout_of`, `rubric_from_prompt`, `run_golden_set`, `run_ref_key_from`, `RunRefFacts`, `SEGMENT_MAX_BYTES`, `segment_name`, `SegmentPlanner`, `SERVERLESS_BUFFER_BYTES`, `sha256_prefixed`, `sign_bytes`, `SlotStore`, `SpoolSink`, `SpoolUploader`, `SpoolWriter`, `StepError`, `StoredReleaseRow`, `StoreError`, `StoreHooks`, `subject_hash`, `supplied`, `sync`, `sync_once`, `SyncClient`, `SyncPassOutput`, `telemetry`, `temperature_of`, `top_p_of`, `trusted_root_from_pinned_key`, `UNDEFINED`, `UnknownVariableError`, `unsourced`, `unwrap_with_raw_key`, `UpdateWindow`, `UploadGrant`, `UsageNormalized`, `validate_arms`, `validate_json_schema`, `validate_spool_row`, `validate_window`, `value_at_path`, `VariableSource`, `VariableSourceContext`, `VariableSourceError`, `VariableSourceInput`, `VariableSourceRegistry`, `VariableSourceRequiredError`, `vault`, `Verdict`, `verify_bytes`, `verify_manifest`, `verify_root_metadata`, `window_state`, `WindowState`, `wrap_with_raw_key`, `WriterIdentity`, `x25519_private_key_from_raw`, `x25519_public_key_from_raw`, `X25519KeyPair`, `xml_delimiters` (added: `VENDORED_BUNDLE_EXPIRY_WARNING_DAYS`).
  - `airprompter_agent.core`: `AGENT_ID`, `APBUNDLE_INFO`, `Assignment`, `AUDIENCE_LIMITS`, `bundle_payload_bytes`, `capabilities_implemented`, `captured_audience_ids`, `carried_payloads`, `CHECK_BOUNDS`, `check_refusal`, `checks_refusals`, `copy_audience_tags`, `count_of`, `default_of`, `estimate_tokens`, `evaluate_check`, `frozen_experiment`, `fs_failure_code`, `fs_or_default`, `generate_p256_jwk`, `instant`, `judge_prompt`, `JUDGE_RUBRICS`, `judge_signals_of`, `manifest_has_golden`, `matches_audience`, `mint_run_ref`, `new_run_id`, `optional_payloads`, `ordered_steps`, `output_text_of`, `parse_judge_reply`, `parse_run_ref`, `pass_bps_of`, `pattern_refusal`, `project_checks`, `PROTECTION_CRITERIA`, `RAMP_MAX_STEPS`, `RAMP_MIN_STEP_MS`, `referenced_payloads`, `release_digest_input`, `rubric_from_prompt`, `run_ref_key_from`, `RUN_REF_MAX_ENTRIES`, `RUN_REF_MAX_TOKEN_LENGTH`, `RUN_REF_READ_MAX_ENTRIES`, `RUN_REF_READ_MAX_TOKEN_LENGTH`, `RunRefFacts`, `servable_experiments`, `servable_overrides`, `servable_slots`, `sign_bytes`, `sink_status`, `slot_hashes`, `SLOT_TAG`, `step_name`, `STEP_STATUSES`, `StepError`, `SUPPORTED_PROTOCOL_MAJORS`, `TARGET_SLUG`, `UNDEFINED`, `utf16_length`, `valid_audience_ids`, `valid_audience_label`, `valid_audience_manifest`, `valid_audience_minute`, `valid_audience_selector`, `valid_step_name`, `validate_json_schema`, `value_at_path`, `verify_bytes`, `WINDOW_STATUSES`.
  - `airprompter_agent.sync`: `DATASTORE_FORMAT`, `datastore_keys`, `DatastoreKeys`, `DatastoreRecordError`, `decode_datastore_record`, `decrypt_payload`, `DEFAULT_MAX_POINTER_AGE_MS`, `encode_datastore_record`, `encode_key_segment`, `encrypt_payload`, `generation_of_release_key`, `HydrationPlan`, `jittered_delay_ms`, `payload_aad`, `required_models_missing`, `resolve_hydration`, `rollout_of`, `unwrap_with_raw_key`, `wrap_with_raw_key`.
  - `airprompter_agent.runtime`: `classify_error`, `classify_result`, `copy_inference`, `DEFAULT_RUN_IDLE_TIMEOUT_MS`, `DEFAULT_SOURCE_MAX_BYTES`, `DEFAULT_SOURCE_TIMEOUT_SECONDS`, `disabled_from`, `fill_async`, `fill_sync`, `Filled`, `FilledRender`, `FillPlan`, `INFERENCE_KEYS`, `MAX_OPEN_RUNS`, `PendingObservation`, `plan_fill`, `Run`, `RunHost`, `RunRecorder`, `RunRegistry`, `RunScope`, `supplied`, `temperature_of`, `top_p_of`, `unsourced`, `Workflow`, `WorkflowStep`.
  - `airprompter_agent.telemetry`: `backoff_delay_ms`, `DAEMON_DISCOVERY_FILE`, `DAEMON_DISCOVERY_FORMAT`, `DAEMON_DISCOVERY_MAX_AGE_MS`, `daemon_discovery_path`, `DAEMON_DISCOVERY_REFRESH_MS`, `epoch_minute`, `ERROR_CLASSES`, `LATENCY_BUCKET_EDGES_MS`, `latency_bucket_index`, `MANIFEST_GRACE_MS`, `MANIFEST_NAME`, `manifest_name_of`, `MANIFEST_SUFFIX`, `minute_of`, `Observation`, `post_segment`, `read_daemon_discovery`, `read_segment_manifest`, `remove_daemon_discovery`, `RunDimensions`, `RunTotals`, `segment_name`, `segment_name_of_manifest`, `SegmentPlanner`, `sha256_hex`, `SPOOL_MANIFEST_FORMAT`, `SpoolRow`, `StepTotals`, `validate_spool_row`, `write_daemon_discovery`, `write_segment_manifest`.
  - `airprompter_agent.frameworks.openai`: `OPENAI_METHODS`.
  - `airprompter_agent.frameworks.anthropic`: `ANTHROPIC_METHODS`.

### Settled before the freeze (AIR-2313)
- **The Python SDK's HTTP client is its own seam.** `transport=` (the agent, `SyncClient`, the uploader, the OTLP exporter) takes a `Transport`: any callable from `HttpRequest` to `HttpResponse` (`airprompter_agent.core`) that sends one request and returns its answer, raises `TimeoutError` for a timeout and any other exception for no answer, and may be called from several threads. The SDK follows redirects itself and drops `authorization` when one leaves the origin, so a transport never handles either. httpx stays the default (`default_transport()`), in no public signature, so moving off it later breaks no caller; `airprompter-agent-otel` no longer depends on httpx itself. **Breaking for the rc line:** an `httpx.BaseTransport` passed as `transport=` is refused with a `TypeError` at the door; wrap it as a function (`lambda request: …`) that sends `request` and builds an `HttpResponse`. A weekly canary (`wrap-latest.yml`) runs the default transport on the newest httpx.
- **Satellites at 1.0.0:** `version-lockstep --set` writes the SDK peer exactly on a candidate and `^<version>` from a final version on (Python: `==` and `>=<version>,<<major+1>`), so a 1.1.0 SDK installs beside a 1.0.0 datastore. The Python classifier follows (`4 - Beta` on a candidate, `5 - Production/Stable` after); `3 - Alpha` is gone.
- **A release is `--set` alone:** both lockstep tools move the version in the READMEs that name it, and from a final version on drop the candidate-only advice (`<!-- release-candidate -->` blocks), which their checks refuse on a final version. Every npm and PyPI page (`packages/*/README.md`) now carries an install line.
- The CLI's version is tied to the SDK's only on a candidate (`version-lockstep --set` moves it while it is tied), so a CLI-only patch after 1.0.0 passes the shape test. The Steps core reports `airprompter-automation/<SDK version>`, no longer a hard-coded rc.5. `wrap-latest.yml`'s Python job installs with `tools/install_dev.py`. The `Placement` examples (and the LangChain adapter) test `kind !== "approved"`, so a kind a later minor adds runs the caller's own path.
- **Deferred, on purpose:** widening the shared optional peers (`zod` to `^3.25.0 || ^4.0.0`, low framework floors) waits for AIR-2234 to prove the LangChain adapter on zod 3, as AIR-2313 says. The heartbeat's version string differs between the SDKs on a candidate (`1.0.0rc5`, `1.0.0-rc.5`; the schema allows both, and on 1.0.0 they agree); the console check is prompt-haven's. The OTel duration description needs a ticket that owns `otel-mapping.json`.

### Zapier and n8n on 1.0.0-rc.5
- **`integrations/zapier` and `integrations/n8n` depend on `@airprompter/agent-sdk` `1.0.0-rc.5`** (exact pin, registry lockfiles). rc.5 pins AirPrompter's production root, so a Production connection needs no root key in either. The n8n credential's Root Public Key is for a deployment the SDK does not pin (Staging) or a local registry only, and the n8n README no longer carries the prod key to paste.
- **n8n: the `content-length` workaround is gone.** rc.5's telemetry upload leaves the header to the HTTP client, so the node uses the core's own fetch again (`withoutContentLength` is removed). `test/n8n/dispatcher.test.ts` still runs Report Run under n8n's undici as the global dispatcher, and now checks that the SDK sets no `content-length` itself.

### A run row says whether its model calls were measured (AIR-2547, protocol 4.1.0; targets 1.0.0-rc.6)
- **Window rows gain `callsReportedRuns`**, a measure (not in the key): how many of the row's runs had every model call measured. A run that made no model call counts, so a reader can tell it from a run whose call was dropped or reported no usage. Before, both arrived as `modelCalls: 0`, `usageSource: "unavailable"`. `ap.observe` and `ap.report` count a one-call run when its `usageSource` is not `unavailable`. See the [protocol changelog](protocol/CHANGELOG.md).
- **`RunTotals` gains a required `callsReported` / `calls_reported`.** A public shape for third-party spool writers.
- **The run session counts calls begun and not settled.** `beginMeasure` / `begin_measure` (and `measureCall`, `instrument`, the AI SDK adapter) open the call on the run when it starts. A run that ends before the call settles writes `callsReported: false` and `usageSource: "unavailable"` for the slot. The late record is still dropped with one log, never a second row. A declined or unrendered slot's error row is `callsReported: false` too. The session hook is internal: TS `callBegun`, `@internal`, off the `.d.ts`; Python `_call_begun`.
- **LiteLLM:** the callback implements `log_pre_api_call`, which LiteLLM runs with the caller's context before the request, for sync and async calls. It opens the call on the live run its signed reference names (or, for a workflow step, the caller's open run), keyed by `litellm_call_id`. The log then settles the call on that run, whatever thread it fires on. A call whose log lands after `ap.run` ended leaves its run written as not measured. Open calls are bounded at 1,024; calls of ended runs are evicted first. The callback's events are unchanged.
- **Heartbeat and manifest report protocol `4.1.0`.**

### A refused root document is its own heartbeat field, not a refused release (AIR-2565, protocol 4.3.0)
- **The heartbeat gains `rootRefusal: { reason, at }`**, in both SDKs: a root document the instance turned down (R1–R5) since it last accepted one or started, the latest code and when that code was first refused. It clears when a root document is accepted, an identical copy of the trusted one included, so a stale `root.json` that a cache later replaces stops being reported on the next pass, not at the next release. `status().rootRefusal` (TypeScript) / `status().root_refusal` (Python) carry it; new type `RootRefusalCode` on `@airprompter/agent-sdk/core`.
- **`applyState` and `refusal` speak only about releases.** A refused root document used to set `applyState: "refused"` and `refusal: root_*` until the next activation, though the instance kept serving. At the 2027-01-15 root rotation one stale copy of `root.json` would have painted every instance refused. `status().lastRefusal` / `last_refusal` is now only ever a release's. So is `applyState: "refused"`: an origin that did not answer (`unauthorized`, `forbidden`, a network error) is the sync outcome (`lastSyncOutcome`), and it no longer leaves `applyState` at `refused` until the next activation.
- **`syncOnce` / `sync_once`:** a refused root document calls the new `onRootRefusal(reason)` / `on_root_refusal`, never `onRefusal`; an accepted one calls `onRootAccepted()` / `on_root_accepted`. The agent logs `root_refused` (no longer `sync_refused`) for it.
- **Steps core: a root that does not verify is `refused`, not `unreachable`.** When AirPrompter answers with a root document that does not descend from the root the build pins, or a release its keys did not sign (`unknown_signing_key`, `signature_invalid`, `signature_threshold`, `signing_key_expired`, `root_expired`), and nothing verified is stored, the step fails with a non-retryable `refused` that says the connection and the app's pinned root disagree. Zapier used to retry it forever (`ThrottledError`) and n8n said "retrying may help". A real network failure stays `unreachable` (retryable), and a verified stored copy still serves beside a refused root document. The integrations pick this up when they move past 1.0.0-rc.5; until then their `root-pin` fixtures record rc.5's `unreachable`.
- **Conformance:** a new Steps kind, `root-refused` (`conformance/frameworks/fixtures/steps/root-refused-ts.json`), with a step-program host event `{ "op": "rootDocument", "serve": "foreign" | "release" }`. The Steps core owes it in each language it ships in. The Steps `root-pin` fixture now expects `refused`.
- Size budget `.` 290 000 → 295 000 bytes (291 620 built). Line pins: `agent.ts` 2551 → 2581, `agent.py` 2675 → 2709.
- **Heartbeat and manifest report protocol `4.3.0`.**

## 1.0.0-rc.5 — 2026-11-27 (protocol 4.0.0)

The fifth release candidate: one contract for every framework adapter (AIR-2231), the OpenAI, Anthropic, Vercel AI SDK and LiteLLM support rebuilt as adapters on it, and the wrapped clients of rc.4 removed. It is also the first release since rc.4, so it carries **AirPrompter's production trust root pin** (#110): the Steps core can verify a production manifest only from this release on, and so can any agent pointed at the production service. The Zapier and n8n integrations get it with their own move to rc.5 (they still pin rc.4). Protocol unchanged. Python moves in lockstep (`1.0.0rc5`). The CLI's version moves with it (lockstep); `cli/src` uses nothing removed here, so tagging `cli/v1.0.0-rc.5` is the release's call.

`1.0.0-rc.1` was once reserved for this contract. That reservation is void: rc.2 to rc.4 shipped first, and a lower version would never be resolved over them, so the contract ships as rc.5 (decided by the orchestrator under the owner's delegation, 2026-11-27).

### An agent pinned to AirPrompter's root learns the signing keys by itself
- **The quick start works as written.** `AirPrompterAgent.start` fetched the root document (the signing keys under the pinned root) only when `sync.rootUrl` was set, so an agent copied from the README (`root: { pinned }` alone) refused every release (`unknown_signing_key`) and served the caller's own prompt forever. Now a pin that is one of AirPrompter's hosted roots (`HOSTED_ROOTS`, matched by key thumbprint, in the environment `root.hostedEnvironment` names, default `prod`) reads that environment's document, `https://api.airprompter.com/roots/prod/root.json` or `https://api.airprompter.dev/roots/dev/root.json`, and logs `root_url_default`. The document is verified against the pin exactly as before: the default changes where it is fetched from, never what is trusted. An explicit `sync.rootUrl` (`root_url`) wins. Any other pinned root (`airprompter dev`, your own service, `staging`) has no default: a runtime that would sync with it fails at `start` with `AgentStartError("invalid_options")` naming the line to add (`sync: { rootUrl: "https://<your service>/roots/<env>/root.json" }`), or, with a vendored bundle or a datastore, starts and logs `root_url_missing`. A dev pin left on `hostedEnvironment: "prod"` (or the reverse) fails naming the right one. A runtime that never syncs (no `apiKey`, `sync.mode: "offline"`, a full root document) is unchanged. The root document is read with `If-None-Match`, and one that is not a root document at all is refused (`root_signature_invalid`) without stopping the pass. `HOSTED_ROOTS` (now frozen) and `hostedEnvironmentOfRoot` are in `/core` (`hosted_environment_of_root` in Python); the Steps subpath's `HOSTED_ROOTS` is the same table. Both READMEs show the production key in full, and a test in each SDK runs the README quick start against the fake control plane (and, in TypeScript, type-checks it) and requires an approved render.

### One contract for every framework adapter (AIR-2231, Python)
- **New `airprompter_agent.frameworks.contract`**, the twin of the TypeScript one and **outside the 1.0 promise**: `acquire_run`, `choose_model`, `settings_for` (a `MappedSettings` with `values`, `unsupported`, `overridden`), `measure_call` / `measure_call_async`, `begin_measure`, `apply_settings`, `instrument_client`, `ADAPTER_EVENTS` (the same event names as TypeScript), the run types. It sits behind the internal module `airprompter_agent.runtime.adapter`, which only the contract may import (`tools/lint_imports.py`).
- **New adapters:** `airprompter_agent.frameworks.openai` and `.anthropic` (`instrument(client, ap, slot=None, model_for=None, now=None)`, `apply_placement`), sync and async clients alike (an async client places with `run.place_async`); `airprompter_agent.frameworks.litellm` (`AirPrompterLiteLLMCallback`, `litellm_metadata(target)` with `target` a rendered prompt, a workflow step or `(run, slot)`, and `litellm_params(placement)`). The rules are the TypeScript ones: approved text in the system position on a copy, the release's model or a decline, sealed settings, one run per request, a `.stream()` helper on a slot-bound client passes through unmeasured, a scope-mode call to another model goes out unobserved.
- **LiteLLM** attributes only by the signed run reference in `metadata["airprompter"]` (`tag` and `runRef`): the entry whose tag matches is read; a reference that does not verify, or names no such entry, files nothing; unsigned metadata and text matching are gone. The call is recorded into the live run that reference names, found by an internal lookup, so it lands on its run whichever thread LiteLLM 1.111 logs on (a sync `stream=True` call logs on a worker thread without the caller's context). LiteLLM logs after the call returns, so with `litellm_metadata((run, slot))` a record that arrives after its run ended is dropped with one `adapter_late_record` log, never a second row; measure in-run calls with `measure_call` at the call site to keep every one. A call sent under another model than the reference's is not counted. Outside any run, `litellm_metadata(rendered)` is a one-call row. The lookup is internal to the adapter contract (both SDKs' run registries gain one read-only function; it never opens, extends or revives a run) and is on no public list.
- **Breaking for the rc line.** Removed with no replacement shim: `ap.wrap`, `ap.attribution_for`, the private `_wrap_hooks`; the `airprompter_agent.integrations` package (`chat_completion`, `chat_completion_async`, `responses_create`, `responses_create_async`, `messages_create`, `messages_create_async`, `litellm_inference`, the old callback); from `airprompter_agent.runtime`: `RenderRegistry`, `request_texts`, `WRAPPED_METHODS`, `WrapHooks`, `wrap_client`, and the `runtime.wrap` module (now `runtime.proxy`, internal). `apply_inference` takes no `model=` and `AppliedInference` has no `skipped`.
- **Log events are renamed as in TypeScript** (`ADAPTER_EVENTS`): the Python `wrap_*` events become `adapter_*` (`adapter_unattributed` now once per method), and `adapter_late_record` is new (a record that arrived after its run ended, dropped).
- **`Rendered.run_bound` and `WorkflowStep.run_bound`** (new, default `False`): set when rendered or resolved inside an open run, so the LiteLLM callback treats a late record as that run's (dropped), never as a second run. A public shape gains a field; TypeScript has no LiteLLM adapter and no twin yet.
- **`ap.begin_observation(attribution, model)`** is public (was `_begin_observation`), and inside a run that pinned the slot it now folds into the run, as `ap.observe` does. New `ap.current_attribution()`.
- **Moving over:** `ap.wrap(OpenAI())` → `instrument(OpenAI(), ap, slot=...)` from `airprompter_agent.frameworks.openai` (or `.anthropic`); `chat_completion(ap, rendered, client, ...)` → the instrumented client inside `ap.run` (or inside `with ap.attribute(rendered):` with no slot); `litellm_inference(rendered)` → `litellm_params(placed)`; `from airprompter_agent.integrations.litellm import AirPrompterLiteLLMCallback` → `from airprompter_agent.frameworks.litellm import ...`.
- **Lint and budgets:** an adapter imports only the contract, its own folder, the standard library and its framework; `core`, `sync`, `runtime`, `telemetry` and the agent import no framework package; `tests/test_package_shape.py` pins `agent.py` at 2517 lines and fails an adapter over 300.

### One contract for every framework adapter (AIR-2231, TypeScript)
- **New `@airprompter/agent-sdk/frameworks/contract`**: the run types and `acquireRun`, `chooseModel`, `settingsFor`, `measureCall`, `beginMeasure`, `applySettings`, `instrumentClient`, `ADAPTER_EVENTS`. Public so a third-party adapter can read it, and **outside the 1.0 promise**: a minor may change it while the LangChain and OpenAI Agents adapters prove its shapes. None of it is on `/runtime`: it sits behind an internal barrel (`runtime/adapter/`) that only the contract may import.
- **New adapters:** `@airprompter/agent-sdk/frameworks/openai` and `/frameworks/anthropic` (`instrument(client, ap, { slot, modelFor })`, `applyPlacement`), and `/frameworks/ai-sdk` (`airprompterMiddleware(ap, { slot, modelFor, version })` for `wrapLanguageModel`). With a slot, each call gets the approved instructions in the system position, the release's model and its sealed settings, and is measured into the run; with no run open it is a one-call run. A call that names another model with no `modelFor` declines the slot (`model_unresolved`, one error row) and goes out unchanged: approved text never runs on a model the release did not pin.
- **Breaking for the rc line.** Removed with no replacement shim: `ap.wrap`, `ap.aiSdkMiddleware`, `ap.attributionFor`; from `/runtime`: `wrapClient`, `WRAPPED_METHODS`, `accumulatorFor`, `WrapHooks`, `RenderRegistry`, `requestTexts`, `hashText`, `aiSdkMiddleware`, `generateResultShape` (now on `/frameworks/ai-sdk`), `AiSdkMiddleware*` types, `ApplyInferenceOptions`; from `/core`: `ambiguousAudienceAttribution`. Matching a call to a prompt by hashing its text is gone: a direct client measures only with a slot or inside `ap.attribute(rendered, fn)`, and passes any other call through unobserved.
- **`applyInference` takes no `{ model }` option and never answers `skipped: "model_mismatch"`**: the adapter decides the model first (`chooseModel`), and a call to another model is declined before settings are applied. The `StreamKind` type on `/runtime` is renamed `RequestKind`.
- **Inside `ap.attribute`, without a slot,** a call to the release's model (or naming none) gets that model and the sealed settings; a call to another model with no `modelFor` goes out unchanged and is **not observed** (`model_unresolved`, logged once), so another model's numbers never count against the version. Under `ap.wrap` such a call was observed: an Azure deployment or a gateway alias now needs `modelFor` to be measured.
- **Log events are renamed and fixed** (`ADAPTER_EVENTS`): `wrap_unattributed` → `adapter_unattributed` (now once per method, not per call), `wrap_inference_overridden` → `adapter_inference_overridden`, `wrap_inference_unsupported` → `adapter_inference_unsupported` (always `settings: { setting, reason }[]`, the AI SDK's included), `wrap_tap_failed` → `adapter_tap_failed`, `wrap_attribution_failed` → `adapter_attribution_failed`; new `adapter_stream_helper_unmeasured` and `adapter_placement_failed`; `wrap_inference_model_mismatch` and `wrap_inference_failed` are gone. Every event carries `adapter` and, where there is one, `slot` and `method`.
- **`asResponse()` hands back an unread response**, in both modes: the body is parsed only when the caller awaits the call itself.
- **New `ap.currentAttribution()`**, so the agent satisfies `InstrumentRuntime`.
- **Moving over:** `ap.wrap(new OpenAI())` → `instrument(new OpenAI(), ap, { slot })` from `/frameworks/openai` (or `/frameworks/anthropic`); `ap.aiSdkMiddleware()` → `airprompterMiddleware(ap, { slot })` from `/frameworks/ai-sdk`; `ap.attributionFor(params)` → `ap.currentAttribution()` inside `ap.attribute(rendered, fn)`. A call that only carried a render's text is no longer matched: give the client a `slot`, or call it inside `ap.attribute`.
- **Lint and budgets:** an adapter imports only `./contract.js` and its own framework (an allowlist per adapter in `scripts/lint-imports.mjs`; LangChain is exempt until AIR-2234); core, sync, runtime, telemetry and the agent import no framework package; an adapter file over 300 lines fails `npm run size`; `agent.ts`'s line count is pinned by `packageShape.test.ts`. CONTRIBUTING.md has *Adding a framework adapter*.
- `ai` 7.0.162 is a pinned devDependency, so CI proves on the real AI SDK that `wrapGenerate` receives the object `transformParams` returned.

### Telemetry uploads under a host's own HTTP client
- **Fixed (TypeScript): telemetry never uploaded under a host's own undici.** Symptom: a `telemetry_flush_failed` log with `reason: "network:fetch failed"` on every flush, and no runs counted. Cause: the telemetry POST set `content-length` itself, and a userland undici installed as the global dispatcher (`setGlobalDispatcher(new Agent())`, which n8n does; reproduced with undici 7.30.2 and 8.12.4) refuses a caller-set one ("invalid content-length header"). The POST now leaves it to fetch, which derives it from the body, so nothing changes on the wire. The n8n node (`integrations/n8n`, pinned to `1.0.0-rc.4`) gets the fix when it moves to rc.5.
- **Python, for parity:** the uploader no longer sets `content-length` either; httpx always derived it, so there is no behaviour change.
- **Guards:** a regression test runs `postSegment`, the spool uploader and `flushTelemetry()` over `globalThis.fetch` under undici 7 and 8 as the global dispatcher against a local listener; a static test in each SDK flags SDK sources that set a client-owned header (`content-length`, `host`, `transfer-encoding`, `connection`, `keep-alive`, `expect`, …) in the usual shapes. `FetchLike` now documents that the SDK sends only end-to-end headers. `undici` 7.30.2 (and 8.12.4 as `undici-v8`) are pinned devDependencies.

### n8n: Report Run records inside a real n8n (AIR-2393)
- **Report Run never recorded in n8n.** n8n installs its own `undici` as the global `fetch` dispatcher, and that undici refuses the explicit `content-length` the SDK's telemetry upload sets (`invalid content-length header`), so the upload held and nothing was counted. `integrations/n8n` now hands the Steps core a `fetch` without that header (`fetch` computes it from the body). The SDK-side fix is to stop setting the header in `telemetry/uploader.ts`; `test/n8n/dispatcher.test.ts` says when the workaround can go.
- **Root Public Key is optional** in the n8n credential: Dev's root is pinned. Production still needs it on `1.0.0-rc.4`.
- **`integrations/n8n/scripts/live-n8n.mjs`** runs the node in a real, headless n8n (installed as a community package) against a live AirPrompter, for the n8n QA test (`integrations/n8n/qa/README.md`).
- **Self-hosted n8n only at launch**; depending on the SDK is accepted (decisions recorded on AIR-2393).

### Steps: the hosted prod root is pinned (AIR-2214)
- **`HOSTED_ROOTS.prod` is AirPrompter's production root** (key id `044af6e8…1793`), exactly as the root ceremony of 2026-11-27 wrote it (`infrastructure/trust/agent-root/prod/root-public.jwk.json` in the service repository). A Steps client pointed at the production service needs no `root` any more and no longer reports `root_not_pinned`. A test checks the real prod root document (`fixtures/hosted-prod-root.json`) against the pinned key, and refuses a document signed by any other root, including dev's. Zapier and n8n get it when they move to the release that carries it.

### Zapier and n8n on 1.0.0-rc.4
- **`integrations/zapier` and `integrations/n8n` depend on `@airprompter/agent-sdk` `1.0.0-rc.4`** (exact pin, registry lockfiles). Both now speak protocol 4.0.0 and refuse 3.x manifests, matching AirPrompter's dev server.
- **The temporary protocol override is removed** (added in #105). The Zapier tests run against the repository's registry at 4.0.0 again: `SERVED_PROTOCOL` is gone from `zapier.test.ts`, `startRegistry` loses its `protocol` option, and `devPlane` / `promoteRelease` in the CLI lose the test-only `protocol` override (`DevPromoteOverrides`). The n8n tests use rc.4's own `FakeControlPlane`, which stamps 4.0.0.

## 1.0.0-rc.4 — 2026-11-25 (protocol 4.0.0)

The fourth release candidate, on protocol 4.0.0 (`protocol/v4.0.0`, #105): hosted (managed) execution is removed from both SDKs, the CLI and the testing kit, and both SDKs read only protocol major 4. The CLI moves with it (`cli/v1.0.0-rc.4`). `1.0.0-rc.1` stays reserved for AIR-2231.

**Upgrade with your server.** rc.4 refuses a 3.x manifest (`protocol_unsupported`), and rc.3 does not read 4.x. Move from rc.3 to rc.4 at the same time as your AirPrompter server starts emitting `4.0.0` manifests. AirPrompter's dev server switches with this release; prod switches with its next release.

### Hosted execution is removed (AIR-2317 slice 4)
- **Breaking for the rc line.** Every agent runs on your own systems, so the managed client goes from both SDKs and the CLI.
- **Protocol 4.0.0.** Both SDKs, the CLI and the conformance harness speak protocol 4.0.0 (`PROTOCOL_VERSION`), read only major 4 (`SUPPORTED_PROTOCOL_MAJORS`), and refuse a 3.x manifest with `protocol_unsupported`. Heartbeats, bundles and spool reports carry `4.0.0`. A service must emit `protocol: "4.x.y"` in the manifest payload for this SDK to load it; see `protocol/CHANGELOG.md` › 4.0.0.
- **TypeScript, `@airprompter/agent-sdk` root:** `ManagedAgent`, `ManagedRunError`, `isManagedRunError`, and the types `ManagedStartOptions`, `ManagedRunOptions`, `ManagedRunResult`, `ManagedRunStream`.
- **TypeScript, `@airprompter/agent-sdk/runtime`:** the same, plus `parseSse`, `MANAGED_SDK_USER_AGENT`, and the types `ManagedCatalogue`, `ManagedSlot`, `ManagedRefusalCode`, `ManagedFetchLike`, `ManagedTarget`. The `runtime/managed/` module is gone.
- **Python, `airprompter_agent` and `airprompter_agent.runtime`:** `ManagedAgent`, `ManagedRunError`, `ManagedRunResult`, `ManagedRunStream`, `ManagedWorkflow`, `MANAGED_REFUSAL_CODES`, `MANAGED_SDK_USER_AGENT`, `parse_sse`. The `airprompter_agent.runtime.managed` module is gone.
- **Variables, managed-only parts (both SDKs):** `stricterSources` (TypeScript `/runtime`) and `stricter_sources` (Python `airprompter_agent`, `.runtime`, `.runtime.variables`) are gone. `VariableSourceError` loses the `"unfenceable"` reason. `planFill` / `plan_fill` take `text` as a string, never null, so a `source: runtime` hint no longer plans a variable the text does not use. `VariableSourceContext.versionId` / `version_id` and `arm` are always set (`string` / `str`, no longer nullable).
- **CLI:** `airprompter pull --tags-only` (the hosted catalogue) is gone.
- **Testing kit:** `FakeControlPlane` in both languages no longer serves `GET …/slots`.
- **Conformance:** the OpenAPI hosted-compatibility section of `run.mjs` and the catalogue section of `live.mjs` are gone with the routes they checked.

### Zapier and n8n on 1.0.0-rc.3
- **`integrations/zapier` and `integrations/n8n` depend on `@airprompter/agent-sdk` `1.0.0-rc.3`** (exact pin, registry lockfiles). They get the pinned hosted dev root, and a new connection's first Report run no longer fails.

## 1.0.0-rc.3 — 2026-11-17

The third release candidate, for the Steps core under Zapier and n8n: the hosted dev root is pinned, and a new connection's first Report run no longer fails. Protocol unchanged. Python has no changes and moves with the version only (lockstep). The CLI moves with it (`cli/v1.0.0-rc.3`). `1.0.0-rc.1` stays reserved for AIR-2231.

### Steps: a new connection's first Report run no longer fails (AIR-2392)
- **Report run waits out a slow first heartbeat.** A Steps session closes with `stop()`, which since rc.2 (AIR-2261) bounds its last pass at `telemetry.stopUploadTimeoutMs`, 2000 ms by default, and aborts whatever is still in flight. A new agent's first heartbeat, which issues the upload grant, takes longer than that on a cold service. It was aborted, so every new Zapier or n8n connection's first report came back as a retryable `unreachable … heartbeat_failed` with nothing recorded (2 of 2 live on dev). The Steps client now gives that pass its own per-request limit (`requestTimeoutMs`, default 8000 ms). It was verified live: a fresh dev agent's first report was accepted after about 3 s. The core agent's default is unchanged.

### Steps: the hosted dev root is pinned (AIR-2392)
- **`HOSTED_ROOTS.dev` is AirPrompter's dev root** (key id `86267aa3…df91`), exactly as the offline ceremony of 2026-09-14 wrote it (AIR-1935). A Steps client pointed at the hosted dev service needs no `root` any more. `HOSTED_ROOTS.prod` stays empty, so the production service still reports `root_not_pinned`, because its root ceremony has not run yet. A test checks the real dev root document against the pinned key and refuses a document signed by any other root.

### Zapier and n8n depend on the published SDK
- **`integrations/zapier` and `integrations/n8n` now depend on `@airprompter/agent-sdk` `1.0.0-rc.2` from npm** (pinned exactly; it ships `/frameworks/steps` and `ap.reportRun`), instead of `file:../../sdk-typescript/packages/sdk`. Their `.npmrc` (`install-links`) and n8n's `prepare:sdk` are gone, and building either one no longer needs the SDK built first.

## 1.0.0-rc.2 — 2026-11-16

The second release candidate. `1.0.0-rc.1` is kept for AIR-2231 (the adapter contract), which publishes the candidate after this one; npm and PyPI list rc.2 first until then. Protocol unchanged. The CLI moves with it (`cli/v1.0.0-rc.2`).

### `stop()` sends the last runs (AIR-2261, TypeScript and Python)
- **`stop()` uploads what it ends.** After ending open runs and closing the windows it makes one upload pass (a resident host's own uploader, `flushTelemetry()` on the memory sink), bounded by the new `telemetry.stopUploadTimeoutMs` / `TelemetryOptions.stop_upload_timeout_ms` (default 2000 ms from the call, `0` skips). It waits for an uploader pass already in flight first, so that pass cannot hide the last segment. At the bound TypeScript aborts every request the runtime has in flight, heartbeat and grant included (`FetchLike` and `UploadSegment` take an optional `signal`, `SpoolUploader.runOnce({ signal })`, `postSegment({ signal })`); Python leaves the pass on a daemon thread. Neither holds the process's exit; what did not go stays for the next start, and a pass that sends nothing logs `stop_upload_held`. No pass with `upload: false` or a directory spool this process does not upload. Before this, a short-lived process's last runs waited in the spool until the next start.
- **TypeScript: a `flushTelemetry()` after `stop()` waits for the flush `stop()` started**, so it cannot report `nothing` while that one is putting rows back. Flushes on the request path still never wait on each other.
- **Steps: `timedFetch` keeps the caller's `signal`** beside its per-request timeout, so the stop bound reaches Zapier and n8n requests.
- **`unknown_signing_key` says what to check:** every log event with that reason carries a `hint` naming the root's keys, the service, `hostedEnvironment` and `sync.rootUrl`.
- **Size budget:** `.` 275,000 → 285,000 bytes.

### Steps: one core for Zapier and n8n (AIR-2405, TypeScript)
- **New subpath `@airprompter/agent-sdk/frameworks/steps`** (outside the 1.0 promise for now): `createAutomationClient` and its contract (`AutomationClient`, `AutomationError`, `RolloutCursor`, `RolloutEvent`, …), `slotsOf`, `variablesOf`, `rolloutChanges`, `usageFrom` (token usage from the shapes model steps return), `runReportOf`, `errorClassOf`, `kvAutomationDatastore`, `seedDatastoreFromBundle`, and the trust helpers (`HOSTED_ROOTS`, `distributionKeyFor`, `connectionLabel`, `timedFetch`). It was `src/core/` in both integrations, byte-identical; they now import the SDK only through this subpath (`npm run lint:imports` checks `integrations/*`). Report run goes through `ap.reportRun` alone: the `ap.explain` + `ap.report` fallback is gone. Own size budget; the root entry is unchanged. Python follows in AIR-2406.
- **New in `/core`: `diffReleases(previous, next)`**, the per-slot change between two content-free release snapshots (`current`, `new_version`, `rolled_back`, `ab_started`, `ab_ended`, `dial:<weights>`, `disabled`, `enabled`, `removed`). The Steps trigger's events use it. TypeScript only for now (AIR-2406).

### A run reported by a later step (Zapier, n8n)
- **New: `ap.reportRun(runRef, { inputTokens?, cachedInputTokens?, outputTokens?, error?, latencyMs?, model?, slot? })`** (TypeScript). A prompt rendered in one stateless invocation (`render()` outside a run writes no row) is counted by a later invocation that holds only its `runRef` and the same Agent key or `runRefSecret`: one ordinary one-call run row, `count` 1, on the slot, version, arm and audience the reference carries, whatever release the reporting process holds. `error` takes an error class name or anything `classifyError` reads; only the class is written. With no `latencyMs` the row takes the time since the render's minute, an upper bound. Returns false and writes nothing for a reference that does not verify, a `slot` it does not name, several entries with no `slot`, or a value out of range. No protocol or row change, so Python is unchanged: `ap.explain` plus `ap.report` write the same row there.

### Zapier app (new, `integrations/zapier`, not published)
- **AirPrompter Agents for Zapier**: Get Prompt, Report Run and the Rollout Changed trigger over `@airprompter/agent-sdk`, with an agent Update key. The signed release is kept in `z.cache` (sealed to a key derived from the Update key), verified on every load, and served while AirPrompter is unreachable until the manifest's lease runs out. Its platform-agnostic core (`src/core`, `createAutomationClient`) imports nothing from Zapier. CI runs it against `airprompter dev`.

### n8n nodes (new, `integrations/n8n`, not published)
- **AirPrompter Agents for n8n** (`n8n-nodes-airprompter`): the AirPrompter node (Get Prompt, Report Run) and the AirPrompter Trigger (polling: new version, A/B start/end, dial-up step, rollback, disable) over `@airprompter/agent-sdk`, with an agent Update key. The signed release is kept on the n8n side — the n8n user folder when self-hosted, workflow static data without a disk — sealed to a key derived from the Update key, verified on every load, and served while AirPrompter is unreachable until the manifest's lease runs out. A vendored `.apbundle` seeds fully offline installs. Built on the same platform-agnostic core as the Zapier app (`src/core`, byte-identical). CI runs it against `airprompter dev`.

### Runs: several prompts in one request (AIR-2242)
- **Python gets the run session** (`airprompter_agent.runtime.run`): `with ap.run(...) as run:` and `async with ap.run(...) as run:` from one object, `run.place` (sync sources only) and `run.place_async`, `run.run_ref`, `set_tags`, `slot_for`, `decline`, `record_model_call(..., tools_observed=)`, `record_tool_call`, `end(error_class=None, interrupted=False)`, `ap.open_run`, `ap.current_run`, `ap.with_run`, `ap.explain`, and `ap.feedback(..., slot=)`. The same rows, rules and review fixes as TypeScript.
- **Python: a start with nothing promoted no longer raises.** It runs at generation 0 and `place` answers `passthrough no_verified_release`, as TypeScript has since S0. A missing subject is a fresh id per call, never the instance id, unless the experiment's `subjectKey` is `instance`.
- **A run holds several slots.** Each slot pins one version at its first `place`, and the run writes one run row per slot when it ends: `count` 1, `modelCalls`, tool counts and summed tokens, with `agentRun` 1 on the first row only, plus a `step` row per named step. This closes the rc.0 gap where `RunSession` wrote `modelCalls: 1` and `agentRun: 1` on every slot.
- **Breaking: `RunSession.id` is gone.** `run.runRef` is always a string, a getter that grows one entry per slot and keeps one run id. `RunInput.resume` takes a run reference. LangChain's graph state key is now `airprompter_run_ref` (was `airprompter_run_id`).
- **New on `RunSession`:** `setTags` (late tags for later slots), `slotFor(slots, name)`, `decline(slot, "model_unresolved")`, `step` and `outputText` on `recordModelCall`, `step` on `recordToolCall`, and `end({ interrupted: true })`, which parks a run for a resume in the same process.
- **`ap.feedback` files on every entry of a reference** unless `{ slot }` names one. `{ model }` on a reference with several entries needs `{ slot }`. **`ap.explain(runRef)`** decodes a reference.
- **The direct path joins a run.** Inside `ap.run`, `ap.prompt` and `ap.workflow` resolve through the run's pin, `ap.prompt`'s rendered `runRef` is the run's, and `ap.observe` folds into the run, so one request counts once.
- **The idle sweep** writes `interrupted` for a run no record failed (it wrote `ok`), runs at the edges of `invoke()` on serverless hosts, and holds at most 10,000 open runs.
- **The heartbeat's `runCounters.passthrough`** counts each passthrough reason once per slot per run, plus `unmapped_step` and `slot_not_in_release`.
- **LangChain:** a model the middleware cannot build writes one `model_unresolved` error row per run.
- **Size budgets:** `./runtime` 215,000 → 260,000 bytes, `.` 265,000 → 275,000.
- **Protocol 3.1.0: window rows v5, step rows v2.** Both gain a required `toolsReported`, true when the writer saw the row's tool calls, so `tools.calls: 0` means none ran. `usageSource` and `toolsReported` join the window key and the step key, so a `reported` run and an `unavailable` run in one minute land in two rows. `recordModelCall` takes `toolsObserved`, which LangChain sets on every call. A cut-over: old row versions are neither written nor read. See the [protocol changelog](protocol/CHANGELOG.md).

## 1.0.0-rc.0 — 2026-11-04 (protocol 3.0.0, Python 1.0.0rc0)

The release candidate for 1.0.0, published beside `latest`: `npm install --save-exact @airprompter/agent-sdk@1.0.0-rc.0`, `pip install "airprompter-agent==1.0.0rc0"`. Pin every package to the candidate, satellites included: an unpinned datastore installs the 0.x release, which brings the old split packages in beside the SDK. npm's default range, `^1.0.0-rc.0`, also matches later candidates, and a later candidate removes `ap.wrap`. pip's `--pre` opens prereleases on every dependency; `uv pip install` resolves the same pins with no flag. The CLI candidate is the GitHub pre-release `cli/v1.0.0-rc.0`; `@airprompter/cli` stays off npm. This is the version a dev environment on protocol 3.0.0 installs until 1.0.0.

Both SDKs speak protocol 3.0.0 and no other. See the [protocol changelog](protocol/CHANGELOG.md) for the wire.

### Known gaps
- **`RunSession` reports `modelCalls: 1` and `agentRun: 1` on every slot** (TypeScript), however many model calls a run makes. A later candidate records what the run did.

### One package per language
- **Breaking: install one package.** `@airprompter/agent-core`, `-sync`, `-runtime` and `-telemetry` are folded into `@airprompter/agent-sdk`, and `airprompter-agent-core`, `-sync`, `-runtime` and `-telemetry` into `airprompter-agent`. Nothing new is published under the old names.

  | Before | Now |
  | --- | --- |
  | `@airprompter/agent-core` | `@airprompter/agent-sdk/core` |
  | `@airprompter/agent-core/testing` | `@airprompter/agent-sdk/testing` |
  | `@airprompter/agent-sync` | `@airprompter/agent-sdk/sync` |
  | `@airprompter/agent-runtime` | `@airprompter/agent-sdk/runtime` |
  | `@airprompter/agent-telemetry` | `@airprompter/agent-sdk/telemetry` |
  | `@airprompter/otel-bridge` | `@airprompter/agent-otel/exporter` |
  | `airprompter_agent_core` | `airprompter_agent.core` |
  | `airprompter_agent_sync` | `airprompter_agent.sync` |
  | `airprompter_agent_runtime` | `airprompter_agent.runtime` |
  | `airprompter_agent_telemetry` | `airprompter_agent.telemetry` |
  | `airprompter_agent_telemetry.otel` | `airprompter_agent_otel.exporter` (distribution `airprompter-agent-otel`) |

- **Breaking: the TypeScript root exports a list, not everything.** `@airprompter/agent-sdk` exports `AirPrompterAgent`, its option and result types, and the hosted client. Every other name moved to its subpath: `import { publicJwkOf } from "@airprompter/agent-sdk/core"`.
- **`@airprompter/agent-otel` and the `@airprompter/datastore-*` packages take the SDK as a peer** at the same version, so an application holds one copy. The Python satellites pin `airprompter-agent` exactly.
- **Python extras moved to the one distribution:** `kms`, `vault`, `keyring`, `openai`, `anthropic`, `litellm`.
- **`httpx` is bounded below 1.0** (`>=0.27,<1`) in `airprompter-agent` and `airprompter-agent-otel`: its 1.0 prereleases take no `timeout` on `Client`, and `start()` needs it.
- **`SDK_VERSION` has one source per language:** written from `packages/sdk/package.json` at build, read from the installed distribution's metadata in Python (`0+unknown` when the source runs with no metadata beside it).
- **The import lint in both languages holds a layer to another layer's package,** never a module inside it.
- `version-lockstep.mjs` and `version_lockstep.py` read a prerelease in either form, `1.0.0-rc.0` or `1.0.0rc0`.
- `release.yml` publishes a prerelease under the npm dist-tag `next` and marks its GitHub release a pre-release.
- `tag-release.yml` and the verify action accept a prerelease tag such as `cli/v1.0.0-rc.0`. Conformance and protocol tags stay final-only.

### Added
- `runRefSecret` and `runRefPreviousSecrets` on `start()` (Python: `run_ref_secret`, `run_ref_previous_secrets`). A run reference now works on any instance of an agent and target; the key derives from the secret, else the Agent key.
- `recordRun` and `recordStep` on `SpoolWriter` (Python: `record_run`, `record_step`), and the `RunTotals`, `StepTotals`, `RunDimensions`, `TokenTotals`, `StepRow` and `STEP_BOUNDS` exports.
- `step` on `ap.report`, `ap.observe` targets and `ap.attribute`; `toolCalls` on `ap.report` and `ap.observe` (Python: `tool_calls`).
- `newRunId`, `runRefKeyFrom` and the `RUN_REF_*` bounds; `servableSlots`, `servableExperiments`, `servableOverrides`; `frozenExperiment`; `SUPPORTED_CAPABILITIES`; `capabilitiesImplemented`; `HostedEnvironment`; `TARGET_SLUG`; `AGENT_ID`; `countOf`; `SLOT_TAG`, `WINDOW_STATUSES`, `STEP_STATUSES`, `USAGE_SOURCES`, `ERROR_CLASSES`.
- `slotHashes`, `carriedPayloads`, `optionalPayloads`, and `carrying` and `absentRequires` on `verifyManifest` (Python: `slot_hashes`, `carried_payloads`, `optional_payloads`, `carrying`, `absent_requires`).

### Changed
- **`artifactId` is required on `ap.report`, `ap.observe` targets and spool observations** (Python: `artifact_id`). `ap.report` logs `observation_dropped` and drops a row it cannot write; it never throws.
- **Telemetry never replaces a model result:** a failure to record is logged, and `ap.observe` returns the result or re-raises the provider's own error.
- **`Target` is any lowercase slug**, and `start()` refuses anything else, or an `agentId` that is not an identifier, with `invalid_options`. `HostedEnvironment` names a deployment.
- **`RunRefFacts` holds `runId` and `entries`.** `parseRunRef` takes one key or a list.
- **An override this SDK cannot serve:** if an arm loses the override of the experiment's own tag, or the `subjectKey` is unknown, the host sits the experiment out (base text, arm `none`, bucket null); an unmet override of another tag goes alone. An experiment with every arm disabled stops a host that sits it out, and a pinned run.
- **An audience selector this SDK cannot read loads and matches nothing.** An unknown `audienceId` and a fingerprint mismatch stay refused.
- **`experimentConflict` refuses an arm-scoped disable with no `experimentId`**, and `status().ramps[].tag` is never null.
- **Spool uploaders strip unknown fields, skip rows they cannot read and count those lines in a `dropped` row's new `lines` field.** Only corruption quarantines a segment. `inspectSegment` returns `skipped`, `stripped` and `payload`. Status is a closed list per row type; a later value is skipped, and a member of the other row form is refused.
- **A spool writer drops a bad observation** with `telemetry_tag_invalid` and its siblings, so no writer input can quarantine a segment. A tag carrying `#N` is one of them.
- **`airprompter dev`, `--environment` and every other target option take a slug.** `telemetry validate` reports what an uploader would clean up.
- **Python `healthz` at generation 0 is `degraded`**, as TypeScript's is.
- **`pullBundle` and `airprompter pull` carry every payload a release names**, including a slot this SDK cannot serve, and take a release with a capability they lack. `store.load` treats a missing payload named only under `requires` as an absent slot, so a host that gains a capability comes up serving and a sync picks the slot up at the same generation, trying once. A bundle host picks it up at its next generation.
- **A manifest refused for a capability still delivers its disables**, on a sync pass, a bundle or a datastore read. They stack on the active release's own, and the next refused manifest replaces them. `onDirectives` takes `{ reduceOnly: true }` on that path (Python: `reduce_only`).
- **`store.stage` refuses any entry whose name is not a content hash or whose bytes do not hash to it**, referenced or not.
- **`ap.feedback` returns false for a token that is not a string.**
- **`airprompterd`'s fallback report fills every field the heartbeat requires**, and `report.required` in the spool manifest equals the heartbeat's list minus `spool`.
- **`airprompter telemetry validate` reports what an uploader would strip or skip**, and says `would not ship as written`.

### Removed
- `protocolAtLeast`, `AUDIENCE_CAPABILITY`, `AUDIENCE_PROTOCOL_VERSION`, `experimentForTag`, `experimentsOf`, the `experiment` manifest member and `ManagedCatalogue.experiment`, in both SDKs (Python: their snake_case names).
- `onLeaseExpiry` and all halt behaviour: `status().onLeaseExpiry`, the `lease_expired` value of `RenderRefusedError` and `UnavailableReason`, and the healthz reason `lease_expired_halt`. A lapsed lease reports stale, degraded with reason `lease_expired`, and keeps serving.
- The healthz `failing` level and the 503 answer: no rule stops an agent from serving.
- `Disabled.arms` as an input. Arm-scoped disables are per experiment; the status and heartbeat view stays flat.
- The `sync.mode: "daemon"` refusal.

## 0.6.0 — 2026-11-04 (protocol 2.0.0)

TypeScript only. The Python SDK stays at 0.5.0 until AIR-2242 brings the same run session to it. No schema, vector or wire byte changed.

### Added
- `@airprompter/agent-sdk/frameworks/langchain`: `airprompter(ap, { slots })`, middleware for `createAgent`. It runs the agent on the approved prompt and model, and counts one request as one run. The root import never loads LangChain. List it last in `middleware`.
- A run: `ap.run(input, fn)`, `ap.openRun`, `ap.currentRun` and `ap.withRun`. One run holds one version per slot, a disable applies at the next `place`, and a run with no activity for `runIdleTimeoutMs` (default 15 minutes) ends by itself. A run's calls recorded through `recordModelCall`, as the LangChain middleware does, write one row with `count` 1, the run's total tokens and its wall-clock latency. `ap.prompt` plus `ap.observe` still count per call, inside a run or not, until AIR-2242.

### Changed
- **`start()` no longer throws `no_verified_release`.** With nothing promoted an agent starts at generation 0, logs `started_without_release` with the control plane's answer, keeps syncing, and takes the first promotion with no restart. Plain `ap.prompt(...).render()` has no prompt to fall back on, so it now throws at the first render instead of at start.
- **`healthz` at generation 0 is `degraded`, not `failing`**, so a liveness probe does not restart a working agent on a 503.
- **An absent subject is a fresh id per call, not the instance id.** Before, a small fleet could never reach a 5 % arm, because it split instances, not users. A call with no subject no longer sticks to one arm: pass a subject for that. `subjectKey: "instance"` still splits by instance.

## 0.5.0 — 2026-10-07 (protocol 2.0.0)

### Changed
- Audience targeting has one capability, `audience`, and one selector shape. Tag conditions require an explicit `is` or `contains` operator and combine with implicit AND semantics.
- The first heartbeat advertises audience support without registration. Names-only registration begins after the authenticated service response echoes protocol 2.0.0 and the capability.
- Targeted manifests from the unpublished draft protocol are refused. Non-targeted major-zero manifests remain readable.

## 0.4.1 — 2026-10-06 (protocol 1.1.1)

### Added
- Hosted `ManagedAgent` clients accept process and per-run arbitrary tags, match signed audience selectors locally, and transmit only opaque audience ids.
- A catalogue that advertises `catalogue_generation` makes hosted runs carry its signed generation. A stale catalogue refusal refreshes `/slots`, recomputes audience membership from current local tags, and retries once; older services remain compatible because their catalogues do not advertise the field.

### Fixed
- Workflow step telemetry such as `onboarding.flow#1` now passes the shared protocol, TypeScript, and Python validators.
- Hosted clients preserve workflow telemetry and catalogue-refresh behavior introduced in this release line.
- All-device audiences remain server-derived; managed clients submit only locally matched tag audiences.

## 0.4.0 — 2026-10-06 (protocol 1.1.0)

### Added
- Local arbitrary-tag audiences with case-sensitive `is` and `contains` predicates. Every condition must match; tag values stay on the host and only registered tag keys are reported.
- Artifact-aware protocol-v3 telemetry windows and signed run references preserve Team prompt identity, audience membership, model, and original run minute for delayed feedback.
- Feedback accepts an actual-model override so ratings merge into the same window when a provider call overrides the prompt's configured model.

### Changed
- This unpublished draft introduced capability negotiation for audience targeting; protocol 2.0.0 replaces the draft contract before production release.
- npm and PyPI packages remain lockstep at SDK 0.4.0.

## CLI 0.3.0 — 2026-10-03 (SDK 0.3.0, protocol 0.3.4)

- Ships the CLI changes documented under SDK 0.3.0 as four signed single-file executables. The daemon now ships telemetry only; `status`, `doctor`, `unlock`, `rollback` and `policy` use the local store and daemon discovery file. Operators upgrading from CLI 0.1.0 must remove the retired release-serving daemon flags and `dev --daemon`.
- The verify action can be pinned to `action/verify@cli/v0.3.0`.

## 0.3.0 — 2026-09-28 (protocol 0.3.4)

The daemon ships telemetry and nothing else; every process loads its own release — from its store, from the
customer's datastore (new in this release), or from a vendored bundle. 0.2.15 was never published: its changes are
listed here.

### Removed — breaking
- `sync.mode: "daemon"` (`SyncOptions(mode="daemon")`) and `sync.daemonSocketPath` (`daemon_socket_path`): `start()` refuses them with `AgentStartError("invalid_options")`. A process in daemon mode took its release from `airprompterd` and skipped the rest of start-up, so a datastore given to it was never read — the report behind this release was "Europe loads its release from the daemon, and the SDK will not also hydrate that process from the datastore". Such a process now boots like any other: its own store, then the datastore, then the vendored bundle, then its own sync.
- The daemon client: `DaemonClient`, `DaemonError`, `isDaemonError`, `daemonSocketPath`, `DAEMON_MAX_LINE_BYTES`, `UNIX_SOCKET_PATH_MAX` and the `Daemon*` types from `@airprompter/agent-sync` and the facade; `DaemonClient`, `DaemonError`, `DaemonHello`, `daemon_socket_path`, `DAEMON_MAX_LINE_BYTES` from `airprompter_agent_sync` and `airprompter_agent`. `ReleaseSource` and `storageProtection` lose `"daemon"`; `hydrate()` / `applyBundle()` lose the `daemon_attached` refusal.
- `status().daemon` is replaced by `status().telemetry` (below); the healthz document's `daemon` field is replaced by `telemetry`, and its `daemon_detached` reason by `upload_daemon_stale`.
- `airprompterd`'s socket and its operations (`hello`, `slot`, `status`, `sync`, `unlock`, `rollback`, `policy`, `healthz`, `upload`). `airprompter daemon` refuses `--root`, `--hosted-environment`, `--root-url`, `--edge-pointer-url`, `--poll-seconds`, `--socket` and `--apply-policy` by name; `airprompter dev --daemon` is refused; `status`, `unlock`, `rollback`, `policy` and `doctor` lose `--socket` and act on the host's store directly.

### Migration
- A process that ran with `sync.mode: "daemon"`: drop the option. With an Agent key it syncs itself (`resident`); without one it hydrates from the customer's datastore (`datastore: { store, region }`, `docs/datastore.md`) or serves a vendored bundle. Keep `airprompterd` running for telemetry, with the removed flags dropped, on the same state directory.
- The deploy manifests in `deploy/` are updated; their liveness probe is `airprompter status --require-daemon`.
- `airprompter unlock` / `rollback` / `policy set` change the host's store; a process started afterwards serves the change, a running one keeps what it loaded until its own `ap.unlock()` / `ap.rollback()` / `ap.setApplyPolicy()`, the update window or the hook moves it — or, across a fleet, a rollback in the datastore reaches its next `hydrate()`.

### Added
- The telemetry daemon (`protocol/daemon.md`, draft 3): `airprompterd` publishes `<store dir>/daemon.json` (`schemas/daemon.schema.json`: pid, version, the spool folder it scans, the sink, how its uploads are going; mode 0600, refreshed every minute, deleted on a clean stop), ships the segments SDK processes write there to AirPrompter or — with `--upload-sink otlp` — to your collector, and holds no store, no store key and no socket. `--spool-dir` moves the folder. One daemon per agent and target, as before.
- Segment manifests (`protocol/spool-format.md`, draft 3; `schemas/spool-manifest.schema.json`): both SDKs write `seg-….manifest.json` beside every segment they close — its size, SHA-256 and row count, the writer's scope, and its heartbeat report without `spool` (`DirectorySink`'s `manifest` option). The uploader leaves a segment whose manifest names another agent or target alone, quarantines a segment that no longer matches its manifest together with it, waits a minute for a manifest before shipping a segment without one (a third-party writer, an SDK before 0.3.0), sweeps orphan manifests, and hands the writer's report to `grantFor(instanceId, report)` — so the daemon obtains each writer's grant with that writer's own report, and a runtime that never talks to AirPrompter (hydrated from the datastore, no key) appears in the fleet view as what it is. `SpoolUploader` takes `scope`, `manifestGraceMs` / `manifest_grace_ms` and `onPass` / `on_pass`; `UploadSegment.report`; `status().foreignSegments`. Manifest and discovery helpers (`readDaemonDiscovery`, `writeSegmentManifest`, … / `read_daemon_discovery`, `write_segment_manifest`, …) are exported from the telemetry package.
- Where the spool goes: `telemetry.spoolDir` (`TelemetryOptions(spool_dir=…)`), else `AIRPROMPTER_SPOOL_DIR`, else the folder a live daemon publishes, else `<store dir>/spool/telemetry`. While a live daemon ships that folder a process runs no uploader of its own; when the daemon stops or its file goes stale (ten minutes) a process with a key takes the upload back — re-checked every minute both ways, or now with `ap.checkTelemetryDaemon()` / `ap.check_telemetry_daemon()`. `status().telemetry` says which folder, where it came from, who uploads and how the daemon looks; healthz reports `upload_daemon_stale` when the daemon went stale and nothing here uploads instead. A daemon that ships nothing (`sink: "none"`: no key, no collector) never takes the upload from a process that can.
- `airprompter status` works on a host with no store (the daemon's own container) and never creates one; it reports the daemon from `daemon.json` and exits `1` when the file is stale — with `--require-daemon`, when there is none. `airprompter doctor` checks the file (live, this scope, its folder writable).
- Your datastore carries the release (T40, TypeScript and Python): the puller writes every sealed release into a datastore the application already runs, and every runtime hydrates from it — the release, its dial-up percentages and ramp, the fleet's rollback, the region. Two layers, so any backend can join: `KvStore` (four operations — `get` with an opaque version, a conditional `put` (`ifAbsent` / `ifVersion`), `list` by prefix, `delete`; no transactions) and `kvReleaseDatastore(kv)` / `kv_release_datastore(kv)`, the SDK's `ReleaseDatastore` over any `KvStore` in one shared format (`protocol/datastore-format.md`), so a Python puller and a TypeScript runtime share one bucket. `MemoryKvStore`, `fsKvStore` / `FileKvStore` and `MemoryReleaseDatastore` ship in `agent-sync`. `docs/datastore.md`.
- Three optional adapters, one per language, bundling no client library: `@airprompter/datastore-s3` / `airprompter-datastore-s3` (S3's `If-None-Match` / `If-Match`; MinIO and R2 too), `@airprompter/datastore-postgres` / `airprompter-datastore-postgres` (one table; `INSERT … ON CONFLICT`, versioned `UPDATE`s; `pg`, Neon, psycopg 3, psycopg2), `@airprompter/datastore-redis` / `airprompter-datastore-redis` (atomic Lua writes, a sorted-set index, one cluster hash tag; `redis`, `ioredis`, redis-py). The TypeScript and Python adapter for a backend use the same table, keys or objects.
- `checkKvStore` / `check_kv_store`: the contract an adapter proves against a live backend — conditional writes, exact prefixes (no `%`, `_`, `*`, `?` or `[` is a wildcard), large and non-ASCII values, and racing writers (exactly one of N wins). CI runs it for all three adapters in both languages against live Postgres, Redis and an S3 endpoint, plus a cross-language test: releases and a rollback the TypeScript adapter wrote hydrate a Python runtime through the Python adapter, for every backend.
- `pullToDatastore` / `pull_to_datastore`: the puller around the datastore — the edge state and newest generation read from it, the sealed release written back with a content-free `rollout` summary, then the edge state (never before its release). `AirPrompterAgent.start({ datastore: { store, region, pollSeconds } })` hydrates from it after the host's own store and before the vendored bundle; `ap.hydrate()` re-reads it; `status().datastore` reports it. Every record is verified through the same chain as OTA; a record from a newer format is refused, never served.
- Fleet rollback held in the datastore: `rollbackDatastore` / `rollback_datastore` names an older release and the generation it steps down from; every runtime that hydrates next steps down (verified, stamped as a forced downgrade) and holds the newer generations back until a later promotion or `clearDatastoreRollback` ends it. Written only if the rollback is still what was read — a racing operator gets `conflict`. An older release with no rollback in the datastore is still refused.
- Regions: every release and rollback is keyed by region; a region with releases of its own serves them, one without reads the global ones; a regional rollback binds that region, a global one every region without its own.
- `pruneDatastore` / `prune_datastore` keeps the newest N releases and the one a rollback names. `SlotStore.holdBack` / `releaseHold` (`hold_back` / `release_hold`) set and clear the store's existing `heldBackBelow` for the datastore's rollback; no store-format change.

### Changed
- Publish size budgets: `@airprompter/agent-sync` 220 KB (was 160) — the KV layer, the record codec and the adapter check; `@airprompter/agent-sdk` 260 KB (was 240) — the datastore hydration.

### Fixed
- Every npm package stopped shipping `dist/esm/.tsbuildinfo` — TypeScript's incremental-build cache, in every tarball since the packages split (37 KB in most, 168 KB in `datastore-s3`). `scripts/install-alone.mjs` fails a tarball that carries a build cache, a source tree, a test or no LICENSE.
- The release workflow can be re-run after a partial failure: a version already on npm or PyPI is skipped instead of failing the run before the rest of the version goes out (a new npm package's first version must be published by hand before npm accepts a trusted publisher for it; `release.yml` says how).
- The Node filesystem port's `listRecursive` returned directories as well as files; it returns files only, as the port documents and as `MemoryFs` and the Python port always did (`SlotStore.listSlotFiles` no longer lists `payloads`).

## 0.2.14 — 2026-09-17 (protocol 0.3.4)

### Added
- `airprompter rollback`: the previous release on this host live again, now and offline — the store's other slot, through the daemon when one runs. A step below the stored generation is a forced downgrade, recorded and reported on the next heartbeat, and sync holds the newer generation back until the control plane moves past it. The README and `docs/change-control.md` had named the command since the first release; it exists now.
- `fileKey(path, fs?)` takes the filesystem port the store uses, and the facade passes its `fs` option through, so an application running the store on a memory or custom filesystem keeps the key file there too; the vendored bundle path is read through the same port.

### Changed
- Every source file opens with a header that says what the file is for and shows one usage example (CONTRIBUTING.md › File headers); `scripts/check-headers.mjs` enforces it in CI.

### Fixed
- A local rollback (`SlotStore.rollbackLocal` / `rollback_local`, `ap.rollback()`, `airprompter rollback`) is refused while the other slot holds a STAGED release — flipping to it was a silent unlock, not a rollback (`release_staged`) — and when the host has only ever held one release (`no_previous_release`, where the error used to say `slot_corrupt`).

## 0.2.13 — 2026-09-17 (protocol 0.3.4)

### Changed
- The heartbeat's `catalog.variables` is sent whenever the active release was sealed at protocol ≥ 0.3.4 — an empty list when the application registered no source. An empty list is a report ("I fill nothing"); an absent key says nothing, and the service counts only reporting instances in "filled on X of Y", so a 0.3.4 fleet with no sources now reads as uncovered rather than unknown.

## 0.2.12 — 2026-09-17 (protocol 0.3.4)

### Added
- Protocol 0.3.4: a slot variable's `default` (an optional `operator` variable's last resort, rendered by `renderTemplate` / `render_template` when neither the call site nor a source supplies a value — `defaultOf` / `default_of` say where one counts) and `source` (`caller` | `runtime`); both digest-bound when present. `SlotVariable` carries them in TypeScript (`ManagedSlot.variables` too); the Python projection agrees; the trust vectors seal both. In managed mode a `source: runtime` variable is filled from the registered source before the run is posted, required or not.
- The heartbeat reports `catalog.variables`: the names this application can fill from its registered sources (`ap.variables.names()`), never a value — sent only once the active release was sealed at protocol ≥ 0.3.4 (`protocolAtLeast` / `protocol_at_least` in core), because a service at 0.3.3 refuses the whole heartbeat over the unknown key. Upgrading the SDK ahead of the service is safe.
- `airprompter dev`: `variables:` front matter takes `name=default` (an optional operator variable's default; never empty, no comma in it), `name~` (filled by the application's source), `name!~` / `name?~` and `name~=default`; a default on a required or end-user variable is refused as the schema refuses it, and a name outside the grammar is an error rather than a variable called `name~`.

### Changed
- Precedence at render is now the full ladder: the call site's value → a registered source → the declared default → empty (optional) or `MissingVariableError` (required). `plan_fill` / `planFill` are unchanged: a default is applied by the render itself, so a source is still consulted first for a variable the text uses.

## 0.2.11 — 2026-09-17 (protocol 0.3.3) — the Python SDK catches up with 0.2.10; TypeScript republished unchanged to keep the lockstep

### Added (Python)
- Variable sources: `AirPrompterAgent.start(variables=...)` and `ap.variables.provide(name, value_or_source)` / `revoke(name)` — a literal, a `VariableSource(resolve, trust, timeout_seconds, max_bytes)` (2 s and 64 KiB unless given; `DEFAULT_SOURCE_TIMEOUT_SECONDS`, `DEFAULT_SOURCE_MAX_BYTES`), or that as a mapping — with the same precedence, the same "consulted only when this version's text uses it", and the same stricter-trust fencing as TypeScript (`variable_source_trust_stricter` logged once per slot and name).
- `render()` is synchronous and RUNS a plain-callable source — on a daemon thread of its own, all sources at once, each under its own timeout measured from the moment the render dispatched it, the first failure ending the render — holding none of the agent's locks; a source that ignores its timeout keeps its thread until it returns but never holds up the interpreter's exit. A coroutine-function source is refused with `VariableSourceRequiredError` (use `await ap.prompt(tag).render_async(...)`, which awaits those and runs plain callables on a daemon thread — never the loop's default executor); a plain callable that hands back a coroutine is awaited there too. The managed client is synchronous throughout, so it refuses a coroutine-function source by name. Failures are `VariableSourceError(tag, variable, reason)` (`threw` · `timeout` · `too_large` · `not_text` · `empty` · `unfenceable`), plus `variable_source_failed` in the log and one content-free `render_missing_variable` error row under the slot's tag. The slot is captured before any source runs, so a release activating mid-lookup never mixes generations.
- `ap.prompt(tag).needs(values)` and `AgentStatus.variables` (`{"sources": [...], "unsourced": [{"tag", "arm", "names"}]}`), from declarations alone.
- `ap.workflow(tag)` returns a `WorkflowHandle` (a `Workflow`) with `render_step(step_id, values)` / `render_step_async`; `ManagedAgent.start(variables=...)` and `agent.needs(tag, values)` fill required declared variables before a hosted run is posted, an `end_user` source for an `operator`-declared variable refused before any lookup (`unfenceable`).
- `ReleaseResolver.render_text()` (one render path for prompts and steps; `render()` takes `fenced=` and an already-decoded `text=`); `placeholders_of(text)` in `airprompter_agent_core`; `MissingVariableError.code` / `UnknownVariableError.code`.
- `airprompter_agent_runtime.variables` is the new subpackage; every public name in it is re-exported from `airprompter_agent`.

### Changed
- TypeScript: no functional change; 0.2.11 is the same code as 0.2.10.

## 0.2.10 — 2026-09-17 (protocol 0.3.3) — TypeScript only; Python follows in 0.2.11

### Added
- Variable sources: `start({ variables })` and `ap.variables.provide(name, valueOrSource)` / `revoke(name)` fill a declared variable from the application's own system at render time — a literal, or `{ resolve: async (ctx) => …, trust, timeoutMs?, maxBytes? }` with `trust` required. Precedence: the call site's value, then a source (consulted only for a declared variable that is required or present in the text, so a version that dropped it never causes the lookup), then missing. The effective trust is the stricter of the prompt's declaration and the source's; an `end_user` source is fenced wherever the prompt declared `operator`, and `variable_source_trust_stricter` is logged once per slot and name.
- `ap.prompt(tag).renderAsync(values)` runs sources (concurrently, each under its own timeout and byte bound); `render()` stays synchronous and throws `VariableSourceRequiredError` when a callable source would be needed. A source that throws, times out, oversizes, answers something other than text, or answers nothing for a required variable is `VariableSourceError { tag, variable, reason }` (`threw` · `timeout` · `too_large` · `not_text` · `empty`; `unfenceable` in managed mode) plus `variable_source_failed` in the log and one content-free `render_missing_variable` error row. The slot is captured before any await.
- `ap.prompt(tag).needs(values)` and `status().variables` (`sources`, and per slot and arm the required names no source fills — `unsourced`) find an uncoverable version at start-up, from declarations alone (no payload is read).
- `flow.renderStepAsync(stepId, values)` renders a workflow step with the same precedence, scanned per step; `ManagedAgent.start({ variables })` and `agent.needs(tag, values)` fill required declared variables before a hosted run is posted (an `end_user` source for an `operator`-declared variable is refused before any lookup — `VariableSourceError` reason `unfenceable` — since a hosted run cannot fence it; an aborted run is not filled).
- `ReleaseResolver.renderText()`: one render path for prompts and workflow steps (fencing and delimiters in one place; `render()` takes `fenced` and an already-decoded `text`). `placeholdersOf(text)` in `@airprompter/agent-core`; `MissingVariableError` / `UnknownVariableError` carry `code`s (`render_missing_variable`, `render_unknown_variable`) so callers identify them by name and code, never `instanceof`.
- `docs/variables.md`.

### Changed
- Publish size budgets: `@airprompter/agent-runtime` 180 KB (was 160), `@airprompter/agent-sdk` 240 KB (was 220) — the variables module.
- `VariableSourceContext.versionId` / `.arm` are `string | null` (null in managed mode, where the run route resolves them). The runtime barrel also exports `stricterSources` and `supplied`.

## 0.2.9 — 2026-09-17 (protocol 0.3.3)

### Fixed
- The edge pointer a puller polls can hide nothing for long: it is believed for at most `maxPointerAgeMs` (one hour) after the origin last answered, then the origin is read once; the edge state never advances past an answer the origin did not confirm (an origin blip after the pointer moved no longer hides that promotion until the next one); a CDN outage or a malformed pointer falls through to the origin. Python reads the pointer's generation as an integer or not at all.
- The demo puller commits its edge state after the row, never before.

## 0.2.8 — 2026-09-17 (protocol 0.3.3)

### Added
- `pullBundle` / `pull_bundle` read the CDN edge pointer first when the caller hands back the last result's `edge` (`pointerUrl`, `pointerEtag`, `manifestEtag`): a 304, or a generation the caller already holds, is `{ status: "unchanged", via: "pointer" }` and the API is never called; only a moved pointer reaches the origin, conditionally. `skipPointer` reads the origin at once (a nudge, an operator).
- `nextPullDelayMs` / `next_pull_delay_ms`: the interval doubles while nothing changes, to a cap (five minutes by default), and snaps back on any change, refusal or outage.
- `docs/change-notification.md`: the pointer-first pull and the proposed nudge on a channel the customer owns.

### Changed
- An origin 304 on a conditional pull is `unchanged` via `origin`; it was `unavailable` with reason `http_304`.
- `ManifestFetch` carries `edgePointerUrl` (`edge_pointer_url`) from the manifest answer's `x-agent-edge-pointer-url` header.

## 0.2.7 — 2026-09-16 (protocol 0.3.2)

### Added
- A workflow step carries its prompt version's inference settings (`steps[].inference`, digest-bound); `WorkflowStep` carries `model` and `inference`; `attribute()` takes a step in both SDKs.
- Golden-set invocations carry `inference`; the AI SDK middleware applies the settings through `transformParams` (`maxTokens` for AI SDK 4, `maxOutputTokens` for 5+); `litellm_inference(rendered)` returns the keyword arguments for a LiteLLM call; `apply_inference` is exported from the Python package roots; `copy_inference` from the runtime.
- The hosted slots catalogue (`GET …/slots`) names each slot's and step's inference block; `ManagedSlot.inference`.

### Changed
- The release's settings go only on a call to the release's model: a call site that names another model keeps its own parameters and is told (`wrap_inference_model_mismatch`).
- On Anthropic Messages the wrapper sends `temperature` alone when the slot carries both sampling parameters, and neither beside a `thinking` block; `wrap_inference_unsupported` entries are `{ setting, reason }` (`shape`, `one_sampling_parameter`, `thinking`).
- A Responses `reasoning` object is merged (`effort` set, the caller's `summary` kept), not replaced.
- Python hands out a plain copy of the inference block; the registry and every scope keep their own.

### Fixed
- The Python `with ap.attribute(rendered)` scope carried no inference settings (it read them off the observe target, which has none).
- A call-site value the wrapper could not compare no longer abandons the whole application; the `overridden` list is in the settings' order in both SDKs.

## 0.2.6 — 2026-09-16 (protocol 0.3.1) — superseded by 0.2.7 on the same day

### Added
- `Rendered.inference` / `Attribution.inference`: the slot's inference settings (temperature, top-p, output cap, stop sequences, reasoning effort) as the release sealed them, in the wire's integer encoding.
- `wrap(client)` puts the release's values on OpenAI chat / Responses / Anthropic Messages calls, replaces a call site's differing value (`wrap_inference_overridden`), and reports a setting the shape cannot carry (`wrap_inference_unsupported`). `applyInference` / `apply_inference` for instrumentation that calls providers itself.

### Fixed
- The Python agent's protocol constant is core's (a second copy had drifted a bump behind).

## 0.2.5 — 2026-09-16 (protocol 0.3.0)

### Added
- The fleet pattern: `pullBundle` / `pull_bundle` in `agent-sync` (one pull, no store, sealed to the fleet's distribution key; `fetchRoot`, `minimumGeneration`, `root_refused`, `generation_rollback`) and `applyBundle` / `apply_bundle` on the facade with a top-level `distributionKey` option (`BundleOutcome`: `activated` · `staged` · `unchanged` · `held_back` · `refused`).

### Fixed
- A bundle handed to a host with nothing active was staged and its generation recorded before its signature was checked; the chain now runs before a byte is staged in both branches.
- A first release staged under `unlock_required` counted as "nothing held"; it is a held generation now.

### Changed
- `@airprompter/agent-sdk`'s publish size budget is 220 KB (was 200).

## 0.2.4 — 2026-09-16 (protocol 0.3.0)

### Fixed
- `start()` refused (`no_verified_release`) when the only release for a target was staged under `unlock_required` — the ordinary shape of a first production release. Both SDKs now start with nothing to serve (`generation` 0, `applyState` `awaiting_unlock`, `healthz` failing, `awaiting_first_unlock` logged) and serve after the unlock, the window, or the hook.

## 0.2.3 — 2026-09-15 (protocol 0.3.0)

### Fixed
- The pinned root was scoped to the app's target instead of the hosted environment, so a `dev` or `staging` target on the public service refused every manifest (`root_scope_mismatch`, then `unknown_signing_key`). `root: { pinned, hostedEnvironment }` (`hosted_environment`) names the deployment the key belongs to, default `prod`; the CLI takes `--hosted-environment`.

## 0.2.2 — 2026-09-15 (protocol 0.3.0)

### Added
- The managed-mode client picks its experiment by tag: `ManagedAgent.experimentFor(tag)` / `experiment_for(tag)`; `/slots` lists `experiments[]`.

## 0.2.1 — 2026-09-15 (protocol 0.3.0)

### Fixed
- `SDK_VERSION` had stayed at 0.1.0 through two releases; it is pinned to the package version by a test in both SDKs, and the OTel bridges default their scope version to it.

## 0.2.0 — 2026-09-15 (protocol 0.3.0)

### Changed
- Protocol 0.3.0: one experiment per prompt (`experiments[]`, each with its tag, salt, arms and ramp, beside the legacy single `experiment`; trust rule M15). Both SDKs read both shapes and assign on the experiment's own salt.

## 0.1.1 — 2026-09-15 (protocol 0.2.5)

### Fixed
- A start failure names the control plane's answer; a refused heartbeat carries its reasons; `options.sdk` is checked first.
- Trusted publishing needs npm 11.5+; the release workflow installs it.

## 0.1.0 — 2026-09-14 (protocol 0.2.5)

First public release: `@airprompter/agent-core`, `-sync`, `-runtime`, `-telemetry`, `-sdk` and `@airprompter/otel-bridge` on npm; the five Python distributions in the repository; the `airprompter` CLI and `airprompterd`; the conformance suite and its published harness.
