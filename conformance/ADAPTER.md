# The conformance adapter contract

`@airprompter/protocol-conformance` runs every vector in `protocol/vectors`
against an SDK it never imports. The SDK answers through an **adapter**:
twenty-one operations, JSON in, JSON out. The harness owns the vectors and
the verdicts; the adapter owns only the answers.

```sh
npx --package @airprompter/protocol-conformance airprompter-conformance --adapter ./my-sdk-adapter.mjs
npx --package @airprompter/protocol-conformance airprompter-conformance --adapter-command "python3 adapter.py"
npx --package @airprompter/protocol-conformance airprompter-conformance --adapter-command "./my-sdk-adapter" --only trust-manifest,otel
```

0.2.0, which certifies protocol 0.4, is not on npm yet: until it is, run
`node conformance/harness.mjs` from this repository instead of `npx`.

Exit `0` only when every section that ran passed and none was skipped;
`--allow-skips` accepts a partial adapter (a section skipped is reported,
never counted as passed); `1` on any failure; `2` on a usage error.
`--json` prints the report as one document; `--compare <report.json>` holds the
run-session rows to another adapter's report; `--framework <name>` runs one
framework's fixtures. The vectors are bundled with
the package; `--vectors <dir>` points at another `protocol/` checkout.

## Two transports

**An ES module** (`--adapter <file.mjs>`): `export const ops = { … }` (or a
default export) with one function per operation, sync or async, taking the
arguments object and returning the result object. A refusal the protocol
names is thrown as any error with a string `reason` property.

**A JSON-lines process** (`--adapter-command "<cmd>"`): the harness spawns
the command and writes one request per line on its stdin; the process
answers one line per request on its stdout, in any order:

```
→ {"id": 1, "fn": "capabilities", "args": {}}
← {"id": 1, "result": {"ops": ["canonicalJson", "assignArm", …]}}
→ {"id": 2, "fn": "assignArm", "args": {"salt": "…", "subject": "user-1", "arms": […]}}
← {"id": 2, "result": {"subjectHash": "…", "bucket": 934, "arm": "control"}}
→ {"id": 3, "fn": "assignArm", "args": {"salt": "…", "subject": "user-1", "arms": [{"arm": "only", "weightBps": 10000}]}}
← {"id": 3, "error": {"reason": "too_few_arms", "message": "…"}}
```

`capabilities` is asked first and must answer; an operation not listed
skips its sections. Lines the harness cannot parse as JSON are ignored (a
process may log to stdout), so an adapter must write each answer as one
complete document followed by `\n`. The harness escapes U+2028 and U+2029
in what it writes (a line reader that treats them as newlines would cut a
canonical-JSON vector in two); an adapter should split on `\n` only. An
operation with no answer in 20 s is a failure. stderr is passed through.

The reference adapter (`adapters/reference.mjs`, exported as
`@airprompter/protocol-conformance/reference`) is the yardstick;
`examples/conformance-adapter/python/adapter.py` in the SDK repository is a
complete JSON-lines adapter over the Python SDK.

## The operations

Field names are the protocol's (camelCase). Every number is a JSON number;
bytes travel base64url. `→` is the arguments object, `←` the result object;
"refuses" names the `error.reason` values the vectors expect.

| Section | Operation | → | ← |
|---|---|---|---|
| canonical-json | `canonicalJson` | `{ json }` — the input as raw JSON text (parse it yourself; the vectors include integers at the safe boundary) | `{ text, sha256 }` — the canonical form and `sha256:<hex>` of its UTF-8 bytes; refuses `non_integer_number`, `unsafe_integer` |
| workflow-steps | `orderedSteps` | `{ slotTag, steps }` | `{ order: [stepId…] }`; refuses `slot_tag_grammar`, `step_ordinal_gap`, `step_tag_mismatch` |
| assignment, ramp | `assignArm` | `{ salt, subject, arms: [{ arm, weightBps }] }` | `{ subjectHash, bucket, arm }` — the arm's **name**; refuses `salt_invalid`, `too_few_arms`, `weight_invalid`, `weights_not_10000` |
| ramp | `validateRamp` | `{ ramp, armCount }` | `{ ok: true }`; refuses `ramp_invalid` |
| ramp | `rampWeightsAt` | `{ arms, ramp, nowMs }` | `{ weightBps: [n…] }` |
| ramp | `effectiveArms` | `{ arms, ramp, disabledArms: [name…], nowMs }` | `{ arms: [{ arm, weightBps }] }` — the arms in force now, a disabled arm's share back on the control |
| rollout-holds | `liveRampStep` | `{ plan: [{ notBefore, weightBps }], at, atStepIndex }` | `{ index, weightBps }` — min(the plan's step at `at`, `atStepIndex`); `atStepIndex` null is the clock alone (0.4.2) |
| rollout-holds | `heldRampStep` | `{ experiment, nowMs, observation: { holds, readAtMs } \| null, autoAdvance: "on" \| "off", lastIndex }` | `{ step, weightBps }` — the step served (-1: the arms' own weights) from the newest hold read the harness merged (0.4.2) |
| variants | `resolveVariant` | `{ slot, tags, capabilities: [name…] }` | `{ variantId, versionId, segments, overlap }` — the one rule of `slot.variants` whose `when` matches `tags`, every rule evaluated (a `when` the reader cannot read matches nothing); `"default"` and the slot's own `versionId` when none matches, when more than one does (`overlap: true`; no winner is picked), or when the matching pin `requires` a name not in `capabilities`. `segments` the served rule's segment combination (0.4.8), `null` for the slot's own pin or a rule without them (0.4.4) |
| segments | `segmentIds` | `{ segments?, tags, observationIds: [id…] }` — `segments` absent when the case has no block, and `null` or `{ attributes: [] }` read as none | `{ readable, segments: { key: { id, unknown } }, audienceIds: [id…] }`: whether a 0.4.8 reader reads every part of the block (false is a `segments_unreadable` log line, never a refusal), the run's bucket per attribute it can read (`unknown: true` for the attribute's `unknownId`; an attribute it cannot read is left out, and a block it cannot read as a whole gives none), and the segment ids with the observation ids, sorted, at most 8, segment ids kept first (0.4.8, `audiences.md` › Segments) |
| by-segment | `bySegment` | `{ segments?, block?, branches: [{ key, value }…], default }` — `segments` the slot's attribute key → `aud_` id (absent: none); `block` the placing release's `segments` block (absent, `null` or `{ attributes: [] }`: none); each branch the key the customer writes (canonical `aud_` ids joined by `&`), in a list: two branches may carry the same key, so do not fold them into a map | `{ value, reasons: [reason…] }` — the value of the one branch whose every id the slot's `segments` hold under that id's own attribute, else `default`; `reasons` the sorted set of why branches were set aside (`attribute_repeated`, `attribute_sets_differ`, `id_not_in_block`, `unknown_segment`: a branch naming an attribute's Unknown never matches), `[]` when none or with no block; refuses `segment_key_invalid` for what the keys show alone (a part that is not a canonical `aud_` id, an id twice in a branch, branches naming different numbers of ids, two branches with one id set), whatever the block (AIR-2683, `audiences.md` › Segments › Choosing a value by segment) |
| trust-root | `verifyRootMetadata` | `{ candidate, now, trusted? , pinned?: { purpose, environment, pinnedRoot } }` — one of `trusted` (a root document) or `pinned` (derive the trusted root from the pinned key) | `{ ok, reason? }` |
| trust-carry | `carriedPayloads` | `{ payload }` | `{ carried: [[contentHash, byteLength]…], optional: [contentHash…] }`, sorted by hash: every pair anywhere under the payload, and those named only under `requires` |
| trust-manifest | `verifyManifest` | `{ manifest, root, now, scope, storedGeneration, payloads: [{ contentHash, bytes }] \| null, countersignRoot \| null, requireCountersign, carrying, absentRequires }` | `{ ok, signingKeyId?, generation?, reason? }` |
| spool-basics | `latencyBucketIndex` | `{ latencyMs }` | `{ bucket }` |
| spool-basics | `minuteOf` | `{ epochMs }` | `{ minute, epochMinute }` |
| spool-basics | `segmentName` | `{ instanceId, epochMs, n }` | `{ name }` |
| spool-rotation | `planSegments` | `{ instanceId, appends: [{ epochMs, lineBytes }] }` | `{ plan: [{ segment, rotated }] }` — one entry per append, in order, from one planner |
| spool-windows | `aggregateWindows` | `{ instanceId, instanceClass, sdk, events: [{ kind: observe \| recordRun \| recordStep \| feedback \| close, at, observation? \| run? \| step? \| feedback? }] }` | `{ windows: [row…], steps: [row…] }` — the window rows the spool writer emitted, any order |
| feedback | `normalizeFeedback` | `{ signals }` | `{ normalized: { accepted, outcomes, rejected } }` |
| slot-requires, frozen-runs | `servableSlots` | `{ payload, tags? }` | `{ frozen: [tag…], tags: [tag…], overrides: { experimentId: { arm: [tag…] } } }`: the slots this SDK can serve, in manifest order, and the overrides it keeps |
| spool-tolerance | `inspectSegment` | `{ instanceId, lines: [text…], nowMs }` | `{ rows, invalid, skipped, stripped }`: lines a later 0.4.x wrote are skipped and counted, unknown fields stripped, only corruption refused |
| run-ref | `runRefKeyFrom` | `{ secret, agentId, target }` | `{ keyHex }` |
| run-ref | `mintRunRef` | `{ facts, keyHex }` | `{ token }`, or the refusal `run_ref_facts_invalid` |
| run-ref | `parseRunRef` | `{ token, keysHex: [hex…] }` | `{ facts }`, null for a token no key verifies |
| checks | `evaluateChecks` | `{ checks, input: { text, outputTokens } }` | `{ evaluation: { passed, failed, results } }` |
| checks | `patternRefusal` | `{ pattern }` | `{ refusal }` — a reason or `null` |
| checks | `checksRefusals` | `{ checks }` | `{ refusals: [{ name, reason }] }` |
| checks | `projectChecks` | `{ checks }` | `{ projected: [check…] }` |
| otel | `spoolRowsToOtlp` | `{ rows, resource, sdkVersion }` | `{ request }` — one OTLP/HTTP JSON `ExportMetricsServiceRequest` |

## The framework operations (this repository)

The `frameworks` and `run-session` sections ([`frameworks/README.md`](frameworks/README.md))
hold an SDK's run session and its framework adapters to one recorded suite;
the `no-stranding` section runs `protocol/vectors/no-stranding.json` on a real
agent (AIR-2002).
They load from `frameworks/run.mjs` when it is present, and are not in the
published package: there, `OPERATIONS` and `SECTIONS` hold the protocol's
alone. An adapter names its language — `export const language =
"ts"` on a module, `{ "ops": […], "language": "py" }` in a process's
`capabilities` answer — so it is handed its own fixtures. These calls may take
up to 120 s.

| Section | Operation | → | ← |
|---|---|---|---|
| run-session | `unavailableReasons` | `{}` | `{ reasons: [reason…] }`: the SDK's own closed list, in order |
| run-session | `sessionScenario` | `{ agent: { organizationId, agentId, target, runRefSecret, t0, idleTimeoutMs, rootPublicJwk }, bundle \| null, variableSources: { name: value }, steps: [step…] }`: start an offline agent pinned to `rootPublicJwk`, with a memory sink and a clock at `t0`; `applyBundle(bundle)`; run the steps (a `swapRelease` / `applyDirective` step carries its own `bundle`); stop | `{ results: [one per step], rows: [window row…], steps: [step row…], refusals: [refusal row…], wire: { rows, steps, refusals }, runCounters, log: [event…], sourceCalls }`: `wire` holds the same rows as the lines the spool writes (JSON text, numbers as the SDK spells them), compared by their digits; a step that throws answers `{ error }` in its place |
| no-stranding | `serveAfter` | `{ slot, verified: { text, leaseSeconds? } \| null, events: [event…] }`: seal `verified` as generation 1 on the SDK's own fake control plane and start an agent on it (`verified: null`: a cold start, every event in force from the first request); then, in order, each event happens and the agent runs `failures` sync passes (default 1; none for `lease_lapsed`, `root_expired`, `recovered` and the `fleet_copy_*` events; `restart` stops the agent and starts a new one on the same state directory, then runs `failures`, default 0; with `from: "datastore" \| "vendored_bundle"` the new agent starts on an empty state directory from the fleet's copy instead: a row in the SDK's own memory datastore, or a vendored bundle, holding the plaintext bundle of the release sealed as generation 1 with the root document of that moment and a `notAfter` two years on). Events: `key_revoked` (the API key answers 401), `control_plane` `{ status: 403 \| 500 \| 503 \| "timeout" }` (every request, the root URL included), `recovered`, `lease_lapsed` `{ seconds }` (the agent's clock moves), `payload_missing` / `next_manifest` / `next_manifest_protocol` `{ protocol }` / `next_manifest_capability` `{ capability }` (the service promotes the next generation with `text`: a payload it no longer stores, plain, sealed at that protocol, or requiring that capability), `root_rotated` `{ retireOldKey?, notAfterSeconds?, notBeforeSeconds?, newRootKey? }` (root version + 1 with a new signing key that signs from then on; the old signing key kept unless retired, with a `notAfter` and a `notBefore` that many seconds from the event's clock when given (negative: in the past); the root key moved too with `newRootKey`, signed by the old root key and the new one), `root_expired` (the clock moves a day past the served root's `expires`; no pass; each root document expires a year after its ceremony on the case's clock), `root_untrusted` (a root document no trusted key signed, and releases signed under it), `fleet_copy_resigned` (the fleet's copy re-signed by a fresh key its root does not list; no pass), `fleet_copy_reissued` (the fleet's copy's manifest given `issuedAt` = the case's clock and re-signed by the current signing key, which its root lists; no pass), `fleet_copy_issued_at` `{ form: "date_only" \| "space_separator" \| "extended_year" \| "no_offset" \| "bom" \| "next_line" \| "leading_space" }` (the fleet's copy's own `issuedAt` rewritten that way, a date alone, `T` as a space, `+00` before the year, no `Z`, a U+FEFF before it, a U+0085 after it, or a space before it, and re-signed by the key that sealed it; no pass), `fleet_copy_backdated` (the fleet's copy's `issuedAt` set an hour before the `expires` of the root it carries and re-signed by the key that sealed it, retired or not; no pass), `restart` `{ from? }` | `{ started, renders, placement: "approved" \| "passthrough", text?, reason?, generation, healthz: "ok" \| "degraded", healthzReasons: [reason…], refusal, rootRefusal }`: what one run's `place(slot)` gets afterwards (`text` the approved instructions, `reason` the passthrough reason), the generation served, healthz in the SDK's own words, the last release refusal and the root refusal's reason (null when none). A case carrying `open` passes only while the answer still differs from `expected`, with `started: true` and healthz `ok` or `degraded`. A case carrying `pastGrace` (past the 60-day held-root grace) is held to `expected` only, not to the rule that a host which verified a release renders it |
| frameworks | `driveRun` | `{ fixture, bundle \| null, agent }`: the same agent; then the fixture's driver builds the framework with the adapter in place and runs it on `fixture.recorded.turns` | `{ placements: [{ slot, kind, reason?, versionId?, arm?, declined? }…], calls: [what the provider saw…], runRefs: [ref…], rows, steps, refusals, wire, runCounters, log, state? }` |

Results are compared key-order-insensitively; a refusal is compared by
`reason` alone. A canonical-JSON refusal the vectors express only in
JavaScript (an `undefined` member, a non-finite number, a `Date`, a cycle)
is not sent to any adapter.
