"""The ``openai`` client (``OpenAI`` or ``AsyncOpenAI``) as an adapter. ``instrument(ap, client, slot=...)`` puts the
approved instructions, the release's model and its sealed settings on every Chat Completions and Responses call, and
measures the call into the run. Without a slot the client only measures, inside ``with ap.attribute(rendered):`` where
the caller placed the text; outside any scope a call passes through unobserved. The ``openai`` package is never
imported: the shapes read here are its documented response and stream-event shapes, as SDK objects or dicts.

With a slot, stream with ``create(stream=True)``: a ``.stream()`` helper passes through unmeasured, with one log. That
is for parity with TypeScript, where the helper answers before a placement could be awaited; one behaviour in both
SDKs keeps the conformance suite to one rule. ``with_raw_response.create`` is placed, and measured for latency only.

Example::

    from openai import OpenAI
    from airprompter_agent.frameworks.openai import instrument

    openai = instrument(ap, OpenAI(), slot="support.reply")
    with ap.run(subject=user_id):
        reply = openai.chat.completions.create(model="gpt-5", messages=[{"role": "user", "content": question}])
    # the system message is the approved text; one run row
"""

from __future__ import annotations

from typing import Any, Callable, Mapping, Optional

from .contract import Approved, ChatAccumulator as _ChatAccumulator, ClientMethod, InstrumentRuntime, apply_settings, instrument_client, place_chat, read_field


class _ResponsesAccumulator:
    """Responses events folded into the final response: the terminal event's response, or the text deltas seen."""

    def __init__(self) -> None:
        self.text = ""
        self.response: Any = None

    def push(self, chunk: Any) -> None:
        kind = str(read_field(chunk, "type") or "")
        if kind == "response.output_text.delta":
            delta = read_field(chunk, "delta")
            if isinstance(delta, str):
                self.text += delta
        if kind in ("response.completed", "response.incomplete", "response.failed") and read_field(chunk, "response") is not None:
            self.response = read_field(chunk, "response")

    def final(self) -> Any:
        return self.response if self.response is not None else {"output_text": self.text}


#: The OpenAI client's model-call methods. Anything else on the client is its own.
OPENAI_METHODS = (
    ClientMethod(("chat", "completions", "create"), "chat", _ChatAccumulator),
    ClientMethod(("chat", "completions", "parse"), "chat", _ChatAccumulator),
    ClientMethod(("chat", "completions", "stream"), "chat", _ChatAccumulator, helper=True),
    ClientMethod(("beta", "chat", "completions", "parse"), "chat", _ChatAccumulator),
    ClientMethod(("responses", "create"), "responses", _ResponsesAccumulator),
    ClientMethod(("responses", "parse"), "responses", _ResponsesAccumulator),
    ClientMethod(("responses", "stream"), "responses", _ResponsesAccumulator, helper=True),
    # The raw response is the caller's to parse: placed, and measured for latency only, as ``asResponse()`` is in TypeScript.
    ClientMethod(("chat", "completions", "with_raw_response", "create"), "chat", _ChatAccumulator),
    ClientMethod(("responses", "with_raw_response", "create"), "responses", _ResponsesAccumulator),
)


def _conversation_of(params: Mapping[str, Any]) -> Optional[str]:
    """The stored conversation a Responses call names (``conversation``: its id, or ``{"id": ...}``): what a test split by run
    hashes for a run that call opens. Chat Completions has none."""
    conversation = params.get("conversation")
    named = conversation if isinstance(conversation, str) else read_field(conversation, "id")
    return named if isinstance(named, str) else None


def apply_placement(params: Mapping[str, Any], placement: Approved, kind: str = "chat") -> dict[str, Any]:
    """A copy of ``params`` with the approved instructions in the system position, the placement's model and its sealed
    settings. Chat Completions replaces a leading ``system`` or ``developer`` message or prepends one; Responses sets
    ``instructions``. ``params`` is never mutated."""
    if kind == "responses":
        out: dict[str, Any] = {**params, "model": placement.model, "instructions": placement.instructions}
        return apply_settings("responses", out, placement.settings).params
    return apply_settings("chat", place_chat(params, placement), placement.settings).params


def instrument(ap: InstrumentRuntime, client: Any, *, slot: Optional[str] = None, model_for: Optional[Callable[[str, Optional[str]], Optional[str]]] = None, now: Optional[Callable[[], float]] = None) -> Any:
    """``client`` with its model calls placed and measured. ``model_for(release_model_id, caller_model)`` maps the
    release's id onto the one this client sends (an Azure deployment, a gateway alias); None declines. ``now`` is the agent's clock for latencies.
    Instrumenting twice is once: the first slot stays."""
    return instrument_client(client, ap, adapter="openai", methods=OPENAI_METHODS, apply=apply_placement, slot=slot, model_for=model_for, now=now, conversation_of=_conversation_of)


__all__ = [
    "apply_placement",
    "instrument",
]
