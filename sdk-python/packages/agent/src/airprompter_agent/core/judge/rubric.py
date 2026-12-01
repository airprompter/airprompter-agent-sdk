"""The sealed judge rubric (protocol 4.7.0, ``rubric_slots``, AIR-2177): an agent's success criteria as a slot of their
own, reviewed and signed into the release like a prompt. The slot is ``{ tag, kind: "rubric", requires:
["rubric_slots"], contentHash, byteLength }``, its tag ``<graded slot>.rubric``; the bytes under ``contentHash`` are the
canonical JSON of ``{ appliesTo, rubricId: "agent-judge-criteria@2", criteria: [{ id, text }] }``
(``protocol/schemas/rubric.schema.json``). A rubric is read, never placed.

``rubric_for`` decides which criteria grade a slot: while the slot is in an experiment and an arm carries a rubric
override for it, that override's (the candidate's), so ONE criteria set grades every arm and the comparison is fair;
else the top-level rubric slot; else none. A payload that is missing, unreadable or inconsistent is no rubric, never a
refusal: the judge then scores nothing (``judge_no_rubric``) and the release keeps serving.

Example::

    rubric = rubric_for(RubricRelease(payload=manifest["payload"], payloads=payloads), "support.triage",
                        on_invalid=lambda tag: log({"event": "judge_rubric_invalid", "tag": tag}))
    if rubric:
        reply = my_model(judge_prompt(sealed_judge_rubric(rubric), final_text))  # criteria in order, then the protection lens
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Callable, Mapping, Optional

from .._util import parse_json
from ..protocol.assignment import RUBRIC_KIND, rubric_tag_of, servable_rubric_overrides, servable_rubrics, servable_slots
from . import PROTECTION_CRITERIA, JudgeRubric

#: The one rubric document version this SDK reads; any other ``rubricId`` is no rubric.
RUBRIC_ID = "agent-judge-criteria@2"
#: 1–7 criteria, ids ``c1``…``c99`` unique, each text 1–280 characters with something other than space, no control character.
RUBRIC_LIMITS = {"maxCriteria": 7, "maxCriterionChars": 280}
_CRITERION_ID = re.compile(r"^c[1-9][0-9]?$")
_CONTROL = re.compile(r"[\u0000-\u001f\u007f-\u009f]")


@dataclass(frozen=True)
class SealedRubric:
    """A sealed rubric as the judge reads it."""
    applies_to: str
    rubric_id: str
    #: ``(id, text)`` pairs, in order.
    criteria: tuple[tuple[str, str], ...]


@dataclass(frozen=True)
class RubricRelease:
    """The release a rubric is read from: the signed payload and the verified payload bytes it names."""
    payload: Mapping[str, Any]
    payloads: Mapping[str, bytes]


def parse_rubric(data: bytes, applies_to: str) -> Optional[SealedRubric]:
    """The rubric document for ``applies_to``, or None when the bytes are not one (not JSON, another shape, another slot)."""
    try:
        # As the TypeScript twin's JSON.parse reads it (NaN and the like refused).
        document = parse_json(bytes(data).decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return None
    if not isinstance(document, dict) or set(document) != {"appliesTo", "criteria", "rubricId"}:
        return None
    if document["appliesTo"] != applies_to or document["rubricId"] != RUBRIC_ID:
        return None
    listed = document["criteria"]
    if not isinstance(listed, list) or not 1 <= len(listed) <= RUBRIC_LIMITS["maxCriteria"]:
        return None
    ids: set[str] = set()
    criteria: list[tuple[str, str]] = []
    for entry in listed:
        if not isinstance(entry, dict) or set(entry) != {"id", "text"}:
            return None
        criterion_id, text = entry["id"], entry["text"]
        if not isinstance(criterion_id, str) or not _CRITERION_ID.fullmatch(criterion_id) or criterion_id in ids:
            return None
        # Characters (code points), as the TypeScript twin and the schema count them.
        if not isinstance(text, str) or not 1 <= len(text) <= RUBRIC_LIMITS["maxCriterionChars"] or not text.strip() or _CONTROL.search(text):
            return None
        ids.add(criterion_id)
        criteria.append((criterion_id, text))
    return SealedRubric(applies_to=applies_to, rubric_id=RUBRIC_ID, criteria=tuple(criteria))


def rubric_entry_for(payload: Mapping[str, Any], slot_tag: str) -> Optional[Mapping[str, Any]]:
    """The rubric entry that grades ``slot_tag`` in this release (the candidate's override first), or None."""
    if not any(slot.get("tag") == slot_tag for slot in servable_slots(payload)):
        return None
    for experiment, _arm, override in servable_rubric_overrides(payload):
        if experiment.get("tag") == slot_tag:
            return override
    return next((slot for applies_to, slot in servable_rubrics(payload) if applies_to == slot_tag), None)


def rubric_for(release: RubricRelease, slot_tag: str, on_invalid: Optional[Callable[[str], None]] = None) -> Optional[SealedRubric]:
    """The rubric that grades ``slot_tag`` in this release, or None. ``on_invalid`` hears of a rubric entry whose payload
    is missing, unreadable or inconsistent (the caller logs ``judge_rubric_invalid``); that slot then has no rubric."""
    entry = rubric_entry_for(release.payload, slot_tag)
    if entry is None:
        return None
    content_hash = entry.get("contentHash")
    data = release.payloads.get(content_hash) if isinstance(content_hash, str) else None
    rubric = parse_rubric(data, slot_tag) if data is not None and entry.get("kind") == RUBRIC_KIND and entry.get("tag") == rubric_tag_of(slot_tag) else None
    if rubric is None and on_invalid is not None:
        on_invalid(str(entry.get("tag")))
    return rubric


def sealed_judge_rubric(rubric: SealedRubric) -> JudgeRubric:
    """The judge rubric a sealed rubric reads as: its criteria texts in order, then the protection lens."""
    return JudgeRubric(name="sealed", criteria=tuple(text for _id, text in rubric.criteria), protection=PROTECTION_CRITERIA)


class JudgeError(Exception):
    """A ``"sealed"`` judgement that could not be placed on one slot: the run used several rubric-bearing slots and
    named none (``code`` ``judge_slot_required``)."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
