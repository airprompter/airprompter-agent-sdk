"""Prompt tools: ``airprompter(ap, slots=..., tools={"billing_help": PromptTool(...)})``. Each tool is one prompt of the agent
in AirPrompter, contributed through LangChain's ``AgentMiddleware.tools``; the caller writes no tool function and no second
agent. Calling it runs ``create_agent`` once more, on the parent request's own model, with a copy of the parent's middleware
bound to the tool's slot, after the tool's own ``middleware``. So the version, the arm, the model rules, the settings and the rows are the ones every governed
agent has, inside the parent's run.

One thing differs from an agent of its own: a tool has no prompt of the caller's to fall back to. A slot that cannot be
placed never reaches a model; the parent's model reads an error result instead (``PromptToolError``), and the event
``adapter_prompt_tool_failed`` says why, in ids and reasons only. A call with no model to run on can follow a human's
approval, which an error result would spend: with a checkpointer it pauses the thread instead (``pause``).
"""

from __future__ import annotations

import re
import threading
import weakref
from collections import OrderedDict
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Any, Hashable, Mapping, Optional, Sequence, Union

from langchain.agents import create_agent
from langchain_core.messages import HumanMessage
from langchain_core.tools import StructuredTool, ToolException
from langgraph.config import get_config
from langgraph.errors import GraphBubbleUp
from langgraph.types import interrupt

from ..contract import ADAPTER_EVENTS, _SlotFill, classify_error

REQUEST = "request"  # the argument every prompt tool has: what the parent's model asks, sent as the user message
_NAME = re.compile(r"[a-zA-Z0-9_-]{1,64}")  # what OpenAI and Anthropic both take as a tool name


@dataclass(frozen=True)
class PromptTool:
    """One prompt of the agent, offered to the model as a tool named by its key in ``tools``."""

    #: The prompt's slot in AirPrompter. One tool per slot, and never a slot in ``slots``.
    slot: str
    #: Tells the model when to call the tool. It lives in your code: a release does not carry it.
    description: str = field(kw_only=True)
    #: Prompt variables the MODEL fills, each with a description for it. They join the tool's schema as required text and
    #: render fenced, as end-user text. The run's own variables and the registered sources win over them.
    arguments: Mapping[str, str] = field(default_factory=dict, kw_only=True)
    #: Names from ``arguments`` whose model value wins over the run's variables and the sources.
    model_wins: Sequence[str] = field(default=(), kw_only=True)
    #: LangChain tools this prompt may call. The parent agent's middleware does not see their calls: ``middleware`` does.
    tools: Sequence[Any] = field(default=(), kw_only=True)
    #: LangChain middleware around this prompt's own model and tool calls (approval, PII, limits, audit), before AirPrompter's.
    middleware: Sequence[Any] = field(default=(), kw_only=True)
    #: The tool's answer ends the agent's turn, as LangChain's ``return_direct``.
    return_direct: bool = field(default=False, kw_only=True)
    #: Model calls one tool call may make, so its own tools cannot loop for ever.
    max_model_calls: int = field(default=10, kw_only=True)


class PromptToolError(ToolException):
    """Why a prompt tool gave no answer. LangChain turns it into the tool's error result; it never leaves the agent."""

    def __init__(self, reason: str, error_class: Optional[str] = None, acted: bool = False):
        super().__init__(reason)
        self.reason, self.error_class, self.acted = reason, error_class, acted


class CallerModels:
    """The models whose answers asked for prompt tool calls not yet answered, for every middleware on one ``ap``, so an agent
    built anew per request finds its own. Short-lived: a call's model goes at its agent's next model call or end, after an
    hour, or by the oldest. An approval that may outlive that needs ``tool_model``."""

    def __init__(self, most: int = 256, for_ms: float = 3_600_000) -> None:
        self._held: OrderedDict[tuple, tuple[float, Any]] = OrderedDict()
        self._most, self._for_ms, self._lock = most, for_ms, threading.Lock()

    def _found(self, now: float, where: Hashable, call: Any, message: Any, run: Any) -> list[tuple]:
        """The entries of one call. A middleware may have rewritten its message under another id, so the run is enough;
        the message's own id tells two apart."""
        self._expire(now)
        near = [key for key in self._held if key[:2] == (where, call) and ((run is not None and key[3] == run) or (message is not None and key[2] == message))]
        return [key for key in near if message is not None and key[2] == message] or near

    def _expire(self, now: float) -> None:
        while self._held and next(iter(self._held.values()))[0] <= now:
            self._held.popitem(last=False)

    def keep(self, now: float, where: Hashable, call: Any, message: Any, run: Any, model: Any) -> None:
        with self._lock:
            self._expire(now)
            key = (where, call, message, run)
            _until, held = self._held.pop(key, (0, model))
            self._held[key] = (now + self._for_ms, model if held is model else None)  # one id, two models: neither is used
            if len(self._held) > self._most:
                self._held.popitem(last=False)

    def of(self, now: float, where: Hashable, call: Any, message: Any, run: Any) -> Any:
        """The model, or None when there is none or more than one: a key never crosses to another customer's call."""
        with self._lock:
            first, *others = [self._held[key][1] for key in self._found(now, where, call, message, run)] or [None]
            return first if all(other is first for other in others) else None

    def drop(self, now: float, where: Hashable, call: Any, message: Any, run: Any) -> None:
        with self._lock:
            for key in self._found(now, where, call, message, run):
                del self._held[key]


_CALLERS: "weakref.WeakKeyDictionary[Any, CallerModels]" = weakref.WeakKeyDictionary()


def callers_of(ap: Any) -> CallerModels:
    return _CALLERS.setdefault(ap, CallerModels())


def pausable() -> bool:
    return (get_config().get("configurable") or {}).get("__pregel_checkpointer") is not None


def pause(tool: str) -> None:
    """Waits, as an interrupt, for a model to run ``tool`` on: the other tools of the answer finish and are kept, and the call
    stays pending with any approval it had. Never returns: a resume value is not a model."""
    while True:
        interrupt({"airprompter": "tool_model_needed", "tool": tool, "message": f"The prompt tool {tool!r} has no model to run on. Pass tool_model to airprompter(...), then invoke the thread again with None, not with an approval."})


#: The model the prompt tool being called runs on, or None with what the log adds, set by the middleware around the call.
CALLER: ContextVar[tuple[Any, dict]] = ContextVar("airprompter_prompt_tool_model", default=(None, {}))


class ToolCall:
    """One call of a prompt tool, on the middleware copy that serves it: its variables, and the model calls it has left."""

    def __init__(self, spec: PromptTool, values: Mapping[str, Any]):
        self.fill, self._left = _SlotFill(values, frozenset(spec.model_wins), retries=True), spec.max_model_calls
        self.acted = False  # one of the prompt's own tools was called, so a failure after it may leave something done

    def spend(self) -> None:
        if self._left <= 0:
            raise PromptToolError("model_call_limit")
        self._left -= 1


def check_tools(tools: Any, slots: Union[str, Mapping[str, str]]) -> dict[str, PromptTool]:
    """The ``tools`` option, refused here in plain words rather than at a customer's request."""
    if not isinstance(tools, Mapping):
        raise TypeError("airprompter: tools takes a map from each tool's name to its PromptTool")
    used = dict.fromkeys([slots] if isinstance(slots, str) else slots.values(), "the agent itself (slots)")
    for name, spec in tools.items():
        if not isinstance(name, str) or not _NAME.fullmatch(name):
            raise ValueError(f"airprompter: {name!r} is not a tool name: use 1 to 64 letters, digits, _ or -")
        if not isinstance(spec, PromptTool):
            raise TypeError(f"airprompter: tools[{name!r}] takes a PromptTool, not {type(spec).__name__}")
        if not all(isinstance(text, str) and text.strip() for text in (spec.slot, spec.description)):
            raise ValueError(f"airprompter: tools[{name!r}] needs a slot and a description: the model picks the tool by its description")
        if spec.slot in used:
            raise ValueError(f"airprompter: tools[{name!r}] is on the slot {spec.slot!r}, which {used[spec.slot]} already uses: give each its own prompt")
        used[spec.slot] = f"tools[{name!r}]"
        if not isinstance(spec.arguments, Mapping) or REQUEST in spec.arguments or not all(isinstance(text, str) for pair in spec.arguments.items() for text in pair):
            raise ValueError(f"airprompter: tools[{name!r}].arguments maps a variable's name to its description, and {REQUEST!r} is the tool's own argument")
        if isinstance(spec.model_wins, str) or not set(spec.model_wins) <= set(spec.arguments):
            raise ValueError(f"airprompter: tools[{name!r}].model_wins is a list of names from its arguments")
        if any(getattr(entry, "name", None) == "AirPrompter" for entry in spec.middleware):
            raise ValueError(f"airprompter: tools[{name!r}].middleware already ends with AirPrompter's own: leave airprompter(...) out")
        if type(spec.max_model_calls) is not int or spec.max_model_calls < 1:
            raise ValueError(f"airprompter: tools[{name!r}].max_model_calls is a whole number from 1")
    return dict(tools)


def say_failed(ap: Any, name: str, spec: PromptTool, reason: str, **extra: Any) -> None:
    run_id = getattr(ap.current_run(), "run_id", None)
    ap.log({"event": ADAPTER_EVENTS["prompt_tool_failed"], "adapter": "langchain", "slot": spec.slot, "method": "tool", "tool": name, "reason": reason, **({"runId": run_id} if run_id else {}), **extra})


def build_tool(middleware: Any, name: str, spec: PromptTool) -> StructuredTool:
    """The LangChain tool for one prompt. ``middleware`` is the parent's: it knows the run and the parent's model."""

    def begin(given: Mapping[str, Any], serving: list) -> tuple[Any, dict, dict]:
        model, _why = CALLER.get()
        if model is None:
            raise PromptToolError("caller_model_unknown")
        if not all(isinstance(given.get(key), str) for key in (REQUEST, *spec.arguments)):
            raise PromptToolError("arguments_invalid")
        serving.append(ToolCall(spec, {key: given[key] for key in spec.arguments}))
        nested = middleware._for_tool(spec.slot, serving[0])
        # Built per call: it holds this call's variables. No system prompt of its own, and no checkpointer, so LangGraph
        # hands it the parent's and an interrupt inside it resumes.
        agent = create_agent(model, tools=list(spec.tools), middleware=[*spec.middleware, nested], name=name)
        return agent, {"messages": [HumanMessage(given[REQUEST])]}, {"tags": [f"airprompter:tool:{name}"], "run_name": name}

    def failed(error: Exception, serving: list) -> PromptToolError:
        ours = error if isinstance(error, PromptToolError) else PromptToolError("call_failed", classify_error(error))
        ours.acted = any(call.acted for call in serving)
        say_failed(middleware._ap, name, spec, ours.reason, **({"errorClass": ours.error_class} if ours.error_class else {}), **(CALLER.get()[1] if ours.reason == "caller_model_unknown" else {}))
        return ours

    def answered(state: Mapping[str, Any]) -> str:
        text = state["messages"][-1].text
        if not text.strip():
            raise PromptToolError("empty_answer")
        return text

    # One dict, never keyword arguments: a variable may be named ``self`` or ``config``, which LangChain's own call takes.
    def call(given: Mapping[str, Any]) -> str:
        serving: list = []
        try:
            agent, asked, config = begin(given, serving)
            return answered(agent.invoke(asked, config))
        except GraphBubbleUp:
            raise  # an interrupt on its way up: the tool runs again on resume
        except Exception as error:  # noqa: BLE001 — a tool that fails never fails its agent
            raise failed(error, serving) from None

    async def acall(given: Mapping[str, Any]) -> str:
        serving: list = []
        try:
            agent, asked, config = begin(given, serving)
            return answered(await agent.ainvoke(asked, config))
        except GraphBubbleUp:
            raise
        except Exception as error:  # noqa: BLE001
            raise failed(error, serving) from None

    def refusal(error: PromptToolError) -> str:
        if spec.return_direct:  # LangChain ends the turn on this tool's error too, so a customer may read it as the answer
            return "Sorry, this could not be answered right now." + (" Something may already have been done, so please check before you ask again." if error.acted else "")
        return f"{name} could not answer ({error}). " + ("Some of its actions may have run: check before you call it again." if error.acted else "Continue without it.")

    texts = {REQUEST: "What to do, with every detail needed: this is all the tool sees of the conversation.", **spec.arguments}
    schema = {"type": "object", "properties": {key: {"type": "string", "description": text} for key, text in texts.items()}, "required": list(texts)}
    return StructuredTool(name=name, description=spec.description, args_schema=schema, func=call, coroutine=acall, return_direct=spec.return_direct,
                          handle_tool_error=refusal)
