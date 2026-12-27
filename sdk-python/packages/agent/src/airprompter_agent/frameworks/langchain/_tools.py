"""Prompt tools: ``airprompter(ap, slots=..., tools={"billing_help": PromptTool(...)})``. Each tool is one prompt of the agent
in AirPrompter, contributed through LangChain's ``AgentMiddleware.tools``; the caller writes no tool function and no second
agent. Calling it runs ``create_agent`` once more, on the parent request's own model, with a copy of the parent's middleware
bound to the tool's slot, after the tool's own ``middleware``. So the version, the arm, the model rules, the settings and the rows are the ones every governed
agent has, inside the parent's run.

One thing differs from an agent of its own: a tool has no prompt of the caller's to fall back to. A slot that cannot be
placed never reaches a model; the parent's model reads an error result instead (``PromptToolError``), and the event
``adapter_prompt_tool_failed`` says why, in ids and reasons only. The one failure that leaves the agent is a call with no
model to run on (``PromptToolModelError``): it can follow a human's approval, which an error result would spend.
"""

from __future__ import annotations

import re
import threading
from collections import OrderedDict
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Any, Hashable, Mapping, Optional, Sequence, Union

from langchain.agents import create_agent
from langchain_core.messages import HumanMessage
from langchain_core.tools import StructuredTool, ToolException
from langgraph.errors import GraphBubbleUp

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

    def __init__(self, reason: str, error_class: Optional[str] = None):
        super().__init__(reason)
        self.reason, self.error_class = reason, error_class


class PromptToolModelError(RuntimeError):
    """A prompt tool has no model to run on: its agent's model call was not seen in this process (a resume on another host,
    or long after), and ``airprompter(tool_model=...)`` gave none. It leaves ``invoke``, so the call stays pending in the
    checkpoint with any approval it had: give ``tool_model``, then invoke again with None or the same resume."""

    def __init__(self, tool: str):
        super().__init__(f"airprompter: the prompt tool {tool!r} has no model to run on: the model call that asked for it was not made in this process. Pass tool_model to airprompter(...), then invoke the thread again with None, or with the same resume")


class CallerModels:
    """The model whose answer asked for each prompt tool call, by the call itself (thread or run, message id, call id): two
    agents in one run, or on one middleware, never lend each other a model, whose key may be another customer's. It outlives
    the run, for an approval that takes hours, and is let go when the agent ends or by the oldest."""

    def __init__(self, most: int = 10_000) -> None:
        self._held: OrderedDict[Hashable, Any] = OrderedDict()
        self._most, self._lock = most, threading.Lock()

    def keep(self, key: Hashable, model: Any) -> None:
        with self._lock:
            # One id for two models' calls (a gateway that numbers its messages): neither is certain, so neither is used.
            self._held[key] = model if self._held.get(key, model) is model else None
            if len(self._held) > self._most:
                self._held.popitem(last=False)

    def of(self, key: Hashable) -> Any:
        with self._lock:
            return self._held.get(key)

    def drop(self, key: Hashable) -> None:
        with self._lock:
            self._held.pop(key, None)


#: The model the prompt tool being called runs on, set by the middleware around the call.
CALLER: ContextVar[Any] = ContextVar("airprompter_prompt_tool_model", default=None)


class ToolCall:
    """One call of a prompt tool, on the middleware copy that serves it: its variables, and the model calls it has left."""

    def __init__(self, spec: PromptTool, values: Mapping[str, Any]):
        self.fill, self._left = _SlotFill(values, frozenset(spec.model_wins), retries=True), spec.max_model_calls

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


def build_tool(middleware: Any, name: str, spec: PromptTool) -> StructuredTool:
    """The LangChain tool for one prompt. ``middleware`` is the parent's: it knows the run and the parent's model."""

    def begin(given: Mapping[str, Any]) -> tuple[Any, dict, dict]:
        if not all(isinstance(given.get(key), str) for key in (REQUEST, *spec.arguments)):
            raise PromptToolError("arguments_invalid")
        nested = middleware._for_tool(spec.slot, ToolCall(spec, {key: given[key] for key in spec.arguments}))
        # Built per call: it holds this call's variables. No system prompt of its own, and no checkpointer, so LangGraph
        # hands it the parent's and an interrupt inside it resumes.
        agent = create_agent(CALLER.get(), tools=list(spec.tools), middleware=[*spec.middleware, nested], name=name)
        return agent, {"messages": [HumanMessage(given[REQUEST])]}, {"tags": [f"airprompter:tool:{name}"], "run_name": name}

    def failed(error: Exception) -> PromptToolError:
        ours = error if isinstance(error, PromptToolError) else PromptToolError("call_failed", classify_error(error))
        middleware._ap.log({"event": ADAPTER_EVENTS["prompt_tool_failed"], "adapter": "langchain", "slot": spec.slot, "method": "tool", "tool": name, "reason": ours.reason, **({"errorClass": ours.error_class} if ours.error_class else {})})
        return ours

    def answered(state: Mapping[str, Any]) -> str:
        text = state["messages"][-1].text
        if not text.strip():
            raise PromptToolError("empty_answer")
        return text

    # One dict, never keyword arguments: a variable may be named ``self`` or ``config``, which LangChain's own call takes.
    def call(given: Mapping[str, Any]) -> str:
        try:
            agent, asked, config = begin(given)
            return answered(agent.invoke(asked, config))
        except GraphBubbleUp:
            raise  # an interrupt on its way up: the tool runs again on resume
        except Exception as error:  # noqa: BLE001 — a tool that fails never fails its agent
            raise failed(error) from None

    async def acall(given: Mapping[str, Any]) -> str:
        try:
            agent, asked, config = begin(given)
            return answered(await agent.ainvoke(asked, config))
        except GraphBubbleUp:
            raise
        except Exception as error:  # noqa: BLE001
            raise failed(error) from None

    texts = {REQUEST: "What to do, with every detail needed: this is all the tool sees of the conversation.", **spec.arguments}
    schema = {"type": "object", "properties": {key: {"type": "string", "description": text} for key, text in texts.items()}, "required": list(texts)}
    # LangChain ends the turn on a ``return_direct`` tool's error too, so a customer may read this one as the answer.
    refusal = (lambda _error: "Sorry, this could not be answered right now.") if spec.return_direct else (lambda error: f"{name} could not answer ({error}). Continue without it.")
    return StructuredTool(name=name, description=spec.description, args_schema=schema, func=call, coroutine=acall, return_direct=spec.return_direct,
                          handle_tool_error=refusal)
