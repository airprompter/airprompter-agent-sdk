"""The OpenAI Chat Completions request and stream shapes, shared by the adapters that speak them: the ``openai`` client
and LiteLLM (whose module functions take and answer the same shapes). The approved text goes in the system position;
a stream's chunks fold into one completion the observe path reads. Nothing here imports a provider package.

Example::

    params = place_chat({"model": "gpt-4.1", "messages": messages}, placement)   # system first, the placement's model
    acc = ChatAccumulator(); [acc.push(chunk) for chunk in stream]; acc.final()   # {"choices": [...], "usage": ...}
"""

from __future__ import annotations

from typing import Any, Mapping, Optional

from .proxy import read_field
from .run import Approved

_SYSTEM_ROLES = ("system", "developer")


def _first(value: Any) -> Any:
    return value[0] if isinstance(value, (list, tuple)) and value else None


class ChatAccumulator:
    """Chat Completions chunks folded into one completion: text deltas, the finish reason, the last chunk's usage."""

    def __init__(self) -> None:
        self.text = ""
        self.finish: Optional[str] = None
        self.usage: Any = None

    def push(self, chunk: Any) -> None:
        choice = _first(read_field(chunk, "choices"))
        delta = read_field(read_field(choice, "delta"), "content")
        if isinstance(delta, str):
            self.text += delta
        finish = read_field(choice, "finish_reason")
        if isinstance(finish, str):
            self.finish = finish
        usage = read_field(chunk, "usage")
        if usage is not None:
            self.usage = usage

    def final(self) -> Any:
        result: dict[str, Any] = {"choices": [{"finish_reason": self.finish or "stop", "message": {"role": "assistant", "content": self.text}}]}
        if self.usage is not None:
            result["usage"] = self.usage
        return result


def place_chat(params: Mapping[str, Any], placement: Approved) -> dict[str, Any]:
    """A copy of ``params`` with the placement's model and the approved instructions in the system position: a leading
    ``system`` or ``developer`` message is replaced (a developer message keeps its role: reasoning models read it as the
    system position), else one is prepended. Settings are not applied here. ``params`` is never mutated."""
    messages = list(params.get("messages") or [])
    role = read_field(messages[0], "role") if messages else None
    system = {"role": role if role in _SYSTEM_ROLES else "system", "content": placement.instructions}
    if role in _SYSTEM_ROLES:
        messages[0] = system
    else:
        messages.insert(0, system)
    return {**params, "model": placement.model, "messages": messages}


__all__ = ["ChatAccumulator", "place_chat"]
