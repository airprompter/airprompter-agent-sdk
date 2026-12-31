# Sticky assignment

An experiment (or a staged rollout, which is the same machinery — D19)
splits traffic between arms without any coordination between instances and
without the subject ever leaving the customer's process. Every SDK and the CLI
must split identically, so the function is pinned
here and `vectors/assignment.json` is the test.

## Inputs

| Name | Source | Bytes hashed |
|---|---|---|
| `salt` | `manifest.payload.experiments[].salt` — base64url without padding, random per experiment | the **decoded** bytes |
| `subject` | the value `experiments[].subjectKey` names (› Split kinds, below). Under `"request"` it is the value the customer passes (`{ subject: userId }`), and when absent a fresh id per call. The instance id is used only through `subjectKey: "instance"`, and the run's own value only through `subjectKey: "run"` | UTF-8 of the string, no normalisation, no trimming |
| `arms` | `manifest.payload.experiments[].arms` in manifest order | — |

## Split kinds

`experiments[].subjectKey` says which value is hashed as `subject`. The function below is the same for every kind.

| `subjectKey` | Value hashed | What it gives |
|---|---|---|
| `"request"` | the caller's subject; inside a run with none, the conversation id the run's opener named, else the run id; outside a run with none, a fresh id per call | a customer whose id is passed stays on one arm for the whole test |
| `"instance"` | the instance id | a host stays on one arm |
| `"run"` (capability `run_split`, `capabilities.md`) | the conversation id the run's opener named, else the run id, **whatever subject is passed**; outside a run, the conversation id the call named, else a fresh id per call | every run is split on its own, so a customer gets an arm with a 50% share half the time, like everyone else; runs that name one conversation id hash to one bucket, so they land on one version while the weights and the disables stay as they are (› What one conversation is promised) |

A reader that does not know the value sits the experiment out: base text, arm `none`, bucket null
(`trust-chain.md` › Slots a reader cannot serve). It never guesses which value to hash. A reader without
`run_split` does this for `"run"`.

### Split by run

1. **The value.** When a run opens, its split value is the conversation id its opener named, else its run id. An empty
   string names nothing. It is fixed for the life of the run and the subject is never part of it. A run that names no conversation id is assigned on
   its own: two such runs of one conversation are independent. So the opener names the conversation id wherever it has
   one. Some framework adapters name it from the framework's own thread or conversation id (each SDK README lists
   them); the others cannot, and the caller names it. An adapter may hand the id to the run split alone (the SDKs'
   `runSplitId` / `run_split_id`, read after the conversation id): it is then never the subject, so a `"request"`
   experiment on the same host hashes what it always did. An SDK logs `run_split_unnamed` once per slot when it hashes a run
   with none.
2. **The pin.** As under every kind, a slot's arm is chosen at the run's first place of that slot and the run keeps
   that version to its end.
3. **A resume: the recorded placement wins, under the experiment that wrote it.** A run split writes its
   `experimentId` on the slot's reference entry, beside the arm and the bucket; a placement it sat out (arm `none`,
   bucket null) carries it too. A run reopened from its reference with no live run to return to (after an idle sweep or
   a restart, or on another host) reads its reference's entry for each slot:
   * **It names the experiment in force, and an arm.** The run takes that arm while it stands: the experiment still has
     it, it is not disabled, and its weight in force is above 0. Whatever else the weights are now, a weight change
     never moves a run that already started. Otherwise it takes the arm its recorded `bucket` reads on the weights in
     force (`arm` in › Function). It does not
     hash again, whether or not the resume names the conversation id.
   * **It is a sat-out placement** (arm `none`) that names the experiment in force, or names no experiment (a reader
     without `run_split` wrote it, or the run began before the experiment did). The run stays out: base text, arm
     `none`, bucket null. A conversation that began on a host that could not split by run is never hashed into an arm
     part-way through.
   * **Anything else:** no entry for the slot, another experiment's id, or an arm with no experiment named (what a
     `"request"` or `"instance"` split writes). The value of rule 1 is hashed as this open names it. A recorded bucket is
     never carried from one experiment to another, nor from another split kind.

   A kept placement is not put to the experiment's audience again: the audience is read at the run's first placement.
   Disables apply as always.
4. **A resume that finds the run live** keeps the run's value and its pins, whatever the resume names. For a slot the
   run has not pinned on this host, it reads the resume reference's entry as in rule 3, so two hosts that hold one run
   serve a slot on one arm. Until the slot is pinned, a run keeps one recorded placement per slot **and experiment**, the
   first reference to record it winning; it reads the one naming the experiment in force, else a sat-out one naming
   none. So a reference written after the experiment changed is read even when an older one came first, and an old
   reference sent again displaces nothing (no reference says which is newer).
5. **Outside a run.** A direct render with no run has no run id: the value is the conversation id the call named (the
   SDKs' `conversationId` / `conversation_id` on a prompt or a workflow), else a fresh id per call. Naming one opens no
   run, writes nothing and reaches no other split kind; inside a run the run's own value stands. One prompt handle
   uses one value, so what it reports and what it renders agree.
6. **What travels.** One addition: `experimentId` on the reference entry of a slot a run split placed or sat out
   (`spool-format.md` › Run reference). It is an id from the signed manifest, and the reference stays with the customer.
   No conversation id is written, sent or put in a reference. A run reopened from a reference mints its own reference
   carrying, for the slots it has not placed again, what that reference recorded and rule 3 would read: its
   `experimentId` entries and its sat-out entries (arm `none`). They ride outside the entries, in one body element
   `{"carried": [...]}` past the fourth (`spool-format.md` › Run reference; entries and carried together stop at
   eight), so a second resume still finds a slot the first did not reach, a sat-out one too, and the entries stay
   what they were: the slots that open placed, which is all `feedback` reads. A resume reads the entries, then the
   carried ones. The same element carries what a run split chose for a slot the reference has **no entry** for: a
   workflow slot (its steps carry their own references) or a prompt the run declined. Such a carried entry holds `tag`,
   `arm`, `bucket` and `experimentId` alone, and comes before the ones that were read. Of those, the ones naming an
   `experimentId` come before the sat-out ones naming none, so at the limit of eight a slot in no known experiment is
   lost first. A slot that is lost is hashed on a later resume, on the conversation id that resume names, else the run id. A reader that
   predates the key keeps it on the entry and re-mints it; a reference written before it has no key and still reads (the third case of rule 3, or the second for
   arm `none`).

Two runs of one subject are assigned independently; two runs that name one conversation id hash to one bucket, whoever
the subject is. `"request"` and `"instance"` are unchanged: they write no `experimentId`, and a resume hashes the subject
again, as before.

### What one conversation is promised

"Runs that name one conversation id stay on one version" holds while the experiment's weights and disables do not
change, and across a change for a run that resumes:

* A later run of the conversation that does **not** resume an earlier one (a new run id, no reference) is hashed on the
  weights in force. Its bucket is the conversation's, so a weight change (a ramp step included) or a disabled arm can
  put it on another arm than the earlier runs. Only a resume carries a placement across such a change (rule 3).
* A new experiment (another id and salt) assigns every conversation again.
* A slot the reference does not hold is hashed when a resumed run places it, even if the run began before the experiment:
  a workflow slot that was in no experiment (it leaves nothing in the reference, unlike a prompt slot, whose entry says
  arm `none`), a slot the run had not reached, and one past the eight placements a reference holds (rule 6).
* Who stays out, with base text, arm `none` and no evidence: a run on a reader without `run_split`; and, in a run
  resumed from a reference, each slot whose entry there is sat out: under this experiment, or with no experiment named
  because the run began before it (rule 3, second case). A new run of that conversation,
  opened with no reference, is hashed like any other.

**For a service that creates run splits (a prerequisite).** A resumed run is counted as a run, on the arm its reference
recorded, and its row does not say it was resumed. So after a weight change the runs counted per arm are not expected to
match the weights in force: long conversations keep adding runs to the arm they started on. A sample-ratio check must not
hold or stop a run split for that difference. AirPrompter's control plane must meet this before it creates a test split by
run.

## Function

```
h      = SHA-256( decode_base64url(salt) ‖ utf8(subject) )
bucket = uint64_big_endian(h[0..8]) mod 10000
arm    = first arm i such that bucket < weightBps[0] + … + weightBps[i]
```

* `weightBps` are basis points and sum to exactly 10000, so the last arm is
  always reachable and every bucket maps to exactly one arm. An arm with
  weight 0 is never chosen.
* The order of `arms` in the manifest is part of the contract: a runtime
  must not sort them.
* The 64-bit unsigned interpretation is exact in every language; the
  modulus makes the result fit in a JavaScript number without BigInt, but
  the first eight bytes must be reduced as a full 64-bit integer — reducing
  32 bits would give a different bucket.

## What travels

Nothing leaves the customer. The hash is computed locally and only the arm name
appears on evidence and in telemetry. The run reference, which the customer
keeps, also holds the bucket and, under a run split, the experiment's id
(› Split by run, rule 6).

Each experiment carries its own random salt, so an assignment never carries
over between experiments on the same tag, and a subject's bucket in one
experiment reveals nothing about another.

## The ramp plan (S9)

Weights used to ride the manifest one step per generation, so on an
`unlock_required` environment every step of a rollout waited for an
unlock, and every `stage()` wiped the other slot's payloads — the
rollback release — on every host. The plan now rides the manifest once:

```
experiment.ramp = [ { notBefore, weightBps[] }, … ]     (optional, 1–8 steps)
```

* `notBefore` is an instant on the **host's** clock, inclusive; steps are
  strictly increasing and at least **one hour** apart.
* each `weightBps` has one entry per arm, in manifest order, integers ≥ 0
  summing to exactly 10000.
* the weights in force at `now` are the **last** step whose `notBefore` ≤
  `now`; before the first step they are `arms[].weightBps`.
* a malformed plan refuses the manifest whole (`ramp_invalid`, trust-chain
  M14) — a runtime never walks a plan it cannot read.

The fleet walks the plan with no check-in: the customer on
`unlock_required` unlocks the plan once and the ramp proceeds on
schedule; bundle customers ramp offline. Sticky buckets make the walk
monotone — a subject that reached the candidate at one step is still on
it at the next — and two hosts with skewed clocks disagree only for
subjects in the range a step moved, and only for the skew.

The cloud can only **retreat**: `disable scope: "arm"` names an arm whose
share goes to the first arm in manifest order that is not disabled (the
control). It is a reduction, so it lands on an `unlock_required` host
without an unlock — from any manifest whose envelope verified, even one
left staged — and needs no new plan. Every arm disabled is a Freeze for
the tag. A `disable` naming an arm the manifest does not have changes
nothing. There is no `reweight` directive: an adjustment upward is a new
plan (a generation, which waits on `unlock_required` and applies on
`auto`); an in-envelope adjustment without an unlock would be an explicit
per-target waiver, never inherited, and is not built.

`vectors/ramp.json` (generated by `tools/gen_ramp_vectors.py`, an
independent implementation) is the test: the walk before / at / between /
after steps, two skewed hosts across a step, the retreat, an unknown arm,
and every refused plan.

## Rollout holds (0.4.2)

A rollout stays on its current step until AirPrompter clears that step: by
a person's click, or by its evidence check when the agent opted in to
automatic dial-up. Both write the same value. The signed plan still rides
the manifest once; what moves is a small unsigned **hold** per experiment:

```
hold = { experimentId, atStepIndex }        (0 ≤ atStepIndex ≤ 7)
```

An experiment opts in with two manifest fields:

* `holdGated: true` — the plan is walked only as far as a hold allows.
  Absent (`false`): the plan walks on the clock, as above.
* `autoAdvance: false` — the plan is not walked inside a generation at
  all: a host serves `arms[].weightBps`, and only a new generation moves
  it. Absent: walked.

A manifest lists the capability `rollout_hold` (`capabilities.md`) when any
experiment whose plan has more than one step is `holdGated: true` or
`autoAdvance: false`, so a reader that cannot read holds refuses the
manifest rather than walking freely. AirPrompter writes every multi-step
plan hold-gated.

**The live step.** One function, the same in every SDK and on the service:

```
liveRampStep(plan, at, atStepIndex) = min(stepAt(plan, at), atStepIndex)
stepAt(plan, at)                     = the last step whose notBefore ≤ at, else 0
```

`atStepIndex` null is the clock alone. `vectors/live-step.json` holds the
cases.

**Step selection, per experiment, on each host:**

1. The experiment's `autoAdvance` is `false`: the arms' own weights. The
   plan is not walked; a new generation moves the host.
2. The local switch is `off`: the step this host last served for the
   experiment, frozen; the arms' own weights if it never served one.
3. Not `holdGated`: the plan walked on the clock (the rule above).
4. `holdGated`: from the **newest hold read** (below):
   * no usable read (none yet, or one stamped after the host's now), or a
     read with no entry for this experiment: the step this host last
     computed for it, else step 0;
   * else `liveRampStep(plan, read time, atStepIndex)`.

   The step is never past the clock's step now, and a step whose
   `notBefore` is still ahead serves the arms' own weights.

So a host steps from k to k+1 only on a read made **after** step k+1's
`notBefore` whose hold for that experiment is at least k+1. A read before
the boundary does not step, a silent or unreachable carrier keeps the host
where it is, and nothing on the wire takes a host past its signed plan.
A lower hold (a re-hold) brings the next run back down; a retreat is still
`disable scope: "arm"`, which lands whatever the hold says.

**The three carriers.** Holds reach a host three ways, each in the same
JSON shape:

| Carrier | Read at |
|---|---|
| the edge pointer's `holds` (`edge-pointer.schema.json`); a `304` re-reads the holds of the pointer last fetched | the answer's time |
| the manifest answer's `x-agent-holds` header, on `200` and `304` (`openapi.yaml`) | the answer's time |
| the datastore edge record's `holds` (`datastore-format.md`), written by the puller from either of the above | its `holdsFetchedAt`; ignored once older than the manifest's `leaseSeconds` |

A host keeps one observation: the newest read from any carrier. An older
read never replaces a newer one, and a read stamped after the host's now
(a clock that stepped back) is not taken. The datastore's lease is checked
when its read is taken: a read already taken is never lifted past what it
allowed at its own time. One exception to "newest": a cached pointer can
repeat an old document forever, so a host that has heard `x-agent-holds`
does not count the pointer document it had read before that answer while
the two disagree, however late it is read again, nor an earlier document
that comes back after another, until the origin answers
(`vectors/edge-poll.json` › `holds`). Holds are unsigned, like the
pointer; they can only hold a host back within the plan its signature
allows.

**What a registry writes.** A registry that serves holds puts them on
every carrier it serves (a pointer that drops `holds` reads as holding
nothing), and every read lists an entry for every hold-gated experiment
on the target: a missing entry keeps a running host
where it is and starts a fresh one at step 0, so the fleet would disagree.
A clear or a re-hold changes the edge pointer's body, and so its ETag (a
`304` re-reads the holds the host already has), and `x-agent-holds` is
never served from a cache. At most 32 holds, each `atStepIndex` 0–7;
anything else is no read at all. Datastore read times are the puller's
clock, so a puller's skew moves its fleet's steps by as much; keep its
clock synced. Every puller writing one datastore must speak 0.4.2 or
later: an older puller rewrites the edge record without the holds, and
its datastore-only hosts then hold where they are, or start at step 0.

**Runs.** A run reads the step once, at each slot's first place, so a
clear or a re-hold changes the next run, never one in flight. A disable
still reaches a run in flight (rule 2 of the run session).

**The local switch.** A customer can turn automatic walking off in their
own code (`autoAdvance: "off"`, Python `auto_advance="off"`); the default
is `"on"`, and a host may flip it while running. Off, each experiment
stays on the step the host last served for it and never walks further;
one it never served serves the arm weights its signed manifest states.
The switch never drops a host below a step it was already serving.

`vectors/ramp.json › holds` holds the selection cases: a hold at 0 past
its boundary, a read before the boundary, a tick that never ran, two
passed boundaries and one clear, a read with no entry, two experiments
held independently, each carrier alone, datastore holds fetched before a
boundary and holds older than `leaseSeconds`, the newer read winning, the
local switch, a one-step plan, a plan capped below 10000, and a plan that
is not hold-gated.

## Per-prompt experiments (S16)

A manifest carries **one experiment per slot**: `payload.experiments[]`, each
entry naming its `tag`. A render uses that entry's salt and arms:

```
experiment(tag) = the entry of experiments[] whose tag == tag
                  (else none)
arm(tag, subject) = assign(experiment(tag).salt, subject, experiment(tag).arms)
```

* Each experiment assigns on its **own** salt, so two slots split
  independently: a user in the candidate for `support.triage` is in the
  control for `support.reply` as often as anyone else. That is the point —
  one prompt's test never moves another's.
* A slot no experiment names is rendered from `slots[]` with arm `none`.
* Under a tagged experiment an arm's `overrides` name that slot only; the
  override may carry a **different `artifactId`** (a test against another
  prompt under the same key — D79); the runtime renders whatever the
  override says.
* The ramp plan, the retreat and `disable scope: "arm"` are per experiment;
  an arm-scoped disable names its `experimentId`, since arm names repeat
  across experiments.
* A slot is never in two experiments, and an override never names another
  experiment's slot: either is `experiment_conflict` (trust-chain M15), refused
  whole before a payload is fetched.
* An arm's `releaseDigest` is its release: the manifest's slots with its
  override in place and, 0.4.8, the manifest's `segments` block unchanged
  (`canonical-json.md` › The digest input). Segments never move an
  assignment: a run's bucket is hashed from the salt and the subject alone.

`vectors/assignment.json › perTag` holds the cases: one subject across two
experiments (each arm from its own salt, a third slot `none`) and the two
refused shapes.

## Vectors

`vectors/assignment.json` was generated by an independent Python
implementation (`hashlib`, `int.from_bytes(..., "big")`). Each case gives
the salt, the subject, the arm weights, and the expected `subjectHash`,
`bucket` and `arm`. The `refused` list names manifests an SDK must reject
before assigning: weights that do not sum to 10000, fewer than two arms, a
salt that is not base64url.
