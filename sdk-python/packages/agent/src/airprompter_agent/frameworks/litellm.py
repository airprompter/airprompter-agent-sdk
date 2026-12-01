"""LiteLLM as an adapter. ``instrument(litellm, ap, slot=...)`` places and measures each ``completion`` and
``acompletion`` call (``stream=True`` too) at call time, as the openai adapter does: the approved text in the system
position, the release's model and sealed settings (a Claude model gets one sampling parameter), measured into the open
run, a stream to its end (LiteLLM asks the provider for its usage); no run open, a one-call run. A call naming the
release's model, bare or prefixed (``openai/gpt-5``), or none, runs on it; another needs ``model_for``, else the slot
declines, as a call with ``fallbacks`` does. Nothing else on ``litellm`` is wrapped. Python only (no TS LiteLLM).

::

    llm = instrument(litellm, ap, slot="support.reply")
    with ap.run(subject=user_id):
        reply = llm.completion(model="gpt-5", messages=[{"role": "user", "content": question}])

The callback, ``litellm.callbacks = [AirPrompterLiteLLMCallback(ap)]``, is for calls outside any run, marked
``metadata=litellm_metadata(rendered)``: a one-call row through ``ap.report``. It reads only ``metadata["airprompter"]``,
the slot's ``tag`` and a signed ``runRef``, the authority (one that does not verify files nothing; a call under another
model is not counted). LiteLLM 1.111 logs after the call returns (a sync call on a thread pool, an async one on a
worker, a sync stream without the caller's context), so ``litellm_metadata((run, placed))`` in a run counts only if the
log beats the run's end; a later one is dropped (one ``adapter_late_record`` log) and, opened by the pre-call hook, the
run writes ``callsReported`` false. A measured call drops ``metadata["airprompter"]``: never counted twice. The class
derives from LiteLLM's ``CustomLogger`` when it is installed, else ``object``."""

from __future__ import annotations

import sys
import threading
from collections import OrderedDict
from typing import Any, Callable, Mapping, Optional, Protocol, Sequence, Union

from .contract import _approved_of, _elapsed_ms, _find_run, _one_sampling_chat, _open_call, ADAPTER_EVENTS, AgentRuntime, ChatAccumulator, ClientMethod, InstrumentRuntime, Placement, RunSession, classify_error, classify_result, instrument_client, normalize_usage, output_text_of, place_chat, say_unsupported_once

try:  # pragma: no cover - exercised only when litellm is installed
    from litellm.integrations.custom_logger import CustomLogger as _Base  # type: ignore[import-not-found]
except Exception:  # noqa: BLE001
    _Base = object  # type: ignore[misc,assignment]


METADATA_KEY = "airprompter"
#: Calls the pre-call hook opened (by ``litellm_call_id``; some are never logged): ended runs' are evicted first.
OPEN_CALLS_MAX = 1024


class LiteLLMRuntime(AgentRuntime, Protocol):
    """What the callback needs from the agent: the run, a reference read back, and a one-call row."""

    def explain(self, run_ref: str) -> Optional[Sequence[Mapping[str, Any]]]: ...

    def report(self, observation: Any = None, /, **kwargs: Any) -> None: ...


def litellm_metadata(target: Union[Any, tuple[RunSession, Union[str, Placement]]], *, model: Optional[str] = None) -> dict[str, Any]:
    """The callback's ``metadata=``: ``(run, placed)`` (or ``(run, slot)``), a rendered prompt or a workflow step (one
    rendered inside ``ap.run`` is that run's). Content-free: the tag, the signed run reference, ``model`` (the id the
    release's model is sent under, if not its own) and the settings ``litellm_params`` leaves off. Its shape is internal."""
    if isinstance(target, tuple):
        run, placed = target
        # ``run``: the call is this run's, so a record the logger delivers after the run ended is dropped, not re-counted.
        fields: dict[str, Any] = {"tag": getattr(placed, "slot", placed), "runRef": run.run_ref, "run": True}
    else:
        step = getattr(target, "step_id", None)
        fields = {"tag": step.split("#")[0], "step": step, "runRef": target.run_ref} if step else {"tag": target.tag, "runRef": target.run_ref}
        if getattr(target, "_run_bound", False):
            # The run's: a late record is dropped. A step's own reference names no run: the logger's open run is its.
            fields["run"] = True
            if step:
                fields["runRefIsRun"] = False
    if model:
        fields["model"] = model
    left_off = [u["setting"] for u in _one_sampling_chat(_approved_of(target[1] if isinstance(target, tuple) else target), _claude)[1]]
    return {METADATA_KEY: {**fields, "settingsLeftOff": left_off} if left_off else fields}


def litellm_params(placement: Union[Placement, Any], *, logger: Optional[Callable[[Mapping[str, Any]], Any]] = None) -> dict[str, Any]:
    """The release's model and sealed settings as ``litellm.completion`` keywords for a call you place yourself (a placement,
    a rendered prompt or a workflow step; ``{}`` for a passthrough). A Claude model gets the temperature, never top-p beside
    it, logged once per slot and model through ``logger`` (``ap.log``), else the registered callback, else not at all."""
    placed = _approved_of(placement)
    params, left_off = _one_sampling_chat(placed, _claude)
    if placed is not None and left_off:
        say_unsupported_once(logger or _callback_logger(), adapter="litellm", slot=placed.slot, model=placed.model, method="completion", settings=left_off)
    return params


def _claude(model: str) -> bool:
    return "claude" in model.lower() or model.lower().startswith("anthropic/")


def _same_id(release_model_id: str, caller_model: Optional[str]) -> Optional[str]:  # the caller's, bare or prefixed, or none
    return release_model_id if caller_model is None else caller_model if release_model_id in (caller_model, caller_model.split("/", 1)[-1]) else None


def _measured(kwargs: dict) -> dict:
    """A measured call without the callback's marker, so it is never counted twice. With ``fallbacks`` it raises: another
    model may answer, so the slot declines (scope mode: the call goes out unobserved)."""
    if kwargs.get("fallbacks") or kwargs.get("context_window_fallback_dict"):
        raise ValueError("LiteLLM fallbacks could run the call on another model")
    metadata = kwargs.get("metadata")
    return {**kwargs, "metadata": {k: v for k, v in metadata.items() if k != METADATA_KEY}} if isinstance(metadata, Mapping) and METADATA_KEY in metadata else kwargs


LITELLM_METHODS = (ClientMethod(("completion",), "chat", ChatAccumulator), ClientMethod(("acompletion",), "chat", ChatAccumulator))


def instrument(litellm: Any, ap: InstrumentRuntime, *, slot: Optional[str] = None, model_for: Optional[Callable[[str, Optional[str]], Optional[str]]] = None, now: Optional[Callable[[], float]] = None) -> Any:
    """The ``litellm`` module with ``completion`` and ``acompletion`` (``place_async``) placed and measured. ``model_for``
    maps the release's id onto the one sent; None declines. ``now`` is the agent's clock. Without a slot it measures
    inside ``with ap.attribute(rendered):`` only, as the openai adapter does. Instrumenting twice is once."""
    return instrument_client(litellm, ap, adapter="litellm", methods=LITELLM_METHODS, apply=lambda params, placement, kind: place_chat(params, placement), slot=slot, model_for=model_for or _same_id, now=now, one_sampling=_claude, measured=_measured)


def _callback_logger() -> Optional[Callable[[Mapping[str, Any]], Any]]:  # the documented setup logs, nothing more at the call
    registered = getattr(sys.modules.get("litellm"), "callbacks", None) or ()
    return next((c._ap.log for c in registered if isinstance(c, AirPrompterLiteLLMCallback)), None)


def _metadata(kwargs: Mapping[str, Any]) -> Optional[Mapping[str, Any]]:
    params = kwargs.get("litellm_params") if isinstance(kwargs.get("litellm_params"), Mapping) else {}
    metadata = params.get("metadata") if isinstance(params.get("metadata"), Mapping) else kwargs.get("metadata")
    fields = metadata.get(METADATA_KEY) if isinstance(metadata, Mapping) else None
    return fields if isinstance(fields, Mapping) and isinstance(fields.get("tag"), str) and isinstance(fields.get("runRef"), str) else None


class AirPrompterLiteLLMCallback(_Base):
    def __init__(self, ap: LiteLLMRuntime):
        super().__init__()
        self._ap = ap
        self._said: set[tuple[str, str]] = set()
        self._open: "OrderedDict[str, tuple[RunSession, Callable[..., bool]]]" = OrderedDict()
        self._open_lock = threading.Lock()

    def _log(self, event: str, **fields: Any) -> None:
        # A customer logger that raises never reaches LiteLLM.
        try:
            self._ap.log({"event": event, "adapter": "litellm", **fields})
        except Exception:  # noqa: BLE001
            pass

    def _observe(self, kwargs: Mapping[str, Any], response_obj: Any, start_time: Any, end_time: Any, error: Any) -> None:
        try:
            self._record(kwargs, response_obj, start_time, end_time, error)
        except Exception as failure:  # noqa: BLE001 — a callback never fails the customer's call
            self._log(ADAPTER_EVENTS["tap_failed"], method="completion", reason=str(failure))

    def _attribute(self, kwargs: Mapping[str, Any], *, say: bool) -> Optional[tuple[Mapping[str, Any], Mapping[str, Any], str, str]]:
        """``(fields, entry, slot, model)`` for a call the signed reference names on the release's model, else None."""
        fields = _metadata(kwargs)
        if fields is None:
            return None
        # The signed reference is the only authority: unsigned metadata could forge a version, an artifact or an audience.
        entries = self._ap.explain(fields["runRef"])
        entry = next((e for e in entries or () if e.get("tag") == fields["tag"]), None)
        if entry is None:
            return None
        slot = str(entry["tag"])
        model = str(entry.get("model") or "unknown")
        if not self._same_model(kwargs, fields, model):
            # Another model's numbers never count against this version.
            sent = str(kwargs.get("model"))
            if say and (slot, sent) not in self._said:
                self._said.add((slot, sent))
                self._log(ADAPTER_EVENTS["model_unresolved"], slot=slot, method="completion", model=model)
            return None
        return fields, entry, slot, model

    def _run_of(self, fields: Mapping[str, Any], entry: Mapping[str, Any]) -> Optional[RunSession]:
        """The live run the signed reference names, whatever context the hook runs in (another open run there is another
        request's), or, for a workflow step whose reference names no run, the hook context's open run. Never a new one."""
        run = _find_run(self._ap, fields["runRef"])
        if run is not None and not self._serves(run, entry):
            # A run resumed under the same id, or re-pinned, now serves another version: this call is not its.
            run = None
        if run is None and fields.get("run") is True and not fields.get("runRefIsRun", True) and not getattr(self._ap, "_is_forced_run", lambda _ref: False)(fields.get("runRef")):
            run = self._ap.current_run()
        return run

    def _begin(self, kwargs: Mapping[str, Any]) -> None:
        """The pre-call hook (the caller's context): open the call on its live run, which reads unmeasured if it ends first."""
        call_id = kwargs.get("litellm_call_id")
        attributed = self._attribute(kwargs, say=False) if isinstance(call_id, str) else None
        if attributed is None:
            return
        fields, entry, slot, _model = attributed
        run = self._run_of(fields, entry)
        if run is None:
            return
        with self._open_lock:
            if call_id in self._open:
                return  # a retry of the same call: one call, opened once
            self._open[call_id] = (run, _open_call(run, slot))
            if len(self._open) > OPEN_CALLS_MAX:
                for key in [key for key, (opened_on, _) in self._open.items() if getattr(opened_on, "is_ended", False) is True]:
                    del self._open[key]
            while len(self._open) > OPEN_CALLS_MAX:
                self._open.popitem(last=False)

    def _opened(self, kwargs: Mapping[str, Any]) -> Optional[tuple[RunSession, Callable[..., bool]]]:
        call_id = kwargs.get("litellm_call_id")
        with self._open_lock:
            return self._open.pop(call_id, None) if isinstance(call_id, str) else None

    def _record(self, kwargs: Mapping[str, Any], response_obj: Any, start_time: Any, end_time: Any, error: Any) -> None:
        # Taken first: a call that attributed at pre-call and not now stays open, so its run reads unmeasured (safe).
        opened = self._opened(kwargs)
        attributed = self._attribute(kwargs, say=True)
        if attributed is None:
            return
        fields, entry, slot, model = attributed
        step = fields.get("step") if isinstance(fields.get("step"), str) else None
        latency = _elapsed_ms(start_time, end_time)
        usage = normalize_usage(response_obj) if error is None else None
        error_class = classify_error(error) if error is not None else classify_result(response_obj)
        run = opened[0] if opened is not None else self._run_of(fields, entry)
        # Passed only when set: a RunSession or runtime of the caller's own written before 4.6.0 keeps working.
        left_off = {"settings_left_off": True} if self._left_off(kwargs, fields, entry, run, slot, model) else {}
        call = {"model": model, "latency_ms": latency, "step": step, "usage": usage, "error_class": error_class, "output_text": output_text_of(response_obj) if error is None else None, **left_off}
        if opened is not None:
            # The run the pre-call hook opened it on settles it, whatever context this log runs in. An ended run drops it
            # with one log (its row already said not measured); one ending just now drops it with the session's own.
            opened_on, record = opened
            if getattr(opened_on, "is_ended", False) is True:
                self._log(ADAPTER_EVENTS["late_record"], slot=slot, method="completion")
            else:
                record(**call)
            return
        if run is not None:
            run.record_model_call(slot, **call)
            return
        if fields.get("run") is True or getattr(self._ap, "_is_forced_run", lambda _ref: False)(fields.get("runRef")) is True:
            # Its run ended before LiteLLM logged it (counted once there or not at all), or (AIR-2227) a forced run's: never here.
            self._log(ADAPTER_EVENTS["late_record"], slot=slot, method="completion")
            return
        cohort = {"artifact_id": entry.get("artifactId"), "audience_ids": tuple(entry["audienceIds"]) if entry.get("audienceIds") is not None else None, "run_minute": entry.get("runMinute"), "step": step, **left_off}
        if usage is None:
            self._ap.report(tag=slot, version_id=str(entry["versionId"]), arm=str(entry.get("arm", "none")), model=model, status="error", error_class=error_class, latency_ms=latency, usage_source="unavailable", **cohort)
            return
        tokens = {"input": usage.input, "cachedInput": usage.cached_input, "output": usage.output}
        self._ap.report(tag=slot, version_id=str(entry["versionId"]), arm=str(entry.get("arm", "none")), model=model, status="error" if error_class else "ok", error_class=error_class, latency_ms=latency, tokens=tokens, usage_source=usage.source, **cohort)

    def _left_off(self, kwargs: Mapping[str, Any], fields: Mapping[str, Any], entry: Mapping[str, Any], run: Optional[RunSession], slot: str, model: str) -> bool:
        """A sampling setting left off a Claude call: by a live run's own placement of the slot while it serves the reference
        (so ``(run, slot)`` counts), else (a step, a render's pin, a re-pin, a session of your own) by the unsigned mark on
        a Claude model the reference names. ``optional_params`` showing both sent vetoes; absent, placement or mark decides."""
        sent = kwargs.get("optional_params")
        if isinstance(sent, Mapping) and sent.get("top_p") is not None and sent.get("temperature") is not None:
            return False
        placement = getattr(run, "_placement", None)
        approved = _approved_of(placement(slot)) if callable(placement) and not fields.get("step") and self._serves(run, entry) else None
        if approved is not None:
            return bool(_one_sampling_chat(approved, _claude)[1])
        return isinstance(fields.get("settingsLeftOff"), list) and "topPBps" in fields["settingsLeftOff"] and _claude(model)

    @staticmethod
    def _same_model(kwargs: Mapping[str, Any], fields: Mapping[str, Any], model: str) -> bool:
        """Whether the call ran on the release's model: its id or the one named in ``litellm_metadata(..., model=)``,
        with or without the provider prefix LiteLLM strips (``azure/prod-gpt5`` arrives as ``prod-gpt5``)."""
        names = {model}
        mapped = fields.get("model")
        if isinstance(mapped, str):
            names |= {mapped, mapped.split("/", 1)[-1]}
        params = kwargs.get("litellm_params") if isinstance(kwargs.get("litellm_params"), Mapping) else {}
        metadata = params.get("metadata") if isinstance(params.get("metadata"), Mapping) else {}
        candidates = [kwargs.get("model"), metadata.get("model_group"), kwargs.get("model_group")]
        sent = [c for c in candidates if isinstance(c, str)]
        if not sent:
            return True
        return any(c in names or c.split("/", 1)[-1] in names for c in sent)

    def _serves(self, run: RunSession, entry: Mapping[str, Any]) -> bool:
        """Whether the run still serves the version, arm and artifact the call's reference names for its slot."""
        current = next((e for e in self._ap.explain(run.run_ref) or () if e.get("tag") == entry.get("tag")), None)
        return current is not None and all(current.get(key) == entry.get(key) for key in ("versionId", "arm", "artifactId"))

    # LiteLLM's CustomLogger hooks (sync and async). LiteLLM calls the sync pre-call hook for async calls too.
    def log_pre_api_call(self, model: Any, messages: Any, kwargs: Mapping[str, Any]) -> None:
        try:
            self._begin(kwargs)
        except Exception as failure:  # noqa: BLE001 — a callback never fails the customer's call
            self._log(ADAPTER_EVENTS["tap_failed"], method="completion", reason=str(failure))

    def log_success_event(self, kwargs: Mapping[str, Any], response_obj: Any, start_time: Any, end_time: Any) -> None:
        self._observe(kwargs, response_obj, start_time, end_time, None)

    def log_failure_event(self, kwargs: Mapping[str, Any], response_obj: Any, start_time: Any, end_time: Any) -> None:
        self._observe(kwargs, response_obj, start_time, end_time, kwargs.get("exception") or response_obj or RuntimeError("litellm failure"))

    async def async_log_success_event(self, kwargs: Mapping[str, Any], response_obj: Any, start_time: Any, end_time: Any) -> None:
        self._observe(kwargs, response_obj, start_time, end_time, None)

    async def async_log_failure_event(self, kwargs: Mapping[str, Any], response_obj: Any, start_time: Any, end_time: Any) -> None:
        self._observe(kwargs, response_obj, start_time, end_time, kwargs.get("exception") or response_obj or RuntimeError("litellm failure"))


__all__ = [
    "AirPrompterLiteLLMCallback",
    "LiteLLMRuntime",
    "METADATA_KEY",
    "instrument",
    "litellm_metadata",
    "litellm_params",
]
