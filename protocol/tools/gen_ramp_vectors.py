#!/usr/bin/env python3
"""Generate protocol/vectors/ramp.json — the signed ramp plan's walk (S9), from an
independent implementation: the assignment hash from hashlib, the walk from the
rule in assignment-hash.md › The ramp plan.

Usage::

    $ python3 protocol/tools/gen_ramp_vectors.py protocol/vectors/ramp.json
"""
import base64
import hashlib
import json
import os
import sys
from datetime import datetime, timezone

MODULUS = 10000
SALT = "AAECAwQFBgcICQoLDA0ODw"
ARMS = ["control", "candidate"]


def instant(text: str) -> int:
    return int(datetime.strptime(text, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc).timestamp() * 1000)


def bucket(salt: str, subject: str) -> int:
    raw = base64.urlsafe_b64decode(salt + "=" * (-len(salt) % 4))
    h = hashlib.sha256(raw + subject.encode("utf-8")).digest()
    return int.from_bytes(h[:8], "big") % MODULUS


def effective_weights(arms_weights, ramp, now_ms):
    weights = list(arms_weights)
    for step in ramp:
        if instant(step["notBefore"]) <= now_ms:
            weights = list(step["weightBps"])
    return weights


def arm_for(bucket_value, names, weights, disabled):
    # A disabled arm's share goes to the first arm in manifest order that is not disabled; all disabled → None (agent-level refusal).
    if all(n in disabled for n in names):
        return None
    first_live = next(n for n in names if n not in disabled)
    effective = []
    for name, w in zip(names, weights):
        effective.append(0 if name in disabled else w)
    reassigned = sum(w for name, w in zip(names, weights) if name in disabled)
    effective[names.index(first_live)] += reassigned
    cumulative = 0
    for name, w in zip(names, effective):
        cumulative += w
        if bucket_value < cumulative:
            return name
    return names[-1]


ramp = [
    {"notBefore": "2026-09-14T02:00:00Z", "weightBps": [9500, 500]},
    {"notBefore": "2026-09-14T03:00:00Z", "weightBps": [7500, 2500]},
    {"notBefore": "2026-09-14T05:00:00Z", "weightBps": [5000, 5000]},
    {"notBefore": "2026-09-14T09:00:00Z", "weightBps": [0, 10000]},
]
arms_weights = [10000, 0]
subjects = [f"user-{i}" for i in range(1, 41)]

cases = []
for name, now, note in [
    ("before the first step: the arms' own weights", "2026-09-14T01:59:59Z", "nothing has started; the candidate has no share"),
    ("exactly at a step's notBefore: that step is in force", "2026-09-14T02:00:00Z", "notBefore is inclusive"),
    ("between steps: the last step that started", "2026-09-14T04:30:00Z", "the 03:00 step, not the 05:00 one"),
    ("after the last step: the plan's end", "2026-09-15T00:00:00Z", "100 % candidate, and it stays there"),
]:
    now_ms = instant(now)
    weights = effective_weights(arms_weights, ramp, now_ms)
    cases.append({
        "name": name,
        "now": now,
        "salt": SALT,
        "arms": [{"arm": a, "weightBps": w} for a, w in zip(ARMS, arms_weights)],
        "ramp": ramp,
        "directives": [],
        "expected": {"weightBps": weights, "assignments": [{"subject": s, "bucket": bucket(SALT, s), "arm": arm_for(bucket(SALT, s), ARMS, weights, set())} for s in subjects[:8]]},
        "note": note,
    })

# Two skewed hosts around the 03:00 step: A's clock is 30 s early, B's 30 s late. Subjects in the range the step moved differ for
# those 60 s and nobody moves from candidate back to control.
a_now, b_now = "2026-09-14T02:59:30Z", "2026-09-14T03:00:30Z"
wa = effective_weights(arms_weights, ramp, instant(a_now))
wb = effective_weights(arms_weights, ramp, instant(b_now))
skew = []
for s in subjects:
    b = bucket(SALT, s)
    skew.append({"subject": s, "bucket": b, "hostA": arm_for(b, ARMS, wa, set()), "hostB": arm_for(b, ARMS, wb, set())})
assert any(x["hostA"] != x["hostB"] for x in skew), "the vector must show a disagreement"
assert not any(x["hostA"] == "candidate" and x["hostB"] == "control" for x in skew), "monotone: nobody moves back"
cases.append({
    "name": "two skewed hosts across a step: they disagree only for subjects in the range the step moved, and nobody moves from candidate back to control",
    "salt": SALT,
    "arms": [{"arm": a, "weightBps": w} for a, w in zip(ARMS, arms_weights)],
    "ramp": ramp,
    "directives": [],
    "hosts": {"hostA": {"now": a_now, "weightBps": wa}, "hostB": {"now": b_now, "weightBps": wb}},
    "expected": {"assignments": skew, "disagreements": sum(1 for x in skew if x["hostA"] != x["hostB"])},
    "note": "a step is a clock instant; hosts with skewed clocks straddle it for the skew and no longer; the sticky bucket keeps the flip one-way",
})

# The retreat: disable scope:"arm" on the candidate — every subject goes to control, whatever the plan says now.
now = "2026-09-14T06:00:00Z"
weights = effective_weights(arms_weights, ramp, instant(now))
cases.append({
    "name": "disable scope arm: the candidate's share goes to the control, whatever the plan says now",
    "now": now,
    "salt": SALT,
    "arms": [{"arm": a, "weightBps": w} for a, w in zip(ARMS, arms_weights)],
    "ramp": ramp,
    "directives": [{"kind": "disable", "scope": "arm", "arm": "candidate", "experimentId": "exp_ramp", "issuedAt": "2026-09-14T05:30:00Z", "reason": "p95 regressed"}],
    "expected": {"weightBps": weights, "assignments": [{"subject": s, "bucket": bucket(SALT, s), "arm": arm_for(bucket(SALT, s), ARMS, weights, {"candidate"})} for s in subjects[:8]]},
    "note": "a reduction: it lands without an unlock (S4's pushable set) and needs no new plan",
})
cases.append({
    "name": "disable scope arm naming an arm the manifest does not have changes nothing",
    "now": now,
    "salt": SALT,
    "arms": [{"arm": a, "weightBps": w} for a, w in zip(ARMS, arms_weights)],
    "ramp": ramp,
    "directives": [{"kind": "disable", "scope": "arm", "arm": "shadow", "experimentId": "exp_ramp", "issuedAt": "2026-09-14T05:30:00Z"}],
    "expected": {"weightBps": weights, "assignments": [{"subject": s, "bucket": bucket(SALT, s), "arm": arm_for(bucket(SALT, s), ARMS, weights, set())} for s in subjects[:4]]},
    "note": "an unknown arm is not an unknown directive kind: the manifest verifies and the directive is ignored",
})

refused = [
    {"name": "steps must be strictly increasing", "arms": [{"arm": "control", "weightBps": 10000}, {"arm": "candidate", "weightBps": 0}], "ramp": [{"notBefore": "2026-09-14T03:00:00Z", "weightBps": [9500, 500]}, {"notBefore": "2026-09-14T02:00:00Z", "weightBps": [7500, 2500]}], "reason": "ramp_invalid"},
    {"name": "steps are at least an hour apart", "arms": [{"arm": "control", "weightBps": 10000}, {"arm": "candidate", "weightBps": 0}], "ramp": [{"notBefore": "2026-09-14T02:00:00Z", "weightBps": [9500, 500]}, {"notBefore": "2026-09-14T02:30:00Z", "weightBps": [7500, 2500]}], "reason": "ramp_invalid"},
    {"name": "a step names a weight per arm", "arms": [{"arm": "control", "weightBps": 10000}, {"arm": "candidate", "weightBps": 0}], "ramp": [{"notBefore": "2026-09-14T02:00:00Z", "weightBps": [10000]}], "reason": "ramp_invalid"},
    {"name": "a step's weights sum to 10000", "arms": [{"arm": "control", "weightBps": 10000}, {"arm": "candidate", "weightBps": 0}], "ramp": [{"notBefore": "2026-09-14T02:00:00Z", "weightBps": [9000, 500]}], "reason": "ramp_invalid"},
    {"name": "at most eight steps", "arms": [{"arm": "control", "weightBps": 10000}, {"arm": "candidate", "weightBps": 0}], "ramp": [{"notBefore": f"2026-09-{14 + i // 24:02d}T{i % 24:02d}:00:00Z", "weightBps": [10000 - 1000 * (i + 1), 1000 * (i + 1)]} for i in range(9)], "reason": "ramp_invalid"},
    {"name": "an empty plan is not a plan", "arms": [{"arm": "control", "weightBps": 10000}, {"arm": "candidate", "weightBps": 0}], "ramp": [], "reason": "ramp_invalid"},
]

# 4.2.0, rollout holds (assignment-hash.md › Rollout holds): which step each experiment serves, from the reads a host made.
# A read is what one carrier said at one time: the edge pointer's `holds`, the manifest answer's `x-agent-holds`, or the
# datastore edge record (read at its `holdsFetchedAt`, ignored once older than `leaseSeconds`). The newest valid read
# decides; an older one never replaces it.
def time_index(plan, at_ms):
    index = -1
    for i, step in enumerate(plan):
        if instant(step["notBefore"]) <= at_ms:
            index = i
    return index


def held_step(experiment, now, reads, local, lease_seconds, last_steps):
    plan = experiment.get("ramp")
    own = [arm["weightBps"] for arm in experiment["arms"]]
    if not plan or experiment.get("autoAdvance") is False:
        return {"step": -1, "weightBps": own}
    now_ms = instant(now)
    if local == "off":
        # Frozen at the step this host last served; the signed weights when it never served one.
        if experiment["experimentId"] not in last_steps:
            return {"step": -1, "weightBps": own}
        frozen = min(last_steps[experiment["experimentId"]], len(plan) - 1)
        return {"step": frozen, "weightBps": list(plan[frozen]["weightBps"])} if instant(plan[frozen]["notBefore"]) <= now_ms else {"step": -1, "weightBps": own}
    walked = time_index(plan, now_ms)
    if not experiment.get("holdGated"):
        return {"step": walked, "weightBps": list(plan[walked]["weightBps"]) if walked >= 0 else own}
    valid = [r for r in reads if instant(r["readAt"]) <= now_ms and (r["carrier"] != "datastore" or now_ms - instant(r["readAt"]) <= lease_seconds * 1000)]
    newest = None
    for r in valid:
        if newest is None or instant(r["readAt"]) >= instant(newest["readAt"]):
            newest = r
    # No usable read, or one without this experiment's entry: the step this host last computed, else step 0.
    entry = None if newest is None else next((h for h in newest["holds"] if h["experimentId"] == experiment["experimentId"]), None)
    if entry is None:
        index = last_steps.get(experiment["experimentId"], 0)
    else:
        index = min(max(time_index(plan, instant(newest["readAt"])), 0), entry["atStepIndex"])
    index = min(index, len(plan) - 1, max(walked, 0))
    if instant(plan[index]["notBefore"]) > now_ms:
        return {"step": -1, "weightBps": own}
    return {"step": index, "weightBps": list(plan[index]["weightBps"])}


def experiment_of(experiment_id, ramp_plan, **flags):
    return {"experimentId": experiment_id, "arms": [{"arm": a, "weightBps": w} for a, w in zip(ARMS, arms_weights)], "ramp": ramp_plan, **flags}


GATED = experiment_of("exp_a", ramp, autoAdvance=True, holdGated=True)
GATED_B = experiment_of("exp_b", ramp, autoAdvance=True, holdGated=True)
ONE_STEP = experiment_of("exp_a", [{"notBefore": "2026-09-14T02:00:00Z", "weightBps": [9000, 1000]}], autoAdvance=True, holdGated=True)
CAPPED = experiment_of("exp_a", [{"notBefore": "2026-09-14T02:00:00Z", "weightBps": [9000, 1000]}, {"notBefore": "2026-09-14T04:00:00Z", "weightBps": [5000, 5000]}], autoAdvance=True, holdGated=True)
TIMED = experiment_of("exp_a", ramp)
NOT_WALKED = experiment_of("exp_a", ramp, autoAdvance=False, holdGated=True)


def read(carrier, at, *holds):
    return {"carrier": carrier, "readAt": at, "holds": [{"experimentId": e, "atStepIndex": i} for e, i in holds]}


hold_inputs = [
    ("no read at all: a hold-gated plan serves step 0 however much time passed", "2026-09-15T00:00:00Z", "on", [GATED], [], {}),
    ("hold at 0 with the boundary passed: stays on step 0", "2026-09-14T04:00:00Z", "on", [GATED], [read("pointer", "2026-09-14T03:30:00Z", ("exp_a", 0))], {}),
    ("the tick never ran (the hold is still 0) at the plan's end: stays on step 0", "2026-09-15T00:00:00Z", "on", [GATED], [read("pointer", "2026-09-14T23:59:00Z", ("exp_a", 0))], {}),
    ("cleared to 1, read before step 1's boundary and no read after: stays on step 0", "2026-09-14T04:00:00Z", "on", [GATED], [read("pointer", "2026-09-14T02:30:00Z", ("exp_a", 1))], {}),
    ("cleared to 1 and read after two passed boundaries: step 1, never step 2", "2026-09-14T06:00:00Z", "on", [GATED], [read("pointer", "2026-09-14T05:30:00Z", ("exp_a", 1))], {}),
    ("cleared to 3 and read between steps 1 and 2: the read's time decides (step 1)", "2026-09-14T10:00:00Z", "on", [GATED], [read("pointer", "2026-09-14T04:00:00Z", ("exp_a", 3))], {}),
    ("a read without this experiment's entry: stays on the step last computed", "2026-09-14T06:00:00Z", "on", [GATED], [read("pointer", "2026-09-14T05:30:00Z", ("exp_other", 3))], {"exp_a": 1}),
    ("a read without this experiment's entry, nothing computed before: step 0", "2026-09-14T06:00:00Z", "on", [GATED], [read("pointer", "2026-09-14T05:30:00Z")], {}),
    ("two hold-gated experiments on one target: one held, one cleared, each on its own", "2026-09-14T10:00:00Z", "on", [GATED, GATED_B], [read("pointer", "2026-09-14T09:30:00Z", ("exp_a", 0), ("exp_b", 3))], {}),
    ("the hold delivered only by the manifest header", "2026-09-14T06:00:00Z", "on", [GATED], [read("header", "2026-09-14T05:30:00Z", ("exp_a", 2))], {}),
    ("the hold delivered only by the datastore edge record", "2026-09-14T06:00:00Z", "on", [GATED], [read("datastore", "2026-09-14T05:30:00Z", ("exp_a", 2))], {}),
    ("datastore holds fetched before step 2's boundary and read from the store after it: stays on step 1", "2026-09-14T06:00:00Z", "on", [GATED], [read("datastore", "2026-09-14T04:30:00Z", ("exp_a", 2))], {}),
    ("datastore holds older than leaseSeconds are ignored: no read, step 0", "2026-09-14T08:00:00Z", "on", [GATED], [read("datastore", "2026-09-14T05:30:00Z", ("exp_a", 2))], {}),
    ("an older read never replaces a newer one: the newer re-hold wins whatever the order", "2026-09-14T10:00:00Z", "on", [GATED], [read("pointer", "2026-09-14T09:40:00Z", ("exp_a", 1)), read("header", "2026-09-14T09:30:00Z", ("exp_a", 3))], {}),
    ("the newest carrier decides: a fresh datastore record over an older pointer read", "2026-09-14T10:00:00Z", "on", [GATED], [read("pointer", "2026-09-14T09:00:00Z", ("exp_a", 1)), read("datastore", "2026-09-14T09:45:00Z", ("exp_a", 3))], {}),
    ("pointer_hold: a hold keeps the host serving its current step past later boundaries", "2026-09-14T10:00:00Z", "on", [GATED], [read("pointer", "2026-09-14T09:30:00Z", ("exp_a", 1))], {}),
    ("pointer_hold: no pointer field moves a host past the signed plan", "2026-09-14T10:00:00Z", "on", [GATED], [read("pointer", "2026-09-14T09:30:00Z", ("exp_a", 7))], {}),
    ("local autoAdvance off, never served a step: the signed arm weights", "2026-09-14T10:00:00Z", "off", [GATED], [read("pointer", "2026-09-14T09:30:00Z", ("exp_a", 3))], {}),
    ("walked to step 2, local autoAdvance off, plan time and a clear pass: stays at 2", "2026-09-14T10:00:00Z", "off", [GATED], [read("pointer", "2026-09-14T09:30:00Z", ("exp_a", 3))], {"exp_a": 2}),
    ("a timed plan walked to step 1, local autoAdvance off: stays at 1 past later boundaries", "2026-09-14T10:00:00Z", "off", [TIMED], [], {"exp_a": 1}),
    ("the experiment's autoAdvance false: the arms' own weights", "2026-09-14T10:00:00Z", "on", [NOT_WALKED], [read("pointer", "2026-09-14T09:30:00Z", ("exp_a", 3))], {}),
    ("a one-step plan, held at 0: its one step", "2026-09-14T10:00:00Z", "on", [ONE_STEP], [read("pointer", "2026-09-14T09:30:00Z", ("exp_a", 0))], {}),
    ("a plan capped below 10000: cleared past its end, it stops at its last step", "2026-09-14T10:00:00Z", "on", [CAPPED], [read("pointer", "2026-09-14T09:30:00Z", ("exp_a", 7))], {}),
    ("a plan not hold-gated walks on the clock, whatever a read says", "2026-09-14T06:00:00Z", "on", [TIMED], [read("pointer", "2026-09-14T05:30:00Z", ("exp_a", 0))], {}),
    ("before the plan's first step: the arms' own weights, even cleared", "2026-09-14T01:30:00Z", "on", [GATED], [read("pointer", "2026-09-14T01:00:00Z", ("exp_a", 3))], {}),
    ("a read stamped after now (the clock stepped back) is no read: the older read decides", "2026-09-14T06:00:00Z", "on", [GATED], [read("pointer", "2026-09-14T05:30:00Z", ("exp_a", 2)), read("header", "2026-09-14T06:10:00Z", ("exp_a", 0))], {}),
    ("no usable read at all, a step computed before: it stands", "2026-09-14T06:00:00Z", "on", [GATED], [read("header", "2026-09-14T06:10:00Z", ("exp_a", 3))], {"exp_a": 1}),
]
LEASE_SECONDS = 7200
holds_cases = []
for name, now, local, experiments, reads, last_steps in hold_inputs:
    holds_cases.append({
        "name": name,
        "now": now,
        "localAutoAdvance": local,
        "leaseSeconds": LEASE_SECONDS,
        "experiments": experiments,
        "reads": reads,
        "lastSteps": last_steps,
        "expected": {e["experimentId"]: held_step(e, now, reads, local, LEASE_SECONDS, last_steps) for e in experiments},
    })
assert holds_cases[8]["expected"]["exp_a"]["step"] == 0 and holds_cases[8]["expected"]["exp_b"]["step"] == 3, "two experiments are held independently"

doc = {
    "$comment": "Generated by protocol/tools/gen_ramp_vectors.py from an independent implementation (hashlib; the walk as assignment-hash.md states it). See assignment-hash.md › The ramp plan and › Rollout holds.",
    "protocol": open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "VERSION"), encoding="utf-8").read().strip(),
    "modulus": MODULUS,
    "cases": cases,
    "refused": refused,
    "holds": holds_cases,
}
with open(sys.argv[1], "w", encoding="utf-8") as f:
    json.dump(doc, f, indent=2)
    f.write("\n")
print(f"{len(cases)} cases, {len(refused)} refused -> {sys.argv[1]}")
