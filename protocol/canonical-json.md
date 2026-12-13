# Canonical JSON and the release digest

A release is identified by `releaseDigest = "sha256:" + hex(SHA-256(UTF-8(canonical(pins))))`.
Two runtimes in two languages must produce the same digest from the same
pins, or a runtime would refuse a manifest the console sealed. The encoding
is therefore pinned here, not left to a language's default serializer.

## Rules

1. **Object members are sorted by key**, comparing UTF-16 code units. In
   JavaScript that is the default `Array.prototype.sort` on strings; in
   Python, `sorted(keys, key=lambda k: k.encode("utf-16-be"))` (which, for
   keys without astral characters, is plain `sorted(keys)`).
2. **No whitespace** anywhere.
3. **Strings** are escaped exactly as `JSON.stringify` does: `"`, `\`, and
   the control characters U+0000–U+001F (as `\b \f \n \r \t`, else
   `\u00XX`). Every other code point — non-ASCII, U+2028, U+2029, emoji —
   is emitted raw and encoded as UTF-8.
4. **Numbers** must be finite integers in the safe range (|n| ≤ 2⁵³ − 1)
   and are written without a fraction or exponent; `-0` is written `0`.
   Non-integers are refused: a release never needs one, and float
   formatting is where languages disagree.
5. `null`, `true`, `false` as in JSON. Undefined values, functions,
   symbols, BigInt, dates and class instances are **refused**, never
   silently dropped.

## The digest input

Only the pins, sorted by `tag`, each projected to exactly these members (and, 0.4.8, the manifest's `segments` block when it carries one, below):

```
tag, kind, artifactId, versionId, versionOrdinal (integer or null),
contentHash, byteLength, model, modelRequired (only when true),
outputChecks[{ kind, name, …the kind's own members }]   (only when present; checks.md),
variables[{ name, required, trust, default (only when present), source (only when present), type (only when present), choices (only when present) }],
goldenSet{ setId, cases, contentHash, byteLength, minPassBps, repeats (only when present; 0.4.7) }   (only when present; golden-sets.md),
inference{ maxOutputTokens, reasoningEffort, stopSequences, temperatureMilli, topPBps }   (only when present; each key only when set),
requires   (only when present; trust-chain.md › Slots a reader cannot serve),
steps[{ stepId, ordinal, promptArtifactId, promptVersionId, contentHash, byteLength, inference{…} }]   (workflow pins only; a step's inference as above)
variants[{ variantId, segments (only when present; 0.4.8), when, pin{ …this projection } }]   (only when present, as carried, never sorted; 0.4.4, audiences.md › Variant rules)
```

A patch adding a member that changes what runs lists it here, only when present. An unlisted member is covered by the manifest signature, not by the digest, so not by a countersignature or an unlock.

An open slot (one carrying `requires`, which a reader may not fully understand) projects the listed members it has, each only when present. `variables`, `artifactId` and the rest are simply absent from its projection when the slot has none, and members outside the list are not in it. `tag`, `kind` and `requires` are always there. A reader that cannot serve the slot never recomputes the digest; this is what makes the writer's number reproducible by any tool that does.

`inference` is projected only
when the pin carries the block, and only its known keys, each only when
set: a runtime that meets a key it does not know drops it from the
projection, so a future key changes the digest of the releases that use it
and nothing else. The sort in rule 3 makes the listed order immaterial.

`outputChecks` is projected only when the slot carries enabled checks
(sorted by name, the kind's own members — `projectChecks` in checks.md), so
a changed check is a new release and a slot without checks keeps its digest.
`modelRequired` is projected only when it is `true`: an absent flag and an
explicit `false` are the same release, so every release sealed before the
flag existed keeps its digest, and a required model is a different release
from the same pins without it (`vectors/manifest-verify.json`, "a slot
whose model is required").

`variants` (0.4.4) is projected only when the slot carries it, as the
array in its given order. Order carries no meaning (at most one rule
matches), but the digest covers the rules as carried, so reordering them
changes the digest and a writer emits them in one fixed order, sorted by
`variantId` in UTF-16 code-unit order. Each item is `{ variantId, when,
pin }`: `when` as written, and `pin` projected with this same list, exactly
as an arm override's slot would be. 0.4.8: a rule's `segments`
(`audiences.md` › Segments › Segment rules) is projected as written, only
when the rule carries it, so a rule without it keeps its digest. A slot without variants keeps its digest
(`vectors/manifest-verify.json` › digests, "a slot with variant rules",
"segment rules beside a segments block").

**Segments (0.4.8).** When the manifest carries `segments` (`audiences.md` › Segments), the digest input is the object
`{ "segments": <the block>, "slots": <the pins, sorted and projected as above> }`, the block exactly as the manifest
carries it, every member included; canonical JSON sorts its object members, and the writer emits its arrays in
canonical order (attributes by `key`, buckets by `id`, values sorted), so reordering a definition is not a new
release. Without the block the input is the bare pins array, so every release sealed without segments keeps its
digest. A change to segments alone is a new release. An arm's digest is its release with its override in place and
the manifest's block unchanged. `releaseDigestInput(slots, segments?)` / `release_digest_input(slots, segments=None)`
build it (`vectors/manifest-verify.json` › digests, the three segments cases).

A workflow pin's `steps` are ordered by `ordinal` and tagged
`<tag>#<ordinal>`; reordering steps changes the digest, because the step
order is the governed thing (see `vectors/workflow-steps.json`).

Nothing else in a release — who sealed it, when, warnings, acks,
countersignatures — is covered by the digest. Anything that must be
verifiable on the runtime is a pin member; anything mutable is not.

## Vectors

`vectors/canonical-json.json` carries cases generated by an independent
encoder (Python `json.dumps(v, sort_keys=True, separators=(",", ":"),
ensure_ascii=False)`), each with the canonical text and its SHA-256.
The hosted service's TypeScript encoder is tested against the same file.
An SDK passes when, for every vector, its canonical text and digest match.
The `refused` list names inputs that must raise rather than encode.
