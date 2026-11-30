"""The feedback catalogue (``protocol/schemas/feedback-signals.schema.json``)
normalised into window outcomes. Numbers, booleans and the declared enums
only; anything else — free text above all — is named in ``rejected`` and
never reaches the spool. ``protocol/vectors/feedback.json`` pins every rule.

Example::

    normalized = normalize_feedback({"thumbs": "up", "regenerations": 1, "custom": {"resolved": True}, "note": "free text"})
    normalized.outcomes   # {"thumbs": True, "regenerations": 1}
    normalized.rejected   # {"custom.resolved": "reserved_name", "note": "unknown_signal"}
    normalized.accepted   # True — at least one signal became an outcome
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from typing import Any, Literal, Mapping, TypedDict, Union

BOOLEAN_SIGNALS = ("flagged", "accepted", "edited", "regenerated", "copied", "followUp", "escalated", "abandoned", "corrected", "resolved", "reopened", "converted", "refunded", "slaMet")
UNIT_SIGNALS = ("editDistanceRatio", "judgeScore")
COUNT_SIGNALS = ("regenerations", "timeToAcceptMs")
#: T34: written by the runtime on a window (a golden-set run), never accepted from ``feedback()``; reserved so ``custom`` cannot shadow it.
RUNTIME_SIGNALS = ("goldenPass",)
CATALOGUE = frozenset({"thumbs", "correctedValue", "custom", *BOOLEAN_SIGNALS, *UNIT_SIGNALS, *COUNT_SIGNALS, *RUNTIME_SIGNALS})
#: AIR-2318 (protocol 4.5.0): a run is rated thumbs up or down only. ``rating`` (1 to 5 stars) left the catalogue: from
#: ``feedback()`` it is an unknown signal, under ``custom`` a reserved name, and a reader drops it from a row.
_RETIRED_SIGNALS = frozenset({"rating"})
OUTCOME_NAME = re.compile(r"^[a-z][a-zA-Z0-9]{0,31}$")

#: AIR-2318: what one value of each catalogue signal can add to an outcome, ``(min, max, whole)``, for a reader checking
#: the totals a writer sent (``spool-format.md`` › Readers). ``thumbs`` is not here: totals it cannot reach still refuse
#: the whole row.
_OUTCOME_RANGES: dict[str, tuple[float, float, bool]] = {
    **{name: (0, 1, True) for name in (*BOOLEAN_SIGNALS, *RUNTIME_SIGNALS)},
    **{name: (0, 1, False) for name in UNIT_SIGNALS},
    **{name: (0, math.inf, True) for name in COUNT_SIGNALS},
}


def outcome_totals_fit(name: str, totals: Mapping[str, Any]) -> bool:
    """Whether an outcome's totals could come from ``n`` values of its catalogue signal: ``n·min <= sum <= n·max`` and
    ``n·min² <= sumSq <= n·max²``, both whole for a whole-valued signal. A custom name is never checked.

    Example::

        outcome_totals_fit("accepted", {"n": 2, "sum": 1, "sumSq": 1})       # True: one yes of two
        outcome_totals_fit("judgeScore", {"n": 1, "sum": 7, "sumSq": 49})    # False
        outcome_totals_fit("rating", {"n": 1, "sum": 4, "sumSq": 16})        # False: retired
    """
    if name in _RETIRED_SIGNALS:
        return False
    bounds = _OUTCOME_RANGES.get(name)
    if bounds is None:
        return True
    low, high, whole = bounds
    n, total, squares = totals["n"], totals["sum"], totals["sumSq"]
    if n == 0:
        return total == 0 and squares == 0
    if whole and not (float(total).is_integer() and float(squares).is_integer()):
        return False
    return n * low <= total <= n * high and n * low**2 <= squares <= n * high**2


class RunRating(TypedDict, total=False):
    """How an end user rates a run (AIR-2318): TypeScript's ``RunRating``, a thumbs up or down, nothing else.
    ``ap.feedback`` still takes every other catalogue signal in the same mapping; there is no star scale.

    Example::

        ap.feedback(run_ref, {"thumbs": "up"})
        ap.feedback(run_ref, thumbs="down")   # the same, as a keyword
    """

    thumbs: Literal["up", "down"]


FeedbackRejection = str  # "invalid_value" | "invalid_name" | "reserved_name" | "unknown_signal" | "needs_slot_enum"


@dataclass
class NormalizedFeedback:
    #: True when at least one signal became an outcome — the value ``feedback()`` returns.
    accepted: bool
    outcomes: dict[str, Union[int, float, bool]] = field(default_factory=dict)
    rejected: dict[str, FeedbackRejection] = field(default_factory=dict)


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_finite_number(value: Any) -> bool:
    return (isinstance(value, (int, float)) and not isinstance(value, bool)) and math.isfinite(value)


def normalize_feedback(signals: Mapping[str, Any]) -> NormalizedFeedback:
    outcomes: dict[str, Union[int, float, bool]] = {}
    rejected: dict[str, FeedbackRejection] = {}
    for name, value in signals.items():
        if name == "thumbs":
            if value in ("up", "down"):
                outcomes["thumbs"] = value == "up"
            else:
                rejected[name] = "invalid_value"
        elif name in BOOLEAN_SIGNALS:
            if isinstance(value, bool):
                outcomes[name] = value
            else:
                rejected[name] = "invalid_value"
        elif name in UNIT_SIGNALS:
            if _is_finite_number(value) and 0 <= value <= 1:
                outcomes[name] = value
            else:
                rejected[name] = "invalid_value"
        elif name in COUNT_SIGNALS:
            if _is_int(value) and value >= 0:
                outcomes[name] = value
            else:
                rejected[name] = "invalid_value"
        elif name == "correctedValue":
            # Aggregating per enum value needs the slot's declared output check, which this writer does not hold yet.
            rejected[name] = "needs_slot_enum" if isinstance(value, str) and len(value) <= 64 else "invalid_value"
        elif name in RUNTIME_SIGNALS:
            rejected[name] = "reserved_name"
        elif name == "custom":
            if not isinstance(value, Mapping) or len(value) > 8:
                rejected[name] = "invalid_value"
                continue
            for custom_name, custom_value in value.items():
                if not isinstance(custom_name, str) or not OUTCOME_NAME.match(custom_name):
                    rejected[f"custom.{custom_name}"] = "invalid_name"
                elif custom_name in CATALOGUE or custom_name in _RETIRED_SIGNALS:
                    rejected[f"custom.{custom_name}"] = "reserved_name"
                elif isinstance(custom_value, bool) or _is_finite_number(custom_value):
                    outcomes[custom_name] = custom_value
                else:
                    rejected[f"custom.{custom_name}"] = "invalid_value"
        else:
            rejected[name] = "unknown_signal"
    return NormalizedFeedback(accepted=len(outcomes) > 0, outcomes=outcomes, rejected=rejected)
