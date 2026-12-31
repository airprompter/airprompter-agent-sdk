"""``airprompter_agent.frameworks.contract``: the one contract every framework adapter follows. An adapter asks the run
for the approved prompt, model and settings, puts them into the framework's call, and reports what the call cost. It
imports this module and its framework, nothing else (``tools/lint_imports.py`` enforces it). The TypeScript twin is
``@airprompter/agent-sdk/frameworks/contract``. Its entry point takes ``ap``, the object it wraps, then ``slot=`` or
``slots=`` keyword-only, as CONTRIBUTING.md › Adding a framework adapter says and
``conformance/frameworks/adapter-signatures.json`` pins.

Stability: this module is public so third-party adapters can read it, but it is outside the stability promise. A minor
release may change it while the LangChain and OpenAI Agents adapters prove its shapes.

Rules for every adapter:

1. Read ``run.run_ref`` late and store the latest value in framework state. It grows as slots pin. Never cache it.
2. The run owns text, version and rows. An adapter never mints a run reference, never writes a row, never reads a
   release.
3. Finding the run: ``acquire_run(ap, RunInput(resume=ref))`` — ``ap.current_run()``, else, with no scope across hooks,
   ``ap.open_run``, which is get-or-create and safe on every hook. End only a run it says you ``owned``.
4. A stream returned out of ``ap.run`` is the caller's to consume inside it. Records that arrive after the run ended are
   dropped with one log.

Check ``placed.kind == "approved"`` and treat anything else as a passthrough, which always leaves the framework's
request untouched: its own prompt and model run. The release's model wins
or the slot declines (``run.decline(slot, "model_unresolved")``): approved text never runs on a model the release did
not pin.

Measure under the release's model id (``placed.model``) whatever id the framework sent, through ``measure_call`` or,
for a start and end in different hooks or a stream, ``begin_measure``. Pass the agent's clock as ``now`` so a recorded
run replays the same. Log with ``ADAPTER_EVENTS``, each event carrying ``adapter``, ``slot`` and ``method``.

Not to be confused with the repository's top-level ``integrations/`` folder (the Zapier and n8n platforms, TypeScript
only), which reaches the SDK only through ``frameworks/steps``.

Example::

    from airprompter_agent.frameworks.contract import RunInput, acquire_run, choose_model, measure_call, settings_for

    def on_model_call(ap, request):
        run, _owned = acquire_run(ap, RunInput(resume=request.state.get("run_ref")))
        placed = run.place("support.reply")
        if placed.kind != "approved":
            return request.next()
        # A string would be an id to build a model from; this framework cannot, so only its own model object will do.
        model = choose_model(release_model_id=placed.model, caller_model=request.model, caller_model_id=request.model.id)
        if model is None or isinstance(model, str):
            run.decline("support.reply", "model_unresolved")
            return request.next()
        mapped = settings_for(placed.settings, {"temperatureMilli": "temperature", "maxOutputTokens": "max_tokens"})
        request.state["run_ref"] = run.run_ref   # rule 1: the latest value, read late
        # A sealed setting with no name here goes out without it: log it once (say_unsupported_once), mark every call.
        return measure_call(run, "support.reply", lambda: request.next(system=placed.instructions, model=model, **mapped.values), model=placed.model, settings_left_off=bool(mapped.unsupported))
"""

from typing import Any, Callable, Mapping, Optional

from airprompter_agent.core import output_text_of
from airprompter_agent.runtime import AgentRuntime, AppliedInference, Approved, Attribution, ModelResolver, Passthrough, Placement, RunInput, RunSession, UsageNormalized, classify_error, classify_result, normalize_usage
from airprompter_agent.runtime.adapter import (
    ADAPTER_EVENTS,
    AcquiredRun,
    ApplyPlacement,
    ChatAccumulator,
    ClientMethod,
    InstrumentRuntime,
    MappedSettings,
    Measure,
    Pending,
    Refuses,
    StreamAccumulator,
    acquire_run,
    apply_settings,
    _approved_of as _runtime_approved_of,
    _begin_call,
    _elapsed_ms as _runtime_elapsed_ms,
    _one_sampling_chat as _runtime_one_sampling_chat,
    _place_filled as _runtime_place_filled,
    _place_filled_async as _runtime_place_filled_async,
    _SlotFill as _runtime_slot_fill,
    begin_measure,
    choose_model,
    instrument_client,
    measure_call,
    measure_call_async,
    place_chat,
    read_field,
    refused_at_api_version,
    say_unsupported_once,
    settings_for,
)

# Internal, for the LangChain adapter: a slot placed for a prompt tool, with values its model wrote.
_place_filled, _place_filled_async, _SlotFill = _runtime_place_filled, _runtime_place_filled_async, _runtime_slot_fill


def _approved_of(target: Any) -> Optional[Approved]:
    """Internal, for the LiteLLM adapter (AIR-2648): a placement, or a rendered prompt or workflow step as the placement
    it serves; None for anything else."""
    return _runtime_approved_of(target)


def _one_sampling_chat(placed: Optional[Approved], one_sampling: Callable[[str], bool]) -> tuple[dict[str, Any], list[dict[str, str]]]:
    """Internal, for the LiteLLM adapter: a chat call's keywords and the settings left off because the model takes one
    sampling parameter, by the runtime's own rule."""
    return _runtime_one_sampling_chat(placed, one_sampling)


def _elapsed_ms(start: Any, end: Any) -> float:
    """Internal, for logger callbacks: a call's duration from the start and end a logger hands over."""
    return _runtime_elapsed_ms(start, end)


def _find_run(ap: Any, run_ref: str) -> Optional[RunSession]:
    """Internal, for adapters whose hooks run without the caller's context (LiteLLM's sync stream logger): the live run a
    verified reference names, or None. It never opens, extends or revives a run. Not on the public list, not on ``ap``."""
    find = getattr(ap, "_find_run", None)
    if not callable(find):
        return None
    try:
        return find(run_ref)
    except Exception:  # noqa: BLE001 — a lookup never fails the customer's call
        return None


def _open_call(run: RunSession, slot: str) -> Callable[..., bool]:
    """Internal, for adapters whose start and end hooks are not one ``begin_measure`` (LiteLLM's pre-call hook and its
    logger): open one model call on the run now, and answer the recorder that settles it with ``record_model_call``'s
    keywords and answers False when the run had already ended (the record is dropped as late). A run that ends first
    writes ``callsReported`` false for the slot. A session without the hook just records. Never raises."""
    return _begin_call(run, slot)


def _id_field(model: Any) -> Optional[str]:
    """The id field of a LangChain chat model, for the LangChain and LangGraph adapters: ChatOpenAI's ``model_name``,
    ChatAnthropic's ``model``."""
    return next((name for name in ("model_name", "model") if name in getattr(type(model), "model_fields", {})), None)


def _own_prompt_of(value: Any) -> Any:
    """An adapter's ``own_prompt`` option, read once at construction: None, the text of a string or of a message
    (LangChain's ``SystemMessage``, by its ``text``), or a map of those by agent name keyed like ``slots`` (``"default"``
    for the rest). Anything else raises TypeError there, so it never fails an approved call. A plain message or text
    block (a dict whose ``role`` or ``type`` is ``system``, ``user``, ``text``, …) raises too, or it would read as a map of agents."""

    def text_of(item: Any) -> str:
        text = item if isinstance(item, str) else getattr(item, "text", None)
        if not isinstance(text, str):
            raise TypeError(f"own_prompt takes the agent's own prompt (a string or a SystemMessage) or a map of them by agent name, not {type(item).__name__}; for a plain message, pass its text")
        return text

    if value is None:
        return None
    a_map = isinstance(value, Mapping) and (value.get("role") or value.get("type")) not in ("system", "developer", "user", "human", "assistant", "ai", "tool", "text")
    return {name: text_of(item) for name, item in value.items()} if a_map else text_of(value)


def _system_for(content: Any, own: Any, step: Optional[str], instructions: str) -> tuple[Any, Optional[str]]:
    """The content a governed call sends, and why the own prompt was not swapped. ``own`` (from ``_own_prompt_of``) is
    looked up for the agent like ``slots``: unset, or a map with no entry for it, sends the approved text alone with no
    reason; else ``_swap_own_prompt``, and on a miss the approved text alone with the reason."""
    mine = (own[step] if step is not None and step in own else own.get("default")) if isinstance(own, Mapping) else own
    if mine is None:
        return instructions, None
    swapped, miss = _swap_own_prompt(content, mine, instructions)
    return (instructions, miss) if miss else (swapped, None)


def _swap_own_prompt(content: Any, own: str, instructions: str) -> tuple[Any, Optional[str]]:
    """A system message's content (a string, or blocks) with ``own``, the agent's own prompt, swapped for the approved
    text and all else as received; for middleware that adds to the message before the adapter's. Only when ``own`` is not
    blank and occurs exactly once across the text blocks (a text block, or a bare string in the list): a second copy would
    leave the caller's prompt beside the approved one. Answers ``(content, None)``, else ``(None, why)``: ``"blank"``,
    ``"not_found"`` or ``"ambiguous"``. Sliced, not ``re.sub``, which would read ``\\g<0>`` in the approved text."""
    if not own.strip():
        return None, "blank"
    blocks = [content] if isinstance(content, str) else list(content) if isinstance(content, list) else []
    texts = [b if isinstance(b, str) else b.get("text") if isinstance(b, Mapping) and b.get("type") == "text" else None for b in blocks]

    def count(text: Any) -> int:  # 0, 1, or 2 for any more
        found, at = 0, text.find(own) if isinstance(text, str) else -1
        while at >= 0 and found < 2:
            found, at = found + 1, text.find(own, at + 1)
        return found

    counts = [count(text) for text in texts]
    if sum(counts) != 1:
        return None, "not_found" if sum(counts) == 0 else "ambiguous"
    index = counts.index(1)
    text, block = texts[index], blocks[index]
    at = text.find(own)
    swapped = text[:at] + instructions + text[at + len(own):]
    if isinstance(content, str):
        return swapped, None
    return [*blocks[:index], swapped if isinstance(block, str) else {**block, "text": swapped}, *blocks[index + 1:]], None


__all__ = [
    "ADAPTER_EVENTS",
    "AcquiredRun",
    "AgentRuntime",
    "AppliedInference",
    "ApplyPlacement",
    "Approved",
    "Attribution",
    "ChatAccumulator",
    "ClientMethod",
    "InstrumentRuntime",
    "MappedSettings",
    "Measure",
    "ModelResolver",
    "Passthrough",
    "Pending",
    "Placement",
    "Refuses",
    "RunInput",
    "RunSession",
    "StreamAccumulator",
    "UsageNormalized",
    "acquire_run",
    "apply_settings",
    "begin_measure",
    "choose_model",
    "classify_error",
    "classify_result",
    "instrument_client",
    "measure_call",
    "measure_call_async",
    "normalize_usage",
    "output_text_of",
    "place_chat",
    "read_field",
    "refused_at_api_version",
    "say_unsupported_once",
    "settings_for",
]
