# Protocol

The wire contract between an AirPrompter agent runtime and the control
plane. Owned here, consumed by the SDKs in this repository, by the hosted
service, and by any self-hosted registry that implements it.

| File | Purpose |
|---|---|
| `openapi.yaml` | The customer-v1 agent routes: manifest, payloads, heartbeat, countersign. Each operation says whether the hosted service serves it yet |
| `capabilities.md` | The capability registry and the naming rule: how a 0.4.x patch adds a feature |
| `schemas/manifest.schema.json` | The signed release manifest: slots, experiment arms, directives, lease, generation; `signatures[]` and `countersignatures[]` |
| `schemas/key-set.schema.json` | Root metadata (TUF-shaped): offline root keys → online signing keys, threshold, expiry; the same shape for customer countersign keys |
| `schemas/bundle.schema.json` | The `.apbundle` offline format: manifest + payloads + key-set, encrypted to the target's distribution key (plaintext is a `dev` opt-in) |
| `schemas/heartbeat.schema.json` | Instance state in, presigned upload grant + intervals out — no prompt text, outputs or end-user identifiers |
| `schemas/edge-pointer.schema.json` | `generation.json`, the few hundred bytes idle instances poll at the edge |
| `schemas/telemetry-window.schema.json` | One minute of one dimension set — content-free by schema |
| `schemas/latency-buckets.json` | The 23 fixed histogram edges every writer must use |
| `schemas/feedback-signals.schema.json` | What `ap.feedback()` accepts |
| `schemas/golden-set.schema.json` | The golden-set payload a manifest slot's `goldenSet.contentHash` names: 1–50 cases with expectations in the output-check grammar |
| `variable-values.md` | A slot variable's `type` and `choices` (0.4.5): how a value is read, normalised and refused, and the field each type maps to in Zapier, n8n and JSON Schema |
| `canonical-json.md` | Canonical JSON: the encoding under every release digest and every signature, and what the digest covers |
| `trust-chain.md` | Root metadata acceptance (R1–R5), manifest verification (M1–M12), refusal vocabulary, rotation, and why expiry degrades instead of bricking |
| `assignment-hash.md` | Sticky assignment: `SHA-256(salt ‖ subject)`, first 8 bytes big-endian mod 10000, cumulative arm weights |
| `spool-format.md` | The local telemetry spool: file layout, row types, what may never be in it, how third-party instrumentation writes to it |
| `store-format.md` | `store.json`, the host's record: the N/N-1 rule between its writers (the CLI, SDK processes) and its readers, format 3's fields (the kept refused disables), `store_newer` (S8) |
| `daemon.md` | The telemetry daemon (draft 3): `daemon.json`, the folder it names, the per-segment manifest, what it uploads — it serves no release |
| `datastore-format.md` | Releases in the customer's own datastore: the key layout (`v1/…/{global\|region.X}/…`), the four record kinds as canonical JSON (format 1), write ordering instead of transactions, what a reader refuses |
| `golden-sets.md` | Golden sets run before activation (5-D): the reference on the slot, the payload, the run, `goldenPass`, the apply decision, and the customer-side judge |
| `examples/` | One valid document per schema, and `refused/` documents each schema must reject |
| `vectors/` | Conformance vectors every SDK must pass |
| `tools/` | The independent Python generators behind `vectors/assignment.json` and `examples/` — CI regenerates and diffs |

## Signing, in one paragraph

A manifest is a DSSE-shaped envelope: `payload` plus `signatures[]`. The
bytes signed are the canonical JSON of `payload` (`canonical-json.md`),
hashed with SHA-256 and signed ECDSA P-256 (`ES256`, P1363 `r ‖ s`,
base64url). The key that signed must be listed in the `targets` role of a
root document (`key-set.schema.json`) that the runtime already trusts —
the root public key is pinned in SDK source — and that root document must
not be expired. A countersignature signs the UTF-8 bytes of a
`releaseDigest` string with a customer-held key from a customer root
document of the same shape. The verification order and the refusal codes
are `trust-chain.md`; `vectors/manifest-verify.json` has a case per refusal.

## Numbers, in one paragraph

Every reader holds a JSON number as JavaScript's `JSON.parse` does, for
every document this protocol defines and for a model output under a check.
A number with no fractional part is that integer however it is written
(`5.0`, `5` and `5e0` are one value; JSON Schema 2020-12 agrees), so a
reader never refuses `5000.0` where an integer belongs and never tells
`1.0` from `1` when it compares two values. `NaN` and `Infinity` are not
JSON: a document carrying one is not JSON. An integer past 2^53 − 1 is
not portable: it reads as the nearest double, and canonical JSON refuses
it. A language with a separate float type normalises at parse. A writer
writes integers without a fraction (`canonical-json.md` rule 4). Cases
written as text, since `JSON.stringify` cannot spell `1.0`: `manifestText`
in `vectors/audiences.json`, and cases in `vectors/checks.json` and the
`tolerance` list of `vectors/spool.json`.

## Scopes named here

`agent.bundle.read` (manifest, payloads), `agent.telemetry.write`
(heartbeat), `agent.countersign.write` (countersign).

## Versioning

This directory has its own semver, tagged `protocol/vX.Y.Z`; `VERSION`
holds the current one and CI refuses a tag that disagrees with it. A manifest
carries the `protocol` version it was written for. SDK packages declare the
protocol range they speak. Consumers pin a tag and vendor `schemas/`,
`vectors/` and `examples/` — the hosted service does exactly that
(`packages/contracts/protocol/` in prompt-haven, refreshed by
`protocol-sync.mjs`, drift-checked in CI). A change for the next tag is
recorded under `## Unreleased` in `CHANGELOG.md`; `VERSION` and `openapi.yaml`'s
`info.version` move only in the commit that becomes the tag, which turns that
section into the version's own.

The protocol is in beta and numbered 0.x: the line is `0.MINOR`, so a breaking
change is a new line (the next is 0.7; 0.5 and 0.6 are spent). A 0.4.x patch adds
a feature behind a named capability (`capabilities.md`), so a reader never
compares patches within its line.

Schemas are a writer's contract for its version. A reader is not a schema
validator. A 0.4.x reader ignores a member it does not know. In a report, it takes
an unknown enum value as unknown, never as a refusal. In a manifest, what it must
act on and cannot read never widens what runs. Only `requiredCapabilities`
refuses a manifest for being newer than the reader, and M13's directive kinds are
the one closed list a newer feature can hit: a later directive kind names a
capability, which still delivers disables. Malformed is not the same as unknown,
and M2 to M15 still apply. A patch that widens a validated bound names a
capability.

## Where the protocol lives (DA-8)

The protocol lives with its consumer, this repository. Hangar (the
self-hosted registry) depends on it. It would move to a repository of
its own only if a server-side change were needed that no SDK needs —
that is the tie-break, written down so the question is not reopened
each time.
