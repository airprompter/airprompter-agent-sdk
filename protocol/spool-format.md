# Spool format — local telemetry the telemetry daemon picks up

The spool is a directory of append-only files on the host. The SDK writes
to it; **any other instrumentation may write to it too** — an
OpenTelemetry exporter, a wrapper around a provider SDK we do not ship, a
line in your own logger. If a file is in the spool and matches the schema,
`airprompterd` uploads it. That makes the spool the integration point for
the open-source SDKs: their responses carry tokens and timing, and a few
lines of code turn those into a window row here.

Status: **draft 3** — matches design decision D52/D66, S6 (the disk
budget as a published invariant) and, from SDKs 0.3.0, the segment
manifest the telemetry daemon scans for (`daemon.md`). Draft 2 writers —
segments without manifests — stay valid. Breaking changes bump `protocol` major.

## Location and permissions

```
<stateDir>/airprompter/<agentId>/<target>/spool/telemetry/     (or the folder a live daemon.json names)
  seg-<instanceId>-<epochMinute>-<n>.ndjson          open (.open suffix) or closed segment
  seg-<instanceId>-<epochMinute>-<n>.manifest.json   the closed segment's manifest (SDKs 0.3.0+)
  quarantine/                                         segments (with their manifests) that failed the contract (kept 24 h)
```

Where a process writes: its `telemetry.spoolDir` option, else
`AIRPROMPTER_SPOOL_DIR`, else the `spoolDir` a live telemetry daemon
publishes in `daemon.json` for the process's agent and target, else the
default above (`daemon.md` › What an SDK does).

- Directory mode `0700`; files `0600`. The telemetry daemon runs as the same
  user as the SDK processes whose folder it scans, or a group they share.
- `<stateDir>` defaults to the OS state directory (`$XDG_STATE_HOME`,
  `~/Library/Application Support`, `%LOCALAPPDATA%`); containers mount a
  volume there if segments must survive the container.

## Segment files

- **Append-only NDJSON**, UTF-8, one JSON object per line, `\n` terminated.
- A segment is *open* while its writer holds it; writers **close** a segment
  by `fsync` + rename to drop the trailing `.open` suffix
  (`seg-…ndjson.open` → `seg-…ndjson`). The uploader never reads `.open`
  files. A writer that crashes leaves an `.open` file; an `.open` file
  untouched for **one hour** has no writer behind it (a live writer closes
  every minute it has traffic, and its stale minute within one on the
  runtime's spool timer) and the uploader closes it — the partial last
  line is skipped at inspection, the rest uploads and counts against the
  budget like any segment (S6).
- **The manifest.** Right after a segment is closed, a writer that knows
  its scope writes `seg-…manifest.json` beside it (temp file + rename):
  the segment's name, size, SHA-256 and row count, the writer's
  organization, agent and target, and the writer's heartbeat report
  without `spool` (`schemas/spool-manifest.schema.json`). A segment never
  changes once its manifest exists. The daemon uploads only segments whose
  manifest names its own agent and target, and quarantines a segment whose
  size or digest no longer matches. A closed segment with no manifest (a
  third-party writer, a reclaimed `.open`, an SDK before 0.3.0) is uploaded
  under the daemon's own scope once it is a minute old.
- Rotate when the minute changes or the file reaches **1 MiB**.
- Names are unique per `(instanceId, epochMinute, n)`; the object key in S3
  is derived from the file name, which is what makes retries idempotent.
  A writer **never gives a name twice**: a sent segment is deleted, so a
  name missing from the folder may still be an object in the bucket, and a
  second segment under it would replace the first. A writer remembers the
  `n` it has used for as long as its process lives (the next process has
  its own `instanceId`, below); every part of a process that writes under one
  `instanceId` (an uploader's own `dropped` rows included) shares that memory.
- Disk budget per host: 100 MiB by default. When exceeded, the writer (or
  the uploader, on a shared host) evicts the **oldest unsent** segments and
  writes the count and bytes as a `dropped` row — its own small closed
  segment, at once — so the loss is reported, never silent.
- **The budget is an invariant over the whole tree (S6):**

  ```
  tree ≤ budget + (writers × 1 MiB open) + quarantine cap + exported cap
  ```

  Closed unsent segments are the budget (100 MiB). Each live writer holds
  at most one open segment of at most 1 MiB. `quarantine/` (segments that
  failed the contract) and `exported/` (segments an offline host packed
  into a carrier file) are each capped at **10 MiB**, oldest first, and
  `quarantine/` is also swept after 24 h. Nothing acknowledged is kept:
  a segment is **deleted on `2xx`** — its object key is its file name, so a
  lost response replays to the same key. There is no `sent/`. The
  uploader stamps its last acknowledged upload in `.last-upload` (one
  timestamp) for `airprompter status` on a host without a daemon.
  `airprompter telemetry verify --budget <bytes> --sink-absent` runs this
  case on your own machine, over a filling in-memory filesystem with no
  registry, and prints the eviction, the `dropped` row and the bound.
- **`instanceId` is per process (S6).** Every runtime start mints its own
  id; the store's own id in `store.json` is the store's identity, never a
  writer's. Eight workers on one host are eight instances in the fleet
  view, write eight segment series into one spool, and their same-minute
  windows keep distinct keys at ingest (a shared id would replace one
  worker's window with another's). A run reference parses on any instance
  of the agent and target: see **Run reference** below.
- Serverless hosts keep a **256 KiB** memory buffer instead of a directory
  and flush at invocation end; past the buffer the oldest rows are evicted
  and one `dropped` row (rows counted as `segments`) closes the flush.
- **A writer that cannot write never fails the caller** (S2). A full disk
  (`ENOSPC`), an I/O error, or a file a sibling process took away between a
  listing and a stat is counted by the writer — by filesystem code, on its
  own status — and the rows it could not keep are reported as one `dropped`
  row (rows counted as `segments`) in the first segment it can open
  again. A segment whose fsync failed is left `.open` for the same writer's
  next start to recover; the bytes written before a failed row are kept
  and the partial last line is the daemon's to skip. The proof is the
  fault vector the SDKs run over a filesystem that fills
  (`sdk-typescript/test/spoolFaults.test.ts`, `sdk-python/tests/test_spool_faults.py`).

## Readers

A reader of 0.4.x ignores what it does not know. An uploader strips unknown fields, nested ones too, and serialises the line again, so no field it cannot vouch for leaves the host. It skips a row of an unknown `type` or `v`, or a `status` outside its row type's list, line by line, and counts those lines in one `dropped` row: `lines` holds the count and `segments` stays 0, because a line is not a segment. The row schemas are a writer's contract: a reader accepts any slug of 32 characters in `errorClass`, `usageSource` and `reason`. A member of the other row form is a crossed row and corrupt: `step` on a window row, or `tokensSq`, `count`, `outcomes` or `checks` on a step row. Only corruption quarantines a segment: a line that is not JSON, a row from another instance, or a known row whose fields do not fit.

A reader checks each catalogue outcome against what its signal can reach (0.4.5). For `n` values of a signal whose one value lies in `[min, max]`, the totals hold `n·min ≤ sum ≤ n·max` and `n·min² ≤ sumSq ≤ n·max²`, both whole numbers for a whole-valued signal, and `n: 0` holds zeros. The ranges are the catalogue's (`schemas/feedback-signals.schema.json`): `thumbs` (1 for up, 0 for down) and every boolean signal, `goldenPass` included, 0 to 1, whole; `editDistanceRatio` and `judgeScore` 0 to 1; `regenerations` and `timeToAcceptMs` 0 up, whole. An outcome that does not fit is dropped alone and counted as a stripped field (`outcomes.<name>`), and the row keeps its runs and its other outcomes. A feedback-only row left with no outcome is corruption. A `rating` outcome (1 to 5 stars, retired from the catalogue in 0.4.5: a run is rated thumbs up or down only) fits no range, so a reader drops it the same way. A custom name is never range-checked.

A field that changes a row's identity bumps `v`; a measure keeps it.

Writers hold their side and produce only what the validator takes. Counts are non-negative integers, a total that would not be finite is skipped, and an observation whose tag, arm, model, version, status, usage source or error class does not fit is dropped and logged.

## Row types

Every row has `type` and `v` (row schema version). What a reader does with a
field or a row it does not know is under Readers.

### `window` — one minute of one dimension set

`count` means **runs**. A run is one user request to an agent, however many model and tool calls it took. A row has one of two forms, told apart by `count`, and it is never a step:

| Form | Told apart by | `count` | `latencyMs` | Carries |
| -- | -- | -- | -- | -- |
| Run row | `count` above 0 | runs | run wall-clock; bucket total equals `count` | tokens totals for the run, `modelCalls`, `agentRun`, `tools`, `tokensSq`, `outcomes[*].sumSq`, `checks` |
| Feedback-only row | `count: 0` with `outcomeRunMinute` | 0 | all zero | outcomes only; every measure zero; no `tokensSq`; `toolsReported: false`; `callsReportedRuns: 0`; no `settingsLeftOffRuns` |

```json
{"type":"window","v":5,"artifactId":"prm_8b2f…",
 "minute":"2026-09-11T14:03:00Z",
 "instanceId":"i-7f3a…","instanceClass":"resident",
 "tag":"support.triage","versionId":"pv_…","arm":"candidate",
 "model":"claude-haiku-4-5","status":"ok","errorClass":null,
 "usageSource":"reported","toolsReported":true,
 "count":412,"modelCalls":1236,"agentRun":412,"callsReportedRuns":412,
 "tools":{"calls":188,"errors":3},
 "latencyMs":{"buckets":[0,0,3,41,188,150,27,3,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0],"sum":617384},
 "tokens":{"input":493200,"cachedInput":329600,"output":103000},
 "tokensSq":{"input":6100000,"cachedInput":2700000,"output":270000,"inputOutput":1270000,"inputCached":3900000,"cachedOutput":870000},
 "checks":{"passed":405,"failed":7},
 "outcomes":{"accepted":{"n":388,"sum":362,"sumSq":362},"thumbs":{"n":41,"sum":33,"sumSq":33}},
 "sdk":"agent-sdk-ts/1.0.0"}
```

- `latencyMs.buckets` are counts against the **fixed edges** in
  `schemas/latency-buckets.json` (23 edges, 1 ms → one hour) so
  percentiles merge across instances: a value lands in the first bucket
  whose edge is `>=` it; anything above the last edge lands in the last
  bucket. `latencyMs.sum` is the total of the observed values, each
  rounded half up and floored at 0.
- `tag` is always the slot tag. A run adds to the open window for its key
  and lands in the minute it ended; `count: 1` is what one run adds, and rows
  with one key sum.
- `agentRun` counts this row's runs that are the first slot of their run. A
  two-slot run writes two run rows, each `count: 1`, and `agentRun: 1` on the
  first only, so an agent-wide total counts it once. A one-call run has 1.
- `tools` holds tool calls and how many failed. Counts only: a row has no field for a
  tool name.
- `toolsReported` is `true` when the writer saw this row's tool calls, so
  `tools: {calls: 0}` means none ran; `false` means the tool count was not
  reported and `0` says nothing. A one-call observation reports them when it
  carries `toolCalls`; a run session reports them for a slot once a tool call
  is recorded, a model call says its tools are observed, or a folded
  observation carries `toolCalls`. A feedback-only row carries `false`.
- `callsReportedRuns` (0.4.1) counts this row's runs whose model calls were
  all measured: none was recorded without its usage, and none had begun and
  not yet settled when the run's row was written. A run that made no model
  call counts, so `modelCalls: 0` with the run counted means it made none.
  It is a measure, never a dimension of the key, between 0 and `count`.
  - Writers: a row whose `usageSource` is not `unavailable` has it equal to
    `count`; in an `unavailable` row it counts only runs that made no model
    call, so their tokens are zero. A one-call observation counts when its
    `usageSource` is not `unavailable` (`measured` and `estimated` count). A
    run session counts a slot when every call it recorded reported its
    usage, so a folded observation counts only when `reported`, no call it
    began (`beginMeasure`, or a framework's start hook) was still open at the
    run's end, and the slot served: a declined or unrendered slot's error row
    (`model_unresolved`, `render_missing_variable`) does not count, since its
    version served nothing (after a decline the caller's own call goes out
    unmeasured). A record that arrives after the
    row was written is dropped with a log, never a second row, so the call it
    began is what the row can say. A feedback-only row carries 0.
  - Readers: the measured runs of a row are `count` when `usageSource` is not
    `unavailable`, else `callsReportedRuns`; the measured tokens and
    `tokensSq` are those of the rows that are not `unavailable`. A row
    without the field comes from a writer before 0.4.1: read its measured
    runs as `count` when `usageSource` is not `unavailable`, else 0. A reader
    on 0.4.0 strips the field.
- `settingsLeftOffRuns` (0.4.6, AIR-2576) counts this row's runs
  that made at least one model call without a sealed setting their release
  carries: the adapter left it off because the installed client refuses the
  keyword or the API version it sends refuses it (`client`), or the request
  shape or framework has no place for it (`shape`, `framework`,
  `one_sampling_parameter`, `thinking`). Each such call is the one an adapter
  logs as `adapter_inference_unsupported`, which it logs once per slot, model
  and settings; the row counts every run, not only the logged one. It is a
  measure, never a dimension of the key, at most `count`.
  - Writers: a run counts once however many of its calls left a setting off,
    and a call counts when it went out (a failed call included). A call whose
    record arrives after its run's row was written adds nothing. A declined or
    unrendered slot's error row never counts: its version served nothing. A
    one-call observation counts when its call left one off. A writer should
    omit the field when no run of the row left a setting off, and a
    feedback-only row never carries it: a row where nothing was left off is
    byte-for-byte what a 0.4.5 writer wrote.
  - Readers: 0 reads as absent. Only the run count splits: `count` less
    `settingsLeftOffRuns` runs went out at their release's settings, but the
    row's tokens, latency, `tokensSq`, outcomes and checks cannot be split, so
    a comparison flags a row that carries the field or leaves the whole row
    out (an instance on an older client fills rows that are all one or the
    other). Absent means none reported: from an SDK speaking 0.4.6 or later, none
    left off; from an earlier writer, unknown. The row does not say which:
    the instance's heartbeat `protocol`, joined on `instanceId`, does. A
    value that is not a whole number or is above `count` is corruption. A
    reader before 0.4.6 strips the field and reads the row as it always did,
    so a newer writer's rows never cost an older service a row.
- `tokensSq` holds the second moments of each run's token totals, summed over
  runs: `input`, `cachedInput` and `output` squared, and the products
  `inputOutput`, `inputCached` and `cachedOutput`, where `inputOutput` is
  Σ inᵢ·outᵢ over runs `i`, never over model calls. With these a consumer
  computes the variance of any weighted token total, including the covariance
  terms. Each entry of `outcomes` carries `sumSq` beside `n` and `sum`, so the
  variance of an outcome is sumSq/n − (sum/n)².
- `status` is `ok`, `error`, `refused` or `interrupted`. `interrupted` counts
  as a run, not as an error.
- `recordRun` is the only thing that raises `count`. Feedback (`outcomes`)
  and checks filed against a run ride on that run's `status: ok` window when
  filed in the run minute and **never** add to `count` or `latencyMs`. The
  writer omits `outcomeRunMinute` when it equals the row's `minute`, so
  feedback filed before the run still merges with it. Feedback filed in its
  run's minute lands on the first measured row opened that minute (status
  `ok`, no error class) whose other dimensions match, whatever its
  `usageSource` or `toolsReported`, since feedback knows neither. Delayed feedback keeps
  the original `outcomeRunMinute` and can therefore produce a `count: 0` row
  in its later filing minute. Writers must not create a feedback-only row
  without that authenticated run minute; without it, feedback may attach only
  to an already measured matching run in the writer's open minute. Writers
  refuse malformed calendar minutes and audience identifiers outside the
  opaque `aud_…` grammar before creating a row. From 0.4.8 a run's sealed
  segment ids ride `audienceIds` beside its observation ids, sorted, at most 8
  (`audiences.md` › Segments): no new field, and `v` does not move. Measurements use the minute in
  which they complete; `runMinute` on an SDK observation is attribution for
  feedback and never reopens a sealed measurement minute under the same
  ingest key.
- `artifactId` keeps two prompts that use the same per-prompt `versionId` in
  separate series and uses the manifest's canonical ASCII identifier grammar
  (`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`). These identifiers are control-plane
  identities; local tag values and user or device identifiers never enter
  a row.
- `errorClass` is the closed enum in `schemas/telemetry-window.schema.json`:
  `render_missing_variable, context_length_exceeded, output_schema_invalid,
  truncated, content_filter, provider_error, provider_timeout,
  provider_rate_limited, model_unresolved`. `model_unresolved` marks a release
  whose model cannot run on this host. Nothing after the model returns is an
  error class.
- `outcomes` carries only declared signal names from the feedback catalogue
  (`schemas/feedback-signals.schema.json`), each as `{n, sum, sumSq}`.
- Rows for the same key `(instanceId, minute, tag, artifactId, versionId,
  arm, model, status, errorClass, usageSource, toolsReported, audienceIds,
  outcomeRunMinute)` **replace** each other at ingest (SET semantics), so
  a replayed segment is a no-op. The writer's open window has the same key,
  so a `reported` run and an `unavailable` run in one minute are two rows,
  and neither field is first-wins inside a window. `callsReportedRuns` and
  `settingsLeftOffRuns` are not in the key: a field in the key bumps `v`, and
  a reader that strips it would fold two rows into one.

### `step` — one step of a run in one minute

A step is its own row type, never a window row with `count: 0`, so no fold over windows can count one.

```json
{"type":"step","v":2,"artifactId":"prm_8b2f…",
 "minute":"2026-09-11T14:03:00Z",
 "instanceId":"i-7f3a…","instanceClass":"resident",
 "tag":"docs.flow","versionId":"pv_…","arm":"none","model":"gpt-5",
 "step":"docs.flow#2","status":"ok","errorClass":null,
 "usageSource":"reported","toolsReported":true,"modelCalls":2,
 "latencyMs":{"buckets":[0,0,0,0,0,0,0,0,0,2,0,0,0,0,0,0,0,0,0,0,0,0,0],"sum":812},
 "tokens":{"input":300,"output":70},
 "tools":{"calls":1,"errors":0},
 "sdk":"agent-sdk-ts/1.0.0"}
```

- `step` is an opaque string, `^[^\u0000-\u001f\u007f]{1,64}$`: a
  `<slotTag>#<ordinal>` step id, or a framework node or agent name. No framework
  concept reaches the wire. `STEP_BOUNDS` are the only two caps, 64 characters
  and 32 names per run; a name past either is written as `other`. A run session
  applies them per run, and the writer holds them per run dimensions within the
  open minute.
- `latencyMs` holds each model call's latency, so its bucket total equals
  `modelCalls`. `status` is `ok` or `error`.
- There is no `count`, no moments, no outcomes and no checks. OpenTelemetry
  exports skip step rows.
- `toolsReported` means what it does on a window row. A run session gives a
  step row its slot's value for the run.
- The open key is the run dimensions plus `step`, `status`, `errorClass`,
  `usageSource` and `toolsReported`.

### `refusal` — a control-plane refusal (rare, content-free)

```json
{"type":"refusal","v":1,"at":"2026-09-11T14:03:12Z","instanceId":"i-7f3a…",
 "reason":"lease_expired","generation":41,"tag":null}
```

Reasons: `disabled`, `lease_expired`, `payload_verification_failed`,
`forced_downgrade`, `model_unavailable`, `unlock_refused`. Row shape in
`schemas/spool-rows.schema.json` (with `dropped` below).

### `dropped` — segments evicted by the disk budget

```json
{"type":"dropped","v":1,"at":"2026-09-11T14:05:00Z","instanceId":"i-7f3a…","segments":3,"bytes":2871040}
```

## Field names and OpenTelemetry

Window fields follow the OpenTelemetry GenAI semantic conventions where one
exists, so an OTLP exporter is a renaming, not a redesign:

| window field | OTel GenAI |
| --- | --- |
| `model` | `gen_ai.request.model` |
| `tokens.input` | `gen_ai.usage.input_tokens` (uncached; OpenAI's `cached_tokens` are split out) |
| `tokens.cachedInput` | `gen_ai.usage.cache_read.input_tokens` (proposed) |
| `tokens.output` | `gen_ai.usage.output_tokens` |
| `latencyMs` | `gen_ai.client.operation.duration` (histogram; OTel's unit is seconds) |
| `errorClass` | `error.type` |
| `status` | derived: `error.type` present |
| `tag`, `versionId`, `arm` | `airprompter.prompt.tag`, `.version`, `.arm` (custom attributes) |
| `sdk` | `telemetry.sdk.name` / `.version` — a **dimension at ingest**, so a misreporting writer is isolated |
| `callsReportedRuns`, `settingsLeftOffRuns` | not exported (`vectors/otel-mapping.json`): counts of a row's runs with no GenAI name; a collector that needs them reads the rows |

## What must never be in the spool

Prompt text, model output, end-user identifiers, stack traces, application
error messages. The schema has no field for them, and a reader strips an
unknown field before it leaves the host. Writers that need to
correlate to their own traces use the `runRef` on their side — it never
enters a window.

## Upload (for reference; implemented by the telemetry daemon)

S5: on a host that runs no daemon, the runtime implements the same upload itself (`docs/telemetry.md` › Telemetry without a daemon). A runtime whose folder a live daemon scans leaves the upload to it (`daemon.md`).

Heartbeat with the Agent key returns a presigned S3 POST grant (≤ 15 min,
prefix `org/{org}/agent/{agent}/{target}/{instance}/`, ≤ 1 MiB, NDJSON,
SSE-KMS, grant id) plus `uploadIntervalSeconds`. Closed segments are POSTed
to S3 under the grant with exponential backoff and full jitter (1 s → 5 min),
one in flight per host; acknowledged segments are deleted (S6). A refused
grant is the throttle. Nothing AirPrompter runs is in the write path.

At its stop, an uploader (an SDK runtime's, or the telemetry daemon's at
SIGTERM) drains the spool: one last pass, within a bound, that waits for a
pass in flight, lists the folder again (so it sees the segments the stop
closed) and offers every closed segment once, oldest first, whatever a
failure's backoff. One failed segment does not end it; two failures in a
row do (a segment quarantined, another pair's, or one still waiting for its
manifest is not offered, so it does not break the row), and so does a hold,
or a hold's retry-after still running at the stop. A request the bound cuts
short is not a failure. A segment that does not go stays beside its manifest for the next
start; a re-sent one lands on the same object key. `vectors/stop-upload.json`
pins it.

A grant is per **instance prefix**, and the ingest processor quarantines a
row whose `instanceId` is not the prefix's. A daemon uploading for several
writers therefore holds one grant per writer, obtained by a heartbeat that
names that writer's `instanceId` — the writer's own report from its newest
manifest, with the daemon's `spool` block (`daemon.md` › What the daemon does);
a third-party writer's segment goes under the writer's own prefix, named
by the segment file. Before any bytes leave the host every line is
checked against `spool-rows.schema.json` and against the file name's
`instanceId`; a segment that fails moves to `quarantine/` whole.

Serverless runtimes (no daemon, memory buffer) POST their own rows at
invocation end as one segment under their own grant; rows that cannot go
(a hold, a refused POST) stay buffered for the next invocation.

## The spool over a file (T16)

A host that never calls home carries its telemetry out as one document,
`airprompter export-telemetry`'s output (`.aptelemetry` by convention):

```json
{
  "kind": "airprompter-telemetry-export", "v": 1, "protocol": "0.2.5",
  "organizationId": "org_…", "agentId": "agt_…", "target": "prod",
  "exportedAt": "2026-09-12T14:08:10.000Z", "generation": 12,
  "applyPolicy": { "effective": "unlock_required", "source": "operator" }, "storageProtection": "file_key",
  "cli": "0.1.0",
  "segments": [
    { "name": "seg-i-offlineAAAAAAA-29817383-0.ndjson", "instanceId": "i-offlineAAAAAAA", "bytes": "<base64url of the segment, verbatim>" }
  ]
}
```

Only closed segments with at least one valid row travel; the bytes are
the segment file's own, so the ingest processor sees exactly what the
daemon would have posted. `import-telemetry` on a connected host
heartbeats once per `instanceId` the file names (as that instance,
`syncMode: "offline"`, `generation.active` = the exported generation,
`spool.depthSegments` = that instance's segments in the file, and every
other key `heartbeat.schema.json` `$defs/request` requires:
`heartbeatIntervalSeconds: 3600`, no unlock request seen, nothing disabled,
an empty catalog, and the exported store's `applyPolicy` and
`storageProtection`; a file without them reports `auto` from `manifest`
and `custom`), takes the
grant to that instance's prefix and PUTs each segment under its own name.
S3 PUT is idempotent by key, so importing a file twice leaves the same
objects. The exporting host moves packed segments to
`spool/telemetry/exported/` (swept a week after export); a hold on import is
reported with the platform's `retryAfterSeconds` and nothing is uploaded.

## Writing to the spool without our SDK

1. After each model call, take `usage` and elapsed time from the provider
   response.
2. Accumulate into the open minute's `window` row for
   `(tag, artifactId, versionId, arm, model, status, errorClass,
   usageSource, toolsReported, audienceIds, outcomeRunMinute)` — the `tag`,
   `artifactId`, `versionId` and `arm` come from the release you rendered;
   `toolsReported` is `true` only when you counted the run's tool calls.
   Add 1 to `callsReportedRuns` for a run whose every model call gave you
   its usage, or that made none. Add 1 to `settingsLeftOffRuns` (written
   only once above 0) for a run that sent a call without a sealed setting.
3. At minute end write the row to the open segment, `fsync`, close per the
   rules above.

`vectors/spool.json` pins the bucket index, minute formatting, segment
naming, rotation and window aggregation; `vectors/feedback.json` pins the
feedback catalogue. A writer that passes both interoperates with the
daemon. The TypeScript SDK's `src/spool/writer.ts` is the reference
implementation; `conformance/spool.mjs` is the independent one CI runs;
`examples/spool-writer/` carries a dependency-free writer in TypeScript
and in Python (~100 lines each, the filesystem rules included) that the
conformance runner drives through the same vectors — start from one of
those.

## Run reference

`runRef` is a compact, content-free token a customer keeps beside their own trace to attach feedback later.

- **Body:** `JSON.stringify([agentId, target, runId, entries])`, UTF-8. **Token:** `base64url(body).mac`, where `mac` is the first 22 characters of the base64url HMAC-SHA256 of the body.
- **Entries:** one per slot the run used, so a one-slot run is a list of one. Each holds `tag`, `artifactId`, `versionId`, `model`, `arm`, `bucket` (null with no experiment), `runMinute`, optional `audienceIds` (0.4.8: the run's sealed segment ids and observation ids, sorted, at most 8; `audiences.md` › Segments) and optional `experimentId` (unreleased, with `run_split`: written only for a slot a `subjectKey: "run"` experiment placed or sat out, so a resume uses the recorded placement under that experiment only; `assignment-hash.md` › Split by run). Tags are unique. `feedback` reads only the token, because the release may have moved by then.
- **`runId`:** 22 base64url characters from 16 random bytes. It is fixed: a token that grows cannot be the run's identity.
- **Bounds:** minting stops at 8 entries and 12,288 characters (eight worst-case entries are about 9,700). Reading accepts 32 entries and 40,960 characters, so a later patch can raise minting. A token above the minting bounds can be read but not re-minted.
- **Readers are tolerant.** A body element past the fourth lands in `extra`, unknown keys on an entry stay on the entry, and both survive a re-mint, so a host can grow a ref a later SDK wrote.
- **Forced runs (0.4.7, AIR-2227).** A run forced to a version under test (a golden case's `run`, or `testing(ap).run`) mints its ref with one more body element, `{"forced": true}`, and so does every ref it hands out (a rendered prompt's, and each workflow step's, re-minted under the forced run's id). Inside a forced run a resume gets the forced run; outside it a forced ref never resumes (`run_resume_refused`), so no production run carries a forced run's id. `feedback` and `reportRun` refuse a ref whose `extra` holds an object with `forced: true`, on every instance, and write nothing; a judge returns its result and files nothing. The mark is the object's `forced: true` alone: a later patch may add members to that object, and a reader still treats it as the mark. A 0.4.6 or older reader keeps the element in `extra` and would file the ref as any other.
- **Carried entries (unreleased, with `run_split`).** A run reopened from a reference mints its ref with one more body element, `{"carried": [entry, ...]}`, when that reference recorded a placement for a slot this open has not placed: an entry naming an `experimentId`, or a sat-out one (arm `none`). Those are as they were read. Any run's ref, resumed or not, also carries `{ tag, arm, bucket, experimentId }`, and no other member, for a slot a run split placed or sat out that has no entry: a workflow slot, or a prompt slot the run declined. These come first, then the read ones naming an `experimentId`, then the sat-out ones naming none. Entries and carried together stop at 8, what does not fit is left out from the end, and a slot the open places with an entry leaves the carried list for the entries. A resume reads the entries, then every `carried` list, the first to name a slot and an experiment winning (`assignment-hash.md` › Split by run), so a second resume still finds a slot the first did not reach. Nothing else reads them: `feedback`, `reportRun` and `explain` see the entries only, so a ref files exactly as it did before the element existed. A reader that predates it keeps the element in `extra`, files the same way, and hashes such a slot again on a resume.
- A ref with no entries parses, and `feedback` on it returns `false`.

**Key.** `runRefKeyFrom(secret, agentId, target)` is HMAC-SHA256(`secret`, `"airprompter runRef v1\0" + agentId + "\0" + target`). The secret is `runRefSecret`, else the Agent key, so instances of one agent and target share it with no new setting, and a ref minted on one pod parses on another.

A host with neither (offline, or a datastore runtime holding only a distribution key) falls back to its store's id. That key works on that one store only, and the SDK logs `run_ref_key_store_scoped` once. Setting `runRefSecret` fixes it.

**Rotation.** `runRefPreviousSecrets` lists older secrets. Minting uses the current key; parsing tries the current one, then each previous one, so feedback on a ref minted before a rotation still lands.

## Run counters

A run that passes through serves the agent's own prompt and writes no row, because there is no version to attribute. The heartbeat carries it instead: `runCounters.passthrough` is an open map of cumulative counts since the process started, so a retried heartbeat cannot double count. Keys match `^[a-z][a-z0-9_]{0,63}$`: `no_verified_release`, `awaiting_unlock`, `release_past_grace`, `slot_disabled`, `no_slot`, `slot_kind_unsupported`, `model_unresolved`, `variables_unfilled`, `unmapped_step` and `slot_not_in_release`. New reasons need no schema change.
