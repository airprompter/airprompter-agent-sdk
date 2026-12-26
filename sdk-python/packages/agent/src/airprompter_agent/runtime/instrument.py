"""A direct provider client (``openai``, ``anthropic``, sync or async) as an adapter: the proxy over its methods,
placement from the run, and measurement into the run. Each provider adapter passes its method table and its
``apply_placement``; this file holds what they share. The TypeScript twin is ``runtime/wrap/instrument.ts``. Python only,
for LiteLLM (AIR-2545): ``one_sampling``, ``measured``, positional arguments folded into keywords (``_as_keywords``),
and a stream that iterates both ways tapped as the call was made (``tap_result(awaited=)``).

=================================  ==============================================  ==============================
Situation                          Placement                                       Measure
=================================  ==============================================  ==============================
``slot``, run open                 ``run.place(slot)`` (``place_async`` on an      ``run.record_model_call``
                                   async client), applied to a copy
``slot``, no run                   ``ap.open_run()``, ended when the call settles  same
``slot``, a ``.stream()`` helper   untouched                                       not measured; one log
no ``slot``, in ``ap.attribute``   the scope's settings, on the release's model    ``ap._begin_observation``
                                                                                   (not on another model)
no ``slot``, no scope              untouched                                       not observed; one log
placement is ``passthrough``       untouched                                       not measured
=================================  ==============================================  ==============================

The release's model wins or nothing is applied: a call naming another model with no ``model_for`` declines the slot
(slot mode) or goes out as written and unobserved (scope mode), with one ``model_unresolved`` log. A failure here never
fails the customer's call: the request goes out as the caller wrote it. A sealed setting whose keyword the installed
client's method does not take (read from its signature before the call, never by a second request), or that the
adapter's ``refuses`` names for this call (an Anthropic client sending API version ``2026-10-21`` or later refuses every
sampling parameter), is left off with reason ``client``, and the call goes out with the rest of the placement. Every
sealed setting left off, whatever the reason (``shape``, ``one_sampling_parameter``, ``thinking``, ``client``), is
logged as ``adapter_inference_unsupported`` with ``settings: [{setting, reason}]`` and the client's package version
(``clientVersion``, when its user agent names one): once per slot, method, model and settings in slot mode; a
``client`` drop once per slot, method and model in scope mode, the others on each call.

Example::

    openai = instrument_client(OpenAI(), ap, adapter="openai", methods=OPENAI_METHODS, slot="support.reply", apply=apply_placement)
    with ap.run(subject=user_id):
        openai.chat.completions.create(model="gpt-5", messages=messages)   # the approved text, model and settings
"""

from __future__ import annotations

import dataclasses
import inspect
import threading
import re
from typing import Any, Callable, Iterable, Mapping, Optional, Protocol, Sequence

from .adapt import acquire_run, begin_measure, choose_model
from .attribution import Attribution
from .events import ADAPTER_EVENTS
from .inference import accepted_without, apply_inference
from .observe import classify_error
from .proxy import ClientMethod, Pending, is_async, proxy_client, tap_result
from .run import AgentRuntime, Approved, RunInput, RunSession

#: The adapter's placement: instructions in the system position, the model and the settings, on a copy.
#: ``instrument_client`` hands it a placement with empty settings and puts them on itself with ``apply_inference``, which
#: also leaves off what the installed client cannot take: a setting an ``apply`` writes itself is replaced by the
#: release's.
ApplyPlacement = Callable[[Mapping[str, Any], Approved, str], dict[str, Any]]

#: The keywords the client refuses for this call beyond its method's signature, from the client and the call's keyword
#: arguments: the Anthropic adapter's API-version rule. Never raises into the call: a failure refuses nothing.
Refuses = Callable[[Any, Mapping[str, Any]], Iterable[str]]


class InstrumentRuntime(AgentRuntime, Protocol):
    """What a direct client needs from the agent: the run, the ``ap.attribute`` scope, and an observation that settles later."""

    def current_attribution(self) -> Optional[Attribution]: ...

    def _begin_observation(self, attribution: Attribution, model: str, settings_left_off: bool = False) -> Pending: ...


class _EndOnly:
    """A passthrough on a run this client opened: nothing is measured, and the run ends when the call settles."""

    def __init__(self, run: RunSession):
        self._run = run

    def settle(self, result: Any) -> None:
        self._run.end()

    def fail(self, error: BaseException) -> None:
        self._run.end()


class _Nothing:
    def settle(self, result: Any) -> None:
        pass

    def fail(self, error: BaseException) -> None:
        pass


def _accepted_keywords(method: Callable[..., Any]) -> Optional[frozenset[str]]:
    """The keywords ``method`` takes, or None when it takes any (``**kwargs``) or its signature cannot be read: then
    nothing is left off. The provider SDKs declare every parameter, so a keyword missing here is one the installed
    release would refuse with a ``TypeError`` before sending anything. Read before the call rather than retried after a
    ``TypeError``: one raised while reading the response would make a retry a second request."""
    try:
        parameters = list(inspect.signature(method).parameters.values())
    except Exception:  # noqa: BLE001 — an unreadable signature leaves the placement as it is
        return None
    if any(p.kind is inspect.Parameter.VAR_KEYWORD for p in parameters):
        return None
    return frozenset(p.name for p in parameters if p.kind in (inspect.Parameter.POSITIONAL_OR_KEYWORD, inspect.Parameter.KEYWORD_ONLY))


def _as_keywords(method: Callable[..., Any], args: tuple, kwargs: dict) -> tuple[tuple, dict]:
    """Positional arguments as the keywords the method names them by (LiteLLM's ``completion(model, messages)``), so the
    call is placed rather than passed through. Unchanged when the signature cannot be read or they do not bind by name:
    the provider SDKs take keywords only, and their calls are passed through untouched, as before."""
    if not args:
        return args, kwargs
    try:
        named = list(inspect.signature(method).parameters.values())[: len(args)]
    except Exception:  # noqa: BLE001
        return args, kwargs
    if len(named) < len(args) or any(p.kind is not inspect.Parameter.POSITIONAL_OR_KEYWORD or p.name in kwargs for p in named):
        return args, kwargs
    return (), {**{p.name: value for p, value in zip(named, args)}, **kwargs}


def _client_version(client: Any) -> Optional[str]:
    """The client package's version from its user agent (``Anthropic/Python 2.14.0``, ``OpenAI/Python 3.60.0``), or None."""
    try:
        agent = getattr(client, "user_agent", None)
    except Exception:  # noqa: BLE001
        return None
    found = re.search(r"(\d+\.\d+\S*)$", agent) if isinstance(agent, str) else None
    return found.group(1) if found else None


def _model_of(params: Any) -> Optional[str]:
    model = params.get("model") if isinstance(params, Mapping) else None
    return model if isinstance(model, str) else None


def instrument_client(client: Any, ap: InstrumentRuntime, *, adapter: str, methods: Sequence[ClientMethod], apply: ApplyPlacement, slot: Optional[str] = None, model_for: Optional[Callable[[str, Optional[str]], Optional[str]]] = None, now: Optional[Callable[[], float]] = None, refuses: Optional[Refuses] = None, one_sampling: Optional[Callable[[str], bool]] = None, measured: Optional[Callable[[dict], dict]] = None, conversation_of: Optional[Callable[[Mapping[str, Any]], Optional[str]]] = None) -> Any:
    """``client`` with its model calls placed and measured per the table above. ``one_sampling(model)``: whether a model
    takes one sampling parameter on this client's request shape (``apply_inference``), asked of the release's id and the
    id sent. ``measured(kwargs)``: the keyword arguments of a call this client measures (placed, or observed in scope),
    as they go out (LiteLLM drops its callback's marker, so the call is not counted twice); one that raises declines
    the slot, or in scope mode sends the call as written, unobserved. ``conversation_of(kwargs)``: the conversation a call's
    own parameters name, where the provider has one (OpenAI Responses ``conversation``); a test split by run hashes it for
    a run this call opens (``RunInput.run_split_id``). It is never the subject and never logged. Instrumenting twice is once: the first slot stays."""
    if callable(getattr(client, "open_run", None)) and not callable(getattr(ap, "open_run", None)):  # rc.8 took the client first
        raise TypeError("instrument(ap, client, slot=...): the AirPrompter agent is the first argument, the client the second")
    said: set[tuple[Any, ...]] = set()
    lock = threading.Lock()
    accepted: dict[str, Optional[frozenset[str]]] = {}
    client_version = _client_version(client)

    def log(event: str, **fields: Any) -> None:
        # A customer logger that raises never reaches the call.
        try:
            ap.log({"event": event, "adapter": adapter, **fields})
        except Exception:  # noqa: BLE001
            pass

    def once(event: str, key: Optional[tuple[Any, ...]] = None, **fields: Any) -> None:
        key = (event, *(key if key is not None else (fields.get("method"), fields.get("model"))))
        with lock:
            if key in said:
                return
            said.add(key)
        log(event, **fields)

    def accepted_by(original: Callable[..., Any], name: str) -> Optional[frozenset[str]]:
        """The keywords the client's method takes, read once per method (the installed client does not change while the
        process runs)."""
        if name not in accepted:
            accepted[name] = _accepted_keywords(original)
        return accepted[name]

    def accepted_for(original: Callable[..., Any], name: str, kind: str, kwargs: Mapping[str, Any]) -> Optional[frozenset[str]]:
        """What this call's client takes: its method's keywords, less what the adapter's ``refuses`` names."""
        refused: Iterable[str] = ()
        if refuses is not None:
            try:
                refused = tuple(refuses(client, kwargs))
            except Exception:  # noqa: BLE001 — a rule that fails refuses nothing
                refused = ()
        return accepted_without(accepted_by(original, name), refused, kind, kwargs)

    def say_unsupported(entries: list, name: str, tag: Optional[str], model: str) -> None:
        """One log per slot, method, model and settings for the sealed settings left off: every later call would say the same."""
        if entries:
            version = {"clientVersion": client_version} if client_version else {}
            once(ADAPTER_EVENTS["inference_unsupported"], key=(tag, name, model, tuple((entry["setting"], entry["reason"]) for entry in entries)), slot=tag, method=name, settings=entries, **version)

    def single_sampling(*models: Optional[str]) -> bool:
        """Whether any of the ids takes one sampling parameter; a rule that fails says no."""
        try:
            return one_sampling is not None and any(isinstance(m, str) and one_sampling(m) for m in models)
        except Exception:  # noqa: BLE001
            return False

    def model_from(release_model_id: str, kwargs: Mapping[str, Any]) -> Optional[str]:
        """The release's model for this call, or None when it runs elsewhere and nothing maps it."""
        caller = _model_of(kwargs)
        chosen = choose_model(release_model_id=release_model_id, caller_model=caller, caller_model_id=caller, model_for=model_for, resolve=(lambda id: id) if caller is None else None)
        return chosen if isinstance(chosen, str) else None

    def placed_kwargs(run: RunSession, placement: Any, method: ClientMethod, original: Callable[..., Any], kwargs: dict, name: str) -> Optional[tuple[dict, str, bool]]:
        """The keyword arguments to send, the release's model id and whether a sealed setting was left off
        (protocol 0.4.6), or None to send the caller's untouched."""
        if placement.kind != "approved":
            return None
        try:
            model = model_from(placement.model, kwargs)
            if model is None:
                once(ADAPTER_EVENTS["model_unresolved"], slot=slot, method=name, model=placement.model)
                run.decline(slot, "model_unresolved")  # type: ignore[arg-type]
                return None
            params = apply(kwargs, dataclasses.replace(placement, model=model, settings={}), method.kind)
            applied = apply_inference(method.kind, params, placement.settings or {}, accepted_for(original, name, method.kind, kwargs), one_sampling=single_sampling(placement.model, model))
            say_unsupported(applied.unsupported, name, slot, placement.model)
            return (measured(applied.params) if measured is not None else applied.params), placement.model, bool(applied.unsupported)
        except Exception as error:  # noqa: BLE001
            log(ADAPTER_EVENTS["placement_failed"], slot=slot, method=name, reason=str(error))
            # The slot pinned a version this call will not serve: decline it, so no row or feedback names that version.
            try:
                run.decline(slot, "model_unresolved")  # type: ignore[arg-type]
            except Exception:  # noqa: BLE001
                pass
            return None

    def pending_for(run: RunSession, owned: bool, send: Optional[tuple[dict, str, bool]]) -> Pending:
        if send is None:
            return _EndOnly(run) if owned else _Nothing()
        return begin_measure(run, slot, model=send[1], now=now, on_settled=run.end if owned else None, settings_left_off=send[2])  # type: ignore[arg-type]

    def positional(name: str) -> None:
        once(ADAPTER_EVENTS["placement_failed"], key=(slot, name, "positional"), slot=slot, method=name, reason="positional arguments the method does not name: passed through")

    def place(run: RunSession, method: ClientMethod, original: Callable[..., Any], args: tuple, kwargs: dict, name: str) -> Optional[tuple[dict, str, bool]]:
        # Positional arguments left after ``_as_keywords``: the call is passed through untouched, said once.
        if args:
            positional(name)
            return None
        try:
            placement = run.place(slot)  # type: ignore[arg-type]
        except Exception as error:  # noqa: BLE001
            log(ADAPTER_EVENTS["placement_failed"], slot=slot, method=name, reason=str(error))
            return None
        return placed_kwargs(run, placement, method, original, kwargs, name)

    async def place_async(run: RunSession, method: ClientMethod, original: Callable[..., Any], args: tuple, kwargs: dict, name: str) -> Optional[tuple[dict, str, bool]]:
        if args:
            positional(name)
            return None
        try:
            placement = await run.place_async(slot)  # type: ignore[arg-type]
        except Exception as error:  # noqa: BLE001
            log(ADAPTER_EVENTS["placement_failed"], slot=slot, method=name, reason=str(error))
            return None
        return placed_kwargs(run, placement, method, original, kwargs, name)

    def opening(kwargs: Mapping[str, Any]) -> Optional[RunInput]:
        conversation = conversation_of(kwargs) if conversation_of is not None else None
        return RunInput(run_split_id=conversation) if isinstance(conversation, str) and conversation else None

    def slot_call(method: ClientMethod, original: Callable[..., Any], args: tuple, kwargs: dict, name: str) -> Any:
        if is_async(original):
            # The run is found when the coroutine runs, so one created and never awaited opens nothing.
            return _async_slot_call(method, original, args, kwargs, name)
        try:
            run, owned = acquire_run(ap, opening(kwargs))
        except Exception as error:  # noqa: BLE001
            log(ADAPTER_EVENTS["placement_failed"], slot=slot, method=name, reason=str(error))
            return original(*args, **kwargs)
        send = place(run, method, original, args, kwargs, name)
        pending = pending_for(run, owned, send)
        try:
            out = original(*args, **(send[0] if send is not None else kwargs))
        except BaseException as error:
            pending.fail(error)
            raise
        return _tapped(out, method, pending, name)

    async def _async_slot_call(method: ClientMethod, original: Callable[..., Any], args: tuple, kwargs: dict, name: str) -> Any:
        try:
            run, owned = acquire_run(ap, opening(kwargs))
        except Exception as error:  # noqa: BLE001
            log(ADAPTER_EVENTS["placement_failed"], slot=slot, method=name, reason=str(error))
            return await original(*args, **kwargs)
        try:
            send = await place_async(run, method, original, args, kwargs, name)
        except BaseException as error:
            # Cancelled while placing: a run this call opened ends here, with the class, rather than at the idle sweep.
            if owned:
                run.end(error_class=classify_error(error))
            raise
        pending = pending_for(run, owned, send)
        try:
            out = await original(*args, **(send[0] if send is not None else kwargs))
        except BaseException as error:
            pending.fail(error)
            raise
        return _tapped(out, method, pending, name, awaited=True)

    def _tapped(out: Any, method: ClientMethod, pending: Pending, name: str, awaited: bool = False) -> Any:
        try:
            return tap_result(out, method, pending, awaited=awaited)
        except Exception as error:  # noqa: BLE001
            log(ADAPTER_EVENTS["tap_failed"], slot=slot, method=name, reason=str(error))
            pending.settle(None)
            return out

    def scope_call(method: ClientMethod, original: Callable[..., Any], args: tuple, kwargs: dict, name: str) -> Any:
        attribution: Optional[Attribution] = None
        try:
            attribution = ap.current_attribution()
        except Exception as error:  # noqa: BLE001
            log(ADAPTER_EVENTS["attribution_failed"], method=name, reason=str(error))
        if attribution is None:
            once(ADAPTER_EVENTS["unattributed"], method=name)
            return original(*args, **kwargs)
        unresolved = False
        settings_left_off = False
        if not args:
            try:
                # The caller placed the text. The release's model and sealed settings go on, or nothing does.
                model = model_from(attribution.model, kwargs)
                if model is None:
                    unresolved = True
                    once(ADAPTER_EVENTS["model_unresolved"], slot=attribution.tag, method=name, model=attribution.model)
                else:
                    applied = apply_inference(method.kind, {**kwargs, "model": model}, attribution.inference or {}, accepted_for(original, name, method.kind, kwargs), one_sampling=single_sampling(attribution.model, model))
                    if applied.overridden:
                        log(ADAPTER_EVENTS["inference_overridden"], slot=attribution.tag, method=name, parameters=applied.overridden)
                    skipped = [entry for entry in applied.unsupported if entry["reason"] != "client"]
                    if skipped:
                        log(ADAPTER_EVENTS["inference_unsupported"], slot=attribution.tag, method=name, settings=skipped, **({"clientVersion": client_version} if client_version else {}))
                    say_unsupported([entry for entry in applied.unsupported if entry["reason"] == "client"], name, attribution.tag, attribution.model)
                    settings_left_off = bool(applied.unsupported)
                    kwargs = applied.params
            except Exception as error:  # noqa: BLE001
                log(ADAPTER_EVENTS["placement_failed"], slot=attribution.tag, method=name, reason=str(error))
                # Whatever went out, it was not placed by the release: not this version's numbers.
                unresolved = True
        # Another model's numbers must not count against this version: the call goes out as written, unobserved.
        if unresolved:
            return original(*args, **kwargs)
        if measured is not None:
            try:
                kwargs = measured(kwargs)
            except Exception as error:  # noqa: BLE001 — not this version's numbers: out as written, unobserved
                log(ADAPTER_EVENTS["placement_failed"], slot=attribution.tag, method=name, reason=str(error))
                return original(*args, **kwargs)
        try:
            # Under the release's id, as every adapter measures, whatever id ``model_for`` sent the call under.
            pending = ap._begin_observation(attribution, attribution.model, settings_left_off)
        except Exception as error:  # noqa: BLE001
            log(ADAPTER_EVENTS["attribution_failed"], slot=attribution.tag, method=name, reason=str(error))
            return original(*args, **kwargs)
        try:
            out = original(*args, **kwargs)
        except BaseException as error:
            pending.fail(error)
            raise
        return _tapped(out, method, pending, name)

    def intercept(method: ClientMethod, original: Callable[..., Any], args: tuple, kwargs: dict, name: str) -> Any:
        args, kwargs = _as_keywords(original, args, kwargs)
        if slot is not None:
            if method.helper:
                once(ADAPTER_EVENTS["stream_helper_unmeasured"], slot=slot, method=name)
                return original(*args, **kwargs)
            return slot_call(method, original, args, kwargs, name)
        return scope_call(method, original, args, kwargs, name)

    return proxy_client(client, methods, intercept)


__all__ = ["ApplyPlacement", "InstrumentRuntime", "Refuses", "instrument_client"]
