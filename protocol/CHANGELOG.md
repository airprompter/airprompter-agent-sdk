# Protocol changelog

Numbering (2026-12-07): AirPrompter Agents is in beta, so the protocol and the SDKs are renumbered 0.x. The SDK and the protocol share the 0.MINOR line; their patches move independently: a protocol version equals the SDK release that first speaks it, and an SDK-only fix takes the next 0.4.N while still speaking the older protocol. Protocol 4.Y.0 is now written 0.4.Y (4.7.0 is 0.4.7, tagged `protocol/v4.7.0` before the renumber), and the release proposed as 4.8.0 is 0.4.8; the next protocol takes the number of the SDK release that first speaks it (0.4.9 or later), so protocol numbers may skip. The SDK's 1.0.0-rc.* releases are superseded by 0.4.8. 0.5 and 0.6 are spent for both (the SDK published 0.5.0 and 0.6.0 earlier), so the next breaking line for both is 0.7. The headings below 0.4.8 keep the numbers they were released under. A reader takes one line (`0.4`), never 4.x.

## Unreleased

- **`catalog.tools` on the heartbeat: the customer's own tools** (optional, additive; `heartbeat.schema.json`). Per tool `name` (1 to 128 characters), and when the framework gives them `description` (at most 300) and `inputs`, the names of its inputs (at most 32 of 64 characters; empty when it takes none, absent when the framework does not say). At most 128 tools and 32 KiB of JSON. A writer sends it only when the application turned it on (`report_tools` / `reportTools`, off by default), and never a value a tool receives or returns. A reader keeps what it can take and drops the rest; the list never costs a heartbeat its grant (three new cases in `vectors/heartbeat-readers.json`, one refused example). Telemetry rows are unchanged: they count tool calls and have no field for a tool name; `spool-format.md` and `telemetry-window.schema.json` now say it that way. `daemon.md` names the list in a segment manifest's `report`. No capability: no manifest depends on it.
- **Split by run: `subjectKey: "run"` and the advisory capability `run_split`** (owner ruling 2026-12-25: tests split by run, one conversation stays on one version). `experiments[].subjectKey` takes a third value (`schemas/manifest.schema.json`). With it the value hashed is the conversation id the run's opener named, else the run id, whatever subject is passed, so a customer gets an arm as often as its weight says; outside a run it is the conversation id the call named, else a fresh id per call. A run split writes its `experimentId` on the slot's run reference entry (`spool-format.md` › Run reference; an added optional key, which older readers keep). A run reopened from its reference takes the arm that entry recorded while the same experiment is in force and the arm stands, meaning it exists, is not disabled and has a weight above 0 (else its recorded bucket on the weights in force), and its own reference carries what it read for slots it has not placed again (the `experimentId` entries and the sat-out ones, in one body element `{"carried": [...]}` past the fourth, outside the entries, so `feedback` files exactly as before; `spool-format.md` › Run reference). The same element carries the `tag`, `arm`, `bucket` and `experimentId` a run split chose for a slot that has no entry (a workflow slot, or a declined prompt), so a resume keeps those slots on their arm too. A recorded sat-out placement stays out, and a live run reads the entry for slots it has not pinned (one per slot and experiment, so a reference naming the experiment in force is read whichever came first), so every host and hook lands where the run started; under another experiment or another split kind the run is hashed again (`assignment-hash.md` › Split kinds, › Split by run). A run that names no conversation id is assigned on its own, and an empty string names nothing. Runs that name one conversation id share a bucket, not a promise: a later run that does not resume is hashed on the weights in force, so a weight change or a disabled arm can move it, and a resumed run stays out only for the slots its reference recorded as sat out (`assignment-hash.md` › What one conversation is promised). The hash function, `"request"` and `"instance"` are unchanged, byte for byte. A reader that does not know the value sits the experiment out (base text, arm `none`), as before for any unknown `subjectKey`: that is every SDK up to 0.4.10. `run_split` joins the registry (`capabilities.md`) as advisory: a manifest never lists it in `requiredCapabilities` or a `requires` (older hosts would refuse the generation), and readers report it on the heartbeat. A service must not serve a `"run"` experiment in an environment whose hosts do not all report it; AirPrompter's control plane does not check this yet, and a host without it sits the experiment out. Its sample-ratio check must also not hold a run split because resumed runs keep the arm they started on after a weight change (`assignment-hash.md` › What one conversation is promised). Vectors: `manifest-verify.json` gains "the run subject key: a reader with run_split acts on the experiment, as on a request split" (one case added, signed by `tools/gen_trust_vectors.mjs`; the others are untouched), and `conformance/frameworks/vectors/run-session.json` gains twenty-two run-split scripts, every one on fixed run ids or named conversations, so each is held to `run-session.rows.json` (one subject's twenty-four runs, on fixed run ids, twelve on each arm; an adapter's run-split id read after the conversation id, and an empty string naming nothing; a recorded arm whose weight became 0; a run resumed twice, its slot placed only on the second; a slot an older host sat out, not placed by the first resume and still out on the second; feedback on a resumed run reaching only the slot that open placed; a run landing where its run id lands; the conversation deciding over the subject; a resume with, without and with another conversation named, on fixed run ids; a live resume; a resume across a new experiment and salt; a resume after `"request"` became `"run"`; a resume across a weight change and an arm disable; a live run taking another host's recorded placements; a sat-out run staying out; a workflow slot resumed without its conversation named, and across a weight change; references of two experiments in either order; the eight-placement limit; a render outside any run naming its conversation), and two for `"request"` (a resume with another subject follows the subject; an adapter's run-split id is never read, so runs of one thread land where their run ids land). An additive wire change: it needs the next protocol number, which the owner assigns at release; `VERSION` is not changed here, and the registry row says "unreleased" until then.
- `spool-format.md` › Segment files says outright what "names are unique" asks of a writer: a name is never given twice, even once its segment was sent and deleted, and everything in a process that writes under one `instanceId` shares one memory of the names used. A clarification: no schema, vector or version changes. Both SDKs broke it (see the SDK [changelog](../CHANGELOG.md)); the example writers keep it while the clock only moves forward.
- `trust-chain.md` › The pointer never extends trust and `assignment-hash.md` › Rollout holds say how a resident SDK polls the edge pointer the service names, when it goes to the origin, and which of a cached pointer's holds count. NEW `vectors/edge-poll.json` (hand-written; both SDKs' tests run it, no harness section). No schema or wire change: `edgePointerUrl` and `x-agent-edge-pointer-url` are as they were.

## 0.4.8 · The 0.4 line; rubric slots retired (AIR-2687); sealed segments and segment rules (AIR-2694); every segment goes at a stop (AIR-2677); a new host from the fleet's copy after the root expired (AIR-2673)

Released 2026-12-07, the first release under the beta numbering (› Numbering, above): this release, proposed as 4.8.0, is 0.4.8, and every earlier 4.Y.0 is now read 0.4.Y. `VERSION`, `openapi.yaml`'s `info.version`, both SDKs' `PROTOCOL_VERSION` and the `protocol` of every vector and example are 0.4.8; the signed vectors (`manifest-verify.json`, `audiences.json`) are re-signed. SDK 0.4.8 speaks it; no earlier published SDK reads it.

### The 0.4 line: a reader takes 0.4.x only (beta renumber)

Breaking for every reader, with no compatibility path (owner, 2026-12-07: no one uses Agents yet). A reader gates on its protocol line, caret-style: `major.minor` while the major is 0, the major alone from 1 on (`trust-chain.md` M2). Both SDKs and the reference read the line `0.4` (`SUPPORTED_PROTOCOL_LINES`, replacing `SUPPORTED_PROTOCOL_MAJORS = {4}`): any 0.4.x loads, and 0.3.x, 0.5.x, 1.x and every 4.x (the retired numbering) are refused `protocol_unsupported`. Within the line a feature is still gated by a capability, never by the patch number.

- `schemas/manifest.schema.json` `$defs/protocolVersion`: `^0\.4\.(0|[1-9][0-9]*)$` (was any `4.x.y`). Every schema `$id` moves from `https://airprompter.com/protocol/4/…` to `https://airprompter.com/protocol/0.4/…`.
- Vectors: the "later minor" cases become line cases derived from `VERSION` (`conformance/trust.mjs` › `lineCases`): this line's .0 and .99 load (0.4.0, 0.4.99); the next line, the previous line and the retired 4.7.0 are refused (0.5.0, 0.3.0, 4.7.0); the owner's literals are pinned beside them (`PINNED_LINE_CASES`: 0.4.0 and 0.4.99 accepted, 0.5.0, 0.3.5 and 4.7.0 refused). `manifest-verify.json` has 92 manifest cases; `audiences.json` (33 manifests) carries the same cases, and its malformed ones are written in 0.4 (`00.4.0`, `0.04.0`, …). `no-stranding.json` (65 cases): a next release sealed at 0.5.0, 0.3.5, 0.3.0 or 4.7.0 is refused and the release in hand serves; one at 0.4.0 or 0.4.99 activates. NEW `vectors/protocol-line-refusal.json` (17 cases, hand-written): what both SDKs say of a release refused at the line check, by direction (a major of 1 to 4 names both remedies, since it may be the retired numbering or a future major), never echoing a malformed value. The examples' `protocolRange` is `>=0.4.0 <0.5.0`.
- Text: specs, schema descriptions, the capability registry's "since" column and comments name 0.4.Y for 4.Y.0, and "a later minor" is "a later patch".

### Rubric slots retired (AIR-2687)

Removed before any SDK spoke it; no 0.4 reader has met a rubric slot (the rc.* SDKs that knew `rubric_slots` read only the retired 4.x numbering). Success criteria live in the prompt text or in a fixed list passed to the customer-side judge; nothing about them is sealed into a release (owner ruling).

- Removed: the capability **`rubric_slots`** (`capabilities.md`), the **`rubric` slot kind** and its constraints in `schemas/manifest.schema.json` (the generic open-slot branch stays), **`schemas/rubric.schema.json`**, **rubric overrides** on an arm and the addition rule for them (`assignment-hash.md`: an arm's digest is again the release with its one override in place), the **`.rubric` tag reservation** and its `experiment_conflict` rules, and **the sealed judge** (`golden-sets.md`: `"sealed"`, `{ slot }`, `rubricFor`, `judge_no_rubric`, `judge_slot_required`, `judge_rubric_invalid`). `canonical-json.md` and `trust-chain.md` lose their rubric paragraphs.
- A reader treats a leftover rubric slot as what it now is: an open slot with an unmet capability (`requires: ["rubric_slots"]`), skipped, its payload never fetched; a rubric override on an arm is dropped like any unmet override. No special case is needed. No release sealed with a rubric slot exists outside testing.
- `"prompt"` is no longer deprecated: with a fixed criteria list or template, it is one of the two ways to give the judge its criteria (`golden-sets.md` › The customer-side judge).
- `vectors/manifest-verify.json`: the rubric cases are gone (84 → 75 manifest cases), with the rubric carrier and digest cases, except one: the 0.4.7 leftover shape (a rubric slot, and a candidate arm carrying the prompt override and a rubric override, its digest with the rubric added) loads, the slot skipped and the override dropped, no rubric payload asked for. The `reader: { has | lacks }` case mechanism, which only those cases used, is gone with them, with the adapter's `protocolCapabilities` answer (`conformance/ADAPTER.md`). The case on an unmet override of another tag now uses `later_slots`, the capability no reader implements. Examples: `refused/manifest.rubric-slot-without-capability.json` and `refused/manifest.rubric-slot-with-model.json` are deleted, and `refused/manifest.slot-requires-empty.json` uses `kind: "later_kind"`.

### Sealed segments in the release manifest (AIR-2694)

Additive, behind an advisory capability (owner-approved design, 2026-12-06), in one 0.4.8 with AIR-2687. A 0.4 reader without the `segments` capability would ignore the block and serve the release as before, and one without `segment_rules` refuses a release whose variant rules carry `segments` by that capability (segment rules, below); no SDK before 0.4.8 reads a 0.4 release at all, so upgrade hosts before relying on either; every release sealed without segments keeps its digest. Window rows stay v5; the reference's entry and the store format do not move.

- `audiences.md` › Segments, `schemas/manifest.schema.json` (`$defs` `segments`, `segmentAttribute`, `segmentBucket`): an optional **`payload.segments`**, `{ attributes: [{ key, match: "values" | "range", unknownId, buckets: [{ id, values } | { id, range }] }] }`, ids only. A reader takes `null` and an empty `attributes` list as no block; a writer omits it. **The block never refuses a manifest**: what a reader cannot read, it does not measure, the whole block for a block-level fault (more than 8 attributes, a key or an id repeated across the block, the wrong shape), else that attribute alone (out of bounds, overlap, a bucket with both `values` and `range`, an unknown `match` or member), and it logs `segments_unreadable` `{ generation }` once per activation. `segments` and `audienceIds` are absent exactly when nothing is measured (no block, or none of it readable).
- A run's bucket per attribute, read per slot at its first place from the variant's tag snapshot, rides **`audienceIds`** beside the observation ids (sorted, at most 8, segment ids kept first; `spool-format.md`). No new row field, no `v` bump.
- `canonical-json.md` › The digest input: with a block, **`{ "segments": <block as carried>, "slots": <sorted pins> }`**; without one, the bare pins. An arm's digest uses the manifest's block unchanged (`assignment-hash.md`).
- `capabilities.md`: **`segments`**, advisory: never in `requiredCapabilities` or a `requires`; listed on the heartbeat.
- `capabilities.md`: **`segment_rules`** (owner-approved 12-07): a writer lists it in `requiredCapabilities` only when a variant rule carries `segments`, so a 0.4 reader without it (a third-party runtime) refuses the release by name (`protocol_unsupported`, its directives still standing; an rc.* SDK refuses every 0.4 release at M2, before its directives, disables included) and AirPrompter's fleet gate (`fleet_capability_missing`) can warn before a deploy. The schema (`schemas/manifest.schema.json`, an `allOf` `if`/`then` beside the `variant_rules` one) and a 0.4.8 reader refuse a manifest whose rule carries `segments` without listing it, the reader as a malformed rule (`protocol_unsupported`). The `segments` block stays advisory and never asks for a capability. `manifest-verify.json` › `manifests` +1 (segment rules without `segment_rules`, refused `protocol_unsupported`; 88 cases), the segment-rule manifests list it; NEW `examples/refused/manifest.segment-rules-without-capability.json` (`protocol_unsupported`: the schema and all three readers refuse it), and `examples/manifest.with-segment-rules.json` lists it.
- Vectors and examples: NEW `vectors/segments.json` (77 measurement cases, unsigned, regenerated byte for byte in CI, `tools/gen_segment_vectors.mjs`), with `schema`, 14 bare blocks checked against `$defs/segments`; `manifest-verify.json` › `manifests` +2 (a block loads, an unreadable block loads; 77 manifest cases) and `digests` +4 (the block as carried, out of canonical order, included); `spool.json` +1 window case; `feedback.json` › `runRef.tokens` +1; NEW `examples/manifest.with-segments.json`. Conformance: harness section `segments`, adapter operation `segmentIds` (`conformance/ADAPTER.md`).
- `audiences.md` › Segments: variables first (segments only for a group that needs a fundamentally different prompt), and **`by_segment`** (owner decision): a branch is a set of canonical `aud_` ids, at most one per attribute, matched with AND, each id under its own attribute, written as one key of ids joined by `&`. Refused `segment_key_invalid` only for what the code shows alone (an id that is not a canonical `aud_` id, so a malformed key too; an empty branch; an id twice; branches naming different numbers of ids; two branches with one id set). With a block, what depends on it sets branches aside and the call answers from the rest, else the default, so a deploy never makes a call throw: a branch, for the first of an id no readable attribute holds, two ids of one attribute, or **an attribute's Unknown id (`unknown_segment`, owner answers 12-07: a run in Unknown always gets the default)**; then every branch when the rest name different attribute sets. Each set-aside branch gets the reason of the first check it fails; the call's reasons are the sorted set of those. A reader logs `by_segment_ignored { tag, generation, keys, reasons }` once per distinct `{ generation, tag, keys }`, `generation` that of the release that placed the slot's pin, `reasons` a sorted set and a function of those three. A reader may cap how many lines it remembers. `segments.json` › `bySegment` (62 cases, canonical ids, `ids` and `key`, or a malformed `key` alone), checked against the reference in `conformance/run.mjs`, and run through an adapter by the conformance section `by-segment` (operation `bySegment`; AIR-2683).
- **Segment rules** (owner answers 12-07; `audiences.md` › Variant rules, › Segments › Segment rules; `schemas/manifest.schema.json` `$defs/slotVariant`, `$defs/payload`). A variant rule may carry **`segments`**: 1 to 8 sorted, unique `aud_` ids, at most one per attribute of the release's block and never an `unknownId`, the combination it serves; its `when` is the AND of those buckets' leaves (the leaf alone for one segment, else `all` in the order of `segments`), which the writer guarantees and a reader never checks. With a block every rule carries `segments`; without one, none does (the schema's `if`/`then`/`else`; a reader does not check it, and a rule without `segments` is served by its `when` and reports none). A reader checks the shape like a `variantId` (a malformed one refuses the manifest), never the ids against the block. A rule's `segments` enter the slot's digest input when present (`canonical-json.md`); a rule without them keeps its digest. A 0.4 reader without `segment_rules` refuses a release whose rules carry `segments` by that capability (below). The ids are the block's buckets: a writer never seals a rule naming a retired bucket's id or an Unknown id (AirPrompter has such a rule removed first).
- **At most one rule matches; no order** (`resolveVariant`): a writer never seals two rules on one slot that a run could both match (AirPrompter refuses an overlap when the rule is written), so every rule is evaluated and order carries no meaning. A `when` the reader cannot read matches nothing (before: it stopped the walk). One match serves its pin (the slot's own pin when the pin `requires` a capability the reader lacks); none serves the slot's own pin; more than one is a writer's bug: the slot's own pin, and the reader logs **`variant_rules_overlap` `{ tag, generation }`** once per distinct `{ tag, generation }`, never picking a winner. The "first match wins" language is gone (`audiences.md`, `canonical-json.md`, `capabilities.md`, the schema). The digest still covers rules as carried, so a writer emits them in one fixed order, sorted by `variantId` in UTF-16 code-unit order. The resolver reports the served rule's `segments` (the run's served combination, AIR-2683).
- **Variant rules no longer depend on order** (owner: no compatibility shims). Under the retired 4.x numbering, of two rules a run could both match the first in order won, and a rule whose `when` the reader could not read stopped the walk; no 0.4 reader ever did either: every 0.4 reader evaluates every rule, serves the slot's own pin with `variant_rules_overlap` on an overlap, and lets an unreadable rule match nothing. A release sealed under the 4.x numbering is refused by every 0.4 reader and resealed anyway.
- **Removed: the served `segment` decoded from the variant id** (`segmentOfVariant`, its spec, its 14 vectors and the reference function) and the reservation of `s` + 26 base32 characters as segment-rule variant ids: a variant id is opaque, and the served rule's `segments` replace it.
- Vectors and examples for segment rules: `variants.json` 40 → 53 cases, each answering `{ variantId, versionId, segments, overlap }` (the order cases now overlap; an unreadable rule beside a matching one; a run in a two-segment combination; a run Unknown in one attribute → the slot's own pin; overlapping segment rules); `manifest-verify.json` › `manifests` +10 (segment rules beside a block load; overlapping segment rules load; and eight malformed rules refused `protocol_unsupported`: `segments` unsorted, with an id twice, empty, nine ids, not `aud_` ids, or `null`, the `variantId` `default`, a pin of another tag; 87 cases) and `digests` +1 (each rule's `segments` in the digest); `examples/refused/manifest.segments-rule-without-segments.json` and `manifest.rule-segments-without-block.json` (`schema_invalid`); NEW `examples/manifest.with-segment-rules.json`, a valid release whose reply slot carries two segment rules (Enterprise AND 1–10 employees, and Self-serve) beside the block, its triage experiment's arms and countersignatures on its digests, so `conformance/run.mjs` checks that its digest, written by `tools/gen_examples.py`'s own encoder (which now projects `variants`, a rule's `segments` with them), reproduces. The schema cannot say a rule's `segments` are sorted; the manifest-verify "segments unsorted" case refuses them. Conformance: `resolveVariant` answers `segments` and `overlap` (`conformance/ADAPTER.md`); the reference reads `variant_rules`, so a signed release with rules loads in it, and checks a slot's rules as the SDKs do (`trust.mjs` `validVariants`: count, members, a rule's `segments` shape, the `variantId`, the pin's tag and kind, no rules on an override or a pin).

### Every segment goes at a stop, or stays for the next start: the stop-upload vector (AIR-2677)

Vectors and reference prose only: no schema, wire, capability or store-format change.

- `spool-format.md` › Upload: at its stop an uploader (an SDK runtime's, or the daemon's at SIGTERM) drains the spool within a bound: it waits for a pass in flight, lists the folder again, and offers every closed segment once whatever a failure's backoff. One failed segment does not end it; two failures in a row do, and so does a hold or a hold's retry-after still running. What does not go stays beside its manifest for the next start.
- NEW `vectors/stop-upload.json` (9 cases, `tools/gen_stop_upload_vectors.mjs`, every answer written by hand): segments closed before and at the stop, a pass in flight at the stop, and a receiver that loses an answer, refuses once, refuses twice in a row, refuses every attempt, or holds (before the stop or at it); what is delivered (a re-sent segment twice, one object key), what is kept, and what a restart delivers. Both SDKs' stop-upload tests run it. Conformance harness coverage deferred: there is no `stop-upload` harness section yet, so a third-party runtime is not checked against it (the `no-stranding` section is the pattern to copy).

### A new host from the fleet's copy after the root expired: the no-stranding vector grows (AIR-2673)

Vectors and reference prose only: no schema, wire, capability or store-format change.

- `trust-chain.md` › "Expiry degrades, it never bricks" now states the rules every runtime follows, third-party ones included. The release in hand is the one in a host's own store, or the first one a host that holds no release, active or staged, loads from the customer's datastore or a vendored bundle. The root that copy carries is kept when R5 is its only failure, never over an unexpired one, and written to the store only once a release verified under it; a store never writes a lower root version nor an expired root over an unexpired one. A host that holds a release reads anything new as an update, R5 in full. For the release in hand, M1 and M4 are read at its `issuedAt`, a strict RFC 3339 instant (anything else, or one later than now, reads at now): a release issued at or after its root's `expires` is `root_expired`, one issued at or after its key's `notAfter` is `signing_key_expired`, and a refused manifest's disables stand by the same reading. The lease is unchanged; healthz adds `root_expired` while the trusted root is past its `expires`. A runtime warns 30 days before a root or an update file expires. The M1 and M4 rows name the reading. The grace (owner decision): that reading holds for 60 days past the root's `expires` or the key's `notAfter` (`HELD_ROOT_GRACE_DAYS` in both SDKs), exactly 60 days included, and a moment later the release is `root_expired` or `signing_key_expired`. Past it a host that starts loads no release under that root and passes through, and a running host stops on its next tick; both report healthz `grace_expired` (`root_expired` within the grace). The disables in force stand; disables waive the root's grace but not the key's. A key's `notBefore` is always read at now, and `issuedAt` is parsed with nothing trimmed. A root must therefore be renewed, and reach every host, before `expires` + 60 days (› Rotation). Residual exposure: a key stolen before its root's `expires` or its own `notAfter` can backdate a release that a host holding nothing accepts if it starts within those 60 days, and, within its own `notAfter` + 60 days, disables past the root's grace (availability only). The expiry warnings carry `graceDaysLeft`, and `grace_ending_soon` / `grace_expired` join them.
- `vectors/no-stranding.json` (34 → 63 cases, three `open`; 64 with the 0.4 line's fixed cases): a `restart` event takes `from: "datastore" | "vendored_bundle"` (a new host on an empty disk from the fleet's copy of the verified release). New events re-sign that copy: `fleet_copy_resigned` (by a key its root does not list), `fleet_copy_reissued` (by its own key, `issuedAt` at the event's clock), `fleet_copy_issued_at` `{ form }` (by its own key, its own `issuedAt` written as a date alone, with a space, with an extended year, with no offset, or after a byte-order mark, before a U+0085 or after a space) and `fleet_copy_backdated` (by the key that sealed it, retired since, `issuedAt` an hour before its own root's expiry). The cases after the root's expiry expect healthz `root_expired`. Renamed, for a runner that matches by name: the two earlier store-path expiry cases (the root expiring in process, an offline restart) now end "degraded lease_expired and root_expired" and carry `sdkSince` 0.4.8, and the open case for a restart after the signing key's `notAfter` is met, as "restart while the service is down after the release's signing key passed its notAfter: the store serves the release it verified" (`sdkSince` 0.4.8). New with `sdkSince` 0.4.8: the datastore and the vendored bundle each served, and each refused `root_expired` for a copy issued after the expiry; seven copies with a loose `issuedAt`, refused `root_expired`; and a rotation giving the release's key a `notBefore` after its `issuedAt` (`root_rotated` gains `notBeforeSeconds`), then an offline restart past the root's expiry: served. The grace, at its edge: exactly 60 days past the root's expiry a store restart, a new host from the datastore and one from a vendored bundle each serve, and 60 days and a second past it each takes no release (the restart: healthz `no_verified_release` and `grace_expired`, refused `root_expired`; the copies: refused `root_expired`); exactly 60 days past the signing key's `notAfter` a restart serves, and a second later it takes no release (`grace_expired`, refused `signing_key_expired`). A running host's next pass past either grace stops it the same way (two cases). Where the host's own store holds the release past its grace (those two restarts and the two running hosts), `reason` is `release_past_grace`, a new placement reason; a new host refused its copy keeps `no_verified_release`. A stolen, retired key backdating the copy, `open` until the owner's bound, is now met on both sides of the grace: served exactly 60 days past its root's expiry (the residual exposure), refused `root_expired` a second later. Every one of these carries `sdkSince` 0.4.8. A new case field, `pastGrace`, marks the seven past the grace: the host stops serving by design, so a runner holds them to `expected` and not to the guarantee that a host which verified a release renders it. The two forged-copy cases are refused `unknown_signing_key` by every SDK. The harness's `no-stranding` section and `conformance/ADAPTER.md` (`serveAfter`) carry the new events and fields.

## 4.7.0 · The judge-rubric slot, and scenario repeats and whole-agent scenarios (AIR-2177, AIR-2227)

Released 2026-12-01. Minor, additive (owner ruling 2026-12-01: one minor carries AIR-2177 and AIR-2227). Three capabilities: `rubric_slots` (slot-scoped) and `scenario_repeats` and `scenario_input` (manifest-level); a new payload schema, `schemas/rubric.schema.json`; a golden set's `repeats` and a case's `input`; and the forced-run mark on a run reference. Every release sealed before 4.7.0 keeps its digest, and the datastore, store.json and window-row formats do not move. It also carries the AIR-2002 no-stranding vector (below). `VERSION`, `openapi.yaml`'s `info.version`, the `protocol` of every vector and example and both SDKs' `PROTOCOL_VERSION` are 4.7.0; the signed vectors (`manifest-verify.json`, `audiences.json`) are re-signed, and their later-minor cases now name 4.8.0. SDK 1.0.0-rc.8 speaks 4.6.0: the SDK release after it is the first published SDK to speak 4.7.0. A forced run's reference is only minted by an SDK that speaks 4.7.0, and an instance on 4.6.0 or older would file it (AIR-2227, below).

### The judge-rubric slot: an agent's success criteria sealed into the release (AIR-2177)

Additive, behind a slot-scoped capability.

- `capabilities.md`: **`rubric_slots`** (slot and arm-override `requires` only, never `requiredCapabilities`; unmet: skip).
- A **rubric slot** `{ tag, kind: "rubric", requires: ["rubric_slots"], contentHash, byteLength }`, tag `<graded slot>.rubric`, one per prompt or workflow slot. `schemas/manifest.schema.json` (the open-slot branch): exactly those five members, `requires` containing `rubric_slots`, `byteLength` 1–65536. Every member is a listed digest member, so a 4.6 reader's open-slot projection and a 4.7 reader's agree (`canonical-json.md`).
- NEW `schemas/rubric.schema.json`: the payload, the canonical JSON of `{ appliesTo, rubricId: "agent-judge-criteria@2", criteria: [{ id, text }] }`, 1–7 criteria, ids `^c[1-9][0-9]?$` unique, texts 1–280 characters, not only white space, no control character. A reader that finds it missing, unreadable or inconsistent, or a rubric slot that grades no slot of the release, treats the slot as having no rubric (`judge_rubric_invalid`), never refuses. The same document is AIR-2229's `kind: "rubric"` proposal body.
- A rubric is **never placed**: no render, no arm, no rollout view, no golden walk. Its payload is fetched, verified and staged like any `requires` slot's, and may be absent where M9 allows (a store, a carrier).
- **Arm overrides** (`assignment-hash.md`): beside the experiment's own tag, an arm may carry one rubric override named `<experiment tag>.rubric`, the candidate's criteria, which grade every arm. One the control lacks is an **addition**: the arm's `releaseDigest` is `slots` with each override replacing its tag's slot or added when absent. Anything else is still `experiment_conflict`, and so (for a reader with `rubric_slots`) is an experiment whose `tag` names a rubric slot. A reader without the capability drops the override before the conflict check (the 4.6.0 vector, and now one with `contentHash`).
- **The judge** (`golden-sets.md` › The sealed rubric): `ap.judge(runRef, output, "sealed", invoke, { slot? })` grades one finished run against the sealed criteria from the release it was served from (the active release, else the staged one, whichever pins every version the run used; none when neither does); `rubricFor(release, slotTag)` picks the candidate's rubric override while the slot is in an experiment, else the slot's rubric. No rubric: a null score without calling the model (`judge_no_rubric`); several rubric-bearing slots and none named: `judge_slot_required`. `"prompt"` is deprecated (removed at the next major).
- `vectors/manifest-verify.json`: manifest cases may carry **`reader: { has | lacks: [capability…] }`**, holding only for a reader with or without them; the harness runs one only on an adapter it describes (`protocolCapabilities` in the adapter's `capabilities` answer, `conformance/ADAPTER.md`), and the reference verifier is the reader without every capability. New cases: a rubric slot beside two prompt slots (served; a 4.7 reader refuses a stage without its payload, a store goes without it), a candidate arm with a rubric override (accepted, its digest reproduces with the addition rule), a reader without `rubric_slots` skipping both, a rubric the control lacks, an unrelated override beside a rubric (conflict), a misnamed rubric override and an experiment on a rubric slot (conflict for a 4.7 reader), a rubric that grades no slot (ignored). A digest case and a carrier case. The cases that borrowed `rubric_slots` as a capability no reader implements now use `later_slots`.
- Examples: `refused/manifest.rubric-slot-without-capability.json`, `refused/manifest.rubric-slot-with-model.json`.

### Scenario repeats and whole-agent scenarios (AIR-2227)

Additive, gated by two capabilities.

- `golden-sets.md`, `schemas/golden-set.schema.json` (still `version: 1`), `schemas/manifest.schema.json`: a golden set may run each case **`repeats`** times (2–5; a writer omits it for once). A case passes only when every repeat passes (pass^k); `passBps = floor(passedAllRepeats / cases × 10000)` against the same `minPassBps`, so a release below the floor stays staged and an operator's unlock still activates it. A runner may stop a case's remaining repeats after its first failure. The pin's `goldenSet.repeats` and the payload's must agree (`reference_mismatch`; absent on both is once). `goldenPass` stays one boolean per case on the arm's window; the report, `status().golden` and the `golden_set_run` / `golden_set_failed` log lines gain `repeats`.
- A case may carry **`input`** (1–4096 characters): the user's message, for an agent whose prompt is its system message. The model call receives it with `versionId` (the version under test), `repeat` (1-based) and `run(fn)`, which opens a run forced to the version under test (staged or active) with the case's variables: framework middleware calling `place` inside gets the candidate. A forced run writes no run row, and a sealed judge (AIR-2177) given its reference grades it against the release under test's rubric. The SDKs' testing entries gain `testing(ap).run({ force }, fn)` for the same in CI (`force_version_unknown` for a version neither the active nor the staged release pins); no production entry point exports a way to force a version. The CLI's `--run` stdin JSON gains `input`, `versionId` and `repeat`.
- `spool-format.md` › Run reference: **a forced run's reference carries one more body element, `{"forced": true}`.** Every reference a forced run hands out carries it: the run's own, a rendered prompt's inside it, and each workflow step's (re-minted under the forced run's id). A 4.7.0 reader refuses `feedback` and `reportRun` on it and writes nothing; a judge returns its result without filing. Inside a forced run a resume gets the forced run; outside one, a forced reference never resumes (`run_resume_refused`), so no production run carries a forced run's id. **A 4.6.0 or older reader keeps the element in `extra` and would file the reference**: keep forced references away from one.
- `canonical-json.md`: the digest input's `goldenSet` gains `repeats`, only when present, so every release sealed before it keeps its digest.
- `capabilities.md`: **`scenario_repeats`** (a manifest lists it in `requiredCapabilities` when any servable pin's golden set carries `repeats`; the manifest schema says so) and **`scenario_input`** (listed when any case of any set carries `input`; a reader that reads a payload with `input` honours it whether or not the manifest lists it). Both SDKs implement both.
- Vectors: `vectors/manifest-verify.json` › `digests` gains a golden set without repeats (its pre-4.7.0 digest) and one with repeats (a new digest). `vectors/feedback.json` › `runRef.tokens` gains four cases with a `forced` flag: a forced run's reference, the mark after another element, the mark with another member (a later minor may add members to the mark's object; `spool-format.md` › Run reference), and look-alikes that are not the mark (`{"forced": "true"}`, `{"forced": 1}`, an array, an entry key). Examples: refused `manifest.golden-repeats-without-capability.json`.

### A host keeps serving what it verified: the no-stranding vector (AIR-2002)

Vectors only: no schema, wire, capability or rule changes.

- NEW `vectors/no-stranding.json` (34 cases, `tools/gen_no_stranding_vectors.mjs`, every answer written by hand): a host that verified a release keeps serving it through a revoked key, a refusing or unreachable service, a payload no longer stored, a release at another major or requiring an unimplemented capability, a root rotation, a lapsed lease and a restart, alone and in sequence; a later and an earlier minor activate (M2: minors are never compared); a new host with nothing verified starts and passes through with healthz `degraded`. It pins today's rules: three failed passes are `sync_failing`, a lapsed lease is `lease_expired`, a refused release is reported in `refusal` and a refused root document in `rootRefusal`.
- The harness runs it on a real agent through a new adapter operation, `serveAfter`, in the repository-only `no-stranding` section (`conformance/ADAPTER.md`); both SDKs pass it.
- Four cases are `open`: a restart after a rotation retired the release's signing key (the service up, and down), after that key passed its `notAfter`, and after two root-key rotations. Their `expected` is the right answer; a runner passes an open case while it is still missed and fails it once met. Closing them changes `store-format.md` and this file (an owner question on AIR-2002).
- `trust-chain.md` › "Expiry degrades, it never bricks" now has a case: an offline host restarted past its root's `expires` serves the release it verified (`sdkSince: 1.0.0-rc.8`; both SDKs kept the expired stored root out at start before, the root `CHANGELOG.md` entry).

## 4.6.0 · disables.json in the customer's datastore, and a run row says how many of its runs left a sealed setting off (AIR-2632, AIR-2576)

Released 2026-12-01. Minor, additive: a new datastore record kind, a new window-row measure, and schema and vector hygiene. The datastore stays on format 1, window rows stay v5, and no capability is added. `VERSION` and `openapi.yaml`'s `info.version` are 4.6.0. The protocol hygiene first proposed as a 4.5.1 patch (AIR-2607) was never tagged and ships here (below). store.json gains format 3 (a local file, not wire): a reader of formats 1 and 2 refuses a store holding the record, so readers ship with the writer in SDK 1.0.0-rc.7 (`store-format.md` › Format 3).

- `datastore-format.md`, `schemas/datastore-record.schema.json`: **`disables.json`** `{ format: 1, kind: "disables", generation, manifest, recordedAt, reason? }`, the signed manifest of the newest generation whose envelope the puller verified and could not carry, written only when it has a `disable`. Only the puller writes it, forward only (`ifAbsent` / `ifVersion`; the same or a higher generation, or a newer format, stops the writer); it is never deleted to lift. Every reader re-verifies the manifest against its own pinned root and scope, applies its disables only, and ignores it once it has staged a release at or above `generation`.
- A reader before 4.6.0 never reads the key, so nothing it serves changes, and a host on an older SDK does not get a shared disable: upgrade every host that hydrates from the datastore. Postgres, Redis and S3 carry it through their `KvStore`; a DynamoDB adapter is a separate ticket.
- `vectors/datastore.json`: every key case gains `disables`; two new records (with and without `reason`) and six new refusals (one a newer format, `datastore_record_newer`). `recordedAt` is RFC 3339 with a time and an offset. `conformance/datastore.mjs` and both SDKs encode and decode them.

Also in 4.6.0, a run row says how many of its runs left a sealed setting off (AIR-2576):

- `spool-format.md`, `schemas/telemetry-window.schema.json`: window rows (still v5) gain the measure **`settingsLeftOffRuns`**, the runs that made at least one model call without a sealed setting their release carries (an adapter left it off for the installed client, the API version it sends, the framework or the request shape; each such call is what it logs as `adapter_inference_unsupported`, once per slot, model and settings). At most `count`; a writer omits it when no run left one off (a reader takes 0 as absent), so it is never on a feedback-only row and a row where nothing was left off is byte-for-byte a 4.5.0 row. Only the run count splits: a comparison flags a row carrying it or leaves the whole row out, since its tokens, latency, moments, outcomes and checks cannot be split. Absent means none reported; the instance's heartbeat `protocol` tells a 4.6.0 writer (none left off) from an earlier one (unknown). A run counts once however many calls left one off; a late record, and a declined or unrendered slot's error row, never count. Not in the window key, as `callsReportedRuns` (4.1.0) is not: in the key it would bump `v`, and a reader that strips it would fold two rows into one.
- A reader before 4.6.0 strips the field and keeps the row (`spool-format.md` › Readers), so a newer SDK never costs an older service a row; `conformance/run.mjs` reads a row carrying it, and one carrying a value above `count`, with the 4.5.0 field list and gets the 4.5.0 row back. A 4.6.0 reader refuses a value that is not a whole count or exceeds `count` (`settingsLeftOffRuns`).
- Vectors: `vectors/spool.json` gains two window cases (runs, and one-call rows beside a feedback-only row) and four tolerance cases (the field passes, 0 passes; above `count` and below 0 are corruption). `conformance/frameworks/vectors/settings-left-off.json` (outside `protocol/`) holds both SDKs' run sessions to the same rows: one run with three calls counts once, a failed call counts, a late record and a declined slot do not. The framework fixtures that log `adapter_inference_unsupported` expect the field; those that leave nothing off expect it absent.
- Not exported to OpenTelemetry (`spool-format.md` › Field names), like `callsReportedRuns`.
- No capability: nothing a manifest asks for changes.

Also in 4.6.0, protocol hygiene (AIR-2607; first proposed as a 4.5.1 patch, which was never tagged). A writer may emit less than before, but nothing the service accepts is refused:

- **No unpaired UTF-16 surrogate in a telemetry row's `step`, `versionId`, `model` or `sdk`.** `spool-rows.schema.json`'s `step` pattern gains the exclusion `heartbeat.schema.json` already has (tags 3.0.0 to 4.5.0 shipped without it), and `telemetry-window.schema.json`'s `versionId`, `model` and `sdk` (which `spool-rows` references) gain a well-formed-UTF-16 pattern. A lone surrogate has no UTF-8 form; the service already refuses one at ingest (`malformed_utf16`), and both SDKs already wrote `other` for such a step. A paired surrogate (one astral character) stays valid. `conformance/run.mjs` checks each field both ways.
- **`vectors/manifest-verify.json`: every arm with overrides carries its real `releaseDigest`** (the manifest's slots with the arm's overrides in place), not a placeholder (`sha256:8888…` and the like, and one `sha256:yyyy…` that was not hex). Both SDKs' vector tests recompute them. Two cases whose candidate arm had no overrides but a digest of its own ("both arms must be countersigned", "bad weights") now give that arm an override, since an arm with none is the release itself; each is refused for the same reason as before. The one placeholder left is a countersignature over a deliberately different digest.
- **The synthetic trusted root a runtime builds from a pinned key says the protocol its reader speaks**, not `"0.0.0"` (both SDKs' `trustedRootFromPinnedKey` and `conformance/trust.mjs`). No rule reads it.

Also in 4.6.0, store.json format 3, and a lift waits for its release to be staged (AIR-2610):

No wire change: no manifest, heartbeat, row or datastore record moved.

- `store-format.md`, `schemas/store.schema.json`: **format 3** adds `refusedDisables` `{ manifest, recordedAt }`, the signed manifest of the newest generation a host verified and has not activated whose disables stand. A restart re-verifies its envelope against the trusted root before the disables apply again; a record that fails is dropped and logged, and the release in hand serves. Readers accept formats 1, 2 and 3 and refuse 4 with `store_newer`. A writer writes format 3 only while the file holds the record, format 2 otherwise, so a rolled-back format-2 reader still opens every store without one. The SDKs write the record by default (`persistRefusedDisables` / `persist_refused_disables`, AIR-2631), so readers and writers ship in the same release (1.0.0-rc.7, owner waiver 2026-12-01, that release only and not a precedent): an SDK or `airprompter` CLI of 1.0.0-rc.6 or older refuses a store holding the record with `store_newer`, so upgrade the CLI before or with the SDK and roll the SDK back first (`store-format.md` › Format 3 says how to recover).
- Examples: `examples/store.v3.json`; refused `store.v3-without-record.json`, `store.v3-unsigned-record.json`, `store.v2-with-record.json`; `store.newer-format.json` is now format 4.
- `trust-chain.md` › The apply policy is the customer's, rule 6 (owner ruling 2026-11-30): a verified envelope contributes its disables at once; a lift takes effect only once its release is staged. A refused, held-back or unstaged release, or a sync pass with a payload missing, contributes disables only; the next pass that stages it applies the lift. `capabilities.md` says the same for a manifest refused for a capability. Before, a sync pass and a bundle took every directive of a verified envelope before the stage, so a lift landed from a release the host never staged.

Also in 4.6.0, a held-back or expired bundle carries its disables, and a failed stage keeps a staged Freeze (AIR-2610):

No wire change. `trust-chain.md` rule 6 names a bundle past its `notAfter` among the refusals that contribute disables only, and says a staged release whose slot cannot load at start keeps the disables of the manifest left in the slot when its envelope verifies. The SDKs did not do either before (a held-back or expired bundle returned before any check, and a failed stage that cleared the staged slot lost its directives at restart); rule 6 already named held-back releases.

Also in 4.6.0, where `variable_details` is listed when only an experiment's candidate is typed (AIR-2633):

No wire change: no schema, vector or digest moves. A clarification of 4.5.0 to match what the service seals.

- `capabilities.md` › `variable_details`: a slot lists it when its **own** variables carry `type` or `choices`. An arm override whose variables carry them lists it in the **override's** `requires`; the base slot does not gain it, because the control serves the base slot and the base slot is sealed in the release digest (adding `requires` would change it). Before, the row also asked the base slot to list it for a typed override, which a sealed control cannot do. A reader without the capability drops the override by the existing arm-override rule: for the experiment's own tag it sits out that experiment and serves the base text.

## 4.5.0 · A slot variable says what kind of value it takes (variable details)

Additive, gated by a capability. A slot variable gains two optional members, and readers that know them check a value before rendering.

- `slots[].variables[].type`: one of `text`, `long_text`, `number`, `integer`, `boolean`, `date`, `datetime`, `email`, `url`. Absent means `text`.
  - It governs how a value is asked for and checked. Every value is still rendered as text.
  - `variable-values.md` (NEW) defines the reading, the normalised text (`"150 "` is `150`, `True` is `yes`, `29 Nov 2026` is `2026-11-29`) and the refusals.
- `slots[].variables[].choices`: 1–100 distinct strings, each 1–256 characters, in the author's order.
  - Each fits the type.
  - A hint for the asking UI: a runtime does not refuse a value outside it.
- **Digest.** Both members are in the digest input when present (`canonical-json.md`), so a slot without them keeps its digest. Reference, TypeScript and Python agree, and a trust vector seals both.
- **Capability `variable_details`.** A slot lists it in `requires` when any of its variables (or an arm override's for its tag) carries `type` or `choices`.
  - A reader without it treats that slot as absent and serves the rest. It never serves a typed variable unchecked.
  - Readers never recompute `releaseDigest`, so a 4.4 reader still verifies the manifest.
- NEW `vectors/variable-values.json` (83 cases, `tools/gen_variable_value_vectors.py`) is the shared test for the Steps core and the service's run-start check.

Also in 4.5.0, a run is rated thumbs up or down only, and a reader range-checks catalogue totals (AIR-2318):

- **`rating` leaves the feedback catalogue** (owner ruling 2026-11-30: agent runs get thumbs up or down, not stars). `schemas/feedback-signals.schema.json` drops the `rating` property; `ap.feedback(runRef, { rating: 4 })` is refused as `unknown_signal` and writes nothing. `rating` stays a reserved name under `custom`, so no 1 to 5 scale comes back by another door.
- `spool-format.md` › Readers: each catalogue outcome's `sum` and `sumSq` must be reachable by `n` values of its signal (`thumbs` and the booleans 0 to 1 and whole, `editDistanceRatio` and `judgeScore` 0 to 1, the two counts 0 up and whole). One that is not, and any `rating` outcome a writer before 4.5.0 wrote, is dropped alone and counted as a stripped field (`outcomes.rating`); the row keeps its runs and its other outcomes. A feedback-only row left with nothing is corruption.
- Before, a reader took `judgeScore {n:1, sum:7}` (a rollout gate would read a mean of 7 as 70,000 bps), while `thumbs {n:1, sum:2}` refused the whole row and its runs. Now `thumbs` follows the same rule: the impossible outcome goes, the row and its runs land (decided 2026-11-30 under the owner's delegation: never get in the way of customers).
- Vectors: `vectors/feedback.json` replaces the five rating cases with one (`{ rating: 4 }` is an unknown signal); `vectors/spool.json` window cases that filed a rating file thumbs, `accepted` or `regenerations` instead, and `tolerance` gains three cases (a run row and a feedback-only row losing a rating, a judge score of 7 and half a regeneration; a feedback-only row left with nothing; thumbs above `n` dropped from a row that keeps its runs); `vectors/otel-mapping.json`'s outcome example is thumbs. Both SDKs' uploaders and `conformance/spool.mjs` implement the reader rule.
- **Not additive.** A writer that still files `rating` loses those outcomes at the reader; the runs and other outcomes of its rows land.

Also in 4.5.0, every heartbeat report enum has a reader vector (AIR-2605; vectors only, no schema or capability change):

- `README.md` › Versioning already says a reader takes an unknown report enum value as unknown, never as a refusal. Until now the vectors pinned that only for `refusal` and `applyState`, and the hosted reader refused a later `instanceClass`, `host.os`, `syncMode`, `storageProtection` or `applyPolicy` value, which costs the host its grant.
- `vectors/heartbeat-readers.json` gains six cases, one per field (`applyPolicy.effective` and `applyPolicy.source` apart), each failing the writer schema and accepted by a reader.
- A case may now carry `reads`: what the reader holds afterwards, by dotted path into the request (`"host.os": "unknown"`), with a known sibling read as itself. The six new cases, `a new refusal` and `a later applyState` carry it. A runner that only checks `reader` and `writerSchema` is unchanged.

## 4.4.0 · Signed per-slot variant rules by segment tags (AIR-2223)

Additive, gated by a capability. A slot may carry ordered rules that serve another approved version of the same slot to runs whose tags match, sealed into the signed release and evaluated in the customer's process (`audiences.md` › Variant rules). Tag values never reach AirPrompter.

- `slot.variants` (`manifest.schema.json` › `$defs/slotVariant`): 1 to 16 rules `{ variantId, when, pin }` on top-level `slots` only. `variantId` matches `^[a-z0-9-]{1,32}$`, is unique within the slot and is never `default` (which names the slot's own pin). `when` is the existing condition tree (`$defs/audienceCondition`, same limits). `pin` is a slot entry of the slot's own `tag` and `kind`, shaped like an arm override, with no `variants` of its own (`$defs/pinnedSlot`, which arm overrides now use too); it may carry `requires`. A reader refuses a malformed rule set (`protocol_unsupported`); a `when` it cannot read is not malformed.
- `resolveVariant(slot, tags)`: first match wins, in order; a rule whose `when` the reader cannot read stops the walk on the slot's own pin; a matching rule whose pin `requires` a capability the reader lacks serves the slot's own pin; no match serves the slot's own pin (`variantId` `"default"`). A run reads its merged tags (process tags, then `RunInput.tags`, then the run's `setTags`) at each slot's first place and keeps the result for the run. A chosen variant takes no experiment arm for that slot in that run.
- Capability `variant_rules` (`capabilities.md`): a manifest lists it in `requiredCapabilities` when any slot carries `variants` (the schema checks it), so a reader that cannot read rules refuses the release rather than serving every segment the slot's own pin.
- Release digest (`canonical-json.md`): `variants` enters a slot's digest input only when present, in rule order, each pin projected as a slot is. A slot without variants keeps its digest.
- Payload walkers: a servable variant pin is a referenced payload (M9), and a variant pin carrying `requires` is a position whose payload a store or a carrier may go without, like a slot or an arm override (`trust-chain.md` › M9).
- Vectors: NEW `vectors/variants.json` (40 cases, `tools/gen_variant_vectors.mjs`, answers written by hand) and the conformance operation `resolveVariant` (`conformance/ADAPTER.md`); `vectors/manifest-verify.json` gains a digest case for a slot with variant rules and two carrier cases for variant pins. Four refused examples: variants without `variant_rules`, a `default` variantId, a variant pin with variants, an arm override with variants.
- Vectors and examples carry `4.5.0`.

## 4.3.0 · A refused root document is reported on its own, not as a refused release (AIR-2565)

Additive. A heartbeat gains one optional member, so a 4.2 reader that strips unknown members reads the heartbeat as before.

- `rootRefusal: { reason, at }` (`heartbeat.schema.json`): a root document this instance turned down (R1–R5, `trust-chain.md` › Root metadata) since it last accepted one or started. `reason` is one of the five root codes and the latest refusal; `at` is when the instance first refused a root document for that reason, kept while the same reason repeats. It is cleared when a root document is accepted, an identical copy of the trusted one included, so it clears once a stale cache has caught up.
- `applyState` and `refusal` speak only about releases. Before 4.3.0 a root document refused during a sync pass set `applyState: refused` and `refusal: root_*` until the next activation, though the pass went on to verify the manifest against the kept root and the instance kept serving. At the hosted root rotation one stale `root.json` (`root_rollback`) would have painted every instance refused. `refusal` keeps the root codes for M1 (the trusted root expired under a manifest), which is a release refusal.
- A reader keeps `rootRefusal` and does not count it as refused. A writer sends it only with one of the five root codes; a reader accepts a later code and an unknown member inside it, as for `refusal`.
- Vectors: `vectors/heartbeat-readers.json` gains three cases (a refused root document beside an active release, a later root code, an unknown member in `rootRefusal`). `examples/refused/heartbeat.request.root-refusal-release-code.json`: a release code in `rootRefusal` fails the writer schema.
- No capability: nothing a manifest asks for changes.
- Vectors and examples carry `4.3.0`.

Also in 4.3.0, the OpenTelemetry mapping exports `toolsReported` (AIR-2616; additive to the mapping only, no row, schema or capability change):

- Every window point carries `airprompter.tools.reported` (boolean, from the row's `toolsReported`), after `airprompter.usage.source`. `toolsReported` has been in the window key since 3.1.0, so two rows of one minute that differ only there exported the same attributes and a collector merged or rejected them as one series.
- `vectors/otel-mapping.json`: every window point gains the attribute, and a new case, two windows that differ only in `toolsReported`, pins two distinct series. The conformance runner's closed attribute set gains the key.

Also in 4.3.0, numbers (AIR-2611; a clarification, no schema or capability change):

- `README.md` › Numbers: a reader holds a number as JavaScript's `JSON.parse` does. A number with no fractional part is that integer (JSON Schema 2020-12 agrees), so a reader never refuses `5000.0` where an integer belongs and compares `1.0` equal to `1`. `NaN` and `Infinity` are not JSON. An integer past 2^53 − 1 is not portable. `audiences.md` and `checks.md` say so where selectors and `const`/`enum` are compared.
- Vectors, written as text since `JSON.stringify` cannot spell `1.0`: `vectors/audiences.json` gains a manifest with `manifestText` (the same signed manifest with `18.0`, `0.0`, `10000.0` and `1.0` in it); `vectors/checks.json` gains `json_schema` cases on the outputs `{"n":1.0,"m":2.0}` (passes) and `{"n":NaN}` (`not_json`); the `tolerance` list in `vectors/spool.json` gains a line with `"count":1.0` (read as 1) and one with `NaN` (`not_json`).

## 4.2.0 · A rollout waits at each step until AirPrompter clears it (AIR-2251)

Additive, gated by a capability. It includes 4.1.0 (`callsReportedRuns` on window rows, below): a consumer that skipped 4.1.0 takes both changes with this one.

A hold-gated plan walks only as far as the newest rollout hold a host read, so a step is entered only after a person's click or AirPrompter's evidence check clears it (`assignment-hash.md` › Rollout holds).

- Experiments gain `autoAdvance` (`false`: the plan is not walked inside a generation; a host serves `arms[].weightBps`) and `holdGated` (`true`: walked only as far as a hold allows). Both optional; absent, a plan walks on the clock as in 4.1.0.
- A hold is `{ experimentId, atStepIndex }`: the highest step of that experiment's signed plan a host may serve. Three carriers, one shape (`$defs/rolloutHold`): the edge pointer's optional `holds`, the manifest answer's `x-agent-holds` header (JSON, on `200` and `304`), and the datastore edge record's optional `holds` with `holdsFetchedAt`. A click and a tick clear write the same value.
- The live step: `liveRampStep(plan, at, atStepIndex) = min(the plan's step at at, atStepIndex)`; NEW `vectors/live-step.json` (17 cases) is the cross-language test, for the SDKs and the service's domain twin.
- Step selection: `autoAdvance: false` → the arms' own weights; local switch `off` → frozen at the step the host last served (the arms' own weights if none), never below it; not hold-gated → the clock; hold-gated → `liveRampStep` at the newest read's time; with no usable read, or a read without this experiment's entry, the step last computed, else step 0; never past the clock's step now. A host keeps one observation, the newest read from any carrier; an older one never replaces it, and a read stamped after the host's now is not taken. A registry lists an entry for every hold-gated experiment on the target in every read. Datastore holds count at `holdsFetchedAt` and are ignored once older than the manifest's `leaseSeconds`. A run reads the step once, at each slot's first place.
- Capability `rollout_hold` (`capabilities.md`): a manifest lists it when any experiment whose plan has more than one step is `holdGated: true` or `autoAdvance: false`, so a reader that cannot read holds refuses the manifest (`protocol_unsupported`) instead of walking freely.
- Datastore format stays 1: the edge record gains `holds` and `holdsFetchedAt`, together or not at all (`datastore-format.md`); a reader before 4.2.0 refuses neither a record without them nor, being lenient on extra keys, one with them. `vectors/datastore.json` gains an edge record with holds and one with an empty list, and three refusals.
- `vectors/ramp.json` gains `holds`: 27 step-selection cases (a hold at 0 past its boundary, a read before the boundary, a tick that never ran, two passed boundaries and one clear, a read without this experiment's entry, two experiments held independently, each carrier alone, datastore holds fetched before a boundary and older than `leaseSeconds`, the newer read winning, `pointer_hold`, the local switch, `autoAdvance: false`, a one-step plan, a plan capped below 10000, a timed walk).
- Vectors and examples carry `4.2.0`.

## 4.1.0 · A row says how many of its runs were measured (AIR-2547)

Additive. Window rows stay v5 and gain one measure, so a 4.0 reader strips it and reads the row as before.

- `callsReportedRuns`: how many of the row's runs had every model call measured. None was recorded without its usage, and none had begun and not settled when the run's row was written. A run that made no model call counts. It lies between 0 and `count`. It equals `count` when `usageSource` is not `unavailable`. In an `unavailable` row it counts the runs that made no model call, so a reader can tell a run that made no call from a run whose call was not measured. Before 4.1.0 both arrived as `modelCalls: 0`, `usageSource: "unavailable"`. A one-call observation counts when its `usageSource` is not `unavailable`. A feedback-only row carries 0. Required of a 4.1.0 writer. A row without it comes from an earlier writer and says nothing about its calls.
- It is a measure, not a dimension: the window key is unchanged. A field in the key bumps `v` (spool-format.md › Readers). A 4.0 reader strips an unknown field, so with the flag in the key it would fold a measured row and an unmeasured row into one, under SET semantics.
- A run session writes `usageSource: "reported"` only when no call it began was still open at the run's end, as well as every recorded call reporting usage. A declined or unrendered slot's error row (`model_unresolved`, `render_missing_variable`) is not counted: its version served nothing.
- Readers take a row's measured runs as `count` when `usageSource` is not `unavailable`, else `callsReportedRuns`, and its measured tokens from the rows that are not `unavailable`. A row without the field reads as measured when not `unavailable`, else not (spool-format.md › `window`).
- A record that arrives after its run's row was written is still dropped with a log, never a second row. The row says so through the call that was begun and not settled. An example is a LiteLLM log that fires after `ap.run` ended.
- Vectors: `vectors/spool.json` gains three window cases for the three run shapes, a `model_unresolved` error run that is not counted, and two tolerance cases: a row without the field passes, and a value above `count` is corruption. Session vectors for the SDKs are in `conformance/frameworks/vectors/calls-reported.json`, outside `protocol/`.
- No capability: a capability names a feature a reader of a manifest must understand (capabilities.md), and nothing a manifest asks for changes. A row reader that does not know the field strips it, as 3.1.0's row change needed none.
- Vectors and examples carry `4.1.0`.

## 4.0.0 · Hosted execution leaves the wire (AIR-2317)

Breaking. Agents run only on the customer's systems (owner ruling of 2026-11-06), so the hosted routes, their schemas and the `agent.run` scope leave the protocol. Removing routes, schemas and a scope is a breaking change, and a breaking change is a major (README › Versioning), so this is 4.0.0. The owner chose the major over a 3.x minor exception.

Removed:

- The six function-URL routes from `openapi.yaml`: `POST …/targets/{target}/run`, `GET …/targets/{target}/slots`, `POST …/targets/{target}/feedback`, `POST /v1/agents/{agentId}/openai/chat/completions`, `POST /v1/agents/{agentId}/openai/responses` and `POST /v1/agents/{agentId}/anthropic/v1/messages`. With them go the `managed` tag and the schemas only they used: `RunRequest`, `RunResponse`, `RunSlots`, `CatalogueStaleError`, `AlreadyExecutedError` and the seven `Compat*` schemas.
- `compatible-endpoints.md`.
- The `agent.run` scope from `README.md` and `openapi.yaml`, and the "Retired routes" note.
- The managed-mode `subjectHash` bullet in `assignment-hash.md`. The function and the assignment cases are unchanged.

Changed by the major:

- `protocolVersion` (`manifest.schema.json › $defs/protocolVersion`) is any `4.x.y`. It types the manifest payload's `protocol`, the bundle's `protocol`, the heartbeat request's `protocol` and the spool manifest report's `protocol`. A key set's `protocol` stays plain semver.
- Every schema `$id` moves from `https://airprompter.com/protocol/3/…` to `https://airprompter.com/protocol/4/…`, as 3.0.0 moved them to `/3/`.
- A reader's supported majors are `{4}`. A manifest whose `protocol` major is not 4, including any 3.x, is refused with `protocol_unsupported`. `vectors/manifest-verify.json` and `vectors/audiences.json` gain a major-3 refusal and a major-5 refusal, and the "any later minor loads" cases read `4.7.0`.
- Vectors and examples carry `4.0.0`; the example `protocolRange` is `>=4.0.0 <5.0.0`.

Nothing else on the wire moved. Manifest, payload, bundle, heartbeat, countersign, spool, store, daemon and datastore shapes are the 3.1.0 shapes, field for field.

What a 3.x reader or writer must change to speak 4.0.0:

- Accept major 4 where it accepted major 3, and refuse major 3, in manifest verification (M-checks) and wherever it validates a `protocol` field.
- Write `4.0.0` (or later 4.x) in the manifest payload, bundle, heartbeat request and spool manifest report.
- Resolve schemas under `https://airprompter.com/protocol/4/` instead of `/3/`.
- Stop calling the six removed routes and stop issuing or expecting `agent.run` keys. A 3.x client that never used them, which is every customer-run agent, needs no other change.

## 3.1.0 · Tool counts say whether they were seen

A cut-over: 3.1.0 writers write only the new row versions, and nothing reads the old ones.

- Window rows v5. Rows gain a required boolean `toolsReported`: `true` when the writer saw the row's tool calls, so `tools: {calls: 0}` means none ran rather than not reported. A feedback-only row carries `false`.
- The window key, at the writer and at ingest, is `(instanceId, minute, tag, artifactId, versionId, arm, model, status, errorClass, usageSource, toolsReported, audienceIds, outcomeRunMinute)`. `usageSource` is no longer the first run's: a `reported` run and an `unavailable` run in one minute are two rows.
- Step rows v2. They gain the same required `toolsReported`, and their open key adds `usageSource` and `toolsReported` to the run dimensions, `step`, `status` and `errorClass`.
- Feedback filed in its run's minute lands on the first matching measured row, whatever its `usageSource` or `toolsReported`.
- Refusal and dropped rows stay v1.

## 3.0.0 · One wire

Breaking. 3.0.0 is the only wire: older manifests, heartbeats, rows and run references are refused, and no compatibility path remains. Any `3.x.y` is read; a feature a reader must understand is gated by a capability, never by the minor number.

Added:

- `requiredCapabilities`: an optional string array on the payload. A reader missing any value refuses the manifest with `protocol_unsupported`. New `capabilities.md` holds the registry and the naming rule; 3.0.0 registers nothing.
- `slot.requires`: an optional string array. A reader missing any value treats the slot as absent: skipped, not validated, its payload not fetched, experiments naming its tag skipped too. Everything else loads, including disables. `$defs/slot` is a `oneOf` of the strict shape and an open shape with `tag`, `kind` and a non-empty `requires`. In the digest projection when present.
- Audience selectors are a condition tree: `{ "mode": "when", "when": … }` with `all`, `any`, `not`, and the leaves `is`, `contains`, `in` and `range`. Depth at most 4, at most 32 leaves.
- Window rows v4. `count` means runs. `artifactId` is required, and rows gain `modelCalls`, `agentRun`, `tools`, `tokensSq` (run rows) and `outcomes[*].sumSq`. `status` gains `interrupted`, and `errorClass` gains `model_unresolved`.
- Step rows: `type: "step"`, `v: 1`, a row of their own. `STEP_BOUNDS` caps a step name at 64 characters and 32 per run; past either it is written as `other`.
- Latency buckets: 23 edges, up to one hour.
- One run reference body: `[agentId, target, runId, entries]`, holding at most 8 entries at mint and 32 at read, with a fixed `runId`. Readers keep a fifth body element and unknown entry keys. The key derives from a secret instances share (`runRefSecret`, else the Agent key), with `runRefPreviousSecrets` for rotation.
- Heartbeat `capabilities` means what the SDK implements (0 to 32 values). Heartbeat `runCounters.passthrough` is an open, cumulative map.
- Arm overrides carry `requires` too. If an arm loses the override of the experiment's own tag, or the `subjectKey` is unknown, the host sits the experiment out, and a frozen experiment stops it all the same: what a host cannot read never counts as evidence. An unmet override of another tag goes alone. A store or a carrier may go without a payload named only under `requires` (M9), and a store holding such a slot serves the rest and takes the same generation again, once, when it can read it. Every other reader keeps strict M9.
- A manifest refused for a capability is refused after signature, scope and generation. Its `disable` directives apply on top of the active release's own, on a sync pass, a bundle or a datastore read, and the next refused manifest replaces them.
- A pull path carries what a newer runtime needs: every `{contentHash, byteLength}` pair anywhere under the payload, verified without the capability refusal or the servable filter. The runtime verifies again at apply.
- The reader rule is in `README.md` › Versioning. `vectors/heartbeat-readers.json` holds what a heartbeat reader must accept. Spool readers strip unknown fields, skip unknown row types, versions and row statuses line by line, count them in a `dropped` row's `lines`, take any slug of at most 32 characters as an `errorClass`, `usageSource` or refusal `reason`, and quarantine a segment only for corruption.
- An audience selector a reader cannot read loads and matches nothing.
- `canonical-json.md` defines what an open slot projects.
- `target` is a slug (`^[a-z][a-z0-9-]{0,31}$`) wherever a field names an agent's stage. `hostedEnvironment` names a deployment and stays `dev`, `staging` or `prod`. A key set with purpose `countersign` takes a target; every other purpose takes a hosted environment.
- Heartbeat `runCounters` keeps `passthrough` flat and takes other families as a counter map, and `sdk.name` is a slug. A `dropped` row gains `lines`. A key set's `protocol` is plain semver.
- Range bounds in an audience selector are safe integers.
- An arm-scoped disable requires `experimentId`, and is refused without one even with no experiments.
- Arm checks run on every servable experiment, so bad weights are refused at verification with or without an audience.
- Spool manifest `report` requires what the heartbeat request requires, minus `spool`.

Removed:

- Reading protocol majors 0 and 2.
- The `audience` capability, and the fixed `requiredCapabilities: ["audience"]` envelope. Every 3.0.0 SDK speaks audiences. `observations` is optional.
- The single `experiment` member. `experiments[]` is the only shape, and every entry names its `tag`.
- `onLeaseExpiry` and all halt behaviour. A lapsed lease reports stale and keeps serving. Healthz says `lease_expired`.
- Protocol version gates and `protocolAtLeast`, in both SDKs.
- Heartbeat negotiation: `registration` no longer waits for a capability echo, and the `capabilities` `minItems` and `contains: audience` rules are gone. Fields that were absent on older runtimes are required: `instanceClass`, `heartbeatIntervalSeconds`, `unlockRequestsSeen`, `disabled`, `applyPolicy` and `catalog.variables`.
- The heartbeat response echo of `protocol` and `capabilities`.
- Window rows v1, v2 and v3, the `#N` step suffix in `tag`, and the 16-edge histogram.
- The 7-part and 8-part run reference bodies, and the 4,096-character limit.
- The store id as the default run reference key. It remains the fallback on a host with no secret, and works on that one store only.
- The conformance operation that read the single experiment, the `refused` fixtures that tested dual-wire rules, and the compatibility table.

Refused examples now name the code an SDK answers with and the instance path the schema refuses, and `conformance/run.mjs` asserts both.

## Unreleased (text only)

- `assignment-hash.md`: an absent subject is a fresh id per call, and the instance id is used only through `subjectKey: "instance"`. No version change: no schema, vector or wire byte moved.
- `store-format.md`, `trust-chain.md`: the SDK's parts are subpaths of one package now, so the names in their prose changed. No version change: no schema, vector or wire byte moved.

## 2.0.0 · One audience contract

- Audience targeting has one capability, `audience`, and one selector shape. Conditions require `is` or `contains` and combine with implicit AND semantics.
- A first heartbeat may advertise protocol 2.0.0 and the audience capability without registration. The service echoes both after authentication; later heartbeats may register bounded tag-key and prompt-label names only.
- Targeted envelopes from the unpublished draft protocol are refused. Non-targeted major-zero manifests remain readable.

## 1.1.1 · Hosted audience matching and workflow telemetry

- Hosted SDKs receive signed audience selectors, evaluate arbitrary tag values locally, and send only matching opaque audience ids with a run.
- Hosted catalogues advertise `catalogue_generation`; only then do run requests carry `catalogueGeneration`. A `catalogue_stale` refusal tells the SDK to refresh the signed catalogue, recompute local matches, and retry once, while SDK-first installs remain compatible with older strict routes.
- The OpenAPI catalogue and run shapes now publish `experiments`, audience observations, opaque `audienceIds`, catalogue generation, and the expanded authenticated run-reference bound.
- Telemetry window tags accept canonical workflow step ids such as `onboarding.flow#1`, so per-step observations are not rejected by upload validation.
- Protocol 2.0.0 supersedes this unpublished draft before production release.

## 1.1.0 · Tag operators and artifact-aware telemetry

- Audience conditions add a case-sensitive `operator`: `is` or `contains`. Multiple conditions remain an implicit conjunction in AirPrompter; an empty condition list is represented by the existing All devices selector.
- This unpublished draft introduced explicit tag operators. Protocol 2.0.0 replaces its capability and envelope before production release.
- Authenticated run references carry the stable Team prompt `artifactId`. Version-3 telemetry windows require it, preventing version ordinals from different prompts from merging after a slot changes prompts; legacy rows remain readable without it.
- Audience tag values remain local. Registration sends bounded key names and prompt labels only, and the authored selector is broadcast as part of the signed release for each SDK to evaluate locally.

## 1.0.0 · Audience targeting (unpublished)

- Exact local All/Any tags and explicit fleet targeting; names-only negotiated registration.
- Signed audience observations, original-cohort authenticated run references and version-2 feedback windows.
- Major-version refusal protects older SDKs from ignoring targeted rollout rules; major-0 reading remains supported.
- Shared audience vectors and independent conformance checks. SDK packages advance together to 0.4.0.
- Metrics contract requires A/B p50 and p90 together on one shared latency graph; no service deployment or package publication is implied.


## Unreleased

### The daemon ships telemetry only; your datastore carries the release (SDKs 0.3.0; `VERSION` unchanged — nothing on the wire between a runtime and AirPrompter changes)

- `daemon.md` (draft 3, replaces `daemon-socket.md`): the daemon is a **telemetry shipper only**. It no longer syncs releases, holds the store's key or serves anything over a socket — the socket and its operations (`hello`, `slot`, `status`, `sync`, `unlock`, `rollback`, `policy`, `healthz`, `upload`) and the SDKs' `sync.mode: "daemon"` are removed; every SDK process loads its own release (store, datastore, bundle, its own sync). The daemon publishes the folder it scans in `<storeDir>/daemon.json` (`schemas/daemon.schema.json`), and an SDK process writes there — or where `telemetry.spoolDir` / `AIRPROMPTER_SPOOL_DIR` says — and leaves the upload to a live daemon. One daemon per agent and target, as before.
- `spool-format.md` (draft 3): a writer adds `seg-…manifest.json` beside each closed segment (`schemas/spool-manifest.schema.json`) — the segment's size, SHA-256 and row count, the writer's scope, and its heartbeat report without `spool`. The daemon uploads only its own agent and target's segments, quarantines one whose digest no longer matches, and obtains each writer's grant with the writer's own report, so a process with no Agent key appears in the fleet view as what it is. Segments without a manifest (third-party writers, draft 2) stay valid. Examples and refused examples in `examples/`; the heartbeat wire is unchanged, so `VERSION` is too.
- `datastore-format.md` (T40): releases in the customer's own datastore, format 1 — the key layout (`{prefix}v1/{org}/{agent}/{target}/{global|region.X}/releases/{generation}.json`, `latest.json`, `edge.json`, `control.json`; every segment percent-encoded outside `A–Z a–z 0–9 _ -`), the four record kinds as canonical JSON naming `format` and `kind`, write ordering instead of transactions (release `ifAbsent`, then `latest.json` forward only, then the edge state), and what a reader refuses (`datastore_record_newer`, `datastore_record_invalid`). `schemas/datastore-record.schema.json`; `vectors/datastore.json` generated by `tools/gen_datastore_vectors.mjs` from `conformance/datastore.mjs`, checked by the conformance run and by both SDKs. Additive: nothing on the wire between a runtime and AirPrompter changes.

### 0.3.4 — a slot variable carries a default and names who fills it; the heartbeat names what a runtime can fill (SDKs 0.2.12)
- `slots[].variables[].default` (optional; a string, 1–4096 characters): the text rendered when neither the call site nor a source the application registered (`docs/variables.md`) supplies a value. Only on an optional `operator` variable — the schema refuses one elsewhere (`if`/`then`; three refused examples pin it), and a runtime ignores one there. Applied by `renderTemplate` / `render_template` as the last resort, so golden and client renders agree; the hosted run route applies it once the service speaks 0.3.4. In the digest input when present; a runtime treats a JSON `null` as unset, the schema refuses one.
- `slots[].variables[].source` (optional; `caller` | `runtime`): who the author expects to fill the variable — the code that renders, or a source the application registers. In the digest input when present. A client runtime does not act on it (the text says what a render needs); a managed client fills a `source: runtime` variable from its registered source before the run is posted, required or not, since the catalogue has no text to scan.
- The heartbeat's `catalog.variables` (optional; names only, never values; ≤ 256, unique): the variable names this instance can fill from the application's own sources. A runtime sends it only once the release it serves was sealed at protocol ≥ 0.3.4 (`protocolAtLeast` / `protocol_at_least`): a service at 0.3.3 refuses the whole heartbeat over an unknown key, and a refused heartbeat is worse than an unreported name. Past that gate it is always sent (SDKs 0.2.13): an empty list is a report — "I fill nothing" — and the service counts only reporting instances when it says "filled on X of Y". With the service's 0.3.4 release the seal warns when a `source: runtime` variable is filled by no live instance of the environment, before the promotion rather than after.
- `canonical-json.md`: `variables[{ name, required, trust, default (only when present), source (only when present) }]` — a slot without them keeps its digest. Reference, TypeScript and Python agree; a trust vector seals both. Additive: a 0.3.3 runtime verifies a 0.3.4 manifest and renders a defaulted variable empty. Examples and every vector regenerated at 0.3.4.
- The hosted slots catalogue (`openapi.yaml`) carries `default` and `source` on each declared variable. `airprompter dev` front matter: `name=default`, `name~` (source: runtime), `name!~` / `name?~`, `name~=default`; the name is checked against the grammar, and an empty default is refused.

### 0.3.3 — the manifest answer names the edge pointer; a puller polls the CDN (SDKs 0.2.8, 0.2.9)
- `GET …/manifest` carries `x-agent-edge-pointer-url` on `200` and `304`: the target's `generation.json` behind the CDN, the same URL the heartbeat has always returned as `edgePointerUrl`. A puller — which never heartbeats — learns it from its first pull. Additive; a deployment without an edge omits it.
- SDKs 0.2.8: `pullBundle` / `pull_bundle` read the pointer first when the caller hands back `edge` (the URL and two ETags) from the last result — a 304, or a generation the caller already holds, is `{ status: "unchanged", via: "pointer" }` and the origin is never called; only a moved pointer reaches the API, and that read is conditional (`If-None-Match`), so an unmoved origin is `unchanged` via `origin` instead of the old `unavailable http_304`. `skipPointer` reads the origin at once (a nudge, an operator). `nextPullDelayMs` / `next_pull_delay_ms` doubles the interval while nothing changes, to a cap (five minutes by default), and snaps back on any change, refusal or outage. Steady state per puller: one CDN 304 per interval, zero API requests. 0.2.9 (the review of 0.2.8) adds three rules that keep the unsigned pointer honest: it is believed for `maxPointerAgeMs` (one hour) after the origin last answered, then the origin is read once (a pinned or unwritten pointer can hide a promotion at most that long); nothing in the edge state advances past an answer the origin did not confirm; a CDN outage or a malformed pointer falls through to the origin. `docs/change-notification.md` sets out the optional nudge on a channel the customer owns.

### 0.3.2 — a workflow step carries its prompt version's inference settings (SDKs 0.2.7)
- The hosted slots catalogue (`GET /v1/agents/{agentId}/targets/{target}/slots`, `openapi.yaml`) names each slot's `inference` block and each step's: a client can see what a hosted run will use. `ManagedSlot` carries it. The example manifest and the trust vectors seal blocks their models take (a reasoning model: an effort and a cap; Claude: a temperature, a cap, stops).
- SDKs 0.2.7, second pass: the AI SDK middleware writes the cap as `maxTokens` for AI SDK 4 (`middlewareVersion: "v1"`, or call options that carry `mode` / `inputFormat`) and `maxOutputTokens` for AI SDK 5+; under AI SDK 4 `transformParams` names no model, so the release-model rule cannot apply there. `attribute()` takes a workflow step in TypeScript too (its step id is the tag, its run reference's arm the arm). Python hands out a plain copy of the block (`copy_inference`) and keeps its own.
- `slots[].steps[].inference` (optional; the same block as `slots[].inference`, digest-bound when present): a workflow's step runs with the settings ITS prompt version declared, sealed with the step — a prompt pinned directly and the same prompt as a workflow step run with the same settings, and the release digest covers both. `canonical-json.md` now lists `goldenSet` and `inference` in the digest input (both were projected since they existed; the list had not been updated). Additive: a 0.3.1 runtime verifies a 0.3.2 manifest and ignores the step block. Examples and the trust vectors regenerated.
- SDKs 0.2.7 (found by the review of 0.2.6): the release's settings go only on a call to the release's model — a call site that names another model gets its own parameters and `wrap_inference_model_mismatch` in the log, since settings sealed for one model are refused by another (Anthropic Messages takes one of `temperature` / `top_p`, and none beside `thinking`; OpenAI reasoning models take neither); on Messages the wrapper sends `temperature` alone when the slot carries both, and neither beside a `thinking` block (`wrap_inference_unsupported` names the setting and the reason); a Responses `reasoning` object is merged (`effort` set, the caller's `summary` kept), not replaced; the Python `attribute()` scope carries the settings (it had projected them away, so every explicit scope ran with defaults); workflow steps carry and apply their step's settings; golden-set invocations carry `inference` so the activation gate samples as production does; the AI SDK middleware applies them through `transformParams`; `litellm_inference(rendered)` returns the keyword arguments for a LiteLLM call; `apply_inference` is exported from the Python package roots and `applyInference` from `@airprompter/agent-sdk`; a JSON `null` in the block is treated as absent by every implementation (the digest projection agrees across the reference, TypeScript and Python); a call-site value the wrapper cannot compare no longer abandons the whole application. The "accepted and ignored" wording in `compatible-endpoints.md` stands: the hosted endpoints use the release's settings and ignore the caller's.

### 0.3.1 — a slot carries its inference settings (SDKs 0.2.6)
- `slots[].inference` (optional; `temperatureMilli`, `topPBps`, `maxOutputTokens`, `stopSequences`, `reasoningEffort` — integers only, per canonical-json.md; 200 is 0.2, 9000 is 0.9): how the model is called for the slot, as the prompt VERSION declared it in AirPrompter, sealed into the release digest when present and carried to every runtime. The provider wrappers and the hosted endpoints apply them; a caller's own value for the same parameter is refused (the release owns it — `compatible-endpoints.md`). Additive: a 0.3.0 runtime verifies a 0.3.1 manifest (same major) and ignores the block. Examples and the trust vectors regenerated at 0.3.1.
- SDKs 0.2.6 apply them: `Rendered.inference` carries the slot's block; `wrap(client)` puts the release's values on the outgoing OpenAI chat / Responses / Anthropic Messages call (`temperature`, `top_p`, `max_completion_tokens` / `max_output_tokens` / `max_tokens`, `stop` / `stop_sequences`, `reasoning_effort` / `reasoning.effort`), replaces a call site's differing value and logs `wrap_inference_overridden` once per call, and logs `wrap_inference_unsupported` for a setting the request shape cannot carry (a stop sequence on Responses, a reasoning effort on Messages). `applyInference` / `apply_inference` is exported for instrumentation that calls providers itself. The Python agent's protocol constant is core's (a second copy had drifted a bump behind).

### The fleet pattern: your store carries the release, your runtimes apply it (SDKs 0.2.5)
- `pullBundle()` (`pull_bundle`) in `agent-sync`: one pull with no store — fetch, verify the chain, seal to the fleet's distribution key — for a puller job that writes releases into a database, a bucket or a config entry; `airprompter pull` is the same with files. `fetchRoot` is required in practice with a pinned key (a pinned key names the root, not the signing keys) and the doc says so; a root that does not descend from the trusted one is `root_refused`; `minimumGeneration` reports a control plane answering below what the caller holds as `generation_rollback` instead of writing a quiet extra row.
- `applyBundle()` (`apply_bundle`) on the facade, and a top-level `distributionKey` option: a runtime that boots from the newest row and hands the next row over when the generation rises. The same chain and the same rules as a vendored bundle — verified before a byte is staged, the models the application declared gate it as they gate a release over the air, never below the held generation, held back after a local rollback, the apply policy decides — and one pass over the store at a time with `syncNow`. Returns a `BundleOutcome` (`activated` · `staged` · `unchanged` · `held_back` · `refused` with the reason); never throws on a bad bundle.
- Two fixes to the shared bundle path, found by the review: a bundle handed to a host with nothing active was staged and its generation recorded in `store.json` BEFORE its signature was checked, so a forged row (sealed to the fleet's public key, which is no secret) could leave a fresh runtime refusing every legitimate release below the forged generation — now the chain runs before a byte is staged in both branches; and a first release staged under `unlock_required` counted as "nothing held", so a bundle at that generation activated around the unlock — now it is a held generation (`unchanged`), and the unlock stays the customer's act.
- `@airprompter/agent-sdk`'s publish size budget is 220 KB (was 200); the facade grew by the bundle path. No protocol change.

### A first release staged under unlock_required starts the host (SDKs 0.2.4)
- `start()` refused (`no_verified_release`, "the sync ended staged … without a release") when the only release the control plane had for a target was staged under `unlock_required` — the ordinary shape of a first production release. The unlock is the customer's to give (T9), and a process that refuses to start can never give it. Both SDKs now start with nothing to serve: `generation` 0, `applyState` `awaiting_unlock` with the staged generation, `healthz` failing on `no_verified_release`, the `onStaged` hook called, heartbeats reporting `{ active: 0, staged: N }`, sync continuing; `prompt()` refuses with the staged generation named until `unlock()`, the window, or the hook activates it. A restart on a store whose active slot is unusable and whose other slot is staged starts the same way instead of refusing — the staged slot is still never served as a fallback. Logged `awaiting_first_unlock`. No protocol change.

### The pinned root is scoped to the hosted environment, not the app's target (SDKs 0.2.3, CLI)
- `trust-chain.md` has always said the pinned root is "one public JWK per hosted environment" and root metadata's `environment` is "the hosted environment this root governs". The SDKs built the trusted root from the pinned key with the app's **target** instead, so a `dev` or `staging` target on the public service — or any target other than `dev` on AirPrompter's dev deployment — refused the fetched root document (`root_scope_mismatch`, silently) and then every manifest (`unknown_signing_key`). `root: { pinned, hostedEnvironment }` (`hosted_environment` in Python) names the deployment the key belongs to, default `prod`; the CLI takes `--hosted-environment`; `airprompter dev` scopes its embedded daemon and its printed hint to the environment it serves. Regression tests in both SDKs. No protocol change.

### The managed-mode client picks its experiment by tag (SDKs 0.2.2)
- `/slots` lists `experiments[]` (each with its `tag`, salt, subject key and arms) beside the legacy `experiment`; `ManagedAgent.experimentFor(tag)` / `experiment_for(tag)` picks the slot's experiment, and a run hashes the subject with THAT salt — two prompts under test split independently in hosted mode as they do in client mode. A slot outside every experiment sends no hash; the legacy single `experiment` still covers every slot. No protocol change.

### The SDK reports the version that shipped (SDKs 0.2.1)
- `SDK_VERSION` had stayed at 0.1.0 through the 0.1.1 and 0.2.0 releases, so every heartbeat, store.json writer and OTel scope named a version that never shipped. Now 0.2.1 and pinned to the package version by `packageSplit.test.ts` / `test_package_split.py`; the Python `agent` package reads core's one constant; both OTel bridges default their scope version to it. No protocol change.

### One experiment per prompt (S16, AIR-1986) — protocol minor, 0.3.0
- `manifest.schema.json`: `payload.experiments[]` (1–32, each with a required `tag`, own salt, arms, ramp) beside the legacy `payload.experiment`, never both (`not: required [experiment, experiments]`); `experiment.tag` (optional on the legacy shape); `disable scope: "arm"` gains `experimentId`. Example `manifest.experiments.json` (two splits, the second against another prompt under the same key — D79); refused: the two shapes together, an entry without its tag.
- trust-chain M15 `experiment_conflict` (also in the heartbeat's refusal enum): never both keys, every entry names a slot of the release once, an arm's overrides name that slot only, an arm-scoped disable names its experiment. M9–M12 and M14 run over every experiment. Reference verifier in `conformance/trust.mjs`.
- `assignment-hash.md` › Per-prompt experiments: `experiment(tag)` picks the entry by tag (else the legacy one), assigns on that experiment's salt; a slot outside every experiment is arm `none`; the legacy shape is read unchanged and written only while a fleet has not reported 0.3. `vectors/assignment.json › perTag`: three subjects across two experiments, three refused shapes. `vectors/manifest-verify.json`: a verifying `experiments[]` manifest and four M15 refusals.
- Version 0.3.0 across `VERSION`, `openapi.yaml`, examples and vectors.
- SDK (TypeScript and Python, 0.2.0 in lockstep): `experimentsOf` / `experimentForTag` / `experimentConflict` in core (`experiments_of` / `experiment_for_tag` / `experiment_conflict`); the resolver decides each slot by its own experiment (own salt, arms, ramp); `disable scope: "arm"` keyed by `experimentId`; `AgentStatus.ramps` (one per experiment, with `tag`) beside `ramp` (the first); the heartbeat's `disabled.arms` flattens every experiment's. The legacy single `experiment` still reads as before. Vectors `sdk-typescript/test/perPromptExperiments.test.ts`, `sdk-python/tests/test_per_prompt_experiments.py`; the conformance harness gains `experimentForTag` / `experimentConflict` and the `assignment-per-tag` section; both adapters pass 245/245.

### The signed ramp plan (S9, AIR-1977) — protocol minor
- `manifest.schema.json`: `experiment.ramp: [{ notBefore, weightBps[] }]` (optional, 1–8 steps); `disable` gains `scope: "arm"` with `arm`. trust-chain M14 `ramp_invalid` (also in the heartbeat's refusal enum); the heartbeat's `disabled` block gains `arms`. Example manifest carries a plan; refused examples for an arm-disable without its arm and a step with one weight.
- `assignment-hash.md` › The ramp plan: the walk (the last step whose `notBefore` ≤ now, on the host's clock; steps ≥ 1 h apart; one weight per arm summing to 10000), the retreat (`disable scope: "arm"` hands an arm's share to the first live arm in manifest order; every arm disabled is a Freeze; an unknown arm changes nothing), no `reweight`. `vectors/ramp.json` from `tools/gen_ramp_vectors.py` (an independent implementation): the walk, two skewed hosts, the retreat, every refused plan; the conformance run mirrors it.
- SDK (TypeScript and Python): `validateRamp` / `rampWeightsAt` / `effectiveArms` in the assignment module; the runtime walks the plan at every render with no check-in, `AgentStatus.ramp`, `disabled.arms`; the retreat is honoured from any verified envelope (S3/S4). Vectors `sdk-typescript/test/ramp.test.ts`, `sdk-python/tests/test_ramp.py`.
- docs: trust-chain › "The ramp plan is what users will see", change-control › 5b, threat-model row.

### store.json joins the protocol with an N/N-1 rule (S8, AIR-1976)
- `schemas/store.schema.json` + `store-format.md`: `store.json` is a cross-package contract. Format 2 adds `writer { name, version }` and carries the S4 `applyPolicyPin`; format 1 (0.2.0–0.2.5) is still read. A reader at format N accepts N and N-1, writes N, migrates an N-1 file forward on its first write (never on open — the rollback window), and refuses N+1 with `store_newer` naming the writer. Examples `store.v1.json` / `store.v2.json`; refused: a format-3 file, a format-2 file without its writer, a free-form member.
- SDK (TypeScript and Python): `STORE_FORMAT_VERSION = 2`, `STORE_FORMATS_READ = {1, 2}`, `StoreError("store_newer", …, detail = the writer)`, `AgentStartError("store_newer")`; `StoreHooks.writer` — the SDK names itself, the daemon names itself through `sdk`, the CLI names itself. `SDK_VERSION` moves to `protocol/version.ts` (still exported from the package root).
- Vectors: `sdk-typescript/test/storeFormat.test.ts`, `sdk-python/tests/test_store_format.py` (N-1 read + first-write migration, N as written, a fresh store at N, N+1 refused naming the writer, the start error).

### Vendored bundles at boot and in git (S7, AIR-1975)
- SDK (TypeScript and Python): with a store already serving, a vendored bundle whose generation is above the host's is verified through the same chain as OTA and staged, and the host's apply policy decides (`vendored_bundle_staged` / `vendored_bundle_activated`); the held generation changes nothing; an older one is refused with `vendored_bundle_refused: generation_rollback` and the sentence naming `airprompter rollback`; a tampered or expired newer one is refused. With nothing held the bundle is the fallback as before.
- CLI: `airprompter diff <bundle> --against <other>` compares two update files with no store and names a backward one; `airprompter apply` of an older file says the sentence and carries `bundleGeneration` / `heldGeneration`.
- docs/change-control.md › 7 "Bundles in git" (the CI recipe; readers of a bundle in a database column hold the distribution key). Vectors: `sdk-typescript/test/vendored.test.ts`, `sdk-python/tests/test_vendored.py`, `cli/test/cli.test.ts`. No wire change.

### The disk budget is a published invariant (S6, AIR-1974)
- `spool-format.md` draft 2: `tree ≤ budget + (writers × 1 MiB open) + quarantine cap + exported cap`. Acknowledged segments are deleted on `2xx` (no `sent/`; `.last-upload` stamps the last one); `quarantine/` and `exported/` are capped at 10 MiB each, oldest first; an `.open` segment untouched for an hour is closed as abandoned and uploaded; `instanceId` is per process (the store's id stays store.json's identity) and the `runRef` key is derived from the store's id, so run references parse across a host's workers.
- Daemon socket: `hello.storeId` (additive). Uploader status: `tree`, `reclaimedSegments`, `capEvictedFiles`; `SpoolUploader.tree()` / `bound(writers)`. The runtime closes a passed minute's windows on a spool timer (`SpoolWriter.closeStaleWindows`).
- CLI: `airprompter telemetry verify --budget <bytes> --sink-absent [--writers N] [--quarantine-cap <bytes>]` — the customer's proof, exit 0 when the invariant holds; `status` reads `.last-upload`; `export-telemetry` holds `exported/` under its cap.
- Vectors: `sdk-typescript/test/budgetInvariant.test.ts`, `sdk-python/tests/test_budget_invariant.py`, `cli/test/cli.test.ts` "S6". No wire change to manifests or heartbeats.

### Telemetry without a daemon (S5, AIR-1973)
- SDK (TypeScript and Python): a resident host with no daemon runs the spool uploader in-process — the same `SpoolUploader` the daemon runs, on a timer off the request path, under the runtime's own grant; past the budget the oldest segments are dropped and counted. `AgentStatus.upload`, `uploadNow()` / `upload_now()`, `telemetry.upload: false` / `TelemetryOptions(upload=False)`. The daemon starts its runtime with the uploader off and keeps running the host's own.
- Serverless: `invoke()` flushes the invocation's rows before it returns; `telemetry.flush: "background"` / `TelemetryOptions(flush="background")` is the documented opt-out.
- Python parity: `airprompter_agent.telemetry.uploader` (`validate_spool_row`, `inspect_segment`, `post_segment`, `SpoolUploader`), `request_upload_grant()`, `flush_telemetry()`, the heartbeat's grant taken; the fake control plane issues grants and fakes the bucket.
- docs/telemetry.md › "Telemetry without a daemon" (the blast radius of a grant held by an application host). No wire change; vectors unchanged.

### The apply policy is the customer's (S4, AIR-1972)
- `trust-chain.md` M13: the directive kinds a runtime honours are a closed set (`disable`, `request_unlock`); any other kind refuses the whole manifest — `directive_unknown`, a new refusal code in `heartbeat.schema.json` — before a payload is fetched. Vectors in `vectors/manifest-verify.json` ("a directive of a kind the runtime does not honour…", "the two kinds the runtime honours verify"); the reference verifier checks it.
- `heartbeat.schema.json` request: `applyPolicy { effective, source }` (optional, additive) — what the host runs under and where it comes from (`local` / `pinned` / `operator` / `manifest`), so the fleet view can say the console's setting is advisory on a pinned host. Example `heartbeat.request.json` carries it.
- SDK (TypeScript and Python): `store.json` gains `applyPolicyPin { value, source, generation, setAt }`. The first verified manifest pins the host's policy (trust-on-first-use); a later manifest may tighten it (`apply_policy_tightened`) and never loosen it (`apply_policy_manifest_advisory`, once per generation); `setApplyPolicy(value, { by })` / `set_apply_policy` is the operator's act (`apply_policy_set`). `AgentStatus.applyPolicy`. The process's `apply.policy` only adds strictness.
- CLI: `airprompter policy show | set auto|unlock_required [--by …]` (host-wide through the daemon when one runs); `airprompter apply` honours the pin (the update file's value pins or tightens, never loosens); `airprompter status` prints the pin. Daemon socket: `policy` op, `policy` event, `applyPolicy` on `slot` and `status`.
- `trust-chain.md` › "The apply policy is the customer's"; threat-model rows; change-control.md.

### The pointer never extends trust (S3, AIR-1971)
- `heartbeat.schema.json` response: `latestGeneration` (optional, additive) — the environment's current generation as the origin knows it. A runtime whose edge pointer says less marks the pointer behind, skips it on its next pass and fetches the signed manifest directly. Example `heartbeat.response.json` carries it.
- Sync loop (TypeScript and Python): `pointer_unchanged` is a distinct outcome from `unchanged`. The edge pointer's silence never renews the lease; a signed manifest (activated / staged / held back / same generation) or the origin's authenticated answer (manifest `304`, heartbeat `200`) does. `syncOnce({ skipPointer })`.
- Daemon socket: the `slot` answer carries `leaseExpiresAt`; a new `lease` event broadcasts every renewal; an attached SDK adopts the daemon's lease and never counts the socket as contact. `AirPrompterAgent.onContact(listener)`.
- `trust-chain.md` › "The pointer never extends trust"; threat-model row with its vectors (`sdk-typescript/test/pointer.test.ts`, `sdk-python/tests/test_agent.py`).

### SDK — the spool never throws on the request path; the ports and the testing kit (S2, AIR-1970)
- TypeScript: `FsPort` / `ClockPort` / `FetchPort` in `protocol/ports.ts`; `DirectorySink`, `SlotStore` and `SpoolUploader` take an `fs` (the Node port by default). The sink never throws: filesystem failures are counted on `sink.faults` by code and the rows it could not keep are reported as one `dropped` row when a write succeeds again; an unsynced segment stays `.open` for recovery; a file a sibling took away is skipped by the writer's sweep and the uploader's (`uploader.fsFaults`). `AirPrompterAgent.start({ fs })` passes the port through. `src/testing/`: `MemoryFs`, `FakeClock`, and the fake registry moved out of the tests. `PROTOCOL_VERSION` lives in `protocol/version.ts`.
- Python: `airprompter_agent.ports` (`FsPort`, `OsFs`, `fs_failure_code`), `DirectorySink(..., fs=)` with the same never-raise rule and `faults`, and `airprompter_agent.testing` (`MemoryFs`, `FakeClock`).
- spool-format.md: the writer-fault paragraph. No wire change; vectors unchanged.

### SDK — error and sink identity as data (S1, AIR-1969)
- TypeScript: every SDK error sets `name` and carries a `code`; `isStoreError`, `isDaemonError`, `isAgentStartError`, `isManagedRunError`, `isPayloadDecryptError` and `errorNamed` replace `instanceof`, so an error from a duplicated copy of the package is still recognised. `SpoolSink` gains `kind` and optional `drain()` / `depth()`; the runtime branches on those. `PayloadDecryptError` gains `code: "payload_decrypt_failed"`. A source pin refuses `instanceof` on any SDK class in the SDK and the CLI.
- Python: `SpoolSink.kind` (`"memory"` / `"directory"`, `"custom"` on the base); the runtime reads `drain` / `depth` by capability.
- No wire change; vectors unchanged.

- **Golden sets before activation and the customer-side judge** (AIR-1964,
  T34, 5-D / D63): golden-sets.md. A manifest slot (or arm override) may
  carry `goldenSet: { setId, cases, contentHash, byteLength, minPassBps }`
  — in the release digest input only when present, like `outputChecks`;
  `contentHash` names a payload (`schemas/golden-set.schema.json`: 1–50
  cases, each variables plus 1–8 expectations in the output-check grammar)
  fetched, verified, stored and bundled like any other. On stage the
  runtime renders every case, asks the customer's model through the call
  the application supplied, evaluates the expectations, writes `goldenPass`
  per case on the arm's window (reserved in the feedback catalogue: refused
  from `ap.feedback()` and from `custom`) and leaves a release below its
  floor staged under `auto` as under `unlock_required`. `airprompter verify
  --golden` / `apply --golden` run the same cases offline from a bundle
  (`--run <command>` per case or `--outputs <file>`). `ap.judge(runRef,
  output, rubric, invoke)` runs a criteria rubric (the prompt's `## Success
  criteria`, the protection lens, `helpfulness`, or the customer's) on the
  customer's model and files only `judgeScore` / `flagged`. Two new trust
  vectors; two new feedback vectors; the manifest and telemetry-window
  schemas describe the new members.

- **Air-gapped update files and the spool over a file** (AIR-1946, T16,
  D33 / §6.3): the platform builds the same `.apbundle` `pull` writes —
  promoted manifest, payloads, the environment's root document — sealed
  to the environment's registered distribution key, with a `notAfter` 90
  days out by default (365 at most); `verify` and `apply` print
  `daysLeft` / `expiringSoon` and warn inside the last 30 days, and a
  runtime starting from a vendored bundle that close logs
  `vendored_bundle_expiring_soon`. `pull --not-after-days` now defaults
  to 90 to match. `airprompter export-telemetry` packs the spool's closed
  segments into an `airprompter-telemetry-export` document (spool-format.md
  › The spool over a file) and `import-telemetry` uploads it through the
  ordinary heartbeat + grant path, one grant per instance, idempotent by
  key. No wire change on the control plane.

- **Provider-compatible endpoints** (AIR-1962, T32, D64 / §11.2):
  compatible-endpoints.md. The OpenAI Chat Completions and Responses shapes
  under `/v1/agents/{agentId}/openai/…` and the Anthropic Messages shape
  under `/v1/agents/{agentId}/anthropic/v1/messages`, on the run URL, with
  the run key (the target is the key's own) and `model: "slot:<tag>"`. The
  release's template is the system prompt; the one user turn goes into the
  prompt's end-user variable; the other declared variables, the sticky
  subject, the idempotency key and the step ride on an `airprompter`
  extension. Metering, records, retention and judge sampling are `/run`'s
  own; the answer is the provider's shape (JSON or its own stream events)
  with `X-AirPrompter-RunRef` and an `airprompter: { runId, runRef }` field;
  every refusal is the provider's error shape with the AirPrompter code
  beside it. Three OpenAPI paths and their schemas.

- **Reference spool writers** (AIR-1963, T33, D66): `examples/spool-writer/`
  — a dependency-free writer in TypeScript and in Python that a team
  instrumenting a provider SDK themselves can start from; both pass
  `vectors/spool.json` under the conformance runner, filesystem rules
  included. spool-format.md points at them. No wire change.

- **Feedback on the hosted surface** (AIR-1960, T30, 5-F / D63): `POST
  /v1/agents/{agentId}/targets/{target}/feedback` on the run URL — the bare
  HTTP form of `ap.feedback(runRef, signals)` for hosted runs, under the
  run key; the `runRef` must verify and name the key's agent and target;
  signals go through `feedback-signals.schema.json` and land as
  `outcomes[signal] += {n, sum}` on the run's arm window in the minute they
  are filed (late arrival allowed). `ManagedAgent.feedback()` in both SDKs.
  Hosted runs now write their own `measured` windows on the serving side,
  so a hosted arm reads exactly like a client arm.

- **Declared output checks** (AIR-1959, T29, 5-E / D63): checks.md. A slot
  may carry `outputChecks` — `json_schema` (a documented JSON Schema
  subset), `enum` (a string at a dotted path), `length` (an output-token
  band; the provider's count when reported, else `ceil(UTF-8 bytes / 4)`),
  `must_match` / `must_not_match` (RE2-class patterns only: no
  backreferences, lookaround, possessive/atomic groups or nested
  quantifiers; ≤ 256 chars; an output over 64 KiB fails closed). Enabled
  checks travel on the pin sorted by name and are part of the release
  digest input when present (canonical-json.md). Both SDKs evaluate them
  inside `observe()` on the host and count `checks.passed` / `checks.failed`
  on the run's window (the counters spool-format.md already carried); the
  text never leaves. New `vectors/checks.json` and the reference
  `conformance/checks.mjs`; the manifest schema gains `$defs/outputCheck`.

- **Model catalog** (AIR-1945, T15, design §7): a slot may carry
  `modelRequired: true` — part of the release digest input only when true
  (canonical-json.md; every earlier digest unchanged; new manifest-verify
  vector "a slot whose model is required", regenerated with real
  signatures). A runtime whose declared catalog (`models` at start) lacks a
  required model refuses the release locally: heartbeat `refusal:
  model_unavailable` (the one refusal after the chain verified,
  trust-chain.md) with the additive `unavailableModels` list; the active
  release keeps serving. Both SDKs implement it; a runtime that declared no
  models is never refused over one.

- daemon-socket.md draft 2 (AIR-1956, T26 P4): the uploader. New op
  `upload` (one pass now); `status` gains an `upload` block and `healthz`
  gains `spoolDepth`, `lastUploadAt`, `backoffUntil`; the rule that a
  grant is per instance prefix and a daemon holds one per writer, obtained
  by a heartbeat naming that writer (`sdk.name: airprompterd`); rows
  validated against `spool-rows.schema.json` and the file name's
  `instanceId` before upload, a failing segment quarantined whole; the
  host budget enforced across writers with the daemon's own `dropped`
  row. spool-format.md says the same from the writer's side and names the
  serverless flush. No schema change.

- `vectors/canonical-json.json` (AIR-1947): four cases an encoder in a
  second language can get wrong — astral keys sort by UTF-16 code units
  (U+1F600 before U+FF5E), U+2028 / U+2029 / DEL / C1 controls emitted
  raw, keys with escapes sorted by their code units rather than their
  escaped text, integers at the safe boundary — and a negative unsafe
  integer in `refused`. The Python SDK (`sdk-python/`) passes every vector
  the TypeScript SDK passes; a store one SDK writes opens in the other.

- spool-format.md (AIR-1941): the serverless 256 KiB memory buffer and its
  `dropped` row; the host budget's `dropped` row is written at once as its
  own closed segment; the OpenTelemetry GenAI field mapping (D24) and the
  `sdk` writer tag as an ingest dimension (D66). No schema change: the
  `dropped` row was already `spool-rows.schema.json`.

- **Heartbeat is shipped** (AIR-1939): `POST /v1/agents/{agentId}/targets/{target}/heartbeat`
  on the Agent key with `agent.telemetry.write`. `heartbeat.schema.json`
  gains additive request fields — `instanceClass` (resident | ephemeral,
  D57), `heartbeatIntervalSeconds` (the runtime's intended cadence),
  `unlockRequestsSeen` (release digests of the open `request_unlock`
  directives the instance has surfaced), `disabled` (what it refuses under
  a Freeze) — and additive response fields `heartbeatIntervalSeconds` (the
  clamped cadence to adopt) and `expiresAt` (three intervals on). The
  upload grant stays absent until AIR-1942. Per key, 500 live instances
  per environment; the 501st is `403 instance_cap_reached`.
- `manifest.schema.json`: optional `unlockWindow` on the payload — the
  console's update window (IANA zone, HH:MM start/end, optional days),
  present only with `unlock_required`, advisory: a runtime's local
  `apply.window` wins and the local side is never looser (D33).
- Directive precedence stated for runtimes: a `disable` (Freeze) or a
  `request_unlock` on any manifest whose envelope verifies (signature,
  scope, generation not below the stored one) is honoured **before** the
  apply decision — a frozen fleet stops rendering even when the manifest
  is left staged, held back, or already held.

- `openapi.yaml`: the run route is **shipped** (AIR-1949) with its final
  shape — `RunRequest` gains `stream`, `stepId`, `maxOutputTokens`,
  `metadata`; `RunResponse` gains `runId`, `generation`, `priceMicros`,
  `priceBookRevision`, `stopReason`, `source`, `metadata`, and usage names
  its cache-read field `cachedInputTokens`; the SSE framing and the edge's
  60 s silence bound are stated on the route; `503` added. New
  `GET /v1/agents/{agentId}/targets/{target}/slots` (AIR-1953): the hosted
  catalogue a run key reads — tags, variables, step ids, the experiment's
  salt and arms — so `subjectHash` is computed exactly as client mode does.

- `daemon-socket.md` (draft 1): the local socket between `airprompterd`
  and SDK processes — path and mode, newline-JSON framing, `hello` /
  `slot` / `status` / `sync` / `unlock` / `rollback` / `healthz`,
  `generation` and `shutdown` events, `GET /healthz` over the same
  socket, and the in-process fallback. No schema change; tagged with the
  spool-upload half (P4).

## 0.2.5 — 2026-09-12 (tag `protocol/v0.2.5`)

- Spool conformance vectors (`vectors/spool.json`: latency bucket index,
  minute formatting, segment naming, rotation at the minute and at 1 MiB,
  minute-window aggregation) and feedback vectors (`vectors/feedback.json`:
  the catalogue normalised into window outcomes, with every rejection
  reason), both generated by `tools/gen_spool_vectors.py` and byte-diffed
  in CI. `schemas/spool-rows.schema.json` defines the `refusal` and
  `dropped` rows spool-format.md described in prose.
- `telemetry-window` `count` may be 0: a window that carries only feedback
  filed against runs from an earlier minute (feedback never counts as a
  run and adds no latency).
- `feedback-signals` `custom` names may not shadow a catalogue signal
  (`propertyNames.not.enum`).
- spool-format.md: `latencyMs.sum` rounds half up; feedback rides on the
  run's `status: ok` window.

## 0.2.4 — 2026-09-12 (tag `protocol/v0.2.4`)

- OpenAPI: the manifest and payload routes are **shipped** by the hosted
  service (AIR-1936). Manifest `ETag` is the sha256 of the stored envelope
  (a rollback is a new envelope even when it names an older release), both
  answers carry `x-agent-generation`, and the long poll holds only while
  the caller already has the current envelope. Payload responses carry
  `x-content-hash`; the presigned redirect is minted only after the bytes
  were verified. No schema change.

## 0.2.3 — 2026-09-12 (tag `protocol/v0.2.3`)

- `protocol/VERSION` is the one source of the version: the generators read
  it, so examples and vectors carry the tag's version (0.2.1 and 0.2.2
  shipped examples still saying 0.2.0 — the hosted service's pin test
  caught it). CI refuses a protocol tag that does not match VERSION.

## 0.2.2 — 2026-09-12 (tag `protocol/v0.2.2`)

- trust-chain.md: timestamps compare as instants, never as strings; the
  reference verifier does the same. No schema change.

## 0.2.1 — 2026-09-12 (tag `protocol/v0.2.1`)

- `keyId` (manifest signatures, root metadata keys and roles, bundle
  `recipientKeyId`) is now *schema*-constrained to the lowercase hex
  thumbprint trust-chain.md already required; examples use real
  thumbprints. Breaking only for documents that used another id form,
  which no implementation has shipped.

## 0.2.0 — 2026-09-12 (tag `protocol/v0.2.0`)

Breaking for readers of `heartbeat.refusal` (new enum values); additive
otherwise. Schema `$id`s move to `/protocol/0.2/`.

- **Trust chain** (`trust-chain.md`): the verification order a runtime
  follows — root metadata R1–R5 (scope, key-id = thumbprint, rollback,
  root-role signatures against the *trusted* document, expiry) and
  manifest M1–M12 (root expiry, protocol major, listed signing key, key
  validity window, signature, threshold, scope, generation, payload
  presence, payload hash + length, countersign presence, countersign
  validity). `keyId` is now defined as the RFC 7638 thumbprint, not merely
  recommended. Expiry degrades: refusals apply to new manifests and the
  active release keeps serving.
- **Vectors** `vectors/manifest-verify.json`: 10 root cases + 30 manifest
  cases with real ES256 signatures (`tools/gen_trust_vectors.mjs`).
- **Heartbeat** `refusal` enum is now the full trust-chain vocabulary
  (17 values, was 9). The conformance runner checks every vector refusal
  is reportable.
- **Conformance**: `trust.mjs` reference verifier; CI verifies a freshly
  generated vector file as well as the committed one.

## 0.1.0 — 2026-09-12 (tag `protocol/v0.1.0`)

First pinned protocol. Pre-1.0: a minor bump may still change a schema
in a breaking way, and each entry says so.

- **Manifest** (`schemas/manifest.schema.json`): signed envelope with
  `payload`, `signatures[]`, `countersignatures[]`. Payload carries
  `protocol`, scope (`organizationId`, `agentId`, `target`), a strictly
  monotonic `generation`, `releaseDigest` / `previousReleaseDigest`,
  `leaseSeconds` + `onLeaseExpiry`, `applyPolicy`, `requireCountersign`,
  `slots[]` (exactly the release-digest projection), an optional
  `experiment` (arms with `releaseDigest` + slot `overrides`), and
  `directives[]` (`request_unlock`, `disable`). No prompt text, by
  `additionalProperties: false` everywhere.
- **Root metadata** (`schemas/key-set.schema.json`): TUF-shaped `signed`
  (`purpose`, `environment`, `version`, `expires`, `keys`, `roles.root`,
  `roles.targets`) + root signatures. Same shape for customer countersign
  keys.
- **Offline bundle** (`schemas/bundle.schema.json`): `apbundle` v1;
  HPKE (X25519 / HKDF-SHA256 / AES-256-GCM) to the target's distribution
  key by default, `scheme: none` for the `dev` opt-in; contents carry the
  manifest, the key-set(s), every referenced payload, and `notAfter`.
- **Heartbeat** (`schemas/heartbeat.schema.json`): request (instance,
  sync mode, generations, apply state + refusal code, storage protection,
  model catalog, lease, spool depth) and response (presigned S3 upload
  grant, `uploadIntervalSeconds`, `pollSeconds`, `retryAfterSeconds`,
  `edgePointerUrl`).
- **Edge pointer** (`schemas/edge-pointer.schema.json`).
- **OpenAPI** (`openapi.yaml`) for the five customer-v1 routes, each
  tagged with its delivery status and the ticket that ships it. A release
  is addressed by `(target, releaseDigest)`.
- **Sticky assignment** (`assignment-hash.md`, `vectors/assignment.json`):
  35 cases including boundary buckets, a zero-weight arm, unicode and
  untrimmed subjects; 5 refusals.
- **Examples** for every schema plus 16 refused documents; conformance
  also checks the rules the schema cannot express (digest reproduces from
  slots, arms' digests reproduce from overrides, countersign covers every
  arm, bundles carry every referenced payload and the bytes hash).
- **Conformance runner** (`conformance/run.mjs`) with reference
  implementations of canonical JSON, assignment and step ordering.

## Draft 1 — 2026-09-11

- Spool format: file layout, `window` / `refusal` / `dropped` rows, closing
  and rotation rules, third-party writers.
- Telemetry window schema, fixed latency bucket edges, feedback signal
  catalogue.
- Canonical JSON and the release digest; workflow step-tag scheme.
