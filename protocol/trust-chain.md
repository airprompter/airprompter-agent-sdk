# Trust chain

What a runtime checks before a release goes live, in the order it checks
it, and what it says when a check fails. `vectors/manifest-verify.json`
carries one case per refusal and the accept cases; every SDK must produce
the same verdicts.

## Keys and identifiers

* All keys are ECDSA P-256. Signatures are over SHA-256 of the signed bytes,
  encoded IEEE P1363 (`r ‖ s`, 64 bytes), base64url without padding
  (`alg: ES256`).
* `keyId` is the RFC 7638 JWK thumbprint of the public key: SHA-256 of the
  canonical JSON of `{ "crv", "kty", "x", "y" }`, hex, lowercase. A key-set
  that lists a key under any other id is refused (`key_id_mismatch`), so a
  key cannot be smuggled in under a trusted id.
* The **pinned root** is one public JWK per hosted environment, shipped in
  SDK source. Changing it is a visible commit in a public repository.
* Timestamps (`expires`, `notBefore`, `notAfter`, `issuedAt`, `now`) are
  RFC 3339 and compare as **instants**, never as strings: `…T00:00:00Z`
  and `…T00:00:00.000Z` are the same moment. The hosted service writes
  canonical millisecond UTC (`YYYY-MM-DDTHH:MM:SS.sssZ`).

## Signed bytes

| Document | Bytes signed |
|---|---|
| Root metadata (`key-set.schema.json`) | canonical JSON of `signed` |
| Manifest (`manifest.schema.json`) | canonical JSON of `payload` |
| Countersignature | UTF-8 of the `releaseDigest` string (`sha256:…`) |
| Offline bundle | nothing extra — it carries the manifest and root metadata above |

Canonical JSON is `canonical-json.md`. A signer and a verifier that disagree
on one byte disagree on everything, which is the point.

## Root metadata

A runtime holds one **trusted root document** per environment: at first
boot, a synthetic document containing only the pinned root key in the
`root` role with threshold 1; afterwards, the latest root document it
accepted. A root document's `protocol` is informational and never checked (a root is signed offline and outlives a protocol line), so AirPrompter's production root, signed before the renumber, still reads `"protocol": "4.0.0"`. A candidate root document is accepted when, in this order:

| # | Check | Refusal |
|---|---|---|
| R1 | `purpose` and `environment` equal the trusted document's | `root_scope_mismatch` |
| R2 | every key in `keys` is listed under its own thumbprint | `key_id_mismatch` |
| R3 | `version` is greater than the trusted document's (equal only if the bytes are identical) | `root_rollback` |
| R4 | at least `threshold` signatures from keys in the **trusted** document's `root` role verify over the canonical `signed` bytes | `root_signature_invalid` |
| R5 | `expires` is after now | `root_expired` |

R4 is what makes rotation safe: a new signing key is authorized by the root
key, never by the signing key it replaces.

A refused root document changes nothing the runtime serves: it keeps the
root it trusted and verifies the manifest against that one, so the active
release keeps serving and a release signed under the kept root still
activates. The heartbeat reports the refusal in its own member,
`rootRefusal: { reason, at }` (0.4.3), never as `applyState: refused` or
`refusal`, which speak only about releases. A stale cache serving the old
`root.json` beside the new one at a rotation (`root_rollback`) therefore
leaves every instance reporting the release it serves. `rootRefusal` is
cleared when a root document is accepted, including an identical copy of
the trusted one, so it clears once the cache has caught up. R5 on an accepted document is
re-evaluated at every manifest check, so a root that expires while the
runtime holds it turns into `root_expired` on the next manifest.

**Expiry degrades, it never bricks.** `root_expired` and every other
refusal below apply to *new* manifests. The active release keeps serving;
the runtime reports the refusal on heartbeat and on evidence. A host
restarted past its root's expiry, or past its release's signing key's
`notAfter`, keeps serving the release it verified for 60 days (the grace
below); one whose signing key a
later root removed does not yet (an open no-stranding case).
The release in hand is the one in a host's own store, or the first one a
host that holds no release, active or staged, loads from the customer's
datastore or a vendored bundle. Every runtime, third-party ones included,
follows these rules (AIR-2673; `rootExpiryFor` in both SDKs):

* The root a host keeps (its store's, or the key set a bundle carries) is
  kept when R5 is its only failure, over the pinned key alone or another
  expired root, never over an unexpired one. An expired root is written to
  the store only once a release verified under it, and a store never
  writes a lower root version nor an expired root over an unexpired one.
  A host that holds a release reads anything new as an update: R5 in full,
  for a bundle, a datastore rollback or an operator's apply, and no root
  moves when it fails.
* For the release in hand, M1 and the upper bound of M4 (the key's
  `notAfter`) are read at its `issuedAt` (a strict RFC 3339 instant: no
  date alone, space separator, extended year or missing offset, and nothing
  trimmed, so a byte-order mark, U+0085 or a leading space makes it
  invalid; anything invalid, or later than `now`, reads at `now`), every
  other check in full: a key the root does not list is still
  `unknown_signing_key`, and a key's `notBefore` is always read at `now`, so
  a `notBefore` set after the release was issued strands nothing. A release
  issued at or after its root's `expires` is `root_expired`, and one issued
  at or after its key's `notAfter` is `signing_key_expired`, so a
  compromised signing key still ages out. The disables of a refused
  manifest stand by the same reading.
* The grace (owner decision, AIR-2673): a host keeps the release in hand
  for 60 days past its root's `expires` (`HELD_ROOT_GRACE_DAYS` in both
  SDKs), and for 60 days past its signing key's `notAfter`. Exactly 60 days
  past either still holds; a moment later M1 and M4 read at `now` again, so
  the release is `root_expired` or `signing_key_expired`. Both bounds live
  at the one reading (`checkedAt`, `_checked_at`).
* What stops after the grace: a host that starts (store.json, the fleet's
  datastore or a vendored bundle) loads no release under that root and
  passes through, healthz `no_verified_release` and `grace_expired` (a
  store's own slot is refused with `root_expired` or `signing_key_expired`,
  not `slot_corrupt`). A host already running stops too: on its next tick
  (a sync pass, a datastore read, or the minute timer of a resident host;
  an `on_invoke` host's sync on its next invocation) it re-checks the
  release in hand at `now` and, refused `root_expired` or
  `signing_key_expired`, passes through from then on and logs
  `release_past_grace` once. A host whose own store holds the release (a
  restart, or a running host) passes through `release_past_grace`; one
  that took nothing from a datastore or bundle, `no_verified_release`. The
  release stays in the store and is still the one in hand: its own
  directives stand beneath any disable taken while it is dark. A renewed
  root reaches the host in a sync, or in a bundle or datastore row of any
  generation, the held one included (the root is taken before the
  generation is compared; the manifest's own generation and rollback rules
  are unchanged). The host reloads the release once each time its trusted
  root or its store's active slot changes: served again on that tick
  (`release_served_again`), or, refused for any reason (a renewed root
  that no longer lists the release's key, say), kept dark and logged
  `release_reload_refused` once per distinct refusal. A staged release
  refused only for expiry is kept staged, not discarded. A local rollback or an unlock past the grace
  raises the same code (the other slot is under the same root): store.json
  records the operator's choice (the other slot, or the staged one, made
  active), and the host keeps passing through until a renewed root serves
  that choice on the next tick.
* Disables: past the grace the root's `expires` is waived for disables (a
  disable only takes away, so this is availability only: a disable issued
  before its root's `expires` stands for as long as the host serves
  anything, and those already in force stay). The signing key's cut-off is
  not waived: a disable signed by a key more than 60 days past its
  `notAfter` is `signing_key_expired`, so a retired key cannot backdate
  disables forever.
* Residual exposure: `issuedAt` is signed by the same key, so a key stolen
  before its root's `expires` or its own `notAfter` can backdate a release,
  and a host holding nothing accepts it if it starts within 60 days of that
  expiry. After the grace the backdated release is refused like any other.
  The waiver above leaves one more: a key stolen while its root was live,
  and still within its own `notAfter` + 60 days, can backdate disables
  under an expired root after the root's grace, so a host stops serving
  what they name (availability only; nothing is served that was not).
* The lease is unchanged. healthz adds `root_expired` while the trusted
  root is past its `expires` and the release in hand is within its grace,
  and `grace_expired` once that release is past it (the root's `expires`
  or its key's `notAfter` + 60 days), so day 1 and day 61 differ.
  `status().graceDaysLeft` (Python `grace_days_left`) counts the grace of
  the release in hand: the least of those two bounds + 60 days, counted up
  so the last day reads 1, negative once past, null when the host holds no
  release. While nothing is served it is never positive (-1 at most), so a
  renewed root that does not serve the release again cannot read as a
  grace left. A root counts as expired from its `expires` itself
  (`rootDaysLeft` is -1 there).
* A runtime warns 30 days before a root or an update file expires
  (`EXPIRY_WARNING_DAYS` in both SDKs). The SDKs log each threshold once,
  at start and again on any tick that crosses one: `root_expiring_soon`
  inside that window, `root_past_expires` once past it,
  `grace_ending_soon` inside the last 30 days of the grace and
  `grace_expired` past it, each with `daysLeft` and `graceDaysLeft`.

## Manifest

Given a trusted, unexpired root document, a manifest is accepted when, in
this order:

| # | Check | Refusal |
|---|---|---|
| M1 | root document not expired at `now` (for the release in hand: at its `issuedAt` until 60 days past `expires`, "Expiry degrades" below) | `root_expired` |
| M2 | `payload.protocol` is `major.minor.patch` and its line is one the runtime speaks: `major.minor` while the major is 0 (a 0.4 runtime takes any 0.4.x and refuses 0.3.x, 0.5.x and 4.x), the major alone from 1 on. Patches within a line are never compared | `protocol_unsupported` |
| M3 | at least one signature names a key in the root's `targets` role | `unknown_signing_key` |
| M4 | each such key is within its `notBefore`/`notAfter` at `now` (for the release in hand: at its `issuedAt` until 60 days past `notAfter`) (absent means unbounded) | `signing_key_expired` |
| M5 | signatures from those keys verify over the canonical `payload` bytes; at least one | `signature_invalid` |
| M6 | …and at least `targets.threshold` of them | `signature_threshold` |
| M7 | `organizationId`, `agentId`, `target` equal the runtime's configuration | `scope_mismatch` |
| M8 | `generation` ≥ the stored generation (equal is a no-op re-fetch, not a refusal) | `generation_rollback` |
| M8b | every `requiredCapabilities` value is one the runtime implements (`capabilities.md`). Checked after M3–M8, so a host that cannot read a release still takes its `disable` directives, on a sync pass, a bundle or a datastore read (`capabilities.md`) | `protocol_unsupported` |
| M9 | every payload the manifest references is present (slots, their variant pins (0.4.4), steps, arm overrides). A store and a carrier may go without a payload named only under a slot, a variant pin or an arm override carrying `requires`: that slot is absent, not a failure. Every other reader refuses | `payload_missing` |
| M10 | every present payload's SHA-256 equals its `contentHash` and its length its `byteLength` | `payload_hash_mismatch` |
| M11 | when `requireCountersign` (or the target is locally configured to require it): every release the manifest can activate — the manifest's `releaseDigest` and each experiment arm's — carries a countersignature from a key in the **customer** root's `targets` role | `countersign_missing` |
| M12 | …and each of those signatures verifies over the UTF-8 digest string | `countersign_invalid` |
| M13 | every `directives[]` entry is of a kind the runtime honours — `disable` or `request_unlock` (S4; checked with M7/M8, before any payload is fetched) | `directive_unknown` |
| M14 | every experiment's `ramp`, when present, is a well-formed plan — 1–8 steps, strictly increasing and ≥ 1 h apart, one integer weight per arm summing to 10000 (S9, assignment-hash.md › The ramp plan) | `ramp_invalid` |
| M15 | the per-prompt shape is consistent (S16, checked with M13 before any payload, on the overrides a reader can serve): every `experiments[]` entry names a slot of the release, no slot twice; each arm's overrides name that slot only; an arm-scoped `disable` names `experimentId`, even with no experiments, and that id is one of them | `experiment_conflict` |

Only then does apply policy run — and the policy is the host's, not the
manifest's (see below): the manifest's `applyPolicy` pins the host on first
use or tightens it, never loosens it.

Notes:

* M3–M6 are evaluated over the set of signatures, so an envelope carrying
  one unknown key and one good key passes; one that carries only unknown
  keys is `unknown_signing_key`.
* Checks are ordered so that the cheapest structural refusals come first and
  no payload is fetched for a manifest that will be refused anyway. A
  runtime may run M9/M10 after fetching (they cannot be checked before) but
  reports them in this vocabulary.
* A local downgrade is never a manifest check: a forced downgrade
  (`ap.rollback()` below the stored generation, `airprompter apply --force`)
  is recorded in the store and reported in healthz and the heartbeat;
  `ap.rollback()` also writes a `refusal: forced_downgrade` row on evidence.
* `model_unavailable` is the one refusal *after* the chain verified: a slot
  (or an arm override) with `modelRequired: true` names a model the runtime
  did not declare at start. The release stays unactivated, nothing is
  fetched, the active release keeps serving, and the heartbeat reports the
  refusal with `unavailableModels`. A runtime that declared no models is
  never refused over one — the check needs a catalog to check against.
* Countersign targets take `leaseSeconds` and every
  directive except `disable` from local configuration (D58); the manifest's
  values are advisory there.

## Slots a reader cannot serve

A slot may carry `requires`: capability names from `capabilities.md`. A reader missing any of them treats the slot as absent. It is skipped and not validated, its payload is not fetched (M9 and M10 do not name it), experiments naming its tag are skipped too, and rendering it answers as a slot the release does not have. Everything else in the manifest loads, including disables, so one new slot kind cannot freeze prompt updates or emergency disables on a host that does not know it.

An arm that loses the override for the experiment's own tag takes the experiment with it, and so does a `subjectKey` the reader does not know (`"run"`, on a reader without the `run_split` capability): the host sits out that experiment, with base text, arm `none` and bucket null. If every arm of it is disabled, the host still stops for runs in its audience; an audience it cannot read matches nothing. A host that stored the override's manifest without its payload sits out too, before assignment. An unmet override of another tag is dropped on its own, before M15 and the audience checks read the arm, and the experiment and its other overrides stay. No payload is asked of a dropped entry. What a host cannot read never counts as evidence.

Top-level `requiredCapabilities` still refuses the whole manifest. Which of the two a kind uses is the service's choice per kind, so a reader needs no per-kind knowledge. The signature covers the canonical payload and a reader never recomputes `releaseDigest`, so a slot it cannot read does not break verification. `requires` is in the digest projection when present.

A store that took a release before its SDK gained a capability holds no payload for that slot. The slot is absent there as well: the host comes up serving the rest, and its next sync takes the same generation again, once, to fetch what is missing. Only a missing payload is excused: a tampered or undecryptable one is corrupt. A bundle host picks the slot up at its next generation.

A pull path runs a carrier's check instead: signatures, scope and M9 and M10 over every `{contentHash, byteLength}` pair anywhere under the payload, with no capability refusal and no servable filter. M9 goes without a payload named only under `requires`, and nothing else. M13, M14 and M15 run only on a manifest it can read. The envelope is checked before the walk. The runtime that opens the bundle runs the whole chain.

## Rotation

1. The platform mints a new signing key.
2. A ceremony produces root document `version + 1`, listing both keys in
   `targets` (the old one with `notAfter`), signed by the root key.
3. Manifests are signed with the new key from then on; instances accept
   either until `notAfter`.
4. A later ceremony removes the old key. Manifests still signed by it are
   `unknown_signing_key` — `vectors/manifest-verify.json` has this case.
5. A root document is renewed (`version + 1`, a later `expires`) before
   its `expires`, and it must reach every host before `expires` + 60 days:
   past the grace a host, running or restarted, with only the expired root
   stops serving and goes dark until it fetches the renewed root. The
   renewed root must keep the held release's signing key (its `notAfter`
   extended), or a re-signed release must ship with it, and the copies a
   new host starts from (a datastore, vendored bundles) must be republished
   or rebuilt (`docs/key-handling.md` › Rotation).

Evidence carries `signingKeyId`, so rotation progress is visible per fleet.
A compromised signing key ages out with the root document that lists it
(within the 60-day grace it can still backdate a release, and disables while
within its own `notAfter` + 60 days: see "Expiry degrades");
it can never sign its own successor into trust.

## Vectors

`vectors/manifest-verify.json` is generated by `tools/gen_trust_vectors.mjs`
from private keys embedded in the generator, so the file carries real
signatures over real canonical bytes. ECDSA signatures are randomised, so
the checked-in file is regenerated only deliberately; CI regenerates a
fresh file as well and runs the reference verifier over both, which proves
the chain logic and not one lucky nonce. Each case gives the runtime's
configuration (pinned root, stored root version, stored generation, `now`,
scope), the documents, and the expected verdict.

## The pointer never extends trust (S3)

The edge pointer (`generation.json`) is unsigned and cacheable: it tells a
runtime whether anything *may* have moved, cheaply, without a Lambda behind
it. It is therefore the thing a party between the fleet and the edge can
pin or serve stale, and a pinned pointer must not be able to keep a fleet
on the last release indefinitely — that would hide a Freeze (`disable`), a
retreat and a dial-down. Three rules:

1. **Pointer contact does not renew the lease.** The lease counts from the
   last *signed* manifest fetch (an envelope that verified, whether it
   activated, staged, was held back, or was unchanged at the same
   generation) or from an *authenticated* answer of the origin (the
   manifest route's `304`, the heartbeat's `200`). A `304` from the edge
   pointer, or a pointer whose generation is not above the active one,
   is silence, not contact.
2. **The heartbeat carries `latestGeneration`.** The authenticated answer
   names the environment's current generation as the origin knows it. A
   runtime whose pointer says less marks the pointer behind, fetches the
   signed manifest directly on its next pass (skipping the pointer), and
   only then trusts the pointer again.
3. **Only the origin renews a lease.** A runtime hydrated from the
   customer's datastore, or one running from a vendored bundle, counts no
   read of its own as contact: its lease runs from the manifest's issue
   (or the bundle's `notAfter`) until it reaches the origin.

Together: a stale or pinned pointer costs at most one heartbeat interval
of delay before the fleet sees the generation the origin has (a rollout
hold, which moves no generation, waits for the refresh below), and a runtime that can
reach only the pointer expires honestly.

A resident SDK takes the pointer's URL from the heartbeat
(`edgePointerUrl`), or from the manifest answer
(`x-agent-edge-pointer-url`) while its heartbeats are not accepted, and polls
it instead of the origin. The URL is a hint
like the pointer itself: https only, no credentials, query or fragment in
it, no Agent key sent to it, no redirect followed, and nothing it answers
is used but a generation number and the rollout holds. The host still
reads the root document and the manifest from the origin when the pointer
names a newer generation, and otherwise once in at most half the lease (an
hour at most), which also bounds how long a pinned pointer can hide a new
rollout hold or a new root document. Once the origin has answered with
holds, the pointer document it superseded no longer counts where the two
disagree, until the pointer changes (assignment-hash.md › Rollout holds).
A heartbeat answer that names a `latestGeneration` and no `edgePointerUrl`
withdraws the pointer; while heartbeats are not accepted, so does a manifest
answer without the header after one that carried it. A heartbeat that is not
accepted names no `latestGeneration`, so the host asks the origin at its next
poll instead (not on a 401: the key is dead). When and how it goes back to the origin:
`docs/change-notification.md` › A resident host; `vectors/edge-poll.json`.

## The ramp plan is what users will see (S9)

`unlock_required` approves what users see. A rollout's weights therefore
ride the signed manifest as a whole plan (`experiment.ramp`) that the
customer unlocks once; the fleet walks it on its own clock, and the cloud
can only retreat with `disable scope: "arm"` — a reduction in S4's sense,
honoured from any verified envelope without a local act. An adjustment
upward is a new plan and waits like any release. See assignment-hash.md ›
The ramp plan; vectors `vectors/ramp.json`, `sdk-typescript/test/ramp.test.ts`,
`sdk-python/tests/test_ramp.py`.

## The apply policy is the customer's (S4)

A manifest says `applyPolicy`, but a compromised or mis-edited control
plane could say `auto` where Production was `unlock_required`, and the
next verified release would go live with no local act. So the policy a
host runs under is the host's, recorded in `store.json`
(`applyPolicyPin`), and the manifest can only ever make it stricter:

1. **Trust on first use.** The first manifest that verifies on a host pins
   its `applyPolicy` (`source: "manifest"`, with the generation). Until
   then nothing is pinned and nothing is served.
2. **A manifest may tighten, never loosen.** A later manifest that says
   `unlock_required` against a pinned `auto` tightens the pin (logged
   `apply_policy_tightened`). One that says `auto` against a pinned
   `unlock_required` changes nothing: the release stages, the runtime
   logs `apply_policy_manifest_advisory` once per generation, and the
   heartbeat reports `applyPolicy: { effective, source }` so the fleet
   view can say the console's setting is advisory on that host.
3. **Loosening is an operator's act.** `airprompter policy set … auto`
   (on the host's store; `ap.setApplyPolicy("auto")` from a
   process) rewrites the pin with `source: "operator"`, logged with who
   asked. The next manifest that says `unlock_required` tightens it again
   — rule 2 always holds.
4. **The process's own `apply.policy` sits on top.** `unlock_required`
   there makes every release wait whatever the pin says; `auto` there is
   not a loosening.
5. **The set of directive kinds honoured without a local act is closed —
   the reduction set.** `disable` acts, in three scopes: the agent (every
   slot stops serving), a slot (`tag`), an arm (`scope: "arm"`, the arm's
   share goes back to the control). Each only ever stops or shrinks what
   users see; a Freeze lands on a pinned `unlock_required` host with no
   local act. There is no reweight, no activation and no loosening in the
   set. `request_unlock` asks and never grants. Any other kind refuses the
   whole manifest (M13, `directive_unknown`) — a runtime never obeys a
   manifest by halves. A manifest refused for naming a capability does
   deliver its disables (M8b).
6. **A disable lands on a verified envelope; a lift waits for the stage**
   (AIR-2610, owner ruling 2026-11-30). A manifest whose signature, scope
   and generation verify contributes its `disable` directives at once, on
   top of the held release's own (the release staged above the active one,
   else the active one), on a sync pass, a bundle or a datastore
   read, whatever the pass decides next. Every other directive of it, a
   lift (a disable the active release has and it does not) included, takes
   effect only once its release is staged in this store. A release refused
   (a capability, a payload missing or not matching, a required model, the
   store refusing the stage, a bundle past its `notAfter`), held back, or not yet staged contributes
   disables only, and the next pass that stages it applies the lift. The
   release in hand keeps serving throughout. An older release activated
   under a newer generation that was never staged keeps its own disables
   beside that generation's. A staged release's directives are taken again
   at start; when its slot cannot load (a stage that failed part-way), the
   slot is discarded and the disables of the manifest left in it stand as a
   refused release's would, if its envelope verifies (kept across later
   restarts only with the Format 3 record). A datastore rollback that
   discards a staged release discards its directives too. A rollback does
   not lift a held-back generation's disable: a generation above the hold
   that drops it does. A runtime may keep a refused generation's disables across a
   restart (`store-format.md` › Format 3).

Vectors: `sdk-typescript/test/policy.test.ts`, `sdk-python/tests/test_policy.py`,
`cli/test/cli.test.ts` "S4", `sdk-typescript/test/refusedDisables.test.ts` and
`sdk-python/tests/test_refused_disables.py`, `sdk-typescript/test/bundleRefusedDisables.test.ts` and
`sdk-python/tests/test_bundle_refused_disables.py` (rule 6), and
`vectors/manifest-verify.json` "a directive of a kind the runtime does not
honour".

## Where each rule is implemented (S10, S15)

| Rule | Package |
|---|---|
| Signed bytes, root metadata, manifest rules M1–M14, rotation, countersign | `@airprompter/agent-sdk/core` · `airprompter_agent.core` (no I/O) |
| The pointer never extends trust | the client in core (`edgePointer`), the loop in `@airprompter/agent-sdk/sync` and the agent in `@airprompter/agent-sdk` (the lease renews only on a signed manifest or an authenticated origin answer) |
| The ramp plan is what users will see | the maths in core (`rampWeightsAt`, `effectiveArms`), the walk in `@airprompter/agent-sdk/runtime` (`ReleaseResolver`) |
| The apply policy is the customer's | `store.json` and the pin in `@airprompter/agent-sdk/sync` (`SlotStore`); the operator's `policy set` in the CLI |
| The reduction set | M13 in core; `disable` honoured at render in runtime |

Every SDK's vectors run through the published harness
(`@airprompter/protocol-conformance`, S14) against these packages.
