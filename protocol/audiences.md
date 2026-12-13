# Audience targeting · protocol 0.4.x

An audience is either **All devices** (`{ "mode": "all" }`) or a condition tree (`{ "mode": "when", "when": … }`). Every SDK evaluates it locally against tags the application set. `matchesAudience` is the one predicate, and `validAudienceManifest` is where a manifest's selectors are checked. The same condition tree also picks a slot's variant (0.4.4, [Variant rules](#variant-rules)).

## Conditions

| Condition | True when |
| -- | -- |
| `{ "all": [ … ] }` | every item is true (1 to 16 items) |
| `{ "any": [ … ] }` | at least one item is true (1 to 16 items) |
| `{ "not": … }` | the item is false |
| `{ "key": "region", "is": "eu-west-1" }` | the tag equals the value |
| `{ "key": "roles", "contains": "admin" }` | the tag contains the value, which is not empty |
| `{ "key": "region", "in": ["eu-west-1", "eu-central-1"] }` | the tag equals one of 1 to 64 unique values |
| `{ "key": "age", "range": { "gte": 18, "lt": 65 } }` | the tag is a decimal in the half-open range; at least one bound, each a safe integer (magnitude at most 2^53 − 1). A fractional tag value is fine |

A leaf alone is depth 1 and each `all`, `any` or `not` adds one, so `all(any(not(leaf)))` is the deepest tree, depth 4. A tree holds at most 32 leaves. The schema pins the depth; the leaf count is `validAudienceManifest`'s.

A selector this reader cannot read loads and matches nothing, whatever sits around the part it cannot read, under `not` and `any` too. An experiment audience it cannot read takes arm `none`, and an observation captures no cohort. An unknown `audienceId` and a selector that differs from its observation stay refused.

A missing key is false for every leaf, and a `not` around that leaf is true. `range` reads the tag as a finite decimal, an optional minus sign then ASCII digits with an optional fraction. Anything else (a word, an empty value, an exponent, a leading plus or space, hexadecimal, `Infinity`, a non-ASCII digit) is false, not an error.

Matching is case sensitive and does not trim or normalize Unicode. Schema length limits count Unicode scalar values: 64 for keys and 256 for values. Unpaired UTF-16 surrogates are refused before matching so every SDK reaches the same decision.

`device_id is device-042` targets one device through the same editor used for regions and other arbitrary SDK tags. There is no separate group or single-target shape.

## Tags

The SDK accepts local tags at start, through `setTags` / `set_tags`, and on a prompt handle. Call tags override process tags. Each render captures an immutable local snapshot before awaiting variable sources. Values remain local: no observed values, value hashes, or device directory are registered.

Every heartbeat may register bounded tag key names and prompt tags with display names. Registration never contains tag values.

The operator supplies selector values in AirPrompter. These authored values are part of the signed rule and are visible to every recipient of the Agent/environment broadcast. They are not a device inventory. Every recipient verifies the release before evaluating the rule locally. A nonmatching recipient serves the promoted slot with arm `none`; a matching recipient enters the experiment's sticky allocation and signed ramp. Percentage applies within the matching audience. A single device receives the candidate deterministically only at 100% with instance allocation.

## Variant rules

Protocol 0.4.4, capability `variant_rules` (`capabilities.md`). A slot may carry `variants`: 1 to 16 rules, each `{ "variantId", "when", "pin" }`, and from 0.4.8 `segments` (› Segments › Segment rules). A team writes "customers tagged `plan in [enterprise, business]` get version 7, everyone else gets the released version", the rules are sealed into the signed release, and every SDK evaluates them in the customer's process against tags its code sets. Tag values never reach AirPrompter.

```json
{ "tag": "support.reply", "kind": "prompt", "versionId": "ver_5", "…": "…",
  "variants": [
    { "variantId": "enterprise", "when": { "key": "plan", "in": ["enterprise", "business"] }, "pin": { "tag": "support.reply", "kind": "prompt", "versionId": "ver_7", "…": "…" } },
    { "variantId": "young", "when": { "key": "age_band", "range": { "gte": 18, "lt": 25 } }, "pin": { "tag": "support.reply", "kind": "prompt", "versionId": "ver_9", "…": "…" } }
  ] }
```

- `variantId` matches `^[a-z0-9-]{1,32}$` and is unique within the slot. `default` is reserved: it names the slot's own pin, so it is never an id. A reader reads nothing else from it.
- `when` is a condition tree as above, with the same depth and leaf limits.
- `pin` is a slot entry of the slot's own `tag` and `kind`, shaped like an arm override, with no `variants` of its own. It may carry `requires`.
- Rules sit on top-level `slots` only: an arm override carries none, and neither does a variant's pin.
- A manifest whose any slot carries `variants` lists `variant_rules` in `requiredCapabilities`, so a reader that cannot read rules refuses the release instead of serving every segment the slot's own pin. Never `slot.requires`: skipping the slot would stop serving it.
- A manifest whose any rule carries `segments` (0.4.8) lists `segment_rules` in `requiredCapabilities` too, so a 0.4 reader without that capability (a third-party runtime) refuses the release by name, its directives still standing (› Segments › Segment rules). No SDK before 0.4.8 reads the 0.4 line: a 1.0.0-rc.* host refuses every 0.4 release at M2 (`protocol_unsupported`), before its directives, so not even a disable sealed now reaches it; upgrade hosts first.
- A writer never seals two rules on one slot that a run could both match: AirPrompter refuses an overlapping rule when it is written. So at most one rule matches a run, and the order of `variants` carries no meaning.

**Which pin a slot serves** (`resolveVariant(slot, tags)`, the same in both SDKs and in AirPrompter): evaluate every rule against the tags (`matchesAudience`; a missing key is false for every leaf). A rule whose `when` this reader cannot read (a later patch's operator, a tree past the limits, anything that is not a condition) matches nothing.

1. Exactly one rule matches: it serves its `pin`, unless the pin's `requires` names a capability this reader lacks; then the slot's own pin.
2. No rule matches: the slot's own pin, `variantId` `"default"`.
3. More than one rule matches: a writer's bug. The reader picks no winner: it serves the slot's own pin and logs `variant_rules_overlap` `{ tag, generation }` (the slot's tag, the release's generation) once per distinct `{ tag, generation }`, not once per run. A reader may cap how many it remembers.

**When it is read.** A run reads the merged tags `{ ...process tags (setTags / set_tags), ...RunInput.tags, ...the run's setTags }`, later winning, at each slot's first `place`, and keeps the result for the rest of the run: a tag set after a slot's first place never moves it, so two model calls in one run never get different variants. A tag set before a later slot's first place does reach that slot's rules (a classifier step can set `intent` for the reply that follows). A direct `ap.prompt(tag, { tags })` is a one-call run and behaves the same. Framework adapters evaluate no rule; they only fill `RunInput`.

**With an experiment.** AirPrompter refuses variants and a running experiment on the same slot until per-variant targeting ships. A reader that sees both resolves the variant first: a chosen variant serves its pin and the experiment does not apply to that slot in that run (arm `none`, bucket null), so the experiment's freeze (every arm disabled) does not stop it either; with `default` the experiment, and its freeze, apply as before. A slot or agent disable stops every run of the slot, variant or not.

**Payloads and the digest.** A variant's pin is a payload like a slot's: every walker that visits slots and arm overrides visits the servable variant pins too (`referencedPayloads`, required models, golden sets, the bundle a key may fetch), and a variant pin carrying `requires` is a position whose payload a store may go without, like a slot or an arm override (M9). `variants` enters the slot's digest input only when present, as carried, and a rule's `segments` with it only when present (`canonical-json.md`). Order carries no meaning but the digest covers the rules as carried, so a writer emits them in one fixed order, sorted by `variantId` in UTF-16 code-unit order, and reordering rules is not a new release. A variant pin a release does not hold serves the slot's own pin.

`vectors/variants.json` holds the cross-language cases (one match, no match, two matching rules, nested conditions, `in`, range bounds, missing tags, an unreadable rule beside a matching one, a pin with unmet `requires`, and segment rules: a run in a two-segment combination, a run Unknown in one attribute, a rule without `segments`); each answers the served `variantId` and version, the served rule's `segments` (null for the slot's own pin) and whether rules overlapped. `tools/gen_variant_vectors.mjs` writes the expected answers by hand.

## Segments

**Variables first.** Slots and variables are the default, and they need no segments. A variable holds a value that changes while the prompt stays the same, and the SDK fills it from the customer's own data. Segments are only for a group that needs a fundamentally different prompt: if a difference can be a variable, make it a variable. That different prompt is a segment rule (› Segment rules): a variant rule that names its segment combination. `by_segment` (› Choosing a value by segment) is an optional step after that, in the customer's code.

Protocol 0.4.8 (AIR-2694), capability `segments` (advisory, `capabilities.md`). A manifest may carry `payload.segments`: the environment's segment definitions, sealed into the release so every instance measures the same buckets. An **attribute** is a thing runs are split by, read from one tag (age, say); each **segment** is one bucket of it (35 to 54), and every attribute has one more, its Unknown, for a run the buckets do not place. Attributes can be demographics, system settings (a region, a plan, a client version), or anything that affects the business logic of how a prompt should be handled. A run is counted in one bucket per attribute, and its ids ride `audienceIds` beside the observation ids (› Observation and feedback). Tag values never leave the process, and no label is ever sealed.

```json
"segments": {
  "attributes": [
    { "key": "company_size", "match": "range", "unknownId": "aud_…",
      "buckets": [ { "id": "aud_…", "range": { "gte": 1, "lt": 11 } }, { "id": "aud_…", "range": { "gte": 1001 } } ] },
    { "key": "plan", "match": "values", "unknownId": "aud_…",
      "buckets": [ { "id": "aud_…", "values": ["enterprise"] }, { "id": "aud_…", "values": ["pro", "team"] } ] }
  ]
}
```

- 1 to 8 attributes, keys unique, each a tag key (as a leaf's `key`). One `match` per attribute: `values` or `range`.
- 1 to 16 buckets per attribute. A bucket is `{ id, values }` (1 to 64 unique values, each at most 256 characters, as `in`) or `{ id, range }` (`gte`, `lt` or both, safe integers, `gte` below `lt`), whichever its attribute's `match` names.
- Every bucket `id` and every `unknownId` matches `^aud_[A-Za-z0-9_-]{22}$` and is unique across the block. Labels stay with the service: they may be sensitive and they change, and renaming a segment must not be a new release.
- Buckets of one attribute never overlap: no value in two buckets, and no two ranges share a number. So the order of buckets is immaterial. A writer emits attributes by `key`, buckets by `id` and values sorted (UTF-16 code units), so reordering a definition is not a new release; a reader does not check the order.
- The block is at most 64 KiB of canonical JSON. A writer enforces it; a reader does not measure it.
- A writer keeps, for each slot tag, the attributes plus that tag's observations at most 8, so the cap on `audienceIds` (› Into `audienceIds`) never has to drop an id. A reader does not check it.
- More than 8 attributes is reserved for a later patch; a 0.4.8 reader measures none of such a block.
- A writer omits the block when there are no attributes. A reader takes `"segments": null` and `{ "attributes": [] }` as no block.
- The block is in the release digest (`canonical-json.md` › The digest input), so a change to segments alone is a new release. An arm's digest uses the manifest's block unchanged (`assignment-hash.md`).
- The block is optional and never in `requiredCapabilities` or a `requires`: a 0.4 reader without the `segments` capability ignores the member, never recomputes the digest, and serves the release as before, without measuring segments. (No SDK before 0.4.8 reads a 0.4 release at all.)

**What goes inside the block.** Only what changes bucketing, and a later patch adds such a member on the attribute, a bucket or a range, where a reader that does not know it measures that attribute as nothing rather than wrongly. Informational members (labels, catalog references, anything a reader may ignore) never go inside `segments`: there they would stop every older reader from measuring the attribute, and, being in the digest, make a rename a new release. They go in a sibling payload member, outside the digest.

**Which bucket a run is in** (the same in both SDKs and in AirPrompter). For each attribute, a bucket matches when its leaf, `{ key, in: values }` or `{ key, range }`, matches the tags under `matchesAudience` (› Conditions). The run is in the bucket that matches (`{ id, unknown: false }`), else in the attribute's Unknown (`{ id: unknownId, unknown: true }`): a missing tag, an unlisted value, a value in another case, or for `range` a word, an empty value, an exponent or a leading plus. `range` reads the tag as a decimal, so a fractional value is fine, `gte` is inclusive and `lt` exclusive, and `-0` is zero.

**What a reader cannot read.** Segments only drive measurement, so they never stop a release from being served or a disable from standing: a manifest is never refused for its block, and what a reader cannot read, it does not measure. An unknown member on the block itself is ignored.

Nothing is measured when the block as a whole is unreadable:

- it is not an object with an `attributes` list;
- it holds more than 8 attributes;
- an attribute key is repeated;
- an id, a bucket `id` or an `unknownId`, is repeated anywhere in the block.

Otherwise each attribute is read on its own, and one the reader cannot read adds no id while the rest are measured:

- out of bounds, or an id that is not an `aud_` id;
- a bucket that is not exactly `{ id, values }` or `{ id, range }` as its attribute's `match` names (one carrying both members, or the other match's, included);
- a range with no bound, or `gte` not below `lt`;
- buckets that overlap;
- what a later patch may add: an unknown `match`, or an unknown member on the attribute, a bucket or a range.

A reader that skips any part of the block logs `segments_unreadable` `{ generation }` (the release's) once per activation of that release, from the block it read for serving: the block is read once.

A writer:

- emits only what JSON Schema (`manifest.schema.json` › `$defs/segments`) takes, which refuses most of the shapes above; it cannot see an overlap or a range's order, so a writer checks those itself;
- never emits a block a reader cannot read: these rules keep a writer's mistake from stopping a release, they do not make it legal.

**When it is read.** With the variant: the run's merged tags at a slot's first `place`, the same snapshot the slot's variant rules and its experiment's audience read (› Variant rules › When it is read), from the block of the release that placed the slot. Segment ids are therefore per slot, not per run: each slot buckets from its own tag snapshot at its first place, so two slots of one run can be in different buckets when the tags change between their places, and a slot that is placed again reads the block of the release that places it again. A slot's ids never change once it is placed; a release that drops or changes the block changes them for the next place.

**Into `audienceIds`.** `runAudienceIds(segmentIds, observationIds)`: the run's segment ids (one per attribute it can read, Unknown included) and the ids of the observations it matched, unique and sorted, at most 8. When the two pass 8 together, every segment id stays and the lowest observation ids fill what is left. A run carries `audienceIds` exactly when it is measured: in at least one attribute, or against observations; with neither (no block, none of it readable, and no observations) the member is absent. An empty list means measured and in no observed audience. Nothing else on the wire changes: the reference's entry and the window and step rows carry `audienceIds` as before (`spool-format.md`), and the row `v` does not move.

**For the SDK.** The resolver's outcome carries `segments`, the slot's bucket per attribute key as `{ id, unknown }` (ids only, never labels or tag values), absent exactly when nothing is measured (no block, or none of it readable), and the served rule's `segments` (› Segment rules). They are per slot (in a session with several slots each slot has its own) and are read through the slot's resolved pin, never by measuring the tags again, which would read other tags or another release's block. The prompt handle reads them there (AIR-2683): its `segments` are the measured ids (Unknown included), its served segments (`servedSegments` / `served_segments`) the served rule's combination, and `by_segment` matches on the measured ids. The pin also carries the placing release's index (each id's attribute, and whether it is that attribute's Unknown) and its generation, which `by_segment` reads (AIR-2683).

**Segment rules.** In a release with a block, every variant rule names the segment combination it serves (Enterprise AND EU) in `segments`, and the SDK reports it for the served rule.

- `segments` is 1 to 8 `aud_` ids, sorted in UTF-16 code-unit order and unique: buckets of the release's block, at most one segment per attribute, and never an attribute's `unknownId`. A writer never seals a rule naming a retired bucket's id or an Unknown id (AirPrompter has such a rule removed before the release is sealed). No rule names Unknown: a run Unknown in an attribute of a combination matches no rule there and gets the slot's own pin.
- `when` is the AND of those segments' buckets: the bucket's leaf (`{ key, in: values }` or `{ key, range }`) for one segment, else `{ "all": [ … ] }` of the leaves in the order of `segments`. The writer guarantees it; a reader matches on `when` alone and never compares the two, so a rule is served the same whether or not the reader can read the block.
- Two segment rules on one slot overlap unless some attribute they both name has a different segment in each (Enterprise does not overlap Pro; Enterprise overlaps Enterprise AND EU). A writer never seals two that overlap (› Variant rules).
- With a block, every rule carries `segments`; without one, no rule does (the rules of 0.4.4, written as conditions). The schema says so; a reader does not check it, and a rule without `segments` is served by its `when` and reports none.
- A reader checks the shape (1 to 8 sorted, unique `aud_` ids; otherwise the rule is malformed and the manifest refused, as for a bad `variantId`), not whether the ids are the block's: that is the writer's to keep.
- Capability `segment_rules` (`capabilities.md`): a writer lists it in `requiredCapabilities` only when a rule carries `segments`, so a 0.4 reader without it (a third-party runtime) refuses the release by that capability (the unmet-capability refusal, its directives still standing) and a service can warn at promote when a fleet cannot read it. No SDK before 0.4.8 reads the 0.4 line: a 1.0.0-rc.* host refuses every 0.4 release at M2 (`protocol_unsupported`), before its directives, so not even a disable sealed now reaches it; upgrade hosts first. The schema and a reader with it refuse a manifest whose rule carries `segments` without listing it, a reader as a malformed rule (`protocol_unsupported`). The block itself stays advisory: it never asks for a capability.
- The resolver's outcome carries the served rule's `segments` beside its `variantId` (absent for the slot's own pin, or a rule without them), and the slot's pin keeps both for the run: this is the run's served segment combination (AIR-2683), read through the pin and never decoded from the `variantId`, which is opaque.
- A run forced to a version under test is served by no rule and measured in no segment: it has no served segments and no measured `segments`, and `by_segment` gives the default.

**Choosing a value by segment (`by_segment`).** Optional, in the customer's code, for code that must branch on a run's segment (a tool, a model, a flow); a value that only goes into the prompt is a variable. A call gives branches and a default. Each branch is a set of canonical `aud_` ids, at most one per attribute, and matches with AND: for each id, the slot's `segments` hold it under its own attribute (Enterprise AND EU). In code a branch is one key, its ids joined by `&` (outside the id alphabet), e.g. `{ "aud_…&aud_…": value }`; a single id is just the id. The same in TypeScript, Python and AirPrompter's snippets. All the branches of one call name the same attribute set, read from the served block. A run is in exactly one segment per attribute, so at most one branch matches, and the order of branches, and of ids in a branch, is immaterial: there is no first-match rule and no tiebreak. Values are returned as given: `null`, `false`, `0` and an object are values, never "no match".

- Refused `segment_key_invalid` when the call is made, whatever the block, for what the code shows alone: an id that is not a canonical `aud_` id (the base64url of exactly 16 bytes, `^aud_[A-Za-z0-9_-]{21}[AQgw]$`; so a key with an empty part, a leading or trailing `&`, or spaces, is refused), a branch with no ids (the empty key), an id twice in one branch, branches naming different numbers of ids, or two branches with one id set (in any order).
- Set aside, never refused, for what depends on the served block. A branch is set aside for the first of these that holds: it names an id the reader does not hold under any attribute it can read (a retired id, another release's, or one in a part of the block it cannot read); it names two ids of one attribute; it names an attribute's Unknown id. So a run Unknown in an attribute a branch names never matches it and falls to the default, as it gets the slot's own pin from the segment rules. A set-aside branch never matches and is not checked further. When the branches left name different attribute sets, every branch is set aside. So a deploy never makes a call throw for its keys (a slot the deploy disables or removes refuses the call as it refuses a render): one that drops a segment sets aside only the branches naming it, and the call answers from the rest, else the default; one that adds an attribute a branch names can leave the branches naming different attribute sets, and the call gives the default.
- Each set-aside branch gets the reason of the first check it fails (`attribute_sets_differ` for a branch set aside because the rest differ); the call's reasons are the sorted set of those, with no precedence: `attribute_repeated`, `attribute_sets_differ`, `id_not_in_block`, `unknown_segment`. When there is any, a reader logs `by_segment_ignored { tag, generation, keys, reasons }` once per distinct `{ generation, tag, keys }`: `tag` the slot's, `generation` that of the release that placed the slot's pin, `keys` the call's branch keys (each its ids sorted, then the keys sorted; ids only, never a value). The reasons are a function of those three. A reader may cap how many lines it remembers.
- The default: no branch matches, there is no block (absent, `null` or no attributes; nothing is set aside), the slot has no segments, there are no branches, or every branch is set aside.
- The served rule's `segments` take no part in matching: only the slot's measured `segments` are read.
- A wildcard (any segment of an attribute) is reserved for a later patch; today every id in a branch is one segment.

`vectors/segments.json` holds the cross-language cases (values: a listed and an unlisted value, a missing tag, case and trimming; range: `gte` inclusive and `lt` exclusive, fractional values, `-0`, an exponent and a word giving Unknown; several attributes; the union with observation ids and the cap of 8; what a later patch may add; every shape a reader cannot read, the whole block or one attribute), the `bySegment` cases (one, two and three attributes, an id under another attribute's key, an Unknown id set aside so a run in Unknown gets the default, a partial match, order, values that are null, false, 0 or an object, each refusal, malformed keys, each fault set aside and every reason at once, a deploy that adds an attribute or drops a segment, and no block or no segments), and the bare blocks the writer's schema takes or refuses; `tools/gen_segment_vectors.mjs` writes the expected answers by hand. The signed manifests with a block, each of which loads (one with segment rules, one whose rules overlap), are in `vectors/manifest-verify.json`; the segment-rule cases of `resolveVariant` are in `vectors/variants.json`.

## In a manifest

`observations` and `segments` (0.4.8, › Segments) are optional. An experiment may name an audience; when it does, the manifest carries an observation with the same `audienceId`, `tag` and selector. Selectors are compared as JSON values, so a bound `18.0` is the bound `18` (`README.md` › Numbers). An experiment with no audience allocates across the whole fleet. Selectors with undeclared fields are refused.

## Observation and feedback

The service mints an opaque `aud_` ID for an immutable prompt audience and publishes its observation start before activation, allowing a prospective baseline. The SDK records up to eight sorted, unique matching audience IDs per run, including overlapping audiences without duplicating the run. An empty list means no observed audience matched. From 0.4.8 the run's sealed segment ids share the list and the cap (› Segments).

A content-free authenticated run reference freezes the Team prompt artifact ID, version, arm, audience IDs, and original UTC minute for each slot. It contains no local tags, user identity, or device identity. Delayed feedback remains attributed to that original series and cohort even after tags or releases change. Window rows require `artifactId` and may carry audience IDs. Feedback-only rows have zero run count and measurements and carry `outcomeRunMinute`; ingestion folds them into the original cohort without adding a run. `thumbs` is `{n, sum, sumSq}`: good = sum, bad = n−sum, Good rate = sum/n. No feedback yields null.

Rendered text alone cannot disambiguate equal text from different cohorts. A bounded text registry keeps such entries ambiguous until eviction; callers use explicit attribution with the captured render. Explicit observation and wrapper scopes preserve original memberships and minute.

Metrics remain in the dedicated Metrics surface. Every observed prompt/version series for a selected slot shares the same graphs. Latency shows **p50 and p90 together** on a common millisecond axis; compute quantiles from merged histograms and never average bucket percentiles. Token usage compares input and output per run, and feedback compares good and bad counts. Missing observations remain gaps with sample counts.

Bounds and refusal parity are covered by the canonical JSON schemas, shared `vectors/audiences.json`, the independent conformance predicate, and both SDK test suites. `tools/gen_audience_vectors.mjs` holds the expected answers by hand rather than deriving them from an SDK matcher.
