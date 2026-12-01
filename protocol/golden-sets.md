# Golden sets — verified before activate (5-D, D63)

A prompt's owner writes 1–50 known inputs with the properties a right
answer has. The runtime — or `airprompter verify --golden` on a host that
never calls home — renders each case with the release's own text, asks the
pinned model on the customer's own key, evaluates the expectations on the
answer, and refuses to activate a staged release whose pass rate falls
below the set's floor. Only counts leave the host.

## The reference on the slot

A manifest slot (or an arm override) that carries a golden set names it:

```json
"goldenSet": { "setId": "gs_20260912", "cases": 24, "contentHash": "sha256:…", "byteLength": 5120, "minPassBps": 10000 }
```

4.7.0: `"repeats": 3` (2–5) asks for each case to run that many times
(below). A writer omits it for once, so "once" has one encoding, and it is
in the digest input only when present, so every release sealed before it
keeps its digest. A manifest whose any servable pin's set carries `repeats`
lists `scenario_repeats` in `requiredCapabilities` (`capabilities.md`): a
reader that would run each case once refuses the release rather than test a
weaker question.

The reference is part of the release digest input only when present
(`canonical-json.md`), like `outputChecks`, so a release sealed before the
set keeps its digest. `contentHash` names a **payload**: the runtime fetches
it with the prompt's own payload route, verifies it against the hash and
length like any other (M9/M10 in `trust-chain.md`), stores it encrypted
under the same DEK and AAD, and carries it in an `.apbundle`. Example inputs
are as sensitive as the prompt they exercise; they are content and are
treated as such end to end.

## The payload

`schemas/golden-set.schema.json`. Canonical JSON (`canonical-json.md`) of:

```json
{
  "format": "airprompter-golden-set", "version": 1,
  "setId": "gs_20260912", "minPassBps": 10000,
  "cases": [
    { "caseId": "billing-refund",
      "variables": { "ticket_body": "I was charged twice, please refund one" },
      "expect": [
        { "kind": "enum", "name": "category", "path": "category", "values": ["billing", "shipping", "other"] },
        { "kind": "must_not_match", "name": "no-guarantee", "pattern": "refund guaranteed", "flags": "i" }
      ] }
  ]
}
```

- `caseId`: lowercase segments joined by `.`, `_` or `-`; unique per set.
- `variables`: values for the slot's declared variables. Every required
  variable is present; nothing undeclared (the console refuses both).
- `expect`: 1–8 expectations in the output-check grammar (`checks.md`):
  `json_schema`, `enum`, `length`, `must_match`, `must_not_match`. Names
  unique per case. A case passes when every expectation passes.
- `minPassBps`: the pass-rate floor in basis points; 10000 (every case)
  unless the author lowers it.
- `repeats` (4.7.0, optional, 2–5): how many times each case runs. It
  equals the pin's `repeats` (absent on both is once), else the payload is
  `reference_mismatch`.
- `input` (4.7.0, optional, per case, 1–4096 characters, like a variable
  value): the user's message, for an agent whose prompt is its system
  message. The runtime hands it to the model call as `input`. A manifest
  whose any set has a case with `input` lists `scenario_input` in
  `requiredCapabilities`; only the writer can see that, so a reader that
  reads a payload with `input` honours it whether or not the manifest lists
  it. The case limit stays 50; the version stays 1.

## The run

For each slot with a set — the top-level slot on arm `none`, and each arm
override on its arm — the runtime:

1. renders the slot's text with the case's variables, with the same
   trust-aware fencing `prompt().render()` applies (an end-user value is
   fenced; a required variable missing is a failed case);
2. asks the customer's model through the call the application supplied
   (`golden.invoke` at start; `--run <command>` or `--outputs <file>` on the
   CLI) — the SDK never talks to a provider itself;
3. evaluates the case's expectations on the answer with the output-check
   evaluator (`checks.md`; a provider-reported output token count feeds a
   length band, else `ceil(bytes / 4)`);
4. counts. A render or call that throws is a failed case reported by the
   error's class, never its message.

`passBps = floor(passed / cases × 10000)`; the set is met when
`passBps ≥ minPassBps`. A release is met when every set it carries is.

### Repeats: pass^k (4.7.0)

With `repeats: k`, steps 1–4 run k times per case, and the case passes
only when every repeat passes, so a lucky pass does not count. `passed` is
the cases that passed all k repeats, and `passBps` and the floor are as
above: no second threshold. A runner may stop a case's remaining repeats
after its first failure (both SDKs do); the case has failed either way.
Repeats of one case run one after another; cases still run side by side.

### The whole agent (4.7.0)

The model call receives, besides the rendered `text`, the case's `input`,
the `versionId` under test, the `repeat` (1-based) and `run(fn)`. `run`
opens a run forced to the version under test for this slot (the pin of the
release under test, staged or active, never re-read from the active
release), with the case's variables, runs `fn` inside it, and ends it.
Inside `fn`, framework middleware calling `session.place(tag)` gets that
version, so the application's own agent runs on the candidate:

```ts
golden: { invoke: async ({ input, run }) => run(async () => (await testAgent.invoke({ messages: [{ role: "user", content: input }] })).output) }
```

- `testAgent` is the same agent built with tool stand-ins the developer
  supplies. The SDK cannot intercept a framework's tools: **an `invoke`
  that runs real tools runs them for real.**
- The case's `expect` reads the final output text. A case does not assert
  which tools ran.
- A forced run writes no run row, step row or passthrough count: a golden
  run is not a run. Only `goldenPass` is written, once per case. Nothing
  files against its references either: the run's, a rendered prompt's and
  each workflow step's carry a `{"forced": true}` body element
  (spool-format.md, Run reference), so `ap.feedback()` and
  `ap.reportRun()` on any 4.7.0 instance of the agent refuse it and write
  nothing. An instance on 4.6.0 or older does not know the mark: keep a
  forced run's reference away from one.
- A rendered prompt or step from a forced run is never counted, even when
  it is observed outside the run (another thread, or after the run ended):
  no run, check or error row.
- Inside a forced run, a framework that resumes a run (a LangChain or
  LangGraph checkpoint, a pydantic-ai history) gets the forced run, so a
  golden case never writes into a production conversation's run. Outside
  one, a forced reference never resumes: the framework gets a fresh run.
  A checkpointer shared by golden cases and production threads is still
  best kept apart.
- `invoke` as a single model call keeps working: `run` is optional.
- A forced run's reference maps back to the release under test, so a
  customer-side judge inside it grades against that release (and returns
  its result, filing nothing).

Outside the host gate, `testing(ap).run({ force: { [slot]: versionId } }, fn)`
from the SDK's testing entry (`@airprompter/agent-sdk/testing`, Python
`airprompter_agent.testing`) does the same in the customer's CI. The
version must be pinned for that slot by the active or the staged release
(the slot, a variant pin or an arm override), else `force_version_unknown`.
No production entry point exports a way to force a version.

The CLI's `--run <command>` gets `input` (when the case has one),
`versionId` and `repeat` in the case's JSON on stdin; it runs once per case
and repeat. `--outputs <file>` takes one answer per repeat as
`"<tag>/<caseId>#<repeat>"` (or `{"<tag>": {"<caseId>#<repeat>": …}}`),
which wins over the case's plain `"<tag>/<caseId>"`. A case with only its
plain answer gives every repeat that one answer: the CLI warns, and does not
report it as k independent passes.

## What leaves the host

- **`goldenPass`** on the arm's window: one boolean per case, the same
  dimension set the prompt's runs use (`tag`, `versionId`, `arm`, `model`),
  with no `count` (a golden run is not a run). The rollout reads pass counts
  per arm from it. With repeats, the boolean is whether the case passed
  every repeat; the signal carries no `repeats` (a reader takes it from the
  pin). A window folds every `goldenPass` it receives for a version and arm,
  so if two pins of one version ever carried different `repeats` (an older
  host still running the set once, say), their results mix in the sum: the
  window says how many cases passed, not under which `repeats`. `goldenPass` is reserved in the feedback catalogue: the
  runtime writes it, `ap.feedback()` refuses it (`reserved_name`), `custom`
  cannot shadow it.
- **The apply decision.** On stage, before the apply policy is consulted: a
  release below the floor stays staged — under `auto` as under
  `unlock_required` — with `golden_set_failed` in the log (tag, arm, counts,
  floor, repeats) and `status().golden` carrying the counts and `repeats`. An operator's `unlock`
  still activates it deliberately. Without a model call configured the sets
  ride the release unrun and `ap.golden()` runs them on demand.
- Nothing else. Rendered prompts, answers, failed values and the judge's
  reasoning stay on the host.

## The customer-side judge (`ap.judge`)

`ap.judge(runRef, output, rubric, invoke, { slot? })` runs a rubric on the
customer's own model and files only the score: `rubric` is a criteria list,
one of the templates (`protection` — five fixed criteria; `helpfulness`),
`sealed` (4.7.0, below), or `prompt` — the `## Success criteria` section of
the prompt the run rendered (list markers stripped, at most seven, each at
most 300 characters; deprecated, removed at the next major: use `sealed`).
The judge prompt numbers the criteria, fences the output in `<answer>` (a
closing fence inside the output is escaped) and asks for one verdict per
criterion as one JSON line. The score is the share of resolved task
criteria that passed, in [0, 1] → `judgeScore` on the run's arm window
through `ap.feedback()`; a failed protection criterion → `flagged`;
anything unparseable is `unclear`, never a pass.

A judge grades one finished run: its run reference and its final answer,
what the end user saw, once — never one model call out of a tool loop. After
the run ends:

```ts
const finalText = await agent.invoke(input); // the run's final answer
await ap.judge(session.runRef, finalText, "sealed", invoke);
```

### The sealed rubric (4.7.0, `rubric_slots`)

An agent's success criteria are a slot of their own, reviewed and signed
into the release like a prompt (AIR-2177). The slot is
`{ tag, kind: "rubric", requires: ["rubric_slots"], contentHash, byteLength }`
with tag `<graded slot>.rubric`, one per graded prompt or workflow slot. The
bytes under `contentHash` are the canonical JSON of
`{ appliesTo, rubricId: "agent-judge-criteria@2", criteria: [{ id, text }] }`
(`schemas/rubric.schema.json`): 1–7 criteria, ids `c1`…`c99` unique, each
text 1–280 characters, not only white space, no control character, and
`appliesTo` the rubric slot's tag without `.rubric`. A rubric is never
placed: `prompt()`, `place()`, rollout views and golden walks never serve
it.

`rubricFor(release, slotTag)` (both SDKs, `core`) picks the criteria that
grade a slot: while the slot is in an experiment and an arm carries a rubric
override `<slotTag>.rubric` (the first in manifest order), that override's,
so **one criteria set grades every arm** and the comparison is fair; else
the top-level rubric slot; else none. `"sealed"` reads it from the release
the run was served from: the active release when it pins **every** version
the run's reference names, else the staged release when it pins every one,
else none. A release that pins only some of them (an unchanged slot beside
a changed one) is not taken as the run's release, so its rubric never grades
it: the run has no rubric. A run left open across a release swap, whose
entries span two releases, has no rubric either (a run reference carries no
release identity yet).

- The slots a run used are its reference's entries. A run that used more
  than one slot with a rubric names one with `{ slot }`; with none named the
  judge throws `JudgeError` `judge_slot_required` and asks nothing.
- No rubric for the slot: the judge returns
  `{ score: null, taskPass: 0, taskFail: 0, taskUnclear: 0, protectionFail: 0, flagged: false }`
  without calling `invoke`, files nothing and logs `judge_no_rubric` (the
  service shows "quality: not measured").
- A rubric payload that is missing, unreadable or inconsistent, or a rubric
  slot whose tag names no prompt or workflow slot of the release, is no
  rubric, never a refusal: the release keeps serving. The log carries
  `judge_rubric_invalid` with the rubric slot's `tag` and a `reason`:
  `payload_missing` (the bytes are not held), `entry_inconsistent` (the
  entry is not a rubric slot named for the graded slot; defensive, the
  lookup never yields one today), or why the
  document is no rubric (`not_json`, invalid UTF-8 included; `shape_invalid`,
  `applies_to_mismatch`, `rubric_id_unknown`, `criteria_count`,
  `criterion_id_invalid`, `criterion_id_repeated`, `criterion_text_invalid`).
- A graded run logs `judged` with the sealed rubric's `contentHash` (the
  override's during an experiment); no criterion text, output or reply.
- The judge prompt is the sealed criteria in order, then the protection
  lens, and the score files on the run's entry for that slot only.

## Conformance

`vectors/manifest-verify.json` carries a slot with a golden set: the
reference changes the release digest, the payload verifies like any other,
and a set whose payload was not fetched is `payload_missing`. Its `digests`
section (4.7.0) pins that `repeats` changes the digest and that a set
without it keeps the digest it had.
`vectors/feedback.json` pins `goldenPass` as reserved.
