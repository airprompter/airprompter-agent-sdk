"""LangChain middleware: one entry in ``create_agent``'s ``middleware`` list, and the agent runs on the approved prompt,
model and sealed settings, with one user request counted as one run however many model and tool calls it makes. This
module translates LangChain's hooks to run calls on the contract; it renders nothing, assigns nothing, reads no release.

Middleware has no scope across its hooks, so each finds the run by the reference in graph state, ``airprompter_run_ref``
(the one key it writes, never prompt text). ``before_agent`` opens the run, or joins ``ap.current_run()`` inside
``ap.run`` or a parent agent's tool; ``wrap_model_call`` places and measures; ``wrap_tool_call`` counts tools inside the
run's scope, so a nested agent joins it; ``after_model`` saves the grown reference before an approval interrupt; and
``after_agent`` ends a run this agent opened. The step is the agent's ``name``: an unnamed agent writes no step row.

Put ``airprompter(...)`` last in ``middleware``: the list runs outermost first, so one listed after it would see the
approved text and could send it to a model the release did not pin (a fallback model). Use ``ainvoke`` when a variable
source is a coroutine: sync ``invoke`` runs sync sources only, and an async one passes through as ``variables_unfilled``.
A resume after the idle sweep, or on another host, is a new run on the same subject: it keeps its arm and counts again.

Example::

    from langchain.agents import create_agent
    from airprompter_agent.frameworks.langchain import airprompter

    agent = create_agent("openai:gpt-5", tools=tools, middleware=[airprompter(ap, slots="support-reply")])
    result = agent.invoke({"messages": messages}, context={"airprompter": {"subject": user_id}})
    ap.feedback(result["airprompter_run_ref"], {"thumbs": "up"})
"""

from __future__ import annotations

import copy
import dataclasses
import inspect
import time
from contextlib import contextmanager
from typing import Any, Callable, Iterator, Mapping, Optional, Union

from ..contract import ADAPTER_EVENTS, AgentRuntime, Approved, RunInput, RunSession, _id_field, _own_prompt_of, _place_filled, _place_filled_async, _SlotFill, _system_for, classify_error, classify_result, normalize_usage, say_unsupported_once, settings_for

try:
    from langchain.agents.middleware import AgentMiddleware, AgentState
    from langchain.chat_models import init_chat_model
    from langchain_core.messages import AIMessage, SystemMessage, ToolMessage
    from langchain_core.runnables import Runnable
    from langgraph.config import get_config
    from langgraph.errors import GraphBubbleUp
    from typing_extensions import NotRequired
except ImportError as error:  # pragma: no cover - the message is the test
    raise ImportError("airprompter_agent.frameworks.langchain needs LangChain 1.x: pip install 'airprompter-agent[langchain]'") from error

try:  # LangChain's own provider table, as init_chat_model reads an id; private, so its absence only narrows the routes
    from langchain.chat_models.base import _BUILTIN_PROVIDERS, _attempt_infer_model_provider
except ImportError:  # pragma: no cover
    _BUILTIN_PROVIDERS, _attempt_infer_model_provider = {}, lambda _id: None

from ._external import all_described
from ._tools import ACTED_KEY, CALLER, REQUEST, PromptTool, ToolCall, build_tool, callers_of, check_tools

RUN_REF_KEY = "airprompter_run_ref"
#: Sealed settings under LangChain's call-option names. ``create_agent`` binds ``model_settings`` onto the model, so they
#: reach the provider over the caller's constructor values (proved on the wire against langchain-openai 1.7.3).
SETTINGS_KEYS = {"temperatureMilli": "temperature", "topPBps": "top_p", "maxOutputTokens": "max_tokens", "stopSequences": "stop", "reasoningEffort": "reasoning_effort"}
Input = Callable[[Any, Mapping[str, Any]], RunInput]


class AirPrompterState(AgentState):
    airprompter_run_ref: NotRequired[str]  # the run reference alone: it names versions and the run, never prompt text


def _soft_input(value: Any) -> RunInput:
    """What is usable from ``context["airprompter"]``: a bad field is dropped, never the caller's request."""
    get = value.get if isinstance(value, Mapping) else (lambda _key: None)
    subject, tags, variables = get("subject"), get("tags"), get("variables")
    return RunInput(subject=subject if isinstance(subject, str) else None,
                    tags={k: v for k, v in tags.items() if isinstance(v, str)} if isinstance(tags, Mapping) else None,
                    variables={k: v for k, v in variables.items() if isinstance(v, (str, int, float, bool, type(None)))} if isinstance(variables, Mapping) else None)


def _agent_name() -> Optional[str]:
    """The ``name`` given to ``create_agent``, which LangChain carries in the run config: the slot map's key and the step."""
    try:
        name = (get_config().get("metadata") or {}).get("lc_agent_name")
    except Exception:  # noqa: BLE001 — outside a graph there is no name
        return None
    return name if isinstance(name, str) else None


def _parse_id(model_id: str) -> tuple[Optional[str], str]:  # a release id may name its provider, as init_chat_model reads it
    prefix, _, rest = model_id.partition(":")
    return (prefix, rest) if rest and prefix in _BUILTIN_PROVIDERS else (_attempt_infer_model_provider(model_id), model_id)


def _build(model: Any, release_id: str) -> Any:
    """The release's model, from the caller's where it keeps the caller's key and endpoint. Raises when it cannot."""
    provider, bare = _parse_id(release_id)
    try:
        caller = (model._get_ls_params() or {}).get("ls_provider")
    except Exception:  # noqa: BLE001
        caller = None
    field = _id_field(model)
    if caller == "azure":
        # A deployment is a private route serving its own model: moving off it would send messages to the public endpoint.
        raise LookupError("model_unresolved")
    if field and (provider == caller or (provider is None and getattr(model, "openai_api_base", None))):
        return model.model_copy(update={field: bare})  # the caller's key and base URL stay, so a gateway is not bypassed
    if provider is None:
        raise LookupError("model_unresolved")
    # Another provider takes nothing of the caller's: its key comes from that provider's own environment.
    return init_chat_model(bare, model_provider=provider)


def airprompter(ap: AgentRuntime, *, slots: Union[str, Mapping[str, str]], input: Optional[Input] = None, model_for: Optional[Callable[[str, Any], Any]] = None, now: Optional[Callable[[], float]] = None, own_prompt: Any = None, tools: Optional[Mapping[str, PromptTool]] = None, tool_model: Any = None) -> "AirPrompterMiddleware":
    """``slots``: one slot, or a map from an agent's ``name`` to its slot (``"default"`` for the rest; an unmapped name
    passes through unmeasured). ``input(context, state)`` builds the run's input (default ``context["airprompter"]``),
    read again before each model call so a tag written to state reaches a later slot. ``model_for(release_model_id,
    caller_model)`` answers a chat model or an id for ``init_chat_model``; None declines. ``now``: the agent's clock.
    ``own_prompt``: the agent's own prompt as one text block (Managed Agents: ``instructions.md``), or a map of them keyed like ``slots``.
    ``tools``: prompts of this agent the model may call as tools, by tool name; every agent built with this middleware gets them.
    ``tool_model``: the chat model prompt tools run on, or a sync function of the runtime context answering one (a key per
    customer). Without it they run on the agent's own, held in this process for up to an hour while a call waits (the
    newest 1,000 approvals): an approval that may take longer, outlive a restart or be answered by another replica needs it."""
    return AirPrompterMiddleware(ap, slots=slots, input=input, model_for=model_for, now=now, own_prompt=own_prompt, tools=tools, tool_model=tool_model)


_TWO_TOOLS = "airprompter: this agent has another tool named {!r}: rename it, or the one in airprompter(tools=...)"


def _message_of(result: Any) -> Any:
    """A ModelResponse holds the AIMessage first (then a structured-output ToolMessage); a middleware may answer the message."""
    message = getattr(result, "model_response", None) or result
    return (getattr(message, "result", None) or [message])[0]


class AirPrompterMiddleware(AgentMiddleware):
    state_schema = AirPrompterState

    def __init__(self, ap: AgentRuntime, *, slots: Union[str, Mapping[str, str]], input: Optional[Input] = None, model_for: Optional[Callable[[str, Any], Any]] = None, now: Optional[Callable[[], float]] = None, own_prompt: Any = None, tools: Optional[Mapping[str, PromptTool]] = None, tool_model: Any = None):
        super().__init__()
        # Shared across requests, so it holds no session: each hook finds its run.
        self._ap, self._slots, self._input, self._model_for, self._own = ap, slots, input, model_for, _own_prompt_of(own_prompt)
        self._now = now or (lambda: time.time() * 1000)
        self._built: dict[tuple[int, str], tuple[Any, Any]] = {}  # (caller model, release id) → (caller model, built)
        self._said: set[Any] = set()  # (slot, model) once per model_unresolved; (own_prompt, slot, reason) once each
        self._call: Optional[ToolCall] = None  # set on the copy that serves one prompt tool call
        if tool_model is not None and not (isinstance(tool_model, Runnable) or callable(tool_model)):
            raise TypeError("airprompter: tool_model takes a chat model, or a function of the runtime context that answers one")
        self._tool_model, self._specs = tool_model, check_tools(tools, slots) if tools else {}
        if self._specs:
            self._callers = callers_of(ap)
            self.tools = [build_tool(self, name, spec) for name, spec in self._specs.items()]
            for name, spec in self._specs.items():  # known now; the agent's own tools are known at its first model call
                self._note_tools(spec.slot, name, spec.tools)

    name = "AirPrompter"  # type: ignore[assignment]  # the base's property: one name, so it may appear once per agent

    def _input_of(self, runtime: Any, state: Mapping[str, Any]) -> RunInput:
        context = getattr(runtime, "context", None)
        thread = getattr(getattr(runtime, "execution_info", None), "thread_id", None)
        given = self._input(context, state) if self._input else _soft_input(context.get("airprompter") if isinstance(context, Mapping) else getattr(context, "airprompter", None))
        return dataclasses.replace(given, conversation_id=thread) if given.conversation_id is None and isinstance(thread, str) else given

    def _open(self, state: Mapping[str, Any], runtime: Any) -> RunSession:
        """Rule 3: the run this hook is inside, else get-or-create on the reference in state, with the input, so a run
        reopened after a sweep keeps its subject and arm."""
        current = self._ap.current_run()
        if current is not None:
            return current
        resume = state.get(RUN_REF_KEY)
        return self._ap.open_run(dataclasses.replace(self._input_of(runtime, state), resume=resume if isinstance(resume, str) else None))

    def _for_tool(self, slot: str, call: ToolCall) -> "AirPrompterMiddleware":
        """This middleware bound to one call of a prompt tool: its slot, its variables, and no tools of its own."""
        nested = copy.copy(self)
        nested._slots, nested._input, nested._own, nested._call, nested._specs, nested.tools = slot, None, None, call, {}, []
        return nested

    def _before_model(self, request: Any, run: RunSession) -> Optional[AIMessage]:
        """The answer in place of the model's, when this is a prompt tool's call that may ask none."""
        if self._call is not None:
            return self._call.spend()
        if not self._specs:
            return None
        offered = [tool.get("name") if isinstance(tool, Mapping) else tool.name for tool in request.tools]
        for name in self._specs:
            if offered.count(name) > 1:
                raise ValueError(_TWO_TOOLS.format(name))
        self._let_go(run, request.state)
        return None

    def _note_tools(self, slot: str, step: Optional[str], tools: Any) -> None:
        """The caller's own tools, for ``start(report_tools=True)``; a prompt offered as a tool is not one of them."""
        note = getattr(self._ap, "note_tools", None)  # a runtime of the caller's own may have none
        if note is not None:
            note(slot=slot, step=step, read=lambda: [found for found in all_described(tools, self._ap.log) if found["name"] not in self._specs])

    def _before_tool(self) -> None:
        if self._call is not None:
            self._call.acted, self._call.resuming = True, False

    def _calls_of(self, run: RunSession, message: Any) -> Iterator[tuple]:
        """Each prompt tool call in a message, as its model is looked up: its thread, if any, its id, the message's, the run's."""
        thread = (get_config().get("configurable") or {}).get("thread_id")
        for call in getattr(message, "tool_calls", None) or ():
            if call["name"] in self._specs:
                yield thread, call["id"], getattr(message, "id", None), getattr(run, "run_id", None)

    def _answered(self, run: RunSession, model: Any, result: Any) -> Any:
        """Holds the model that asked for a prompt tool, as this request came with it, for that call alone."""
        if self._specs and self._tool_model is None:
            for key in self._calls_of(run, _message_of(result)):
                self._callers.keep(self._now(), *key, model)
        return result

    def _let_go(self, run: RunSession, state: Mapping[str, Any]) -> None:
        for message in state["messages"]:
            for key in self._calls_of(run, message):
                self._callers.drop(self._now(), *key)

    @contextmanager
    def _model_of(self, request: Any, run: RunSession) -> Iterator[tuple[Any, dict]]:
        """The model a prompt tool call runs on, or None, with what the log adds. ``tool_model`` decides alone when given."""
        if self._tool_model is not None:
            yield self._given_model(request)
            return
        call_id = request.tool_call["id"]
        asked = next((m for m in reversed(request.state["messages"]) if any(c["id"] == call_id for c in getattr(m, "tool_calls", None) or ())), None)
        key = next((key for key in self._calls_of(run, asked) if key[1] == call_id), None)
        model, paused = self._callers.start(self._now(), *key) if key else None, False
        try:
            yield model, {}
        except GraphBubbleUp:
            paused = True
            raise
        finally:
            if model is not None:
                self._callers.stop(self._now(), *key, model, paused)

    def _given_model(self, request: Any) -> tuple[Any, dict]:
        given = self._tool_model
        try:
            given = given if isinstance(given, Runnable) else given(getattr(request.runtime, "context", None))
        except Exception as error:  # noqa: BLE001 — its text may name a customer or a key: the class alone is logged
            return None, {"error": type(error).__name__}
        if inspect.iscoroutine(given):
            given.close()
        return (given, {}) if isinstance(given, Runnable) else (None, {"error": "not_a_chat_model"})

    @contextmanager
    def _calling(self, request: Any, run: RunSession) -> Iterator[Any]:
        """Around a prompt tool's call: the model it runs on, and its arguments as one dict of the declared names."""
        name = request.tool_call["name"]
        spec = self._specs.get(name)
        if spec is None:
            yield request
            return
        ours = next(tool for tool in self.tools if tool.name == name)
        if getattr(request.tool, "func", None) is not ours.func:
            # LangChain keeps one tool per name, the agent's own, and would run it here without a word (LangChain.js refuses both).
            raise ValueError(_TWO_TOOLS.format(name))
        with self._model_of(request, run) as found:
            token = CALLER.set(found)
            try:
                args = request.tool_call["args"]
                yield request.override(tool_call={**request.tool_call, "args": {"given": {key: args[key] for key in (REQUEST, *spec.arguments) if key in args}}})
            finally:
                CALLER.reset(token)

    def _fill(self) -> Optional[_SlotFill]:
        """With prompt tools, the run's variables serve several prompts, so each takes those it declares."""
        return self._call.fill if self._call is not None else _SlotFill() if self._specs else None

    def _unserved(self, reason: str) -> Optional[AIMessage]:
        """A prompt tool has no caller's prompt to pass through to: it stops here, before any model is called."""
        return self._call.refuse(reason) if self._call is not None else None

    def _begin(self, request: Any) -> tuple[RunSession, Optional[str], Optional[str]]:
        run = self._open(request.state or {}, request.runtime)
        step = _agent_name()
        return run, run.slot_for(self._slots, step), step

    def _late_tags(self, run: RunSession, request: Any) -> None:
        """A custom ``input`` reads graph state: tags a classifier step set reach a slot not yet placed. Pinned slots stay."""
        try:
            tags = self._input(getattr(request.runtime, "context", None), request.state).tags if self._input else None
        except Exception:  # noqa: BLE001 — the caller's function never fails the call
            return
        if tags:
            run.set_tags(tags)

    def _model(self, run: RunSession, slot: str, placed: Approved, model: Any) -> Any:
        held = self._built.get((id(model), placed.model))
        if held is not None and held[0] is model:
            return held[1]
        try:
            if self._model_for is not None:
                chosen = self._model_for(placed.model, model)
            elif _id_field(model) and getattr(model, _id_field(model)) == _parse_id(placed.model)[1]:
                chosen = model
            else:
                chosen = _build(model, placed.model)
            chosen = init_chat_model(chosen) if isinstance(chosen, str) else chosen
        except Exception:  # noqa: BLE001 — an unknown provider or a missing package is an unresolved model
            chosen = None
        if chosen is None:
            if (slot, placed.model) not in self._said:
                self._said.add((slot, placed.model))
                self._ap.log({"event": ADAPTER_EVENTS["model_unresolved"], "adapter": "langchain", "slot": slot, "method": "wrap_model_call", "model": placed.model})
            # The slot passes through for the rest of the run, with one error row against the version it could not serve.
            run.decline(slot, "model_unresolved")
            return None
        if len(self._built) > 256:
            self._built.clear()
        self._built[(id(model), placed.model)] = (model, chosen)
        return chosen

    def _override(self, request: Any, run: RunSession, slot: str, placed: Any, step: Optional[str]) -> Any:
        model = self._model(run, slot, placed, request.model) if placed.kind == "approved" else None
        if model is None:
            return None  # a passthrough: the request goes out untouched
        mapped = settings_for(placed.settings, SETTINGS_KEYS)
        say_unsupported_once(self._ap.log, adapter="langchain", slot=slot, model=placed.model, method="wrap_model_call", settings=[{"setting": key, "reason": "framework"} for key in mapped.unsupported])
        content, miss = _system_for(getattr(request.system_message, "content", ""), self._own, step, placed.instructions)
        if miss is not None and ("own_prompt", slot, miss) not in self._said:  # the whole message, never the own prompt beside it
            self._said.add(("own_prompt", slot, miss))
            self._ap.log({"event": ADAPTER_EVENTS["own_prompt_not_found"], "adapter": "langchain", "slot": slot, "method": "wrap_model_call", "reason": miss})
        return request.override(model=model, system_message=SystemMessage(content=content), model_settings={**(request.model_settings or {}), **mapped.values})

    @contextmanager
    def _measure(self, run: RunSession, slot: str, placed: Approved, step: Optional[str]) -> Iterator[list]:
        """Times the call in the block, which appends its result. No end on a failure: a retry middleware outside this one
        calls the hook again, and the sweep ends a failed run."""
        started, box = self._now(), []
        call: dict[str, Any] = {"model": placed.model, "step": step, "tools_observed": True}
        try:
            yield box
        except GraphBubbleUp:
            raise  # an interrupt is control flow on its way up, not a failed call
        except Exception as error:
            run.record_model_call(slot, **call, latency_ms=max(0.0, self._now() - started), error_class=classify_error(error))
            raise
        message = _message_of(box[0])
        usage, metadata = getattr(message, "usage_metadata", None), getattr(message, "response_metadata", None) or {}
        shaped = {"usage": {"input_tokens": usage.get("input_tokens"), "output_tokens": usage.get("output_tokens"), "input_tokens_details": {"cached_tokens": (usage.get("input_token_details") or {}).get("cache_read")}}} if usage else {}
        text = None if getattr(message, "tool_calls", None) else getattr(message, "text", None)
        error_class = classify_result({"stop_reason": metadata.get("finish_reason") or metadata.get("stop_reason")})
        run.record_model_call(slot, **call, latency_ms=max(0.0, self._now() - started), usage=normalize_usage(shaped), output_text=text if isinstance(text, str) else None, **({"error_class": error_class} if error_class else {}))

    @contextmanager
    def _tool(self, run: RunSession, slot: Optional[str], step: Optional[str]) -> Iterator[list]:
        box: list = []
        try:
            yield box
        except GraphBubbleUp:
            raise  # the tool runs again on resume, so it is not counted
        except Exception:
            # Rethrown as is: ToolNode turns it into the model's message, or fails the run, exactly as without AirPrompter.
            if slot is not None:
                run.record_tool_call(slot, ok=False, step=step)
            raise
        if slot is not None:
            run.record_tool_call(slot, ok=not (isinstance(box[0], ToolMessage) and box[0].status == "error"), step=step)

    def before_agent(self, state: Any, runtime: Any) -> dict[str, Any]:
        # Always a new run, or the enclosing one: a resume re-enters at the interrupted node and this hook does not fire.
        return {RUN_REF_KEY: (self._ap.current_run() or self._ap.open_run(self._input_of(runtime, state))).run_ref}

    def wrap_model_call(self, request: Any, handler: Callable[[Any], Any]) -> Any:
        run, slot, step = self._begin(request)
        stopped = self._before_model(request, run)
        if stopped is not None:
            return stopped
        if slot is None:
            return self._unserved("slot_not_in_release") or self._answered(run, request.model, handler(request))  # an unmapped agent passes through unmeasured
        self._late_tags(run, request)
        self._note_tools(slot, step, request.tools)
        placed = _place_filled(run, slot, self._fill())  # sync variable sources only: a coroutine one answers variables_unfilled
        override = self._override(request, run, slot, placed, step)
        with self._ap.with_run(run):
            if override is None:
                return self._unserved(getattr(placed, "reason", "model_unresolved")) or self._answered(run, request.model, handler(request))
            with self._measure(run, slot, placed, step) as box:
                box.append(handler(override))
            return self._answered(run, request.model, box[0])

    async def awrap_model_call(self, request: Any, handler: Callable[[Any], Any]) -> Any:
        run, slot, step = self._begin(request)
        stopped = self._before_model(request, run)
        if stopped is not None:
            return stopped
        if slot is None:
            return self._unserved("slot_not_in_release") or self._answered(run, request.model, await handler(request))
        self._late_tags(run, request)
        self._note_tools(slot, step, request.tools)
        placed = await _place_filled_async(run, slot, self._fill())  # every variable source, coroutine ones awaited
        override = self._override(request, run, slot, placed, step)
        async with self._ap.with_run(run):
            if override is None:
                return self._unserved(getattr(placed, "reason", "model_unresolved")) or self._answered(run, request.model, await handler(request))
            with self._measure(run, slot, placed, step) as box:
                box.append(await handler(override))
            return self._answered(run, request.model, box[0])

    def after_model(self, state: Any, runtime: Any) -> dict[str, Any]:
        # The reference grows as slots pin, and wrap_model_call cannot write state: saved here, before an approval interrupt.
        if self._call is not None:
            self._call.settle()
        return {RUN_REF_KEY: self._open(state, runtime).run_ref, **({ACTED_KEY: self._call.acted is not False} if self._call is not None else {})}

    def wrap_tool_call(self, request: Any, handler: Callable[[Any], Any]) -> Any:
        run, slot, step = self._begin(request)
        self._before_tool()
        with self._ap.with_run(run), self._tool(run, slot, step) as box, self._calling(request, run) as called:  # a nested agent in this tool joins the run
            box.append(handler(called))
        return box[0]

    async def awrap_tool_call(self, request: Any, handler: Callable[[Any], Any]) -> Any:
        run, slot, step = self._begin(request)
        self._before_tool()
        async with self._ap.with_run(run):
            with self._tool(run, slot, step) as box, self._calling(request, run) as called:
                box.append(await handler(called))
        return box[0]

    def after_agent(self, state: Any, runtime: Any) -> dict[str, Any]:
        if self._call is not None:
            self._call.see(state)
        run = self._open(state, runtime)
        # Inside a scope this agent is nested, and the run belongs to its parent or to ``ap.run``: ending it would end theirs.
        if self._ap.current_run() is None:
            run.end()
        if self._specs:
            self._let_go(run, state)
        return {RUN_REF_KEY: run.run_ref}

    # The node hooks do no I/O, so their async twins are the sync ones.
    async def abefore_agent(self, state: Any, runtime: Any) -> dict[str, Any]:
        return self.before_agent(state, runtime)

    async def aafter_model(self, state: Any, runtime: Any) -> dict[str, Any]:
        return self.after_model(state, runtime)

    async def aafter_agent(self, state: Any, runtime: Any) -> dict[str, Any]:
        return self.after_agent(state, runtime)


__all__ = [
    "AirPrompterMiddleware",
    "AirPrompterState",
    "PromptTool",
    "airprompter",
]
