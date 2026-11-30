"""Pydantic AI as a capability: one entry in ``Agent(capabilities=[...])``, and the agent runs on the approved
instructions, model and sealed settings, with one ``agent.run`` counted as one run however many model and tool calls it
makes. It translates Pydantic AI's hooks to run calls on the contract; it renders nothing, reads no release, and needs no
OpenTelemetry. ``wrap_run`` owns the run: it joins ``ap.current_run()`` (an outer ``ap.run``, or a parent agent's run
when an agent is called from a tool) and never ends what it joined, or opens one and ends it. ``before_model_request``
places the step's slot (the agent's ``name``) and replaces the agent's literal and function instructions, ``instructions=``
on the run and ``system_prompt`` with the approved text; toolset and capability parts with an id stay.
``prepare_model_request`` gives a fallback model the caller's own request, unmeasured. ``wrap_tool_execute`` counts tools,
a ``ModelRetry`` as a failed call. Each response's ``metadata`` carries the run reference (``airprompter_run_ref``, the one
key written); a run that ends on deferred tools is parked, and continues when the next run's history ends in that
response. Durable execution (Temporal, DBOS, Prefect) is not supported: the caller's prompt runs, logged once.

Example::

    from pydantic_ai import Agent
    from airprompter_agent import RunInput
    from airprompter_agent.frameworks.pydantic_ai import AirPrompter

    agent = Agent("openai:gpt-5", name="support", capabilities=[AirPrompter(ap, slots="support-reply", input=lambda ctx: RunInput(subject=ctx.deps.user_id))])
    result = await agent.run("Where is my order?", deps=deps)
    ap.feedback(result.response.metadata["airprompter_run_ref"], {"thumbs": "up"})
"""

from __future__ import annotations

import asyncio
import copy
import dataclasses
import inspect
import time
from collections import namedtuple
from contextlib import suppress
from typing import Any, Callable, Mapping, Optional, Union, get_args

from .contract import ADAPTER_EVENTS, AgentRuntime, RunInput, RunSession, begin_measure, choose_model, classify_error, say_unsupported_once, settings_for

try:
    from pydantic_ai import DeferredToolRequests
    from pydantic_ai.capabilities import AbstractCapability
    from pydantic_ai.durable_exec import BaseDurabilityCapability
    from pydantic_ai.exceptions import ApprovalRequired, CallDeferred, SkipToolExecution
    from pydantic_ai.messages import CapabilityInstructionSource, InstructionPart, ModelRequest, ModelResponse, SystemPromptPart, ToolCallPart, ToolsetInstructionSource
    from pydantic_ai.models import infer_model
    from pydantic_ai.settings import ThinkingEffort
except ImportError as error:  # pragma: no cover - the message is the test
    raise ImportError("airprompter_agent.frameworks.pydantic_ai needs Pydantic AI: pip install 'airprompter-agent[pydantic-ai]'") from error

RUN_REF_KEY, ADAPTER = "airprompter_run_ref", "pydantic-ai"  # the one key written to framework state; the log's adapter
#: Sealed settings under ``ModelSettings``' names, which every Pydantic AI model maps to its provider's.
KEYS = {"temperatureMilli": "temperature", "topPBps": "top_p", "maxOutputTokens": "max_tokens", "stopSequences": "stop_sequences", "reasoningEffort": "thinking"}
EFFORTS = frozenset(get_args(ThinkingEffort))
#: What an OpenAI reasoning model drops while it reasons (``openai.py``'s ``SAMPLING_PARAMS``, the two a release seals).
SAMPLING = ("temperature", "top_p")
KEPT_SOURCES = (ToolsetInstructionSource, CapabilityInstructionSource)  # how to use the tools and other capabilities
Input = Callable[[Any], Any]  # RunContext -> RunInput, or an awaitable of one

_OURS = object()  # resolve's answer for an id the caller's own model class and provider serve
_Step = namedtuple("_Step", "slot placed model name parts messages settings")  # the caller's own parts, messages, settings


def _read(response: Any) -> dict:
    """A ``ModelResponse`` as the run reads it: usage, finish reason, and the text of a turn with no tool call (read once
    for declared checks, never kept). None (a stream the caller stopped) is a call with no usage."""
    if response is None:
        return {}
    usage = getattr(response, "usage", None)
    shaped: dict = {"stop_reason": getattr(response, "finish_reason", None)}
    if usage is not None:
        shaped["usage"] = {"input_tokens": usage.input_tokens, "output_tokens": usage.output_tokens, "input_tokens_details": {"cached_tokens": usage.cache_read_tokens}}
    if not any(isinstance(part, ToolCallPart) for part in response.parts):
        shaped["content"] = [{"text": text} for text in [getattr(response, "text", None)] if isinstance(text, str)]
    return shaped


def _left_off(model: Any, settings: Mapping[str, Any], sealed: Mapping[str, Any]) -> list:
    """Sealed settings this model will not send (AIR-2567), with the reason, read from the model's own declarations:
    a setting its class ignores, ``thinking`` its profile does not take, sampling an OpenAI model drops while it reasons."""
    out: list = []
    with suppress(Exception):  # a model class without these hooks says nothing; the call goes out either way
        ignored = model._unsupported_settings()
        thinking = settings.get("thinking")
        profile = model.profile
        effort = settings.get("openai_reasoning_effort")
        reasoning = profile.get("openai_supports_reasoning", False) and (effort != "none" if effort is not None else (thinking is not False or profile.get("thinking_always_enabled", False)) if thinking is not None else profile.get("thinking_enabled_by_default", False))
        for key, name in KEYS.items():
            if key not in sealed or name not in settings:
                continue
            if name in ignored or (name == "thinking" and not model._thinking_applies(thinking)):
                out.append({"setting": key, "reason": "client"})
            elif reasoning and name in SAMPLING:
                out.append({"setting": key, "reason": "thinking"})
    return out


class AirPrompter(AbstractCapability[Any]):
    """``slots``: one slot, or a map from an agent's ``name`` to its slot (``"default"`` for the rest; an unmapped name
    passes through unmeasured). ``input(ctx)``: the run's input from the ``RunContext`` (sync or async; ``ctx.conversation_id``
    fills ``conversation_id``), read again before each model call so a tag a tool set reaches a later slot.
    ``model_for(release_model_id, caller_model)``: a ``Model``, an id for ``infer_model``, or None to decline. By default the
    caller's model serves its own id; an id with no prefix, or the caller's provider's, is the caller's model class on its
    provider (its key and base URL stay); another ``provider:`` id is ``infer_model``'s. ``now``: the agent's clock."""

    def __init__(self, ap: AgentRuntime, *, slots: Union[str, Mapping[str, str]], input: Optional[Input] = None, model_for: Optional[Callable[[str, Any], Any]] = None, now: Optional[Callable[[], float]] = None):
        self._ap, self._slots, self._input, self._model_for = ap, slots, input, model_for
        self._now = now or (lambda: time.time() * 1000)
        self._said, self._built, self._inert = set(), {}, False  # log keys said, models built (shared by every run's copy)
        self._run, self._owned, self._step, self._measure = None, False, None, None  # per run, on for_run's copy

    get_serialization_name = classmethod(lambda cls: None)  # it holds the agent runtime: never built from a spec

    def _log(self, key: Any, event: str, **fields: Any) -> None:  # once per key; the customer's logger never fails a call
        if key not in self._said:
            self._said.add(key)
            with suppress(Exception):
                self._ap.log({"event": event, "adapter": ADAPTER, **fields})

    def for_agent(self, agent: Any) -> "AirPrompter":
        durable = True  # from_agent raising means two durability capabilities, which the agent refuses itself
        with suppress(Exception):
            durable = BaseDurabilityCapability.from_agent(agent) is not None
        if not durable:
            return self
        # Run state is in memory and reads the clock: it cannot live in a workflow or cross to an activity.
        self._log(("durable", getattr(agent, "name", None)), "durable_execution_unsupported", name=getattr(agent, "name", None))
        (bound := copy.copy(self))._inert = True
        return bound

    async def for_run(self, ctx: Any) -> "AirPrompter":
        return copy.copy(self)  # per-run state on the copy's attributes (bound ones hold none); _said and _built shared

    async def _input_of(self, ctx: Any) -> RunInput:
        given: Any = RunInput()
        if self._input is not None:
            try:
                given = self._input(ctx)
                given = await given if inspect.isawaitable(given) else given
            except Exception as error:  # noqa: BLE001 — the caller's function never fails the run
                self._log(("input", type(error).__name__), ADAPTER_EVENTS["placement_failed"], method="input", reason=classify_error(error))
                given = RunInput()
        given = given if isinstance(given, RunInput) else RunInput()
        conversation = getattr(ctx, "conversation_id", None)
        return dataclasses.replace(given, conversation_id=conversation) if given.conversation_id is None and isinstance(conversation, str) else given

    async def wrap_run(self, ctx: Any, *, handler: Any) -> Any:
        if self._inert:  # bound to a durable agent: _run stays None, so every hook passes through
            return await handler()
        try:
            self._run = self._ap.current_run()
            if self._run is None:
                last = (getattr(ctx, "messages", None) or [None])[-1]
                held = (getattr(last, "metadata", None) or {}).get(RUN_REF_KEY) if isinstance(last, ModelResponse) and last.tool_calls else None
                # A history that ends in our response with tool calls continues the run that deferred them: one run row.
                self._run, self._owned = self._ap.open_run(dataclasses.replace(await self._input_of(ctx), resume=held if isinstance(held, str) else None)), True
        except Exception as error:  # noqa: BLE001 — no run: the agent runs on the caller's prompt
            self._log(("open", type(error).__name__), ADAPTER_EVENTS["placement_failed"], method="wrap_run", reason=classify_error(error))
            self._run = None
            return await handler()
        run, owned = self._run, self._owned
        try:
            with self._ap.with_run(run):  # a nested agent or a tool's own model calls join this run
                result = await handler()
        except BaseException as error:  # a CancelledError is the caller stopping the run (a stream left early): not a failure
            self._settle_open()
            if owned:
                run.end() if isinstance(error, asyncio.CancelledError) else run.end(error_class=classify_error(error))
            raise
        self._settle_open()
        if owned:
            # Deferred tools end the run normally; it waits, parked, for the run that returns them (or the idle sweep).
            run.end(interrupted=True) if isinstance(getattr(result, "output", None), DeferredToolRequests) else run.end()
        return result

    def _settle_open(self, response: Any = None) -> None:  # a call that never got its response is a call with no usage
        if self._measure is not None:
            self._measure.settle(response)  # settles once: after a failure this does nothing
            self._measure = None

    async def before_model_request(self, ctx: Any, request_context: Any) -> Any:
        self._step, run, pinned = None, self._run, None
        if run is None:
            return request_context
        name = getattr(getattr(ctx, "agent", None), "name", None)
        try:
            slot = run.slot_for(self._slots, name)
            if slot is None:
                return request_context
            if self._input is not None:  # late tags: a classifier tool's tag reaches a slot not yet placed; pinned ones stay
                tags = (await self._input_of(ctx)).tags
                if tags:
                    run.set_tags(tags)
            placed = await run.place_async(slot)  # every variable source, a coroutine one awaited, under run_sync too
            if placed.kind != "approved":
                return request_context  # a passthrough: the request goes out untouched
            pinned = slot
            model = self._model(run, slot, placed, request_context.model)
            if model is None:
                return request_context
            return self._placed(request_context, _Step(slot, placed, model, name, None, None, None))
        except Exception as error:  # noqa: BLE001 — placement never fails the customer's call
            self._log(("failed", name), ADAPTER_EVENTS["placement_failed"], name=name, method="before_model_request", reason=classify_error(error))
            if pinned is not None:  # a version this step will not serve: no row may name it
                run.decline(pinned, "model_unresolved")
            self._step = None
            return request_context

    def _model(self, run: RunSession, slot: str, placed: Any, caller: Any) -> Any:
        own, (prefix, _, bare) = getattr(caller, "model_name", None), placed.model.rpartition(":")
        ours = prefix in ("", getattr(caller, "system", None))  # the caller's provider serves it: its key and base URL stay
        try:
            chosen = choose_model(release_model_id=placed.model, caller_model=caller, caller_model_id=placed.model if ours and bare == own else own, model_for=self._model_for, resolve=lambda model_id: _OURS if ours else model_id)
            if isinstance(chosen, str) or chosen is _OURS:  # built once per caller model and id; ``provider:`` ids by infer_model
                held = self._built.get(key := (id(caller), placed.model if chosen is _OURS else chosen))
                if held is None or held[0] is not caller:
                    self._built.clear() if len(self._built) > 256 else None
                    held = self._built[key] = (caller, type(caller)(bare, provider=caller.provider) if chosen is _OURS else infer_model(chosen))
                chosen = held[1]
        except Exception:  # noqa: BLE001 — an unknown provider, a missing package, a model class built otherwise: unresolved
            chosen = None
        if chosen is None:
            self._log(("unresolved", slot, placed.model), ADAPTER_EVENTS["model_unresolved"], slot=slot, method="before_model_request", model=placed.model)
            run.decline(slot, "model_unresolved")  # the slot passes through for the rest of the run, one error row
        return chosen

    def _placed(self, request_context: Any, step: _Step) -> Any:
        """The request with the approved text, model and settings; the caller's own kept on the step for a fallback."""
        slot, placed, model = step.slot, step.placed, step.model
        caller = dict(request_context.model_settings or {})
        mapped = settings_for(placed.settings, KEYS, caller)
        values = dict(mapped.values)
        left = [{"setting": key, "reason": "framework"} for key in mapped.unsupported]
        if values.get("thinking") is not None and values["thinking"] not in EFFORTS:
            values.pop("thinking")
            left.append({"setting": "reasoningEffort", "reason": "framework"})
        settings = {**caller, **values}
        left += _left_off(model, settings, placed.settings or {})
        say_unsupported_once(self._ap.log, adapter=ADAPTER, slot=slot, model=placed.model, method="before_model_request", settings=left)
        if mapped.overridden:
            self._log(("overridden", slot, tuple(mapped.overridden)), ADAPTER_EVENTS["inference_overridden"], slot=slot, method="before_model_request", parameters=list(mapped.overridden))
        params = request_context.model_request_parameters
        parts = list(params.instruction_parts or [])
        kept = [part for part in parts if part.id is not None and isinstance(part.id.source, KEPT_SOURCES)]
        messages = list(request_context.messages)
        # ``system_prompt`` is a part of the first request, not an instruction part. New messages, never changed in place:
        # a contained message is shared with the run's persistent history.
        bare = [dataclasses.replace(m, parts=[p for p in m.parts if not (isinstance(p, SystemPromptPart) and p.scope == "conversation")]) if isinstance(m, ModelRequest) and any(isinstance(p, SystemPromptPart) for p in m.parts) else m for m in messages]
        self._step = step._replace(parts=parts, messages=messages, settings=request_context.model_settings)
        return dataclasses.replace(request_context, model=model, model_settings=settings, messages=[m for m in bare if not isinstance(m, ModelRequest) or m.parts],
                                   model_request_parameters=dataclasses.replace(params, instruction_parts=InstructionPart.sorted([*kept, InstructionPart(content=placed.instructions)])))

    async def prepare_model_request(self, ctx: Any, request_context: Any) -> Any:
        self._settle_open()
        step = self._step
        if step is None:
            return request_context
        if request_context.model is not step.model:
            # A fallback moved to a model the release did not pin: the caller's request for this attempt, unmeasured.
            params = dataclasses.replace(request_context.model_request_parameters, instruction_parts=step.parts)
            return dataclasses.replace(request_context, model_request_parameters=params, messages=step.messages, model_settings=step.settings)
        self._measure = begin_measure(self._run, step.slot, model=step.placed.model, step=step.name, now=self._now, read=_read, tools_observed=True)
        return request_context

    async def after_model_request(self, ctx: Any, *, request_context: Any, response: Any) -> Any:
        self._settle_open(response)
        if self._run is None:
            return response
        # The reference alone, read now (it grows as slots pin); Pydantic AI never sends a response's metadata to the model.
        return dataclasses.replace(response, metadata={**(response.metadata or {}), RUN_REF_KEY: self._run.run_ref})

    async def on_model_request_error(self, ctx: Any, *, request_context: Any, error: Exception) -> Any:
        if self._measure is not None:
            self._measure, measure = None, self._measure
            measure.fail(error)
        raise error  # never recovers: the caller's own error handling decides

    async def wrap_tool_execute(self, ctx: Any, *, call: Any, tool_def: Any, args: Any, handler: Any) -> Any:
        run, slot, name = self._run, None, getattr(getattr(ctx, "agent", None), "name", None)
        with suppress(Exception):  # placed first: an approved deferred tool runs before the continuing run's first model call
            slot = run.slot_for(self._slots, name) if run is not None else None
            slot = slot if slot is None or (await run.place_async(slot)) else None
        if slot is None:
            return await handler(args)
        try:
            result = await handler(args)
        except (SkipToolExecution, CallDeferred, ApprovalRequired):
            raise  # control flow: the tool did not run, or runs later
        except Exception:  # ModelRetry (as ToolRetryError), ToolFailed, any other failure: a failed call, rethrown as is
            run.record_tool_call(slot, ok=False, step=name)
            raise
        run.record_tool_call(slot, ok=True, step=name)
        return result


__all__ = [
    "AirPrompter",
    "RUN_REF_KEY",
]
