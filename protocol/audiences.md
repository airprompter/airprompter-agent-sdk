# Audience targeting · protocol 4.x

An audience is either **All devices** (`{ "mode": "all" }`) or a condition tree (`{ "mode": "when", "when": … }`). Every SDK evaluates it locally against tags the application set. `matchesAudience` is the one predicate, and `validAudienceManifest` is where a manifest's selectors are checked. The same condition tree also picks a slot's variant (4.4.0, [Variant rules](#variant-rules)).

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

Protocol 4.4.0, capability `variant_rules` (`capabilities.md`). A slot may carry `variants`: 1 to 16 rules, each `{ "variantId", "when", "pin" }`. A team writes "customers tagged `plan in [enterprise, business]` get version 7, everyone else gets the released version", the rules are sealed into the signed release, and every SDK evaluates them in the customer's process against tags its code sets. Tag values never reach AirPrompter.

```json
{ "tag": "support.reply", "kind": "prompt", "versionId": "ver_5", "…": "…",
  "variants": [
    { "variantId": "enterprise", "when": { "key": "plan", "in": ["enterprise", "business"] }, "pin": { "tag": "support.reply", "kind": "prompt", "versionId": "ver_7", "…": "…" } },
    { "variantId": "young", "when": { "key": "age_band", "range": { "gte": 18, "lt": 25 } }, "pin": { "tag": "support.reply", "kind": "prompt", "versionId": "ver_9", "…": "…" } }
  ] }
```

- `variantId` matches `^[a-z0-9-]{1,32}$` and is unique within the slot. `default` is reserved: it names the slot's own pin, so it is never an id.
- `when` is a condition tree as above, with the same depth and leaf limits.
- `pin` is a slot entry of the slot's own `tag` and `kind`, shaped like an arm override, with no `variants` of its own. It may carry `requires`.
- Rules sit on top-level `slots` only: an arm override carries none, and neither does a variant's pin.
- A manifest whose any slot carries `variants` lists `variant_rules` in `requiredCapabilities`, so a reader that cannot read rules refuses the release instead of serving every segment the slot's own pin. Never `slot.requires`: skipping the slot would stop serving it.

**Which pin a slot serves** (`resolveVariant(slot, tags)`, the same in both SDKs and in AirPrompter): walk `variants` in order.

1. A rule whose `when` this reader cannot read (a later minor's operator, a tree past the limits, anything that is not a condition) stops the walk: the slot's own pin. A later rule is never reached.
2. A rule whose `when` matches the tags (`matchesAudience`; a missing key is false for every leaf) serves its `pin`, unless the pin's `requires` names a capability this reader lacks: then the slot's own pin.
3. Otherwise the next rule. No rule matches: the slot's own pin, `variantId` `"default"`.

**When it is read.** A run reads the merged tags `{ ...process tags (setTags / set_tags), ...RunInput.tags, ...the run's setTags }`, later winning, at each slot's first `place`, and keeps the result for the rest of the run: a tag set after a slot's first place never moves it, so two model calls in one run never get different variants. A tag set before a later slot's first place does reach that slot's rules (a classifier step can set `intent` for the reply that follows). A direct `ap.prompt(tag, { tags })` is a one-call run and behaves the same. Framework adapters evaluate no rule; they only fill `RunInput`.

**With an experiment.** AirPrompter refuses variants and a running experiment on the same slot until per-variant targeting ships. A reader that sees both resolves the variant first: a chosen variant serves its pin and the experiment does not apply to that slot in that run (arm `none`, bucket null), so the experiment's freeze (every arm disabled) does not stop it either; with `default` the experiment, and its freeze, apply as before. A slot or agent disable stops every run of the slot, variant or not.

**Payloads and the digest.** A variant's pin is a payload like a slot's: every walker that visits slots and arm overrides visits the servable variant pins too (`referencedPayloads`, required models, golden sets, the bundle a key may fetch), and a variant pin carrying `requires` is a position whose payload a store may go without, like a slot or an arm override (M9). `variants` enters the slot's digest input only when present, in rule order (`canonical-json.md`). A variant pin a release does not hold serves the slot's own pin.

`vectors/variants.json` holds the cross-language cases (first match, no match, nested conditions, `in`, range bounds, missing tags, an unreadable rule before a matching one, a pin with unmet `requires`); `tools/gen_variant_vectors.mjs` writes the expected answers by hand.

## In a manifest

`observations` is optional. An experiment may name an audience; when it does, the manifest carries an observation with the same `audienceId`, `tag` and selector. Selectors are compared as JSON values, so a bound `18.0` is the bound `18` (`README.md` › Numbers). An experiment with no audience allocates across the whole fleet. Selectors with undeclared fields are refused.

## Observation and feedback

The service mints an opaque `aud_` ID for an immutable prompt audience and publishes its observation start before activation, allowing a prospective baseline. The SDK records up to eight sorted, unique matching audience IDs per run, including overlapping audiences without duplicating the run. An empty list means no observed audience matched.

A content-free authenticated run reference freezes the Team prompt artifact ID, version, arm, audience IDs, and original UTC minute for each slot. It contains no local tags, user identity, or device identity. Delayed feedback remains attributed to that original series and cohort even after tags or releases change. Window rows require `artifactId` and may carry audience IDs. Feedback-only rows have zero run count and measurements and carry `outcomeRunMinute`; ingestion folds them into the original cohort without adding a run. `thumbs` is `{n, sum, sumSq}`: good = sum, bad = n−sum, Good rate = sum/n. No feedback yields null.

Rendered text alone cannot disambiguate equal text from different cohorts. A bounded text registry keeps such entries ambiguous until eviction; callers use explicit attribution with the captured render. Explicit observation and wrapper scopes preserve original memberships and minute.

Metrics remain in the dedicated Metrics surface. Every observed prompt/version series for a selected slot shares the same graphs. Latency shows **p50 and p90 together** on a common millisecond axis; compute quantiles from merged histograms and never average bucket percentiles. Token usage compares input and output per run, and feedback compares good and bad counts. Missing observations remain gaps with sample counts.

Bounds and refusal parity are covered by the canonical JSON schemas, shared `vectors/audiences.json`, the independent conformance predicate, and both SDK test suites. `tools/gen_audience_vectors.mjs` holds the expected answers by hand rather than deriving them from an SDK matcher.
