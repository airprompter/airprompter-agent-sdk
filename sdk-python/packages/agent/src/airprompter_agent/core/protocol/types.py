"""Wire shapes the protocol adds as named types (4.2.0, ``protocol/assignment-hash.md`` › Rollout holds): one
experiment's rollout hold, and one read of the holds from a carrier. The rest of the wire stays plain dicts, checked by
the trust chain and the vectors.

Example::

    from airprompter_agent.core.protocol.types import HoldObservation

    hold = {"experimentId": "exp_1", "atStepIndex": 1}               # a RolloutHold
    observation = HoldObservation(holds=(hold,), read_at_ms=now_ms)  # what a carrier said, and when
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TypedDict


class RolloutHold(TypedDict):
    """The highest index into one experiment's signed ``ramp`` a host may serve."""

    experimentId: str
    atStepIndex: int


@dataclass(frozen=True)
class HoldObservation:
    """One read of the holds: what a carrier said (the edge pointer, the manifest answer's ``x-agent-holds``, the
    datastore edge record), and when. ``read_at_ms`` is the answer's time; for datastore holds, their ``holdsFetchedAt``."""

    holds: tuple[RolloutHold, ...]
    read_at_ms: float
