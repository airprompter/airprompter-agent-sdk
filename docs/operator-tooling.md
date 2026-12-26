# Operator tooling: doctor, healthz, validate, the verify action, the conformance harness

Five tools for the people who run hosts and pipelines rather than write
agents (S14). Each one has a vector; each rule below names it.

## `airprompter doctor` — every reason a host is not serving, with the remedy

```sh
AIRPROMPTER_AGENT_KEY=… airprompter doctor --org org_… --agent agt_… --environment prod \
  --root ./root.jwk.json [--state-dir …] [--base-url …] [--edge-pointer-url …] [--spool-budget-bytes …] [--json]
```

Twelve checks, each `ok`, `warn`, `fail` or `skip`, printed with what to do
next; `--json` gives the same as `{ ok, checks: [{ name, level, detail,
remedy? }] }`.

| Check | Fails when | Warns when |
|---|---|---|
| `source` | the API refuses the key (401), the key is for another agent or environment (403 with the mismatch named), the API is unreachable or unhealthy | no release is promoted yet (404) |
| `edge_pointer` (with `--edge-pointer-url`) | — | the pointer is unreachable or stale (the runtime falls back to the manifest route) |
| `root` (with `--root`) | the file is missing, is neither a pinned JWK nor a root document, or is a root document that has lapsed | — |
| `store` | no store on this host, the store key cannot be obtained, `store.json` is unreadable | — |
| `active_release` | no active release; the active slot does not re-verify as the runtime would on start (the reason is named) | — |
| `lease` | — | stale: the lease lapsed from issue and no runtime is in contact. The agent keeps serving |
| `key_protection` | — | `file_key` (the store key is a file next to the store) |
| `policy_pin` | — | no apply policy pinned yet |
| `spool` / `quarantine` / `last_upload` | — | closed segments at ≥ 80 % of the budget, or at the budget (eviction); quarantined segments present; the last upload over a day old with segments waiting |
| `daemon` | the telemetry daemon's `daemon.json` is stale (it died without a clean exit), unreadable or for another scope; its spool folder is not writable by this user | it ships nothing (no key, no `--upload-sink otlp`); its uploads are backing off |

Rules: doctor **reads only** — it never creates a store, writes a file or
sends a heartbeat (the source check is a manifest GET). A key comes from
the environment (`--api-key-env`, default `AIRPROMPTER_AGENT_KEY`), never
argv; with no key the source is skipped, not failed (an offline host).
Exit `0` when no check fails — warnings print but do not fail — and `1`
otherwise. Nothing printed is prompt text. Vector:
`cli/test/doctor.test.ts`.

## In-process `healthz` — the probe answer, in the SDK

Every runtime answers `GET /healthz`:

```ts
// TypeScript: any framework
app.get("/healthz", ap.healthzHandler());          // Node http-shaped (req, res)
const { status, headers, body } = healthzResponse(ap.healthz());  // or build your own
```

```python
# Python: any framework
code, headers, body = ap.healthz_response()          # 200, {"content-type": …}, JSON
doc = ap.healthz()                                   # the document
```

The document is the same in both SDKs, with `ok` as the liveness answer
and `status` as the one degraded middle:

- **degraded** (`ok: true`, 200): nothing verified to serve (generation 0),
  so the agent runs its own prompt and a liveness probe must not restart it;
  the lease lapsed (`lease_expired`: stale, serving the last verified release);
  the trusted root is past its `expires` (`root_expired`: new manifests are
  refused, the release in hand keeps serving for its 60-day grace); the
  release in hand is past that grace (`grace_expired`, in place of
  `root_expired`: the host has stopped serving it);
  three or more consecutive sync failures (`sync_failing`; only the API's
  answer ends them, never a quiet edge pointer); the key is
  refused (`heartbeat_refused`: the last heartbeat got a 401, or a 403 while
  the manifest API refuses the key too), or three or more heartbeats in a row
  failed (`heartbeat_failing`). A 403 from the heartbeat alone is no reason
  (`scope_missing`: a key with `agent.bundle.read` only;
  `instance_cap_reached`: a live copy over the key's cap): the code is in
  `status().heartbeat` (`lastRefusal` / `last_refusal`). How soon
  each shows is in [change-notification.md](change-notification.md) › A
  resident host; the uploader is backing off; a
  forced downgrade is in force; the telemetry daemon that shipped this
  process's spool has gone stale and nothing here uploads instead
  (`upload_daemon_stale`); the spool is at 80 % of its budget or more.
- **ok** otherwise. `reasons` names every rule that fired, in that order.

No rule stops an agent from serving, so the answer is always 200 and `ok` is
always true.

The rest of the document is what a probe dashboard wants next to the
verdict: `generation`, `stagedGeneration`, `applyState`, `source`,
`leaseExpiresAt` / `leaseExpired`, `lastSyncAt` /
`lastSyncOutcome` / `consecutiveSyncFailures`, `forcedDowngrade`,
`telemetry` (`uploadedBy`: `daemon` / `self` / `none`, and the daemon's
state: `live` / `stale` / `null`), `spool` (with `budgetBytes`),
`lastUploadAt`, `backoffUntil`. The telemetry daemon itself is probed with
`airprompter status --require-daemon` (exit `1` when its `daemon.json` is
missing or stale).
How long the trusted root has left is on `status()` (`rootDaysLeft`, Python
`root_days_left`: whole days, negative once expired, null for the pinned key
alone) and in `airprompter status` (`root days left`). How long the release
in hand has left is `status().graceDaysLeft` (Python `grace_days_left`): a
host keeps it 60 days past its root's `expires` or its signing key's
`notAfter`, whichever comes first; the count reads 1 on the last day, is
negative once past, never positive while nothing is served, and null while
the host holds no release. Past it the host stops serving that release,
running or restarted (`grace_expired`; a slot passes through
`release_past_grace`), and serves it again once a renewed root reaches it
(`release_served_again`; refused, `release_reload_refused`).
Each threshold is logged once, at start and on any sync pass or timer tick
that crosses it: `root_expiring_soon` (the root's last 30 days),
`root_past_expires`, `grace_ending_soon` (the grace's last 30 days) and
`grace_expired`, each with `daysLeft` and `graceDaysLeft`. Renew the root,
and get it to every host, before `expires` + 60 days
(`key-handling.md` › Rotation).
`Cache-Control: no-store`; `HEAD` is answered; other methods get 405.
Vectors: `sdk-typescript/test/healthz.test.ts`,
`sdk-python/tests/test_healthz.py`.

## The CDN pointer: egress, withdrawal, the fast stop

An idle resident host polls AirPrompter's CDN, not the API
([change-notification.md](change-notification.md) › A resident host).

- **Allow `edge.airprompter.com`** beside `api.airprompter.com` in an egress
  allow-list (AirPrompter's dev: `edge.airprompter.dev` beside
  `api.airprompter.dev`). A host that cannot reach it works, and polls the API.
- **Withdrawing the pointer sends the whole fleet back to API polling**: about
  2 requests every 30 seconds per host, 67 a second for 1,000 hosts. That is
  so when the service stops naming it, and for your own hosts when you set
  `edgePointerUrl: false` / `edge_pointer_url=False`. A CDN that is down does
  not need it.
- **To stop a release fast while the CDN is stuck on an old answer, Freeze.**
  A Freeze reaches a host by its next heartbeat (5 minutes, 6 with jitter). A
  rollout hold is not in the heartbeat: it can wait for the refresh, up to 30
  minutes at the defaults.

## `ap.explain(runRef)` — why a run got the versions it did

```ts
ap.explain(runRef); // [{ tag, artifactId, versionId, model, arm, bucket, runMinute, audienceIds? }, …] or null
```

```python
ap.explain(run_ref)
```

It verifies the reference under this agent's keys (the current one and any
`runRefPreviousSecrets`) and returns one entry per slot the run used, in
the order the run placed them: the version, the model, the arm and the
bucket that chose it. It returns null for a reference that does not
verify. It reads no release and writes nothing, so it answers for a run
on a version that is no longer served. A reference carries ids only: no
subject, no tag values, no prompt text.

## `airprompter telemetry validate <segment>…` — a third-party writer's segments

```sh
airprompter telemetry validate spool/seg-i-abc123-29821660-0.ndjson [more…] [--instance-id …] [--json]
```

Every line through the uploader's own inspection (`inspectSegment`), so a
segment that passes here is never quarantined there. Reasons name the line
and the field, never a value (`line 2: unknown_field:prompt`, `line 3:
instance_mismatch`, `line 4: not_json`). An unknown field the uploader
would strip and a row it would skip are reported too; only corruption
quarantines. A partial last line (a crashed
writer) is skipped, not failed; a file not named
`seg-<instanceId>-<epochMinute>-<n>.ndjson` needs `--instance-id`; a
segment over the 1 MiB cap is refused. Exit `0` when every segment fits,
`1` when any would not ship as written. Vector:
`cli/test/telemetryValidate.test.ts`.

## The verify action — `airprompter verify` on every bundle a pull request commits

```yaml
- uses: airprompter/airprompter-agent-sdk/action/verify@cli/v0.3.0
  with:
    bundle: bundles/*.apbundle     # one per line for several
    org: org_…
    agent: agt_…
    environment: prod
    root: keys/root.prod.jwk.json
    # distribution-key: ${{ runner.temp }}/prod.key.json   # written from a secret by an earlier step, for encrypted bundles
```

Rules (vector: `cli/test/action.test.ts`; the action runs on itself in
this repository's CI):

- The executable comes from the `cli/vX.Y.Z` GitHub release the action
  is used at (or `version:`), and runs only after its SHA-256 matched the
  release's `.sha256` and — by default — its Sigstore bundle verified
  against this repository's release workflow identity with cosign (add
  `sigstore/cosign-installer` to the job, or set `verify-signature: false`).
  `binary:` skips the download for a CLI the job already has.
- Every bundle is verified; a refusal names the step and the reason in
  the job summary and as an annotation, and the good ones still show as
  verified. A glob that matches nothing is an error, never a green run.
- A distribution key reaches the CLI as a file path, never as a value.
- Outputs: `ok`, `generation`, `release-digest`, `report` (a JSON file with
  every bundle's `--json` document). `fail-on-expiring: true` fails a
  bundle inside the CLI's expiry warning window.
- Nothing printed is prompt text: the CLI's `--json` document is what is
  shown, and it never carries a payload.

## `@airprompter/protocol-conformance` — the harness, published

The vectors every SDK must pass, as a package any SDK can run:

```sh
npx --package @airprompter/protocol-conformance airprompter-conformance --adapter ./adapter.mjs                # an ES module
npx --package @airprompter/protocol-conformance airprompter-conformance --adapter-command "python3 adapter.py"  # any process, JSON lines
```

0.2.0, which certifies protocol 0.4, is not on npm yet: until it is, run
`node conformance/harness.mjs` from this repository instead of `npx`.

The harness owns the vectors (bundled: `protocol/vectors`, the schemas
they need, `VERSION`) and the verdicts; the SDK owns only the answers,
through nineteen JSON-only operations (`conformance/ADAPTER.md`). A
section whose operation the adapter lacks is **skipped and reported**,
never passed (`--allow-skips` accepts a partial adapter deliberately).
Exit `0` / `1` / `2`; `--json` prints the report. Two adapters ship as
proof: `adapters/agent-sdk.mjs` (the TypeScript packages, from their built
dist) and `examples/conformance-adapter/python/adapter.py` (the Python SDK
over JSON lines, in a process the harness never imports); CI runs both,
plus the reference. Vectors: `conformance/test/harness.test.mjs` — a wrong
answer fails by vector name with the difference; a JSON-lines adapter is
driven over a real pipe; `npm pack` produces a self-contained package.
