"""Rollout holds (protocol 4.2.0, ``protocol/assignment-hash.md`` › Rollout holds): the step of a signed ramp plan a
host serves when AirPrompter must clear each step first. ``live_ramp_step`` is the one live-step function (the
TypeScript ``liveRampStep`` and the service's domain twin agree on ``vectors/live-step.json``); ``held_ramp_step``
applies it to one experiment from the newest hold read; ``newer_hold_observation`` is the merge rule the facade's one
merge point uses. A read never lifts a host above min(the plan's step at the read's time, atStepIndex), and nothing a
carrier says can move a host past its signed plan.

Example::

    live_ramp_step(plan, at="2026-09-14T06:00:00Z", at_step_index=1)   # {"index": 1, "weightBps": plan[1]["weightBps"]}
    held = held_ramp_step(experiment=experiment, now_ms=now_ms, observation=observation, auto_advance="on", last_index=None)
    held.step   # -1: the arms' own weights; else the plan step served, with held.weight_bps
    observation = newer_hold_observation(observation, HoldObservation(holds=tuple(parse_rollout_holds(pointer["holds"]) or ()), read_at_ms=now_ms))
"""

from __future__ import annotations

import datetime as dt
import math
from dataclasses import dataclass
from typing import Any, Literal, Mapping, Optional, Sequence

from .._util import instant
from .types import HoldObservation, RolloutHold

#: The local switch (``auto_advance``): ``"off"`` freezes each experiment at the step this process last served for it (the
#: signed arm weights when it never served one) and never walks further. Default ``"on"``.
AutoAdvance = Literal["on", "off"]

#: The highest plan index a hold can name: plans have at most eight steps.
MAX_STEP_INDEX = 7
MAX_HOLDS = 32


def _time_index(plan: Sequence[Mapping[str, Any]], at_ms: float) -> int:
    index = -1
    for i, step in enumerate(plan):
        if instant(step["notBefore"]) <= at_ms:
            index = i
    return index


def live_ramp_step(plan: Sequence[Mapping[str, Any]], *, at: str, at_step_index: Optional[int]) -> dict[str, Any]:
    """The live step: min(the last step whose ``notBefore`` <= ``at`` (else step 0), ``at_step_index``).
    ``at_step_index`` None is the clock alone. ``weightBps`` is that step's own, whatever its shape."""
    if not plan:
        raise ValueError("live_ramp_step needs a plan of at least one step")
    walked = max(0, _time_index(plan, instant(at)))
    index = walked if at_step_index is None else max(0, min(walked, at_step_index))
    return {"index": index, "weightBps": plan[index]["weightBps"]}


def parse_rollout_holds(value: Any) -> Optional[list[RolloutHold]]:
    """Holds as a carrier sent them, checked: a list of ``{experimentId, atStepIndex}``. Anything else is no read at all
    (None), never a guess. Two entries for one experiment keep the lower index."""
    if not isinstance(value, list) or len(value) > MAX_HOLDS:
        return None
    by_experiment: dict[str, int] = {}
    for entry in value:
        if not isinstance(entry, Mapping):
            return None
        experiment_id = entry.get("experimentId")
        at_step_index = entry.get("atStepIndex")
        # JSON has one number type: 1.0 is the integer 1, as a JavaScript reader sees it.
        if isinstance(at_step_index, float) and at_step_index.is_integer():
            at_step_index = int(at_step_index)
        if not isinstance(experiment_id, str) or not experiment_id or isinstance(at_step_index, bool) or not isinstance(at_step_index, int) or not 0 <= at_step_index <= MAX_STEP_INDEX:
            return None
        by_experiment[experiment_id] = min(at_step_index, by_experiment.get(experiment_id, MAX_STEP_INDEX))
    return [{"experimentId": experiment_id, "atStepIndex": index} for experiment_id, index in by_experiment.items()]


def newer_hold_observation(held: Optional[HoldObservation], next_read: Optional[HoldObservation], now_ms: float) -> Optional[HoldObservation]:
    """The merge rule: the newer read wins; an older one never replaces a newer one (equal times: the later arrival). A
    read stamped after ``now_ms`` (a clock that stepped back) is not a read yet and changes nothing."""
    if next_read is None or not math.isfinite(next_read.read_at_ms) or next_read.read_at_ms > now_ms:
        return held
    if held is None or next_read.read_at_ms >= held.read_at_ms:
        return next_read
    return held


def datastore_hold_observation(edge: Optional[Mapping[str, Any]], *, now_ms: float, lease_seconds: float) -> Optional[HoldObservation]:
    """The datastore edge record's holds as a read at their ``holdsFetchedAt``; None when absent or older than ``lease_seconds``."""
    if not edge or edge.get("holdsFetchedAt") is None:
        return None
    holds = parse_rollout_holds(edge.get("holds"))
    try:
        read_at_ms = instant(str(edge["holdsFetchedAt"]))
    except ValueError:
        return None
    if holds is None or read_at_ms > now_ms or now_ms - read_at_ms > lease_seconds * 1000:
        return None
    return HoldObservation(holds=tuple(holds), read_at_ms=read_at_ms)


@dataclass(frozen=True)
class HeldRampStep:
    #: The plan step served; -1 when the arms' own weights serve (no plan, the plan not walked, or before its first step).
    step: int
    weight_bps: list[int]
    #: The plan index computed (a walked or hold-gated plan, or a frozen one), for "stay on the last computed step"; None otherwise.
    index: Optional[int]


def held_ramp_step(*, experiment: Mapping[str, Any], now_ms: float, observation: Optional[HoldObservation], auto_advance: str, last_index: Optional[int]) -> HeldRampStep:
    """One experiment's step on this host (assignment-hash.md › Rollout holds):

    - the experiment's ``autoAdvance: false``: the arms' own weights, the plan never walked;
    - local ``"off"``: frozen at the step last computed (``last_index``); the arms' own weights when there is none;
    - not hold-gated: the plan walked on the clock, as before 4.2.0;
    - hold-gated: ``live_ramp_step`` at the newest read's time and its entry for this experiment. No usable read (none
      yet, or one stamped after ``now_ms``), or a read with no entry for it: the step last computed (``last_index``), else
      step 0. Never past the clock's step now.

    A step whose ``notBefore`` is still ahead serves the arms' own weights."""
    own = [int(arm["weightBps"]) for arm in experiment["arms"]]
    plan = experiment.get("ramp")
    if not plan or experiment.get("autoAdvance") is False:
        return HeldRampStep(-1, own, None)

    def served(index: int) -> HeldRampStep:
        if instant(plan[index]["notBefore"]) > now_ms:
            return HeldRampStep(-1, own, index)
        return HeldRampStep(index, [int(w) for w in plan[index]["weightBps"]], index)

    # The switch off never drops a host below a step it was serving: it stays there, and never walks further.
    if auto_advance == "off":
        return HeldRampStep(-1, own, None) if last_index is None else served(max(0, min(last_index, len(plan) - 1)))
    walked = _time_index(plan, now_ms)
    if experiment.get("holdGated") is not True:
        return served(walked) if walked >= 0 else HeldRampStep(-1, own, None)
    usable = observation is not None and observation.read_at_ms <= now_ms
    entry = next((hold for hold in observation.holds if hold["experimentId"] == experiment["experimentId"]), None) if usable and observation is not None else None
    if entry is not None and observation is not None:
        index = live_ramp_step(plan, at=_iso(observation.read_at_ms), at_step_index=entry["atStepIndex"])["index"]
    else:
        index = last_index if last_index is not None else 0
    return served(max(0, min(index, len(plan) - 1, max(walked, 0))))


def _iso(ms: float) -> str:
    whole = int(ms)
    stamp = dt.datetime.fromtimestamp(whole // 1000, tz=dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")
    return f"{stamp}.{whole % 1000:03d}Z"
