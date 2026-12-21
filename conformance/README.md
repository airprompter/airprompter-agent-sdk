# Conformance

Two runners. `run.mjs` is the protocol's own gate (below). `harness.mjs`
(S14) is the gate an SDK ships: every vector, run against **any** SDK
through a JSON adapter — an ES module or a process speaking JSON lines —
published as `@airprompter/protocol-conformance` with the vectors bundled:

```sh
npx --package @airprompter/protocol-conformance airprompter-conformance --adapter ./adapter.mjs
npx --package @airprompter/protocol-conformance airprompter-conformance --adapter-command "python3 adapter.py"
```

`@airprompter/protocol-conformance` 0.2.0 certifies protocol 0.4 (the beta
renumber; 0.1.0 checked the retired 4.x numbering): an adapter passes only if it
reads the 0.4 line and refuses every other. 0.2.0 is not on
npm yet, so until it is, run `node conformance/harness.mjs` from this repository
instead of `npx`.

The adapter contract is [`ADAPTER.md`](ADAPTER.md); `adapters/reference.mjs`
is the yardstick, `adapters/agent-sdk.mjs` the TypeScript packages,
`../examples/conformance-adapter/python/adapter.py` the Python SDK. A section
the adapter cannot answer is skipped and reported, never passed.
`node --test test/harness.test.mjs` is the harness's own suite (wrong answers fail by name,
the pipe transport, `npm pack` self-containment).

In this repository the harness also runs two framework sections,
`run-session` (the run session's rules 1 to 11, the same scripts through both
SDKs, whose rows must be equal) and `frameworks` (every framework adapter's
recorded fixtures through the framework's real hooks, and the coverage rule):
[`frameworks/README.md`](frameworks/README.md), which also says how to add a
framework (a driver and recorded fixtures) and what CI runs: the
`frameworks` lane on every PR, and each framework's newest release weekly.
`test/frameworks.test.mjs` is their runner's suite.

`frameworks/vectors/calls-reported.json` holds session vectors for
`callsReportedRuns` (protocol 0.4.1): the calls a session begins, settles, fails
or receives after its end, and a decline, with the run row each SDK must write.
Both SDKs' session tests run them through `beginMeasure` / `begin_measure`; the
`run-session` section has no begin/settle op yet.
`frameworks/vectors/settings-left-off.json`, in the same format and read by the
same tests, does the same for `settingsLeftOffRuns` (protocol 0.4.6):
a call begun with `settingsLeftOff` marks its run once, a late record and a
declined slot do not, and a row where nothing was left off has no field. `run.mjs`
also reads such a row with the 0.4.5 reader's field list (`WINDOW_FIELDS_0_4_5`):
the field is stripped and the row kept.

`frameworks/vectors/apply-inference.json` holds vectors for the sealed settings
on a direct client's request, `applyInference` / `apply_inference`, with and
without the `accepted` keywords a client's method takes (a `client` refusal).
Both SDKs' inference tests read it.

`npm ci && npm test` here runs, against `../protocol`:

1. every `schemas/*.schema.json` compiles as JSON Schema 2020-12 (strict);
2. every `examples/*.json` validates against its schema and every
   `examples/refused/*.json` is refused;
3. the rules a schema cannot express hold on every example manifest and
   bundle — the release digest reproduces from the slots, each arm's digest
   reproduces from slots + overrides, countersignatures cover every arm on
   a countersign target, a bundle carries every referenced payload and the
   bytes hash to their `contentHash`;
4. the reference implementations in `reference.mjs` pass every vector in
   `vectors/`.

`npm run lint:openapi` lints `openapi.yaml`.

`node live.mjs --base-url <url> --root <root.pub.json> --api-key <key>`
(S12) exercises a **running** registry over HTTP with the same schemas and
the same trust chain: the root, the edge pointer, the manifest (401 without
a key, 403/404 for another agent, 304 on its ETag, verified against the
root the caller pins), every referenced payload fetched and hashed, the
heartbeat (a schema-valid answer, a lease in the future, a
400 for a field the schema does not name). An upload grant is `https://`
only, with one exception: a registry on loopback (`airprompter dev`) may
grant uploads to its own origin over `http://`, and that grant is checked
as if it were `https://`. `airprompter dev` is the target
CI runs it against; Hangar and the hosted service are the same target with
their own URL, root and key.

The reference implementations are the smallest correct versions of the
protocol's pure functions (canonical JSON, sticky assignment, step
ordering). SDKs may copy them; they must pass the same vectors either way.
Manifest signature verification with real keys joins this runner with the
trust-chain ticket, and each SDK's spool writer and feedback validator are
exercised here once they exist.
