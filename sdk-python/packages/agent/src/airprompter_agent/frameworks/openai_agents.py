"""The OpenAI Agents SDK (``openai-agents``) as an adapter: ``govern_agent`` copies an agent and every agent it can hand
off to, each on a wrapped ``Model`` that places its slot, runs the approved text on the release's model and sealed
settings, measures usage and strips the approved text from stream events; each copy's ``hooks`` count tools and pass
every event on to yours. Limits (the README has them all): ``RunConfig.model`` wins over an agent's model in this SDK, so
it runs ungoverned; hosted tools are not counted. The TypeScript twin is ``frameworks/openai-agents``. Example::

    governed = govern_agent(ap, triage, slots={"triage": "triage", "billing": "billing-reply"})
    with ap.run(subject=user_id) as run:
        result = await Runner.run(governed, message)                       # one run row per slot
        events = held_stream(run, Runner.run_streamed(governed, message))  # read after the block, still that run
"""

from __future__ import annotations

import asyncio
import copy
import dataclasses
import inspect
import weakref
from collections import namedtuple
from contextlib import suppress
from typing import Any, Callable, Mapping, Optional, Union

from .contract import ADAPTER_EVENTS, AgentRuntime, RunInput, acquire_run, begin_measure, choose_model, classify_error, settings_for

try:  # pragma: no cover - exercised only when openai-agents is installed
    import agents
    from agents import Agent, AgentHooks, MultiProvider
    from agents.lifecycle import AgentHooksBase
    from agents.model_settings import Reasoning
    from agents.models import get_default_model_settings
    from agents.models.interface import Model as _Model
    _MISSING: Optional[BaseException] = None
except Exception as error:  # noqa: BLE001 — the module imports without the extra; govern_agent says what to install
    _MISSING = error
    agents = Agent = AgentHooksBase = MultiProvider = Reasoning = get_default_model_settings = None  # type: ignore[assignment,misc]
    _Model = AgentHooks = object  # type: ignore[assignment,misc]


#: What a failed function tool reports through the success hook (``default_tool_error_function``; 0.26 dropped the end).
TOOL_ERROR_OUTPUTS = ("An error occurred while running the tool. Please try again.", "An error occurred while running the tool.")
HOSTED = tuple(getattr(agents, name) for name in ("FileSearchTool", "WebSearchTool", "HostedMCPTool", "CodeInterpreterTool", "ImageGenerationTool", "ToolSearchTool", "ProgrammaticToolCallingTool") if hasattr(agents, name))  # run by the provider: no hook
KEYS = {"temperatureMilli": "temperature", "topPBps": "top_p", "maxOutputTokens": "max_tokens", "reasoningEffort": "reasoning_effort"}


def _read(response: Any) -> dict:
    """A ``ModelResponse`` or a streamed ``Response`` as the run reads it: usage, and the text of a turn with no tool call."""
    items = list(getattr(response, "output", None) or [])
    tool_turn = any(getattr(item, "type", None) not in ("message", "reasoning") for item in items)
    usage = getattr(response, "usage", None)
    details = {"cached_tokens": getattr(getattr(usage, "input_tokens_details", None), "cached_tokens", 0) or 0}  # inside input
    read = {"input_tokens": getattr(usage, "input_tokens", None), "output_tokens": getattr(usage, "output_tokens", None), "input_tokens_details": details}
    return {**({"usage": read} if usage is not None else {}), "output": [] if tool_turn else items}


def _strip(event: Any) -> Any:  # approved text never rides back: a copy whose ``response`` has no ``instructions``
    response = getattr(event, "response", None)
    unstripped = getattr(response, "instructions", None) is None or not hasattr(event, "model_copy")
    return event if unstripped else event.model_copy(update={"response": response.model_copy(update={"instructions": None})})


_Call = namedtuple("_Call", "model system settings extra measure finish")  # measure: None on a passthrough


class _Governor:
    def __init__(self, ap: AgentRuntime, slots: Union[str, Mapping[str, str]], model_for: Any, model_provider: Any, now: Any):
        self.ap, self.slots, self.model_for, self.now = ap, slots, model_for, now
        self.provider = model_provider if model_provider is not None else MultiProvider()
        self.models, self._said = {}, set()  # models by id; the log keys already said

    def log(self, key: Any, event: str, **fields: Any) -> None:  # once per key; the customer's logger never fails a call
        if key not in self._said:
            self._said.add(key)
            with suppress(Exception):
                self.ap.log({"event": event, "adapter": "openai-agents", **fields})

    async def build(self, model_id: Optional[str], *, strict: bool = False) -> Any:  # cached; a failure is not (strict raises it)
        if model_id in self.models:
            return self.models[model_id]
        try:
            model = self.provider.get_model(model_id)
            model = await model if inspect.isawaitable(model) else model
        except Exception:
            if strict:
                raise
            return None
        return self.models.setdefault(model_id, model) if model is not None else None

    def count_tool(self, name: str, output: Any) -> None:
        with suppress(Exception):  # counting never fails the customer's tool
            run = self.ap.current_run()
            if run is not None and (slot := run.slot_for(self.slots, name)) is not None:
                run.record_tool_call(slot, ok=not (isinstance(output, str) and output in TOOL_ERROR_OUTPUTS), step=name)


class _GovernedModel(_Model):
    def __init__(self, gov: _Governor, original: Any, implicit: bool):
        self._gov, self._name, self._own, self._implicit = gov, original.name, original.model, implicit
        self._fields = getattr(original, "_implicit_request_fields", set)()  # 0.25+: the defaults a model may drop
        self._named, self._last = self._own is None or isinstance(self._own, str), None  # the model of its last call

    async def get_response(self, system_instructions: Any, input: Any, model_settings: Any, tools: Any, output_schema: Any, handoffs: Any, tracing: Any, **kwargs: Any) -> Any:
        call = await self._prepare(system_instructions, model_settings, tools, kwargs)
        try:
            response = await call.model.get_response(call.system, input, call.settings, tools, output_schema, handoffs, tracing, **call.extra)
            if call.measure is not None:
                call.measure.settle(_read(response))
            return response
        except BaseException as error:
            if call.measure is not None:
                call.measure.fail(error)
            raise
        finally:
            call.finish()

    async def stream_response(self, system_instructions: Any, input: Any, model_settings: Any, tools: Any, output_schema: Any, handoffs: Any, tracing: Any, **kwargs: Any) -> Any:
        call = await self._prepare(system_instructions, model_settings, tools, kwargs)
        stream = call.model.stream_response(call.system, input, call.settings, tools, output_schema, handoffs, tracing, **call.extra)
        done: Any = None
        try:
            async for event in stream:
                if call.measure is None:
                    yield event
                    continue
                if getattr(event, "type", None) == "response.completed":
                    done = getattr(event, "response", None)
                yield _strip(event)
        except Exception as error:  # a consumer that closed or cancelled the stream is settled below, with what was seen
            if call.measure is not None:
                call.measure.fail(error)
            raise
        finally:
            if call.measure is not None and not call.measure.settled:  # stopped early: still a call, with what was seen
                call.measure.settle(_read(done))
            with suppress(Exception):  # a stream without aclose, or one already closed
                await stream.aclose()
            call.finish()

    def get_retry_advice(self, request: Any) -> Any:  # the model that served this agent's last call answers
        return self._last.get_retry_advice(request) if self._last is not None else None

    async def close(self) -> None:  # the models this wrapper runs, as the Runner and the provider close theirs
        await asyncio.gather(*(model.close() for model in self._inner()))

    async def _cleanup_on_run_end(self, owner: object) -> None:
        await asyncio.gather(*(model._cleanup_on_run_end(owner) for model in self._inner()))

    def _supports_default_prompt_cache_key(self) -> bool:  # the caller's model answers: the Runner asks before placing
        with suppress(Exception):  # a model without the hook, or a provider that cannot build one now
            own = (self._gov.models.get(self._own) or self._gov.provider.get_model(self._own)) if self._named else self._own
            return bool(own._supports_default_prompt_cache_key())
        return False

    def _inner(self) -> list:
        models = {id(m): m for m in [*self._gov.models.values(), *([] if self._named else [self._own])]}.values()
        return [model for model in models if isinstance(model, _Model) and model is not self]

    def _defaults(self, model_id: Optional[str], settings: Any, model: Any, prompt: Any, tools: Any) -> Any:
        """Implicit settings: the Runner's defaults for the model that runs, under the request's (a 0.25+ model trims them)."""
        if not self._implicit:
            return settings
        merged = get_default_model_settings(model_id).resolve(settings)
        fields = {name for name in self._fields if getattr(settings, name) is None and getattr(merged, name) is not None}
        adjust = getattr(model, "_get_request_settings", None)
        return adjust(merged, prompt=prompt, has_tools=bool(tools), implicit_fields=fields) if fields and callable(adjust) else merged

    async def _prepare(self, system: Any, settings: Any, tools: Any, extra: dict) -> _Call:
        gov, name, acquired, pinned = self._gov, self._name, None, None  # acquired: the run, owned or not; pinned: its slot

        def finish() -> None:
            if acquired is not None and acquired.owned:
                acquired.run.end()

        async def passthrough() -> _Call:  # the caller's request on the caller's model, unmeasured
            try:
                model = await gov.build(self._own, strict=True) if self._named else self._own
            except BaseException:
                finish()  # the call never starts: an owned run ends here
                raise
            self._last = model
            return _Call(model, system, self._defaults(self._own, settings, model, extra.get("prompt"), tools), extra, None, finish)

        try:
            acquired = acquire_run(gov.ap, RunInput(run_split_id=extra["conversation_id"]) if isinstance(extra.get("conversation_id"), str) and extra["conversation_id"] else None)  # the Runner's stored conversation: only a test split by run hashes it; never the subject, never logged
            if acquired.owned:
                gov.log("scope", "run_scope_missing", name=name)
            run = acquired.run
            slot = run.slot_for(gov.slots, name)
            if slot is None:
                return await passthrough()
            placed = await run.place_async(slot)
            if placed.kind != "approved":
                return await passthrough()
            pinned = slot
            chosen = choose_model(release_model_id=placed.model, caller_model=self._own, caller_model_id=self._own if self._named and self._own else None, model_for=gov.model_for, resolve=lambda model_id: model_id)
            model = await gov.build(chosen) if isinstance(chosen, str) else chosen
            if model is None:
                gov.log(("unresolved", placed.model), ADAPTER_EVENTS["model_unresolved"], slot=slot, method="get_response", model=placed.model)
                run.decline(slot, "model_unresolved")
                return await passthrough()
            mapped = settings_for(placed.settings, KEYS, {"temperature": settings.temperature, "top_p": settings.top_p, "max_tokens": settings.max_tokens})
            if mapped.unsupported:
                gov.log(("unsupported", slot), ADAPTER_EVENTS["inference_unsupported"], slot=slot, method="get_response", settings=[{"setting": key, "reason": "shape"} for key in mapped.unsupported])
            if mapped.overridden:
                gov.log(("overridden", slot), ADAPTER_EVENTS["inference_overridden"], slot=slot, method="get_response", parameters=list(mapped.overridden))
            flat = dict(mapped.values)
            effort = flat.pop("reasoning_effort", None)
            base = self._defaults(chosen if isinstance(chosen, str) else placed.model, settings, model, None, tools)
            if effort is not None:
                flat["reasoning"] = base.reasoning.model_copy(update={"effort": effort}) if base.reasoning is not None else Reasoning(effort=effort)
            sealed = dataclasses.replace(base, **flat)
            self._last = model
            measure = begin_measure(run, slot, model=placed.model, step=name, now=gov.now, tools_observed=not any(isinstance(tool, HOSTED) for tool in tools or []), settings_left_off=bool(mapped.unsupported))
            return _Call(model, placed.instructions, sealed, {**extra, "prompt": None}, measure, finish)
        except Exception as error:  # noqa: BLE001 — placement never fails the customer's call
            gov.log(("failed", name), ADAPTER_EVENTS["placement_failed"], name=name, method="get_response", reason=classify_error(error))
            if pinned is not None and acquired is not None:  # a version this call will not serve: no row may name it
                acquired.run.decline(pinned, "model_unresolved")
            return await passthrough()


class _Hooks(AgentHooks):  # type: ignore[misc,valid-type]  # ours on on_tool_end, then yours; the rest is yours
    def __init__(self, gov: _Governor, name: str, theirs: Any):
        self._gov, self._name, self._theirs = gov, name, theirs

    async def on_tool_end(self, context: Any, agent: Any, tool: Any, result: Any) -> None:
        self._gov.count_tool(self._name, result)
        await self._pass("on_tool_end", context, agent, tool, result)

    async def _pass(self, event: str, *args: Any, **kwargs: Any) -> None:
        if self._theirs is not None:
            await getattr(self._theirs, event)(*args, **kwargs)


for _event in [event for event in vars(AgentHooksBase or object) if event.startswith("on_") and event != "on_tool_end"]:
    setattr(_Hooks, _event, lambda self, *args, _event=_event, **kwargs: self._pass(_event, *args, **kwargs))


def govern_agent(ap: AgentRuntime, agent: Any, *, slots: Union[str, Mapping[str, str]], model_for: Optional[Callable[[str, Any], Any]] = None, model_provider: Any = None, now: Optional[Callable[[], float]] = None) -> Any:
    """A governed copy of ``agent`` and every agent it can hand off to. ``slots``: agent name to slot (``default`` allowed),
    or one slot for all. ``model_for(release_model_id, caller_model)``: a ``Model``, an id for ``model_provider`` (your
    Runner's; default ``MultiProvider()``) or None to decline. ``now``: the agent's clock. The originals never change."""
    if _MISSING is not None:
        raise ImportError(f'airprompter_agent.frameworks.openai_agents needs openai-agents: pip install "airprompter-agent[openai-agents]" ({_MISSING})')
    gov = _Governor(ap, slots, model_for, model_provider, now)
    clones: dict[int, tuple[Any, Any]] = {}  # by id (an Agent is unhashable), holding the original so no id is reused

    def target(handoff: Any, into: dict) -> Any:
        mapped = copy.copy(handoff)

        async def on_invoke_handoff(context: Any, arguments: str) -> Any:
            # A run-time target is governed in its own map seeded from ``clones``, so a per-request factory never grows it;
            # this closure's hold on ``clones`` is what keeps the clones the weak ``_agent_ref`` names alive: keep it.
            chosen = await handoff.on_invoke_handoff(context, arguments)  # the original's, never replaced
            return visit(chosen, dict(clones)) if isinstance(chosen, Agent) else chosen

        mapped.on_invoke_handoff = on_invoke_handoff
        mapped._agent_ref = weakref.ref(visit(known, into)) if isinstance(known := handoff._agent_ref and handoff._agent_ref(), Agent) else None
        return mapped

    def visit(original: Any, into: dict) -> Any:
        if into.get(id(original), (None,))[0] is original:
            return into[id(original)][1]
        # Implicit settings as clone() tests them: 0.25+ asks the agent; 0.24 compares with the defaults for its model.
        implicit = original._uses_implicit_model_settings() if hasattr(original, "_uses_implicit_model_settings") else (original.model is None or isinstance(original.model, str)) and original.model_settings == get_default_model_settings(original.model)
        clone = original.clone(model=_GovernedModel(gov, original, implicit), handoffs=[], hooks=_Hooks(gov, original.name, original.hooks))
        into[id(original)] = (original, clone)  # before recursing: the cycle guard
        into[id(clone)] = (clone, clone)  # a clone handed back by a handoff is already governed
        clone.handoffs = [visit(entry, into) if isinstance(entry, Agent) else target(entry, into) for entry in original.handoffs]
        return clone

    governed = visit(agent, clones)
    reached = {original.name for original, clone in clones.values() if original is not clone}
    for name, slot in ({} if isinstance(slots, str) else slots).items():
        if name != "default" and name not in reached:
            gov.log(("unreached", name), "slot_unreached", name=name, slot=slot)
    return governed


def held_stream(run: Any, result: Any) -> Any:
    """``result.stream_events()`` read after ``ap.run`` as its run: held now, released when iterating ends (with the error's class)."""
    release = run.hold()

    async def events() -> Any:
        try:
            async for event in result.stream_events():
                yield event
        except Exception as error:
            release(error_class=classify_error(error))
            raise
        finally:
            release()  # releases once: after a failure's release this does nothing

    return events()


__all__ = [
    "govern_agent",
    "held_stream",
]
