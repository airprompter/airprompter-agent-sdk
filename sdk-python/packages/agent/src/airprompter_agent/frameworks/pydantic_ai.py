"""Pydantic AI as a capability: one entry in ``Agent(capabilities=[...])`` and each ``agent.run`` is one run on the approved
instructions, model and sealed settings, however many model and tool calls it makes. Translation only, on the contract.
``wrap_run`` joins ``ap.current_run()`` (an outer ``ap.run``, a parent agent's tool) and never ends it, or opens a run and
ends it. ``before_model_request`` places the agent's slot (its ``name``) and puts the approved text in place of the agent's
instructions and ``system_prompt``; toolset and capability parts with an id stay. A fallback model gets the caller's own
request, unmeasured. ``wrap_tool_execute`` counts tools (``ModelRetry`` fails). Each response's ``metadata`` carries the
run reference (``airprompter_run_ref``); a run ending on deferred tools is parked until its history continues. Durable
execution is not supported: the caller's prompt runs, logged once. No OpenTelemetry.

Example::

    from pydantic_ai import Agent
    from airprompter_agent import RunInput
    from airprompter_agent.frameworks.pydantic_ai import AirPrompter

    agent = Agent("openai:gpt-5-mini", name="support", capabilities=[AirPrompter(ap, slots="support.reply", input=lambda ctx: RunInput(subject=ctx.deps.user_id))])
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
from contextlib import asynccontextmanager, suppress
from typing import Any, Callable, Mapping, Optional, Union, get_args

from .contract import ADAPTER_EVENTS, AgentRuntime, RunInput, RunSession, begin_measure, choose_model, classify_error, say_unsupported_once, settings_for

try:
    from pydantic_ai import DeferredToolRequests
    from pydantic_ai.capabilities import AbstractCapability, CapabilityOrdering, ReinjectSystemPrompt
    from pydantic_ai.durable_exec import BaseDurabilityCapability
    from pydantic_ai.exceptions import ApprovalRequired, CallDeferred, SkipToolExecution
    from pydantic_ai.messages import CapabilityInstructionSource, InstructionPart, ModelRequest, ModelResponse, SystemPromptPart, ToolCallPart, ToolsetInstructionSource
    from pydantic_ai.models import infer_model
    from pydantic_ai.models.wrapper import WrapperModel
    from pydantic_ai.settings import ThinkingEffort
except ImportError as error:  # pragma: no cover - the message is the test
    raise ImportError("airprompter_agent.frameworks.pydantic_ai needs Pydantic AI: pip install 'airprompter-agent[pydantic-ai]'") from error

RUN_REF_KEY, ADAPTER = "airprompter_run_ref", "pydantic-ai"  # the one key written to framework state; the log's adapter
KEYS = {"temperatureMilli": "temperature", "topPBps": "top_p", "maxOutputTokens": "max_tokens", "stopSequences": "stop_sequences", "reasoningEffort": "thinking"}  # ModelSettings' names
EFFORTS = frozenset(get_args(ThinkingEffort))
SAMPLING = ("temperature", "top_p")  # what an OpenAI model drops while it reasons, of what a release seals
KEPT_SOURCES = (ToolsetInstructionSource, CapabilityInstructionSource)  # how to use the tools and other capabilities

_OURS = object()  # resolve's answer for an id the caller's model class and provider serve; also "the caller set none"
_Step = namedtuple("_Step", "slot placed model name ours dropped swapped written left_off", defaults=(False,))  # what placement changed, for a fallback


def _read(response: Any) -> dict:  # usage, finish reason, a text turn's text (read once for checks, never kept); None: no usage
    usage = getattr(response, "usage", None)
    shaped = {"stop_reason": getattr(response, "finish_reason", None), **({"usage": {"input_tokens": usage.input_tokens, "output_tokens": usage.output_tokens, "input_tokens_details": {"cached_tokens": usage.cache_read_tokens}}} if usage is not None else {})}
    if response is not None and not any(isinstance(part, ToolCallPart) for part in response.parts):
        shaped["content"] = [{"text": text} for text in [getattr(response, "text", None)] if isinstance(text, str)]
    return shaped


def _left_off(model: Any, settings: Mapping[str, Any], sealed: Mapping[str, Any]) -> list:
    """Sealed settings this model will not send (AIR-2567), from its own declarations: a setting its class ignores,
    ``thinking`` its profile does not take, sampling an OpenAI model drops while it reasons. Unknown hooks say nothing."""
    out: list = []
    with suppress(Exception):
        ignored, thinking, profile, effort = model._unsupported_settings(), settings.get("thinking"), model.profile, settings.get("openai_reasoning_effort")
        reasoning = profile.get("openai_supports_reasoning", False) and (effort != "none" if effort is not None else (thinking is not False or profile.get("thinking_always_enabled", False)) if thinking is not None else profile.get("thinking_enabled_by_default", False))
        for key, name in KEYS.items():
            if key not in sealed or name not in settings:
                continue
            if name in ignored or (name == "thinking" and not model._thinking_applies(thinking)):
                out.append({"setting": key, "reason": "client"})
            elif reasoning and name in SAMPLING:
                out.append({"setting": key, "reason": "thinking"})
    return out


class _Measured(WrapperModel):
    """The pinned model, measured as it sends: a failed attempt keeps its class though a fallback recovers the step."""

    async def request(self, *args: Any, **kwargs: Any) -> Any:
        measure = self._owner._begin()
        try:
            response = await super().request(*args, **kwargs)
        except Exception as error:
            measure.fail(error)
            raise
        measure.settle(response)
        return response

    @asynccontextmanager
    async def request_stream(self, *args: Any, **kwargs: Any) -> Any:
        measure = self._owner._begin()
        try:
            async with super().request_stream(*args, **kwargs) as stream:
                yield stream
        except Exception as error:
            measure.fail(error)  # settles once: a stream already settled by after_model_request stays as it is
            raise


class AirPrompter(AbstractCapability[Any]):
    """``slots``: a slot, or agent ``name`` to slot (``"default"`` for the rest). ``input(ctx)``: the run's input (sync or
    async), read again before each model call so a tag a tool sets reaches a later slot. ``model_for(release_id, caller)``:
    a ``Model``, an id for ``infer_model``, or None to decline; by default the caller's model class and provider (its key,
    base URL and settings) serve an id with no prefix or its own. ``now``: the agent's clock."""

    def __init__(self, ap: AgentRuntime, *, slots: Union[str, Mapping[str, str]], input: Optional[Callable[[Any], Any]] = None, model_for: Optional[Callable[[str, Any], Any]] = None, now: Optional[Callable[[], float]] = None):
        self._ap, self._slots, self._input, self._model_for = ap, slots, input, model_for
        self._now = now or (lambda: time.time() * 1000)
        self._said, self._built, self._inert = set(), {}, False  # log keys said, models built (shared by every run's copy)
        self._run, self._owned, self._step, self._measure = None, False, None, None  # per run, on for_run's copy

    get_serialization_name = classmethod(lambda cls: None)  # it holds the agent runtime: never built from a spec

    def get_ordering(self) -> Any:  # inside a system-prompt reinjector (a UI adapter adds one per run): ours strips last
        return CapabilityOrdering(wrapped_by=[ReinjectSystemPrompt])

    def _log(self, key: Any, event: str, **fields: Any) -> None:  # once per key; the customer's logger never fails a call
        if key not in self._said:
            self._said.add(key)
            with suppress(Exception):
                self._ap.log({"event": event, "adapter": ADAPTER, **fields})

    def for_agent(self, agent: Any) -> "AirPrompter":
        with suppress(Exception):  # raising means two durability capabilities, which the agent refuses itself
            if BaseDurabilityCapability.from_agent(agent) is None:
                return self
        # Run state is in memory and reads the clock: it cannot live in a workflow or cross to an activity.
        self._log(("durable", getattr(agent, "name", None)), "durable_execution_unsupported", name=getattr(agent, "name", None))
        (bound := copy.copy(self))._inert = True
        return bound

    async def for_run(self, ctx: Any) -> "AirPrompter":
        return copy.copy(self)  # per-run state on the copy's attributes (bound ones hold none); _said and _built shared

    async def _input_of(self, ctx: Any) -> RunInput:
        given: Any = None
        try:
            given = self._input(ctx) if self._input is not None else None
            given = await given if inspect.isawaitable(given) else given
        except Exception as error:  # noqa: BLE001 — the caller's function never fails the run
            self._log(("input", type(error).__name__), ADAPTER_EVENTS["placement_failed"], method="input", reason=classify_error(error))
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
                # A history that ends in our response with tool calls continues the run that deferred them: one run row.
                held = (getattr(last, "metadata", None) or {}).get(RUN_REF_KEY) if isinstance(last, ModelResponse) and last.tool_calls else None
                self._run, self._owned = self._ap.open_run(dataclasses.replace(await self._input_of(ctx), resume=held if isinstance(held, str) else None)), True
        except Exception as error:  # noqa: BLE001 — no run: the agent runs on the caller's prompt
            self._log(("open", type(error).__name__), ADAPTER_EVENTS["placement_failed"], method="wrap_run", reason=classify_error(error))
            self._run = None
            return await handler()
        run, owned, result, failed = self._run, self._owned, None, None
        try:
            with self._ap.with_run(run):  # a nested agent or a tool's own model calls join this run
                return (result := await handler())
        except BaseException as error:  # a CancelledError is the caller stopping the run (a stream left early): not a failure
            failed = None if isinstance(error, asyncio.CancelledError) else classify_error(error)
            raise
        finally:
            self._settle_open()
            if owned:  # deferred tools: parked for the run that returns them (or the idle sweep)
                run.end(interrupted=True) if isinstance(getattr(result, "output", None), DeferredToolRequests) else run.end(error_class=failed)

    def _settle_open(self, response: Any = None) -> None:  # a call that never got its response is a call with no usage
        if self._measure is not None:
            self._measure, measure = None, self._measure
            measure.settle(response)  # settles once: after a failure this does nothing

    async def before_model_request(self, ctx: Any, request_context: Any) -> Any:
        self._step, run, pinned = None, self._run, None
        if run is None:
            return request_context
        name = getattr(getattr(ctx, "agent", None), "name", None)
        try:
            if self._input is not None and (tags := (await self._input_of(ctx)).tags):  # late tags; pinned slots stay
                run.set_tags(tags)
            # place_async: every variable source, a coroutine one awaited, under run_sync too. A passthrough goes out untouched.
            if (slot := run.slot_for(self._slots, name)) is None or (placed := await run.place_async(slot)).kind != "approved":
                return request_context
            pinned = slot
            model = self._model(run, slot, placed, request_context.model)
            return request_context if model is None else self._placed(request_context, _Step(slot, placed, model, name, None, (), {}, {}))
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
                    held = self._built[key] = (caller, type(caller)(bare, provider=caller.provider, settings=caller.settings) if chosen is _OURS else infer_model(chosen))
                chosen = held[1]
        except Exception:  # noqa: BLE001 — an unknown provider, a missing package, a model class built otherwise: unresolved
            chosen = None
        if chosen is None:
            self._log(("unresolved", slot, placed.model), ADAPTER_EVENTS["model_unresolved"], slot=slot, method="before_model_request", model=placed.model)
            run.decline(slot, "model_unresolved")  # the slot passes through for the rest of the run, one error row
        return chosen

    def _placed(self, request_context: Any, step: _Step) -> Any:
        slot, placed, model = step.slot, step.placed, step.model  # what this changes is kept on the step, for a fallback
        mapped = settings_for(placed.settings, KEYS, caller := dict(request_context.model_settings or {}))
        values, overridden = dict(mapped.values), list(mapped.overridden)
        left = [{"setting": key, "reason": "framework"} for key in mapped.unsupported]
        if values.get("thinking") is not None and values["thinking"] not in EFFORTS:
            left.append({"setting": "reasoningEffort", "reason": "shape"})
            values.pop("thinking")
        settings = {**caller, **values}
        with suppress(Exception):  # a provider-specific effort the caller set would win over the sealed one: it goes
            for key in model._settings_overriding_thinking(settings) if "thinking" in values else ():
                overridden.append(key) if settings.pop(key, None) is not None else None
        left += _left_off(model, settings, placed.settings or {})
        say_unsupported_once(self._ap.log, adapter=ADAPTER, slot=slot, model=placed.model, method="before_model_request", settings=left)
        if overridden:
            self._log(("overridden", slot, tuple(overridden)), ADAPTER_EVENTS["inference_overridden"], slot=slot, method="before_model_request", parameters=overridden)
        params = request_context.model_request_parameters
        parts = list(params.instruction_parts or [])
        kept = [part for part in parts if part.id is not None and isinstance(part.id.source, KEPT_SOURCES)]
        # ``system_prompt`` is a part of a request: new messages, never changed in place (history shares them).
        swapped = {id(new): (new, m) for m in request_context.messages if isinstance(m, ModelRequest) and any(isinstance(p, SystemPromptPart) for p in m.parts)
                   for new in [dataclasses.replace(m, parts=[p for p in m.parts if not (isinstance(p, SystemPromptPart) and p.scope == "conversation")])]}
        bare = {id(old): new for new, old in swapped.values()}
        ours = InstructionPart(content=placed.instructions)
        self._step = step._replace(ours=ours, dropped=[p for p in parts if p not in kept], swapped=swapped, written={k: caller.get(k, _OURS) for k in {*values, *overridden}}, left_off=bool(left))
        return dataclasses.replace(request_context, model=model, model_settings=settings, messages=[bare.get(id(m), m) for m in request_context.messages],
                                   model_request_parameters=dataclasses.replace(params, instruction_parts=InstructionPart.sorted([*kept, ours])))

    async def prepare_model_request(self, ctx: Any, request_context: Any) -> Any:
        step = self._step
        if step is None or request_context.model is step.model:
            return request_context
        # A fallback: the caller's request, unmeasured. Only what we changed goes back; another capability's changes stay.
        params = request_context.model_request_parameters
        parts = InstructionPart.sorted([*(p for p in params.instruction_parts or [] if p is not step.ours), *step.dropped])
        settings = {k: v for k, v in (request_context.model_settings or {}).items() if k not in step.written}
        settings.update({k: v for k, v in step.written.items() if v is not _OURS})
        return dataclasses.replace(request_context, model_request_parameters=dataclasses.replace(params, instruction_parts=parts), model_settings=settings,
                                   messages=[step.swapped[id(m)][1] if id(m) in step.swapped and step.swapped[id(m)][0] is m else m for m in request_context.messages])

    def get_wrapper_model(self, model: Any) -> Any:  # after every prepare hook: the model that really sends this attempt
        inner = model  # a capability listed after this one may have wrapped it already: ours goes outside, measuring it all
        while self._step is not None and inner is not self._step.model and isinstance(inner, WrapperModel):
            inner = inner.wrapped
        if self._step is None or self._run is None or inner is not self._step.model:
            return None
        (wrapper := _Measured(model))._owner = self
        return wrapper

    def _begin(self) -> Any:
        self._settle_open()
        self._measure = begin_measure(self._run, self._step.slot, model=self._step.placed.model, step=self._step.name, now=self._now, read=_read, tools_observed=True, settings_left_off=self._step.left_off)
        return self._measure

    async def after_model_request(self, ctx: Any, *, request_context: Any, response: Any) -> Any:
        self._settle_open(response)  # a stream's call settles here, on the finished response
        if self._run is None:  # below: the reference alone, read now (it grows); metadata never reaches the model
            return response
        return dataclasses.replace(response, metadata={**(response.metadata or {}), RUN_REF_KEY: self._run.run_ref})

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


__all__ = ["AirPrompter", "RUN_REF_KEY"]
