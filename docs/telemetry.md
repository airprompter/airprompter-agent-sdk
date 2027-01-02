# Telemetry: the spool contract and the OpenTelemetry mapping

The runtime never sends a prompt, an answer or an end-user identifier
anywhere. What leaves the host is one row per minute per dimension set —
run counts, model and tool call counts, token totals and their second
moments, a 23-bucket latency histogram, error classes, output check counts
and declared feedback outcomes — written to a local spool and
uploaded under a short-lived grant to your organization's own prefix.
The spool is a **public contract** (design D66): any process, in any
language, can write to it and be picked up by the telemetry daemon
(`airprompterd`, [`../protocol/daemon.md`](../protocol/daemon.md)) — or by
the runtime itself, on a host that runs none.

One list travels beside the rows, and only when you turn it on: the names,
descriptions and input names of your own tools (next section).

## Your own tools on the Settings page (off by default)

```python
ap = AirPrompterAgent.start(..., report_tools=True)
```

```ts
const ap = await AirPrompterAgent.start({ ..., reportTools: true });
```

The agent's Settings in AirPrompter then lists the tools of your own that it
offers its model. Nothing else changes, and AirPrompter never runs them.

| | |
|---|---|
| Sent, per tool | its name, its description, the names of its inputs |
| Never sent | what a tool receives, what it returns, its code, a hosted tool's address or keys |
| Left out | prompts you offer as tools, because AirPrompter already has those; the tools of an agent that no prompt in AirPrompter is mapped to |
| Frameworks | LangChain (`create_agent` / `createAgent` with the AirPrompter middleware) |
| When | a new tool: with a check-in a few seconds after the model call that first offers it (on a serverless host, as that invocation ends), at most once a minute. A changed description: with the next regular check-in. A script that stops within seconds of its first call reports none. Telemetry rows only count tool calls |
| Also written | with the check-in report in each spool segment's manifest, on your disk until the segment is uploaded (a quarantined one, up to 24 hours) |
| Removed | from a running process, after a day of calls that do not offer it; after a restart without it, when the old process has missed three check-ins (about 15 minutes by default) |
| Limits | 128 tools and 32 KiB in all; a description is cut at 300 characters, 32 inputs per tool; a name over 128 characters is left out |

A tool the model's provider hosts, such as web search, has a name only. Several
of one type, such as two MCP servers, show as one.

A description is sent as you wrote it. **Do not put a customer's data, a key or
an internal address in a tool's description or name**, and mind one that your
code builds per request. To stop, remove the option and restart: the new
process sends no list. The last one leaves Settings once the old process has
missed three check-ins and its remaining spool is uploaded, and AirPrompter deletes its copy about a day later.

## Where the spool goes

An SDK writes to one folder, chosen at start and re-checked once a minute:
`telemetry.spoolDir` (`TelemetryOptions(spool_dir=…)`), else
`AIRPROMPTER_SPOOL_DIR`, else the folder a live telemetry daemon for the
same agent and target publishes in `<store dir>/daemon.json`, else
`<store dir>/spool/telemetry`. Beside every segment it closes it writes a
**manifest** (`seg-….manifest.json`: size, SHA-256, rows, the writer's
scope, and its heartbeat report without `spool`). When a live daemon ships
that folder the process runs no uploader of its own — the daemon uploads
under each writer's own grant, with the writer's own report, so a runtime
hydrated from your datastore with no Agent key still shows in the fleet as
what it is. When the daemon stops, a process with a key takes the upload
back within a minute; one without keeps the segments on disk and its
`healthz` says `upload_daemon_stale`. `ap.status().telemetry` says which
folder, where it came from and who uploads. The daemon never serves a
release: every process loads its own.

## The contract, in one table

| Concern | The rule | Where it is pinned |
|---|---|---|
| Location | `<state-dir>/<agentId>/<target>/spool/telemetry/`, 0700; segments 0600 | [`protocol/spool-format.md` › Location and permissions](../protocol/spool-format.md#location-and-permissions) |
| Segments | `seg-<instanceId>-<epochMinute>-<n>.ndjson`, `.open` until fsync + rename; rotate at the minute, at 1 MiB, or on an oversize line | [Segment files](../protocol/spool-format.md#segment-files); `vectors/spool.json` rotation cases |
| Rows | `window` (one minute of one dimension set; `count` means runs), `step` (one step of a run, a row of its own), `refusal` (a control-plane refusal), `dropped` (segments evicted by the disk budget) — each validated against `spool-rows.schema.json` | [Row types](../protocol/spool-format.md#row-types) |
| Latency | 23 fixed bucket edges every writer uses, up to one hour | `schemas/latency-buckets.json`; `vectors/spool.json` |
| Runs | v5 window rows: `count` is runs, `modelCalls` the calls across them, `agentRun` the runs this slot opened, `tools` the tool counts with no names and `toolsReported` whether they were seen, `callsReportedRuns` how many runs had every model call measured (0.4.1), `settingsLeftOffRuns` how many sent a call without a sealed setting (0.4.6, only above 0), `tokensSq` the second moments of each run's token totals | [Row types](../protocol/spool-format.md#row-types); `vectors/spool.json` |
| Feedback | `outcomes[signal] = {n, sum, sumSq}` from the declared catalogue only; `goldenPass` is the runtime's own | `schemas/feedback-signals.schema.json`; `vectors/feedback.json` |
| Never in the spool | prompt text, model output, end-user identifiers, stack traces, application error messages — no field exists for them; unknown fields are stripped, unknown rows are skipped and counted, and only corruption quarantines a segment at ingest | [What must never be in the spool](../protocol/spool-format.md#what-must-never-be-in-the-spool) |
| Upload | heartbeat → presigned S3 POST grant (≤ 15 min, ≤ 1 MiB, the instance's own prefix); backoff with full jitter; acknowledged segments deleted (S6); a refused grant is the throttle | [Upload](../protocol/spool-format.md#upload-for-reference-implemented-by-the-telemetry-daemon); `sdk-typescript/test/uploader.test.ts` |
| Offline | `airprompter export-telemetry` / `import-telemetry` carry the spool as one file, idempotent by key | [The spool over a file](../protocol/spool-format.md#the-spool-over-a-file-t16) |
| Third-party writers | `examples/spool-writer/` (TypeScript and Python, dependency-free) pass the same vectors | [Writing to the spool without our SDK](../protocol/spool-format.md#writing-to-the-spool-without-our-sdk) |

## Custom outcome names: keep the set small and fixed

`feedback()` takes at most eight names per call under `custom`, each
matching `^[a-z][a-zA-Z0-9]{0,31}$` and none a catalogue name. Nothing
bounds how many distinct names a fleet uses over time, and every distinct
name becomes a key on the window row.

The registry keeps at most **256 outcome names per stored row**: each
window as it lands, and each 5-minute, hourly and daily rollup. Catalogue
names (`thumbs`, `accepted`, `resolved`, …) always rank first. Custom names
share what is left, in code-unit order. The names past 256 are dropped from
that row and counted; the row's runs, tokens, latency and checks still land.

So name what you measure, never which item it was measured on:

```ts
ap.feedback(runRef, { custom: { upsold: true } });       // one name, forever
ap.feedback(runRef, { custom: { [`ticket${id}`]: true } }); // a new name per ticket: fills the cap
```

A flood of names like `ticket1234` fills a busy row's 256 slots, and a
custom name that sorts after them, such as one a prompt uses as its
quality signal or a guardrail, loses its numbers for that row. Put the id
in your own record beside the `runRef` instead.

## Runs and steps from a run session

A run session (`ap.run`, `ap.openRun`, and every framework adapter) adds
to counters while the run is open and writes nothing until it ends. Then,
for every slot the run pinned to a version, it writes:

- **one run row** (a `window` row with `count` 1): `modelCalls` the calls
  on that slot, `tools` its tool calls and failures, its summed tokens, and
  `latencyMs` the run's wall clock from open to end. `agentRun` is 1 on the
  first row the run writes and 0 on the rest, so a two-slot run adds 1 to
  the agent's run total and 1 to each slot's `count`;
- **one `step` row per named step** (a call or tool recorded with `step`),
  per status and error class. A call with no step adds to the run row only.
  Past `STEP_BOUNDS` (64 characters, 32 names a run) a name is `other`.

Every row of one run lands in the minute it ended. `status` is
`interrupted` when the idle sweep ends a run no record failed, `error`
with the class `end` carries (or the last model call's), else `ok`. A
model call that failed and was recovered stays in its step row. A slot
pinned but never called still writes a run row with `modelCalls: 0`. A
slot the adapter declined (`model_unresolved`) or whose variables could
not be filled (`render_missing_variable`) writes one error row against the
version it could not serve, however many calls tried it. `usageSource` is
`reported` only when every model call reported its usage and none was still
open when the run ended.

From protocol 0.4.1 a run row also carries `callsReportedRuns`: 1 when every
model call of the slot was measured, a slot that made none included, and 0
when a call reported no usage, was begun (`beginMeasure`, LiteLLM's
pre-call hook) and had not settled when the run ended, or the slot wrote an
error row because it declined or could not render. A record that arrives
after the end is dropped with a log, never a second row, so the call it
began is what the row can say. A reader therefore tells a run that made no
model call (`modelCalls: 0`, counted) from one whose call was not measured.

From protocol 0.4.6, a run row also carries `settingsLeftOffRuns`
when any of its runs sent a model call without a sealed setting its release
carries: the installed client or the API version it sends refuses it, or the
framework or request shape has no place for it (each such call is the one
`adapter_inference_unsupported` logs, once per slot, model and settings). A
run counts once; the field is absent when no run left one off. The platform
can then flag those rows, or leave them out of a comparison, rather than
measure two agents at different effective settings as one version (only the
run count splits: a row's tokens and latency cannot). A
service before 0.4.6 strips the field and keeps the row.

`ap.report` and `ap.observe` outside a run stay one-call runs. Inside a
run, `ap.observe` on a slot the run pinned folds into that run.

From protocol 3.1.0 the window key carries `usageSource` and
`toolsReported`, so a `reported` run and an `unavailable` run in one minute
land in two rows. `toolsReported` is true when the slot's tool calls were
seen (a tool record, a model call with `toolsObserved: true`, or an
observation with `toolCalls`), so `tools.calls: 0` then means none ran.

## A run reported by a later step (`reportRun`)

Some hosts render the prompt in one invocation and run the model in
another: a Zapier or n8n "Get prompt" step returns the text and its
`runRef`, the platform's own AI step calls the model, and a "Report run"
step, a separate invocation and maybe another process, gets back the
`runRef` and what the model step returned. A `render()` outside a run
writes no row, so that later step is where the run is counted:

```ts
// "Report run": a fresh on_invoke agent with the same Agent key (or runRefSecret) as "Get prompt".
await ap.invoke(async () => ap.reportRun(runRef, { inputTokens: 812, outputTokens: 164, latencyMs: 2300 }));
ap.feedback(runRef, { thumbs: "up" }); // a quality signal, when the step has one
```

```python
# Python: the same call and the same rules, as keywords.
ap.invoke(lambda: ap.report_run(run_ref, input_tokens=812, output_tokens=164, latency_ms=2300))
```

It writes one ordinary one-call run row (`count` 1, `agentRun` 1,
`modelCalls` 1) on the slot, version, arm and audience the reference
carries, never on the release the reporting process holds by then, so
the rollout gates read its tokens, latency and error on the arm that
served it. Usage is `reported` when both `inputTokens` and
`outputTokens` are given (`inputTokens` counts cached tokens too;
`cachedInputTokens` says how many), else `unavailable`. `error` is an
error class name, or anything a thrown error could be (an object with a
`status` or `code`, a message); only the class is written. With no
`latencyMs` the row takes the time since the minute the prompt rendered,
an upper bound that includes the platform's queueing.

It is the run's only count: call it once per reference, with or without
usage. A run whose report never comes is not counted, which keeps a
failed step from reading as a cheap, healthy run on the arm that failed
it. A reference from `ap.run` or `openRun` is counted by its session and
must not be reported here. `reportRun` returns false and writes nothing
for a reference that does not verify under this agent's keys, a `slot` it
does not name, a reference with several entries and no `slot`, or a
count, latency or model out of range.

## Rate a run

Your app asks its users how an answer went: a thumbs up or a thumbs down.
There is no star scale. Three steps, on any framework:

1. **Read the run reference** where your framework hands it back (the table
   below).
2. **Keep it beside the answer**, in your own store, next to the message or
   ticket the user will rate. It is content-free: it names the agent, the
   versions and arms the run used and a random run id, never prompt text, output
   or the user.
3. **Send the thumbs** when the user gives it, from your server:

```ts
ap.feedback(runRef, { thumbs: "up" }); // or "down"
```

```python
ap.feedback(run_ref, thumbs="up")      # or "down"; {"thumbs": "up"} works too
```

`RunRating` (both languages) types it, so `{ thumbs: "sideways" }` or a star
`{ rating: 4 }` does not compile in TypeScript. At run time both are refused,
logged by name (`feedback_rejected`: `invalid_value` for the thumb,
`unknown_signal` for the rating) and write nothing. A forced run's reference (a golden case's or `testing(ap).run`'s) is refused as `runRef: forced_run`. Any other catalogue signal
can ride in the same call. A comment or other text is refused as
`unknown_signal`, and its value reaches no spool file and no log line: only the
thumbs leaves your process.

| Framework | Where the reference is |
|---|---|
| OpenAI, Anthropic, AI SDK clients, LiteLLM (Python) | inside `ap.run(input, async (run) => …)` / `with ap.run(...) as run:`, read `run.runRef` / `run.run_ref` after the call |
| LangChain | the agent's result: `result.airprompter_run_ref` (the graph-state key the middleware writes) |
| LangGraph (hand-built) | `run.runRef` / `run.run_ref` of the run you opened with `ap.openRun` / `ap.open_run` |
| Mastra | the request context: `requestContext.get("airprompter.runRef")` after `agent.generate` |
| OpenAI Agents SDK | inside `ap.run(...)`, the session's `runRef` / `run_ref` after `runner.run` |
| Pydantic AI | each model response's metadata: `result.response.metadata["airprompter_run_ref"]` (Python); after `run_stream`, `run.run_ref` inside `ap.run(...)` |
| Zapier, n8n | Get Prompt's **Run Reference** output, mapped into Report Run's Thumbs field; a thumbs that comes later goes through the **Rate Run** step (the Steps core's `rateRun`), with the same Run Reference and Up or Down, which never counts the run again |
| Your own adapter | `ap.currentRun()?.runRef` / `ap.current_run().run_ref` inside the run; read it late, it grows as slots pin |

The rule behind the table: an adapter exposes the reference where the
framework returns its result or keeps its per-request state, and never caches
it (`frameworks/contract.ts`, rule 1).

**What a thumbs does.** It adds to `outcomes.thumbs` (1 for up, 0 for down) on
every slot the run used, each on its own version, arm and audience; `{ slot }`
names one. It never adds to `count`: the run was counted once already. A thumbs
filed after the run's minute writes a feedback-only row (`count: 0`) that
carries the run's own minute (`outcomeRunMinute`), so it lands on the arm that
served it; AirPrompter keeps such rows for the raw retention window (90 days
from the run). Each call adds once: send one thumbs per answer from your app
(a changed mind adds a second).

**From another process.** The reference is checked against the agent's
run-reference key, which derives from `runRefSecret` (`run_ref_secret`) or, when
none is set, the Agent key. A process that files thumbs for an agent needs the
same one as the processes that serve it, or the call is refused (`feedback`
returns false). On a short-lived process (a request handler, a function), the
thumbs is written when the process stops: call `await ap.stop()` (`ap.stop()`)
before it exits, or file inside `ap.invoke(...)`, which flushes at its end.

**Keep the reference on your server.** The click happens in a browser, but the
call does not: post the user's choice to your own endpoint with your own id for
the answer, look the reference up there, and call `ap.feedback`. The reference
is signed and holds no text, but it names the version and arm, which a browser
would show in its developer tools.

**Rollouts.** A slot whose quality signal is `thumbs` (Prompt settings in
AirPrompter) is judged on the thumbs each arm received, so a rollout needs
enough people to answer, not only enough runs.

## Field → OpenTelemetry GenAI

Window fields follow the OpenTelemetry GenAI semantic conventions where one
exists, so an OTLP exporter is a renaming, not a redesign. This is the
mapping the protocol pins (`protocol/vectors/otel-mapping.json`, S13) and
the exporter ships; it is repeated here so a platform team can read it
without the format:

| Window field | OTel metric / attribute | Note |
|---|---|---|
| `model` | attribute `gen_ai.request.model` | as the provider names it |
| `latencyMs` (buckets + sum), `count` | histogram `gen_ai.client.operation.duration` (unit `s`) | the spool's fixed buckets as `explicitBounds` in seconds, the last bucket as overflow; a window with no runs (feedback-only, a golden run) has `count: 0` |
| `tokens.input` / `.cachedInput` / `.output` | sum `airprompter.tokens` by `gen_ai.token.type` = `input` / `cached_input` / `output` | `input` is uncached; OpenAI's `cached_tokens` are split out |
| `errorClass` | attribute `error.type` | one of the fixed error classes; absent on `ok` |
| `status`, `usageSource` | attributes `airprompter.status`, `airprompter.usage.source` | `reported` / `estimated` / `unavailable` |
| `toolsReported` | attribute `airprompter.tools.reported` (boolean) | part of the window key, so two rows of one minute that differ only here export two series |
| `checks.passed` / `checks.failed` | sum `airprompter.checks` by `airprompter.check.outcome` | declared output checks (`checks.md`) |
| `outcomes.<signal>.{n,sum}` (`sumSq` is not exported) | sums `airprompter.feedback.count` (monotonic) and `airprompter.feedback.sum` (not) by `airprompter.feedback.signal` | the declared catalogue; a rate is sum / count; `goldenPass` from a golden-set run |
| `tag`, `versionId`, `arm` | attributes `airprompter.prompt.tag`, `.version`, `.arm` | the arm is `none` outside a rollout |
| `sdk` | resource `telemetry.sdk.name` / `telemetry.sdk.version` | a **dimension at ingest**, so a misreporting writer is isolated |
| a `step` row | none | skipped on purpose: `duration`, `tokens`, `checks` and `feedback` take nothing from a step row, so a segment gives the same metrics with or without them |
| `instanceId`, `instanceClass` | resource `service.instance.id`; `airprompter.instance.class` | random, persisted; `resident` or `ephemeral` |
| `refusal` row | sum `airprompter.refusals` by `airprompter.refusal.reason`, `airprompter.generation` (+ `.prompt.tag`) | a render refused |
| `dropped` row | sums `airprompter.spool.dropped_segments`, `airprompter.spool.dropped_bytes` | the budget's loss, reported |

Every sum is delta temporality; a window's points carry the minute's start
and end as `startTimeUnixNano` / `timeUnixNano`. A `runRef` (the
content-free receipt `render()` returns) is what your own traces correlate
on; it never enters a window.

## Exporting to OpenTelemetry (S13)

A team that already runs an OpenTelemetry collector will not run a second
sidecar holding an Agent key. The bridge makes the spool an OTLP exporter:
every validated segment becomes one OTLP/HTTP JSON
`ExportMetricsServiceRequest` — the table above, exactly — and goes to the
collector, **never to AirPrompter**. No grant is requested, no key is
needed; a host with a vendored bundle and no network to AirPrompter still
exports. The uploader keeps owning the spool (the sweep, the budget, the
quarantine, delete on ack); the exporter only maps and sends. It is its own
package, `@airprompter/agent-otel` (`airprompter-agent-otel` in Python), which
takes the SDK as a peer; the SDK never pulls it in.

Three ways to run it:

```sh
# The daemon, for every writer on the host — no AIRPROMPTER_AGENT_KEY at all:
airprompterd --org … --agent … --environment prod \
  --upload-sink otlp --otlp-endpoint http://localhost:4318/v1/metrics \
  --otlp-header 'authorization=$OTEL_TOKEN' --otlp-resource service.name=support-bot
```

```ts
// In-process, the facade:
import { otlpUploadSink } from "@airprompter/agent-otel/exporter";
const ap = await AirPrompterAgent.start({ ..., telemetry: { uploadSink: otlpUploadSink({ endpoint: "http://localhost:4318/v1/metrics", resource: { "service.name": "support-bot" } }) } });
```

```python
from airprompter_agent_otel.exporter import OtlpUploadSink
ap = AirPrompterAgent.start(..., telemetry=TelemetryOptions(upload_sink=OtlpUploadSink(endpoint="http://localhost:4318/v1/metrics", resource={"service.name": "support-bot"})))
```

The rules, each a vector:

- **Drop and count on a collector's refusal.** A collector that answers
  4xx or 5xx has decided: the segment is deleted, counted (`droppedSegments`
  in `status`, `segment_dropped_by_sink` in the log with the sink and the
  reason), and the next segment is tried — a spool that fills behind a
  misconfigured collector is the worse outcome. A `429` / `503` with
  `Retry-After` is a hold for that long, the segment kept. A collector that
  **never answered** (connection refused, a timeout — a restart mid-pass)
  has not decided: the segment is kept under the uploader's backoff and the
  budget (the S6 invariant bounds it), so a blip does not wipe a backlog.
- **Nothing here reads a prompt.** The attribute keys are the closed set in
  the table; the rows carry no text and no variable value.
- **Headers from the environment.** `--otlp-header 'name=$VAR'` (quoted, so
  the shell leaves it) takes the value from the daemon's environment, never
  from argv, so a hosted collector's token does not appear in a process
  list; an unset variable is a usage error, never an empty header.
- **Exporter-pluggable.** The built-in exporter is OTLP/HTTP with the JSON
  encoding over `fetch` / httpx and needs no OpenTelemetry dependency. The
  sink takes any `exporter` — `@opentelemetry/exporter-metrics-otlp-proto`
  or `-grpc` wrapped in a few lines, or your own — so the protobuf and gRPC
  paths need no code in the SDK.
- **A sink is a port.** `UploadSink` (`@airprompter/agent-sdk/core`) is what
  `SpoolUploader` ships to: `ship(segment) → ok | hold | failed | dropped |
  too_large`. AirPrompter's sink and the exporter are the two that ship;
  yours takes the same validated segments (`sink:` on the uploader,
  `telemetry.uploadSink` on the facade).

Vectors: `protocol/vectors/otel-mapping.json` (generated by
`protocol/tools/gen_otel_vectors.py` from this prose; both SDKs reproduce it
byte for byte and `conformance/run.mjs` checks the attribute set),
`sdk-typescript/test/otelExporter.test.ts`, `sdk-python/tests/test_otel_exporter.py`,
`cli/test/otelDaemon.test.ts` (the daemon against a collector with no key).

## What the writer does when the disk says no

The request path never sees the spool fail. A full disk, an I/O error, or a
segment another process evicted between our listing and our stat is
counted on the writer (`faults.byCode`, by the filesystem's own code) and
the rows that could not be kept are said in one `dropped` row the moment
a write works again — never thrown into your request. Every SDK reaches the
filesystem through a port, so the same writer runs in your CI over
`MemoryFs` from `@airprompter/agent-sdk/testing` (`airprompter_agent.testing` in
Python): a filesystem you can fill, fail and take files from, with a clock
you can advance or skew. Our own vectors are those cases — two writers over
budget, a crash mid-open, no daemon, no grant — and they are the same
cases your host will meet.

## Telemetry without a daemon (S5)

The daemon is an optimisation, never a requirement. A resident host whose
spool no live `airprompterd` ships runs the same uploader in-process
(`SpoolUploader`, the one the daemon runs): closed segments go out under the runtime's **own**
grant, on a timer with a random phase (never on the request path), a
failed pass backs off with full jitter and the next one retries, and past
the host budget the oldest unsent segments are dropped and counted — one
`dropped` row in the spool, `spool.droppedSegments` on the heartbeat, the
fleet view's "metric batches waiting" — never silently. `ap.status().upload`
says what the uploader is doing; `ap.uploadNow()` runs one pass by hand.
`telemetry.upload: false` (`TelemetryOptions(upload=False)`) leaves the
spool for a daemon or for `airprompter export-telemetry`; the budget still
holds and the loss is still counted. The daemon holds one grant per writer
whose segments it ships, each obtained with that writer's own report.

**At `stop()`** the uploader drains the spool, within
`telemetry.stopUploadTimeoutMs` (`stop_upload_timeout_ms`; default 2000 ms,
`0` skips it): it waits for a pass in flight, lists the folder again, and
offers every closed segment once, oldest first, whatever a failed upload's
backoff. Two failures in a row end the drain (the receiver is down), and so
does a hold or a hold's retry-after still running (the receiver asked for
nothing). At the bound TypeScript aborts the request in flight; Python
returns and the abandoned drain ships nothing more. `airprompterd` drains the
same way at SIGTERM, bounded at 2 s. What does not go stays beside its
manifest and goes at the next start on the same state directory. Your
logger gets one line for each of these (`event`):

| Event | Means |
| --- | --- |
| `stop_upload_held` | The drain left a segment behind: the receiver held, a segment failed, or the drain ended early. The memory sink's flush logs it when its buffer stays held. |
| `stop_upload_left` | `segments` closed segments are still in the spool once `stop()` is done, counted after the drain settled or was given up at the bound. |
| `stop_upload_bounded` | The bound (`boundMs`) passed before the drain ended. |

These are the lines to alert on. A host that stops often and logs
`stop_upload_left` on most stops, an ephemeral or short-lived one above all,
has telemetry waiting for a start it may never have; `stop_upload_held` on
most stops means the receiver or the network fails at exit.

Serverless (`on_invoke`) hosts keep no spool: the invocation's rows sit in
a memory buffer and `invoke()` POSTs them as one segment under the
runtime's own grant **before it returns** — a platform that freezes the
process at the response (Lambda) would otherwise lose rows in flight with
no `dropped` row possible. The cost is one POST on the response path,
never more than the buffer (256 KiB by default). `telemetry.flush:
"background"` (`TelemetryOptions(flush="background")`) is the documented
opt-out for hosts that keep running after the response: the flush goes to
the event loop (a thread in Python) and `invoke()` returns at once.

The blast radius of a grant held by an application host is exactly the
daemon's: a presigned S3 POST, ≤ 15 minutes, ≤ 1 MiB per object, bound to
one prefix — `org/{org}/agent/{agent}/{target}/{instance}/` — and to
`application/x-ndjson`. A process that holds one can write NDJSON objects
under its own instance prefix and nothing else: it cannot read, list,
delete, or write another instance's prefix, and the ingest processor
quarantines a row whose `instanceId` is not the prefix's. The grant is
minted by the same heartbeat the runtime already sends; no new secret
reaches the host. Vectors: `sdk-typescript/test/uploadHost.test.ts`,
`sdk-python/tests/test_upload_host.py` (grant present; no grant, budget,
a grant lapsing mid-run; `upload: false`; the awaited flush and the
opt-out).

## The disk budget is an invariant (S6)

What the spool can hold on a host is bounded, and the bound is published:

```
tree ≤ budget + (writers × 1 MiB open) + quarantine cap + exported cap
```

The budget (100 MiB by default) is closed, unsent segments — the only
thing that grows with traffic when the registry is away. Each live writer
holds at most one open segment of at most 1 MiB, and an `.open` file
untouched for an hour is closed by the uploader as abandoned. `quarantine/`
and `exported/` are capped at 10 MiB each, oldest first. Nothing
acknowledged is kept: a segment is deleted on `2xx` (the object key is its
file name, so a lost response replays to the same key). Every runtime
process is its own instance — eight workers are eight writers into one
spool and eight instances in the fleet view, never one — and a run
reference minted by one worker parses in another because the key is the
store's, not the process's.

`airprompter telemetry verify --budget <bytes> --sink-absent` runs the
case on your machine (a filling in-memory filesystem, no registry): two
writers past the budget, a crash mid-open, a live writer, an overfilled
quarantine; it prints the tree before and after, the eviction, the
`dropped` row and the bound, and exits 0 when the invariant holds. The
same cases are the vectors both SDKs run
(`sdk-typescript/test/budgetInvariant.test.ts`,
`sdk-python/tests/test_budget_invariant.py`).

## What a spool row can and cannot tell an observer

It can tell how often a prompt ran, on which model and rollout arm, how
long calls took, how many tokens they used, how often they failed and how,
whether declared checks passed, and which declared feedback signals were
filed. It cannot tell what was asked, what was answered, or who asked —
there is no field, and the schema is enforced twice (on the writer and at
ingest).
