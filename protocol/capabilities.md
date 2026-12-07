# Capabilities · protocol 4.x

A capability names a feature a reader must understand. Protocol 4.x adds features in minors without a new major: a reader checks the major and the capabilities it is asked for, and never compares minors.

A manifest asks for a capability in one of two places:

- Top-level `requiredCapabilities`: a reader missing any value refuses the whole manifest with `protocol_unsupported`.
- `slot.requires`: a reader missing any value treats that slot as absent and loads everything else, including disables (`trust-chain.md` › Slots a reader cannot serve).

An arm override carrying `requires` follows the same rule, with one difference. If an arm loses the override for the experiment's own tag, or the experiment's `subjectKey` is one the reader does not know, the host sits out that whole experiment: base text, arm `none`, bucket null. A host that sits out still stops when every arm of that experiment is disabled, for runs in its audience; an audience it cannot read matches nothing. If it loses only an override of another tag, that entry goes and the experiment and its other overrides stay. What a host cannot read never counts as evidence.

A pull path carries a release for runtimes that may know more than it does. Its check skips the capability refusal and the servable filter, it fetches every `{contentHash, byteLength}` pair anywhere under the payload (`slot.variants[*].pin` included), and the runtime verifies the bundle again at apply. Only a pull path does this; a runtime never does.

A manifest refused for a capability is refused after its signature, scope and generation verify. Its `disable` directives apply, on a sync pass, a bundle or a datastore read, on top of the held release's own directives (the release staged above the active one, else the active one), and a newer signed manifest decides: the next refused manifest replaces them. A host keeps the held release's own disables until a newer manifest whose release it stages replaces them, and an older release it activates later (an `applyBundle`, a datastore rollback) keeps its own disables beside a newer refused one's, until a newer release the host stages replaces them; a datastore rollback that discards a staged release discards its directives too (AIR-2610; `trust-chain.md` › The apply policy is the customer's, rule 6: a lift waits for the stage). A refused manifest older than the active release contributes nothing: it must not reduce it.

An SDK lists the capabilities it implements on every heartbeat (`capabilities`), so a service can warn at promote when a fleet cannot read a release.

## Naming

`snake_case`, one noun phrase per feature, no prefixes (for example `rollout_hold`, `variant_rules`). The pattern is `^[a-z][a-z0-9_]{0,63}$`.

## Registry

This table, `SUPPORTED_CAPABILITIES` in the TypeScript SDK (`core/protocol/capabilities.ts`) and `SUPPORTED_CAPABILITIES` in the Python SDK (`protocol/capabilities.py`) hold the same values. A test in each SDK compares its set with this table, so a capability that is added in one place and not the others fails.

| Name | Added in | What a reader must do |
| -- | -- | -- |
| `variable_details` | 4.5.0 | Check and normalise a value for a variable's `type` before rendering, and refuse one that cannot be read, naming the variable (`variable-values.md`). Offer `choices` where a caller asks for values. A slot lists it in `requires` when any of its own variables carries `type` or `choices`. An arm override whose variables carry them lists it in the override's own `requires`; the base slot does not gain it, because the control serves the base slot, which is sealed in the release digest. A reader without it treats only that slot as absent, and drops such an override like any other (above): for the experiment's own tag it sits out that experiment and serves the base text. |
| `rollout_hold` | 4.2.0 | Walk a `holdGated` experiment's plan only as far as the newest rollout hold it read allows: min(the plan's step at the read's time, `atStepIndex`), step 0 before any read, and serve `arms[].weightBps` for an experiment with `autoAdvance: false` (`assignment-hash.md` › Rollout holds). Read holds from the edge pointer, the manifest answer's `x-agent-holds` and the datastore edge record. A manifest lists it when any experiment with more than one plan step is `holdGated: true` or `autoAdvance: false`. |
| `variant_rules` | 4.4.0 | Read `slot.variants` (audiences.md › Variant rules): at a run's first place of a slot, walk the rules in order against the run's merged tags and serve the first matching rule's `pin` for the rest of the run, the slot's own pin when none matches. Stop at a rule whose `when` it cannot read and serve the slot's own pin; a matching rule whose pin `requires` a capability it lacks serves the slot's own pin too. A chosen variant takes no experiment arm for that slot in that run (arm `none`). Fetch every servable variant pin's payload, and put `variants` in the slot's digest input when present (canonical-json.md). A manifest lists it when any slot carries `variants`. |
| `scenario_repeats` | 4.7.0 | Run each case of a golden set `goldenSet.repeats` times and pass a case only when every repeat passes (pass^k, `golden-sets.md`); put `repeats` in the pin's digest input when present (`canonical-json.md`), and refuse a payload whose `repeats` differs from the pin's (`reference_mismatch`; absent on both is once). A manifest lists it in `requiredCapabilities` when any servable pin's golden set carries `repeats`, so a reader that would run each case once refuses the release rather than test a weaker question. |
| `scenario_input` | 4.7.0 | Hand a golden case's `input` (the user's message) to the model call (`golden-sets.md`). A manifest lists it in `requiredCapabilities` when any case of any golden set it carries has `input`; only the writer can see that, so a reader that reads a payload with `input` honours it whether or not the manifest lists it. |
| `segments` | 4.8.0 | Advisory: a manifest never lists it in `requiredCapabilities` or a `requires`, and a reader without it serves the release as before. A reader with it measures `payload.segments` (`audiences.md` › Segments): at a run's first place of a slot, from the same tag snapshot as the variant rules, one bucket per attribute it can read, else that attribute's Unknown, the ids joined with the observation ids into `audienceIds` (sorted, at most 8, segment ids kept first); never refuses a manifest for its block, but measures nothing of a block it cannot read and nothing of an attribute it cannot read (an unknown `match` or member included), logging `segments_unreadable` once per activation; and puts the block in the digest input when present (`canonical-json.md`). Listed on the heartbeat, so a service can tell instances that measure segments from those that do not (an information-only fleet warning). |

Retired: `rubric_slots` (added 4.7.0, retired 4.8.0, AIR-2687). No SDK implements it and the name is never reused, so a reader treats a slot or override that requires it as unmet: skipped.

4.0.0 shipped the registry empty, as 3.0.0 did: every 4.0.0 SDK spoke everything 4.0.0 defined, so nothing needed asking for.
