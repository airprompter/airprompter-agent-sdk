"""The slot's inference settings (``slots[].inference``, and on a workflow step), applied to a
wrapped provider call. The release owns them: a version's temperature, top-p, output cap, stop sequences and reasoning
effort are reviewed and sealed with the prompt text, so the call goes out with those values whatever the call site
wrote — and a call site that wrote a different value is told once, in the log, never failed. The wire carries integers
(canonical-json.md); the providers take floats, converted here.

Settings are sealed for the release's model, and the adapter has already put that model on the call
(``choose_model``): a call to another model is declined before it gets here.

Example::

    applied = apply_inference("chat", {"model": "gpt-5", "temperature": 1, "max_tokens": 900}, {"temperatureMilli": 200, "maxOutputTokens": 400})
    applied.params       # {"model": "gpt-5", "temperature": 0.2, "max_completion_tokens": 400} — max_tokens dropped: one lever, not two
    applied.overridden   # ["temperature", "max_tokens"]: told once in the log, never failed

With ``accepted`` (the keywords the installed client's method takes), a setting whose parameter is not among them is
left off and reported with reason ``client``; without it (the default, and always in TypeScript) nothing is::

    apply_inference("messages", {"max_tokens": 10}, {"temperatureMilli": 200}, accepted={"model", "max_tokens", "messages"}).unsupported
    # [{"setting": "temperatureMilli", "reason": "client"}]
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import AbstractSet, Any, Iterable, Literal, Mapping, Optional

#: The settings in one order, so every log line and every SDK names them alike.
INFERENCE_KEYS = ("temperatureMilli", "topPBps", "maxOutputTokens", "stopSequences", "reasoningEffort")

#: The provider parameter each setting lands on, per request shape; None when the shape has no such parameter.
_PARAMETER: dict[str, dict[str, Optional[str]]] = {
    "chat": {"temperatureMilli": "temperature", "topPBps": "top_p", "maxOutputTokens": "max_completion_tokens", "stopSequences": "stop", "reasoningEffort": "reasoning_effort"},
    "responses": {"temperatureMilli": "temperature", "topPBps": "top_p", "maxOutputTokens": "max_output_tokens", "stopSequences": None, "reasoningEffort": "reasoning"},
    "messages": {"temperatureMilli": "temperature", "topPBps": "top_p", "maxOutputTokens": "max_tokens", "stopSequences": "stop_sequences", "reasoningEffort": None},
}

#: Why a setting was not applied: the request shape has no such parameter; Messages takes one sampling parameter
#: (temperature goes, top-p does not); Messages takes none beside a ``thinking`` block the call site set; the client's
#: method takes no such keyword (not in ``accepted``: ``anthropic`` 2.14 dropped ``temperature`` and ``top_p``), so the
#: call goes out without it rather than failing on the client's ``TypeError``, or the API version the client sends
#: refuses it (``refused_at_api_version``).
UnsupportedReason = Literal["shape", "one_sampling_parameter", "thinking", "client"]

#: From this Anthropic API version (the ``anthropic-version`` header the client sends) the Messages API refuses
#: ``temperature``, ``top_p`` and ``top_k`` on every model with a 400. A client sending it refuses them, so a sealed
#: sampling setting is left off with reason ``client``, as for a keyword the client's method does not take.
SAMPLING_REFUSED_FROM_API_VERSION = "2026-10-21"
_SAMPLING_PARAMETERS = frozenset({"temperature", "top_p", "top_k"})
_API_VERSION = re.compile(r"\d{4}-\d{2}-\d{2}")


def refused_at_api_version(version: Any) -> frozenset[str]:
    """The Messages parameters an ``anthropic-version`` of ``version`` refuses; none for an older version, or for one
    that is not a date (a Bedrock ``bedrock-2023-05-31``, an unreadable header): nothing is guessed."""
    if isinstance(version, str) and _API_VERSION.fullmatch(version.strip()) and version.strip() >= SAMPLING_REFUSED_FROM_API_VERSION:
        return _SAMPLING_PARAMETERS
    return frozenset()


def accepted_without(accepted: Optional[Iterable[str]], refused: Iterable[str], kind: str, params: Mapping[str, Any]) -> Optional[frozenset[str]]:
    """``accepted`` (for ``apply_inference``) with the parameters in ``refused`` taken out. ``accepted`` None (the
    client takes anything) becomes every keyword the call names plus every parameter a setting lands on for ``kind``."""
    refused = frozenset(refused)
    if not refused:
        return None if accepted is None else frozenset(accepted)
    base = set(accepted) if accepted is not None else {*params, *(p for p in _PARAMETER.get(kind, {}).values() if p is not None)}
    return frozenset(base - refused)


def temperature_of(inference: Mapping[str, Any]) -> Optional[float]:
    value = inference.get("temperatureMilli")
    return None if value is None else value / 1000


def top_p_of(inference: Mapping[str, Any]) -> Optional[float]:
    value = inference.get("topPBps")
    return None if value is None else value / 10000


def _value_for(key: str, inference: Mapping[str, Any]) -> Any:
    """A JSON null in the block is unset (the schema forbids it; a lenient reader treats it as absent)."""
    if key == "temperatureMilli":
        return temperature_of(inference)
    if key == "topPBps":
        return top_p_of(inference)
    if key == "stopSequences":
        stops = inference.get("stopSequences")
        return list(stops) if stops is not None else None
    return inference.get(key)


def _same(left: Any, right: Any) -> bool:
    try:
        return json.dumps(left, sort_keys=True) == json.dumps(right, sort_keys=True)
    except (TypeError, ValueError):
        return False


@dataclass
class AppliedInference:
    params: dict[str, Any]
    #: Parameters the call site had set to something else: the release's value replaced them.
    overridden: list[str] = field(default_factory=list)
    #: Settings that were not applied, each as ``{"setting": …, "reason": …}``.
    unsupported: list[dict[str, str]] = field(default_factory=list)


def apply_inference(kind: str, params: Mapping[str, Any], inference: Mapping[str, Any], accepted: Optional[Iterable[str]] = None, *, one_sampling: bool = False) -> AppliedInference:
    """A copy of ``params`` with the slot's settings applied; the original mapping is never mutated.

    ``accepted``, when given, is every keyword the client's method takes. A setting whose parameter is not among them
    is left off (with any value the call site wrote under that parameter, which the client would refuse the same way)
    and reported as ``{"setting": …, "reason": "client"}``. One exception: an OpenAI chat client that takes no
    ``max_completion_tokens`` but takes ``max_tokens`` (an older ``openai`` release) gets the cap as ``max_tokens``, the
    same lever. A keyword the call site wrote that no setting covers is the call site's, and is left as written.

    ``one_sampling``: the model takes one sampling parameter whatever the shape (a Claude model through LiteLLM's chat
    shape), so with both sealed the temperature goes and top-p is left off with reason ``one_sampling_parameter``, as
    the Messages shape always does."""
    out: dict[str, Any] = dict(params)
    applied = AppliedInference(params=out)
    takes: Optional[AbstractSet[str]] = None if accepted is None else frozenset(accepted)
    table = _PARAMETER.get(kind, {})
    thinking = kind == "messages" and out.get("thinking") is not None
    both_sampling = (kind == "messages" or one_sampling) and inference.get("temperatureMilli") is not None and inference.get("topPBps") is not None
    for key in INFERENCE_KEYS:
        value = _value_for(key, inference)
        if value is None:
            continue
        parameter = table.get(key)
        if parameter is None:
            applied.unsupported.append({"setting": key, "reason": "shape"})
            continue
        if thinking and key in ("temperatureMilli", "topPBps"):
            applied.unsupported.append({"setting": key, "reason": "thinking"})
            continue
        if both_sampling and key == "topPBps":
            applied.unsupported.append({"setting": key, "reason": "one_sampling_parameter"})
            continue
        if takes is not None and parameter not in takes:
            out.pop(parameter, None)
            if kind == "chat" and parameter == "max_completion_tokens" and "max_tokens" in takes:
                # An openai release older than ``max_completion_tokens`` takes the cap as ``max_tokens``: the same lever.
                parameter = "max_tokens"
            else:
                applied.unsupported.append({"setting": key, "reason": "client"})
                continue
        if key == "reasoningEffort" and kind == "responses":
            # The Responses ``reasoning`` object has other members (``summary``): the effort is set, the rest kept.
            existing = out.get("reasoning")
            existing = dict(existing) if isinstance(existing, Mapping) else {}
            if existing.get("effort") is not None and existing["effort"] != value:
                applied.overridden.append("reasoning.effort")
            out["reasoning"] = {**existing, "effort": value}
            continue
        if out.get(parameter) is not None and not _same(out[parameter], value):
            applied.overridden.append(parameter)
        out[parameter] = value
        # OpenAI chat: the older cap is the same lever; a call site still writing it would otherwise send both.
        if kind == "chat" and parameter == "max_completion_tokens" and out.get("max_tokens") is not None:
            del out["max_tokens"]
            if "max_tokens" not in applied.overridden:
                applied.overridden.append("max_tokens")
    return applied
