"""LangGraph, for a graph wired by hand: no middleware list, so AirPrompter is the chat model. ``airprompter_chat_model(ap,
model, slots=...)`` wraps the caller's model; each node that calls it runs on the approved prompt, model and sealed
settings for its slot, and ``with ap.run(...)`` around ``graph.invoke`` makes the request one run. Translation only.

- The step is the node (``langgraph_node``); ``slots`` maps node names to slots; an unmapped node passes unmeasured.
- No ``ap.run`` open: each call is a one-call run (``run_scope_missing``, once). Consume ``graph.stream`` inside ``ap.run``.
- Tools: the tool results after the last AI message a call receives, once per ``tool_call_id`` (no tool hook here). A
  tool batch no model call follows is not counted.
- ``invoke`` and ``stream`` place with ``place`` (sync variable sources only: a coroutine one is ``variables_unfilled``);
  ``ainvoke`` and ``astream`` with ``place_async``.
- A graph that interrupts owns its run: ``ap.open_run(input)``, the invoke in ``ap.with_run(run)``, then ``run.end()``,
  or on ``__interrupt__`` ``run.end(interrupted=True)``; the resume is ``ap.open_run(RunInput(..., resume=run.run_ref))``
  (a new run on the same subject after the idle sweep or on another host). Nothing is written into graph state.

Example::

    from langchain_openai import ChatOpenAI
    from airprompter_agent.frameworks.langgraph import airprompter_chat_model

    model = airprompter_chat_model(ap, ChatOpenAI(model="gpt-5"), slots={"research": "support.research", "draft": "support.draft"})
    researcher = model.bind_tools(tools)                       # the nodes call researcher and model, as before
    with ap.run(subject=user_id):
        out = graph.invoke({"messages": messages})               # one run row
"""

from __future__ import annotations

import threading
import weakref
from typing import Any, AsyncIterator, Callable, Iterator, Mapping, Optional, Union
from uuid import UUID

from .contract import ADAPTER_EVENTS, AgentRuntime, Approved, RunInput, RunSession, _id_field, acquire_run, begin_measure, choose_model, settings_for

try:
    from langchain_core.language_models.chat_models import BaseChatModel
    from langchain_core.messages import BaseMessage, SystemMessage
    from langchain_core.outputs import ChatGeneration, ChatGenerationChunk, ChatResult
    from langchain_core.runnables import RunnableLambda
    from langchain_core.runnables.config import var_child_runnable_config
    from pydantic import ConfigDict, PrivateAttr
except ImportError as error:  # pragma: no cover - the message is the test
    raise ImportError("airprompter_agent.frameworks.langgraph needs langchain-core 1.x: pip install 'airprompter-agent[langgraph]'") from error

#: Sealed settings under LangChain's call-option names: a chat model's call kwargs override its own fields on the wire.
SETTINGS_KEYS = {"temperatureMilli": "temperature", "topPBps": "top_p", "maxOutputTokens": "max_tokens", "stopSequences": "stop", "reasoningEffort": "reasoning_effort"}
#: The inner model's config: this wrapper reports the call; the inner model reporting it too streams every token twice.
_QUIET: dict = {"callbacks": []}


class _Shared:
    """What one wrapper and every ``bind_tools`` copy of it share: caches, and the once-only logs."""

    def __init__(self, ap: AgentRuntime, base: Any, slots: Union[str, Mapping[str, str]], model_for: Optional[Callable[[str, Any], Any]], now: Optional[Callable[[], float]]):
        self.ap, self.base, self.slots, self.model_for, self.now = ap, base, slots, model_for, now
        self.built: dict[str, Any] = {}  # release model id → the model that serves it
        self.said: set = set()  # once-only log keys
        self.seen: "weakref.WeakKeyDictionary[Any, set]" = weakref.WeakKeyDictionary()
        self.lock = threading.Lock()

    def once(self, key: Any, event: str, **fields: Any) -> None:
        with self.lock:
            if key in self.said:
                return
            self.said.add(key)
        try:
            self.ap.log({"event": event, "adapter": "langgraph", **fields})
        except Exception:  # noqa: BLE001 — the logger is the customer's: it never fails the call
            pass


def _node() -> Optional[str]:  # the LangGraph node this call runs in, from the run config in context; None outside one
    name = ((var_child_runnable_config.get() or {}).get("metadata") or {}).get("langgraph_node")
    return name if isinstance(name, str) else None


def _build(base: Any, release_id: str) -> Any:
    """The release's id on the caller's route where that keeps its key and endpoint, else another provider fresh. Raises."""
    # LangChain's own provider table, as init_chat_model reads an id. Without ``langchain`` this raises: unresolved.
    from langchain.chat_models import init_chat_model
    from langchain.chat_models.base import _BUILTIN_PROVIDERS, _attempt_infer_model_provider
    prefix, _, rest = release_id.partition(":")
    provider, bare = (prefix, rest) if rest and prefix in _BUILTIN_PROVIDERS else (_attempt_infer_model_provider(release_id), release_id)
    try:
        caller = (base._get_ls_params() or {}).get("ls_provider")
    except Exception:  # noqa: BLE001
        caller = None
    if caller == "azure":
        raise LookupError("model_unresolved")  # a deployment serves its own model; off it is the public endpoint
    field = _id_field(base)
    if field and (provider == caller or (provider is None and getattr(base, "openai_api_base", None))):
        return base.model_copy(update={field: bare})
    if provider is None:
        raise LookupError("model_unresolved")
    return init_chat_model(bare, model_provider=provider)


def _place_system(messages: list, instructions: str) -> list:
    """The system text replaces the first system message, or goes first. A copy: graph state is never touched."""
    at = next((i for i, message in enumerate(messages) if message.type == "system"), None)
    system = SystemMessage(content=instructions)
    return [system, *messages] if at is None else [system if i == at else m for i, m in enumerate(messages)]


def _shape(message: Any) -> dict:
    """An ``AIMessage`` as the contract's readers take it: usage, finish reason, and text unless it only asked for tools."""
    usage = getattr(message, "usage_metadata", None) or None
    metadata = getattr(message, "response_metadata", None) or {}
    text = None if getattr(message, "tool_calls", None) else getattr(message, "text", None)
    shaped: dict = {"choices": [{"finish_reason": metadata.get("finish_reason") or metadata.get("stop_reason") or "stop", "message": {"role": "assistant", "content": text if isinstance(text, str) else None}}]}
    if usage:
        shaped["usage"] = {"prompt_tokens": usage.get("input_tokens", 0), "completion_tokens": usage.get("output_tokens", 0), "prompt_tokens_details": {"cached_tokens": (usage.get("input_token_details") or {}).get("cache_read") or 0}}
    return shaped


class AirPrompterChatModel(BaseChatModel):
    """The caller's chat model, on AirPrompter. Build it with ``airprompter_chat_model``."""

    model_config = ConfigDict(arbitrary_types_allowed=True)
    _shared: Any = PrivateAttr()
    _bound: Any = PrivateAttr(default=None)

    def __init__(self, shared: _Shared, bound: Optional[tuple] = None, **kwargs: Any):
        super().__init__(disable_streaming=getattr(shared.base, "disable_streaming", False), **kwargs)
        self._shared, self._bound = shared, bound

    @property
    def _llm_type(self) -> str:
        return "airprompter"

    def bind_tools(self, tools: Any, *, tool_choice: Any = None, **kwargs: Any) -> "AirPrompterChatModel":  # type: ignore[override]
        return AirPrompterChatModel(self._shared, (list(tools), {**({"tool_choice": tool_choice} if tool_choice is not None else {}), **kwargs}))

    def _begin(self) -> tuple[RunSession, bool, Optional[str], Optional[str]]:
        # The graph's thread (configurable.thread_id) is what a test split by run hashes for a run this model opens itself: never the subject, never logged.
        thread = ((var_child_runnable_config.get() or {}).get("configurable") or {}).get("thread_id")
        acquired = acquire_run(self._shared.ap, RunInput(run_split_id=str(thread)) if (isinstance(thread, str) and thread) or isinstance(thread, UUID) or (isinstance(thread, int) and not isinstance(thread, bool)) else None)
        if acquired.owned:
            self._shared.once("scope", "run_scope_missing", method="invoke")
        step = _node()
        return acquired.run, acquired.owned, acquired.run.slot_for(self._shared.slots, step), step

    def _prepared(self, run: RunSession, owned: bool, slot: Optional[str], step: Optional[str], placed: Any, messages: list, read: Callable[[Any], Any] = _shape) -> tuple:
        """The model, messages, call settings and measurement for this call; the caller's own, unmeasured, on a passthrough."""
        model = self._model(run, slot, placed) if placed is not None and placed.kind == "approved" else None
        if model is None:
            return self._shared.base, messages, {}, None
        self._count_tools(run, slot, step, messages)
        measure = begin_measure(run, slot, model=placed.model, step=step, now=self._shared.now, read=read, tools_observed=True, on_settled=run.end if owned else None)
        return model, _place_system(messages, placed.instructions), settings_for(placed.settings, SETTINGS_KEYS).values, measure

    @staticmethod
    def _close(run: RunSession, owned: bool, measure: Any, result: Any = None, error: Optional[BaseException] = None) -> None:
        if measure is None:
            return run.end() if owned else None
        # Once: a failure is recorded as one, and a stream's consumer that stopped early still counts the call.
        return measure.fail(error) if error is not None else measure.settle(result)

    def _model(self, run: RunSession, slot: str, placed: Approved) -> Any:
        shared = self._shared
        held = shared.built.get(placed.model)
        if held is not None:
            return held
        try:
            chosen = choose_model(release_model_id=placed.model, caller_model=shared.base, caller_model_id=getattr(shared.base, _id_field(shared.base) or "", None), model_for=shared.model_for, resolve=lambda release_id: _build(shared.base, release_id))
            if isinstance(chosen, str):
                from langchain.chat_models import init_chat_model

                chosen = init_chat_model(chosen)
        except Exception:  # noqa: BLE001 — an unknown provider, a missing package or the caller's resolver
            chosen = None
        if chosen is None:
            shared.once(("unresolved", placed.model), ADAPTER_EVENTS["model_unresolved"], slot=slot, method="invoke", model=placed.model)
            run.decline(slot, "model_unresolved")  # the slot passes through for the rest of the run, with one error row
            return None
        shared.built[placed.model] = chosen
        return chosen

    def _count_tools(self, run: RunSession, slot: str, step: Optional[str], messages: list) -> None:
        """The tool results this call is the first to see, once per ``tool_call_id`` per run, so a retry does not recount."""
        with self._shared.lock:
            seen = self._shared.seen.setdefault(run, set())
        last_ai = max((i for i, message in enumerate(messages) if message.type == "ai"), default=-1)
        for message in messages[last_ai + 1 :]:
            if message.type == "tool" and message.tool_call_id not in seen:
                seen.add(message.tool_call_id)
                run.record_tool_call(slot, ok=getattr(message, "status", "success") != "error", step=step)

    def _target(self, model: Any) -> Any:
        return model if self._bound is None else model.bind_tools(self._bound[0], **self._bound[1])

    def _call(self, run: RunSession, owned: bool, measure: Any, call: Callable[[], Any]) -> Any:
        try:
            result = call()
        except BaseException as error:
            self._close(run, owned, measure, error=error)
            raise
        self._close(run, owned, measure, result)
        return result

    async def _acall(self, run: RunSession, owned: bool, measure: Any, call: Callable[[], Any]) -> Any:
        try:
            result = await call()
        except BaseException as error:
            self._close(run, owned, measure, error=error)
            raise
        self._close(run, owned, measure, result)
        return result

    # -- LangChain's hooks: sync ones place with ``place``, async ones with ``place_async`` ------------------------------

    def _generate(self, messages: list[BaseMessage], stop: Optional[list[str]] = None, run_manager: Any = None, **kwargs: Any) -> ChatResult:
        run, owned, slot, step = self._begin()
        model, sent, values, measure = self._prepared(run, owned, slot, step, run.place(slot) if slot is not None else None, messages)
        message = self._call(run, owned, measure, lambda: self._target(model).invoke(sent, _QUIET, **{"stop": stop, **kwargs, **values}))
        return ChatResult(generations=[ChatGeneration(message=message)])

    async def _agenerate(self, messages: list[BaseMessage], stop: Optional[list[str]] = None, run_manager: Any = None, **kwargs: Any) -> ChatResult:
        run, owned, slot, step = self._begin()
        model, sent, values, measure = self._prepared(run, owned, slot, step, await run.place_async(slot) if slot is not None else None, messages)
        message = await self._acall(run, owned, measure, lambda: self._target(model).ainvoke(sent, _QUIET, **{"stop": stop, **kwargs, **values}))
        return ChatResult(generations=[ChatGeneration(message=message)])

    def _stream(self, messages: list[BaseMessage], stop: Optional[list[str]] = None, run_manager: Any = None, **kwargs: Any) -> Iterator[ChatGenerationChunk]:
        # LangChain reports each yielded chunk's token itself (``on_llm_new_token``), so this only yields.
        run, owned, slot, step = self._begin()
        model, sent, values, measure = self._prepared(run, owned, slot, step, run.place(slot) if slot is not None else None, messages)
        seen = None
        try:
            for chunk in self._target(model).stream(sent, _QUIET, **{"stop": stop, **kwargs, **values}):
                seen = chunk if seen is None else seen + chunk
                yield ChatGenerationChunk(message=chunk)
        except BaseException as error:
            self._close(run, owned, measure, error=error)
            raise
        finally:
            self._close(run, owned, measure, seen)

    async def _astream(self, messages: list[BaseMessage], stop: Optional[list[str]] = None, run_manager: Any = None, **kwargs: Any) -> AsyncIterator[ChatGenerationChunk]:
        run, owned, slot, step = self._begin()
        model, sent, values, measure = self._prepared(run, owned, slot, step, await run.place_async(slot) if slot is not None else None, messages)
        seen = None
        try:
            async for chunk in self._target(model).astream(sent, _QUIET, **{"stop": stop, **kwargs, **values}):
                seen = chunk if seen is None else seen + chunk
                yield ChatGenerationChunk(message=chunk)
        except BaseException as error:
            self._close(run, owned, measure, error=error)
            raise
        finally:
            self._close(run, owned, measure, seen)

    def with_structured_output(self, schema: Any, *, include_raw: bool = False, **kwargs: Any) -> Any:  # type: ignore[override]
        """Places at call time on the release's model, in its provider's mode; usage from the raw message. Settings ride on a copy of the model's fields (the runnable takes no call options); one with no field is left off, logged once, and the call counts in ``settingsLeftOffRuns``."""

        def target(model: Any, slot: Optional[str], placed: Any, values: dict, measure: Any) -> Any:
            if measure is None:
                return model.with_structured_output(schema, include_raw=include_raw, **kwargs)
            fields = getattr(type(model), "model_fields", {})
            left = [name for name in values if name not in fields]
            if left:
                measure._left_off()
                self._shared.once(("structured", slot), ADAPTER_EVENTS["inference_unsupported"], slot=slot, method="with_structured_output", model=placed.model, settings=[{"setting": name, "reason": "framework"} for name in left])
            copied = model.model_copy(update={k: v for k, v in values.items() if k in fields}) if len(left) < len(values) else model
            return copied.with_structured_output(schema, include_raw=True, **kwargs)

        def finish(out: Any, measure: Any) -> Any:
            if measure is not None and not include_raw and out.get("parsing_error") is not None:
                raise out["parsing_error"]
            return out if measure is None or include_raw else out["parsed"]

        raw = lambda out: _shape(out.get("raw"))  # noqa: E731

        def call(input: Any, config: Any = None) -> Any:
            run, owned, slot, step = self._begin()
            messages = self._convert_input(input).to_messages()
            placed = run.place(slot) if slot is not None else None
            model, sent, values, measure = self._prepared(run, owned, slot, step, placed, messages, raw)
            return finish(self._call(run, owned, measure, lambda: target(model, slot, placed, values, measure).invoke(sent, config)), measure)

        async def acall(input: Any, config: Any = None) -> Any:
            run, owned, slot, step = self._begin()
            messages = self._convert_input(input).to_messages()
            placed = await run.place_async(slot) if slot is not None else None
            model, sent, values, measure = self._prepared(run, owned, slot, step, placed, messages, raw)
            return finish(await self._acall(run, owned, measure, lambda: target(model, slot, placed, values, measure).ainvoke(sent, config)), measure)

        return RunnableLambda(call, afunc=acall, name="AirPrompterStructuredOutput")


def airprompter_chat_model(ap: AgentRuntime, model: Any, *, slots: Union[str, Mapping[str, str]], model_for: Optional[Callable[[str, Any], Any]] = None, now: Optional[Callable[[], float]] = None) -> AirPrompterChatModel:
    """The caller's chat model, on AirPrompter: use it where the graph used the model. ``slots``: one slot for every node,
    or a map from node name to slot (``"default"`` for the rest). ``model_for(release_model_id, caller_model)`` answers a
    chat model, or an id for ``init_chat_model``; None declines. ``now`` is the agent's clock for latencies."""
    return AirPrompterChatModel(_Shared(ap, model, slots, model_for, now))


__all__ = ["AirPrompterChatModel", "airprompter_chat_model"]
