"""Segments in your code (``protocol/audiences.md`` › Segments › Choosing a value by segment; AIR-2683): the value
``by_segment`` picks from a slot's sealed segments, for the customer's own branching (it never picks the prompt: the
slot's variant rules do). SDK-local: nothing here is on the wire, in a row or in a run reference. The twin of the
TypeScript core helpers (``segmentKeyIds``, ``segmentAttributeIndex``, ``bySegment``). Internal (in no ``__all__``
promise): the prompt handle, the tests and the conformance adapter import it from here.

Example::

    index = segment_attribute_index(read_segments(payload.get("segments")))   # {"aud_…": SegmentIndexEntry("plan", False), …}
    branches = [{"ids": segment_key_ids("aud_Pe…&aud_Sc…"), "value": "large-model"}]
    by_segment({"plan": "aud_Pe…", "company_size": "aud_Sc…"}, index, branches, "small-model")   # ("large-model", [])
"""

from __future__ import annotations

import re
from types import MappingProxyType
from typing import Any, Mapping, NamedTuple, Optional, Sequence

from .assignment import SealedSegments

#: The code of the ``TypeError`` a ``by_segment`` call's keys are refused with, for what they show alone.
SEGMENT_KEY_INVALID = "segment_key_invalid"


def segment_key_invalid(rule: str) -> TypeError:
    """A ``TypeError("segment_key_invalid: <rule>")`` whose ``code`` is ``segment_key_invalid``. ``rule`` names the rule
    broken and never echoes the caller's key text."""
    error = TypeError(f"{SEGMENT_KEY_INVALID}: {rule}")
    error.code = SEGMENT_KEY_INVALID  # type: ignore[attr-defined]
    return error

#: A canonical ``aud_`` id: the base64url of exactly 16 bytes, its last character carrying 4 zero bits.
_SEGMENT_KEY_ID = re.compile(r"aud_[A-Za-z0-9_-]{21}[AQgw]")

def segment_key_ids(key: str) -> list[str]:
    """A ``by_segment`` key as the customer writes it: one string, the branch's ids joined by ``&`` (outside the id alphabet)."""
    return key.split("&")


class SegmentIndexEntry(NamedTuple):
    """An id's attribute ``key``, and whether it is that attribute's Unknown."""

    key: str
    unknown: bool


def segment_attribute_index(sealed: Optional[SealedSegments]) -> Optional[Mapping[str, SegmentIndexEntry]]:
    """Each id the reader can read (every bucket id and the Unknown of each attribute it measures, marked ``unknown``)
    → its entry. Read-only. None exactly when there is no block; a block unreadable as a whole, or with no attribute
    read, holds no id."""
    if sealed is None:
        return None
    index: dict[str, SegmentIndexEntry] = {}
    for attribute in sealed.attributes:
        index[attribute.unknown_id] = SegmentIndexEntry(attribute.key, True)
        for bucket_id in attribute.values.values() if attribute.values is not None else (span[2] for span in attribute.spans):
            index[bucket_id] = SegmentIndexEntry(attribute.key, False)
    return MappingProxyType(index)


def by_segment(segments: Optional[Mapping[str, str]], index: Optional[Mapping[str, SegmentIndexEntry]], branches: Sequence[Mapping[str, Any]], fallback: Any) -> tuple[Any, list[str]]:
    """``by_segment`` over branches ``{"ids", "value"}``: the value of the one branch the slot is in (for each id,
    ``segments``, attribute key → id, hold it under its own attribute), else ``fallback``; and the sorted reasons
    anything was set aside (``attribute_repeated``, ``attribute_sets_differ``, ``id_not_in_block``, ``unknown_segment``:
    a branch naming an attribute's Unknown never matches, so Unknown always falls to ``fallback``). Raises
    ``segment_key_invalid(rule)`` for what the branches show alone, whatever the block: an id that is not a
    canonical ``aud_`` id, a branch with no ids, an id twice in a branch, branches naming different numbers of ids, two
    branches with one id set. ``index`` None (no block): ``fallback`` and nothing set aside."""
    if isinstance(branches, (str, bytes)) or not isinstance(branches, Sequence):
        raise segment_key_invalid("values are not a mapping")
    seen: set[frozenset[str]] = set()
    for branch in branches:
        ids = branch.get("ids") if isinstance(branch, Mapping) else None
        if not isinstance(ids, (list, tuple)) or not ids:
            raise segment_key_invalid("a branch names no id")
        if not all(isinstance(id_, str) and _SEGMENT_KEY_ID.fullmatch(id_) for id_ in ids):
            raise segment_key_invalid("a part is not a canonical aud_ id")
        id_set = frozenset(ids)
        if len(id_set) != len(ids):
            raise segment_key_invalid("a branch names an id twice")
        if len(ids) != len(branches[0]["ids"]):
            raise segment_key_invalid("branches name different numbers of ids")
        if id_set in seen:
            raise segment_key_invalid("two branches name the same ids")
        seen.add(id_set)
    if index is None:
        return fallback, []
    reasons: set[str] = set()
    kept: list[Mapping[str, Any]] = []
    for branch in branches:
        if not all(id_ in index for id_ in branch["ids"]):
            reasons.add("id_not_in_block")
        elif len({index[id_].key for id_ in branch["ids"]}) != len(branch["ids"]):
            reasons.add("attribute_repeated")
        elif any(index[id_].unknown for id_ in branch["ids"]):
            reasons.add("unknown_segment")
        else:
            kept.append(branch)
    if len({frozenset(index[id_].key for id_ in branch["ids"]) for branch in kept}) > 1:
        reasons.add("attribute_sets_differ")
        kept = []
    held = segments if isinstance(segments, Mapping) else {}
    hit = next((branch for branch in kept if all(held.get(index[id_].key) == id_ for id_ in branch["ids"])), None)
    return (hit["value"] if hit is not None else fallback), sorted(reasons)
