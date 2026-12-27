"""Prompt tools: ``airprompter(ap, slots=..., tools={"billing_help": PromptTool(...)})``. Each tool is one prompt of the agent
in AirPrompter, contributed through LangChain's ``AgentMiddleware.tools``; the caller writes no tool function and no second
agent. Calling it runs ``create_agent`` once more, on the parent request's own model, with a copy of the parent's middleware
bound to the tool's slot. So the version, the arm, the model rules, the settings and the rows are the ones every governed
agent has, inside the parent's run.

One thing differs from an agent of its own: a tool has no prompt of the caller's to fall back to. A slot that cannot be
placed never reaches a model; the parent's model reads an error result instead (``PromptToolError``), and the event
``adapter_prompt_tool_failed`` says why, in ids and reasons only.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any, Mapping, Optional, Sequence, Union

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
    #: LangChain tools this prompt may call.
    tools: Sequence[Any] = field(default=(), kw_only=True)
    #: The tool's answer ends the agent's turn, as LangChain's ``return_direct``.
    return_direct: bool = field(default=False, kw_only=True)
    #: Model calls one tool call may make, so its own tools cannot loop for ever.
    max_model_calls: int = field(default=10, kw_only=True)


class PromptToolError(ToolException):
    """Why a prompt tool gave no answer. LangChain turns it into the tool's error result; it never leaves the agent."""

    def __init__(self, reason: str, error_class: Optional[str] = None):
        super().__init__(reason)
        self.reason, self.error_class = reason, error_class


class ToolCall:
    """One call of a prompt tool, on the middleware copy that serves it: its variables, and the model calls it has left."""

    def __init__(self, spec: PromptTool, values: Mapping[str, Any]):
        self.fill, self._left = _SlotFill(values, frozenset(spec.model_wins)), spec.max_model_calls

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
        if type(spec.max_model_calls) is not int or spec.max_model_calls < 1:
            raise ValueError(f"airprompter: tools[{name!r}].max_model_calls is a whole number from 1")
    return dict(tools)


def build_tool(middleware: Any, name: str, spec: PromptTool) -> StructuredTool:
    """The LangChain tool for one prompt. ``middleware`` is the parent's: it knows the run and the parent's model."""

    def begin(given: Mapping[str, Any]) -> tuple[Any, dict, dict]:
        if not all(isinstance(given.get(key), str) for key in (REQUEST, *spec.arguments)):
            raise PromptToolError("arguments_invalid")
        model, nested = middleware._for_tool(spec.slot, ToolCall(spec, {key: given[key] for key in spec.arguments}))
        # Built per call: it holds this call's variables. No system prompt of its own, and no checkpointer, so LangGraph
        # hands it the parent's and an interrupt inside it resumes.
        agent = create_agent(model, tools=list(spec.tools), middleware=[nested], name=name)
        return agent, {"messages": [HumanMessage(given[REQUEST])]}, {"tags": [f"airprompter:tool:{name}"], "run_name": name}

    def failed(error: Exception) -> PromptToolError:
        ours = error if isinstance(error, PromptToolError) else PromptToolError("call_failed", classify_error(error))
        middleware._ap.log({"event": ADAPTER_EVENTS["prompt_tool_failed"], "adapter": "langchain", "slot": spec.slot, "method": "tool", "tool": name, "reason": ours.reason, **({"errorClass": ours.error_class} if ours.error_class else {})})
        return ours

    def call(**given: Any) -> str:
        try:
            agent, asked, config = begin(given)
            return agent.invoke(asked, config)["messages"][-1].text
        except GraphBubbleUp:
            raise  # an interrupt on its way up: the tool runs again on resume
        except Exception as error:  # noqa: BLE001 — a tool that fails never fails its agent
            raise failed(error) from None

    async def acall(**given: Any) -> str:
        try:
            agent, asked, config = begin(given)
            return (await agent.ainvoke(asked, config))["messages"][-1].text
        except GraphBubbleUp:
            raise
        except Exception as error:  # noqa: BLE001
            raise failed(error) from None

    texts = {REQUEST: "What to do, with every detail needed: this is all the tool sees of the conversation.", **spec.arguments}
    schema = {"type": "object", "properties": {key: {"type": "string", "description": text} for key, text in texts.items()}, "required": list(texts)}
    return StructuredTool(name=name, description=spec.description, args_schema=schema, func=call, coroutine=acall, return_direct=spec.return_direct,
                          handle_tool_error=lambda error: f"{name} could not answer ({error}). Continue without it.")
