"""Prompt tools: ``airprompter(ap, slots=..., tools={"billing_help": PromptTool(...)})``. Each tool is one prompt of the agent
in AirPrompter, contributed through LangChain's ``AgentMiddleware.tools``; the caller writes no tool function and no second
agent. Calling it runs ``create_agent`` once more, on the parent request's own model, with a copy of the parent's middleware
bound to the tool's slot, after the tool's own ``middleware``. So the version, the arm, the model rules, the settings and the rows are the ones every governed
agent has, inside the parent's run.

One thing differs from an agent of its own: a tool has no prompt of the caller's to fall back to. A slot that cannot be
placed never reaches a model; the parent's model reads an error result instead (``PromptToolError``), and the event
``adapter_prompt_tool_failed`` says why, in ids and reasons only. No refusal comes before the prompt's agent is entered: it
stops at its next model call, also for wrong arguments or no model to run on. The call may be a resume, and the answer a
human gave must reach the question it was given to, never the next one: a middleware that asks after its model call gets
it, with an empty message. The refusal itself is raised right after that, before any other middleware could ask about the
empty message.

Example::

    from airprompter_agent.frameworks.langchain import PromptTool, airprompter

    middleware = airprompter(ap, slots="support-routing", tools={"billing_help": PromptTool("billing-reply", description="Helps with a charge.")})
"""

from __future__ import annotations

import re
import threading
import weakref
from collections import OrderedDict
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Annotated, Any, Mapping, Optional, Sequence, Union

from langchain.agents import create_agent
from langchain.agents.middleware import AgentMiddleware, AgentState
from langchain.agents.middleware.types import PrivateStateAttr
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from langchain_core.tools import StructuredTool, ToolException
from langgraph.config import get_config
from langgraph.errors import GraphBubbleUp
from typing_extensions import NotRequired

from ..contract import ADAPTER_EVENTS, _SlotFill, classify_error

REQUEST = "request"  # the argument every prompt tool has: what the parent's model asks, sent as the user message
ACTED_KEY = "airprompter_acted"  # in the state of the prompt's own agent alone: one of its tools was called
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
        self.reason, self.error_class, self.acted = reason, error_class, False


@dataclass(eq=False)
class _Held:
    message: Any
    run: Any
    model: Any
    until: float = 0  # dropped from here on
    waits: float = 0  # asked for and not started by then, it is taken to wait on an approval


class CallerModels:
    """The models whose answers asked for prompt tool calls not yet answered, for every middleware on one ``ap``, so an agent
    built anew per request finds its own. A call's model goes at its agent's next model call or end, or after an hour. Of the
    calls that wait on an approval, only the newest ``most`` are kept: one that paused inside its tool waits at once, one whose
    tool has not started after ``grace_ms`` is taken to wait. A call in progress is never dropped for the limit. An approval
    that may outlive this needs ``tool_model``."""

    def __init__(self, most: int = 1000, for_ms: float = 3_600_000, grace_ms: float = 300_000) -> None:
        self._held: OrderedDict[tuple, list[_Held]] = OrderedDict()  # (thread, call id) → its entries, the last touched last
        # Those of them no tool is running for, with their keys, the oldest first: the limit is on the second alone.
        self._asked: OrderedDict[_Held, tuple] = OrderedDict()
        self._waiting: OrderedDict[_Held, tuple] = OrderedDict()
        self._most, self._for_ms, self._grace_ms, self._lock = most, for_ms, grace_ms, threading.Lock()

    def __len__(self) -> int:
        return sum(map(len, self._held.values()))

    def _found(self, now: float, thread: Any, call: Any, message: Any, run: Any) -> list[_Held]:
        """The entries of one call. A middleware may have rewritten its message under another id, so the run is enough;
        the message's own id tells two apart."""
        near = [each for each in self._held.get((thread, call), ()) if each.until > now and ((run is not None and each.run == run) or (message is not None and each.message == message))]
        return [each for each in near if message is not None and each.message == message] or near

    def _put(self, now: float, thread: Any, call: Any, entries: list[_Held], paused: bool = False) -> None:
        key = (thread, call)
        self._remove(key, [*entries, *(each for each in self._held.get(key, ()) if each.until <= now)])
        self._held[key] = [*self._held.pop(key, ()), *entries]
        for each in entries:
            each.until, each.waits = now + self._for_ms, now + self._grace_ms
            (self._waiting if paused else self._asked)[each] = key
        while (first := next(iter(self._held.items())))[1][-1].until <= now:
            self._remove(*first)
        while self._asked and next(iter(self._asked)).waits <= now:
            each, at = self._asked.popitem(last=False)
            self._waiting[each] = at
        while len(self._waiting) > self._most:
            each, at = next(iter(self._waiting.items()))
            self._remove(at, [each])

    def _running(self, entries: list[_Held]) -> None:
        for each in entries:
            self._asked.pop(each, None)
            self._waiting.pop(each, None)

    def _remove(self, key: tuple, entries: list[_Held]) -> None:
        self._running(entries)
        left = [each for each in self._held.get(key, ()) if each not in entries]
        if left:
            self._held[key] = left
        else:
            self._held.pop(key, None)

    def keep(self, now: float, thread: Any, call: Any, message: Any, run: Any, model: Any) -> None:
        with self._lock:
            held = next((each for each in self._found(now, thread, call, message, run) if (each.message, each.run) == (message, run)), None)
            if held is not None and held.model is not model:
                held.model = None  # one id, two models: neither is used
            self._put(now, thread, call, [held or _Held(message, run, model)])

    def start(self, now: float, thread: Any, call: Any, message: Any, run: Any) -> Any:
        """The model, for a tool call that starts now, or None when there is none or more than one: a key never crosses to
        another customer's call."""
        with self._lock:
            found = self._found(now, thread, call, message, run)
            self._running(found)
            return found[0].model if found and all(each.model is found[0].model for each in found) else None

    def stop(self, now: float, thread: Any, call: Any, message: Any, run: Any, model: Any, paused: bool) -> None:
        """The tool call left: ``paused`` on an approval inside it, which its model is kept for, or done."""
        with self._lock:
            found = self._found(now, thread, call, message, run) or ([_Held(message, run, model)] if paused else [])
            if found:
                self._put(now, thread, call, found, paused)

    def drop(self, now: float, thread: Any, call: Any, message: Any, run: Any) -> None:
        with self._lock:
            self._remove((thread, call), self._found(now, thread, call, message, run))


_CALLERS: "weakref.WeakKeyDictionary[Any, CallerModels]" = weakref.WeakKeyDictionary()


def callers_of(ap: Any) -> CallerModels:
    return _CALLERS.setdefault(ap, CallerModels())


#: The model the prompt tool being called runs on, or None with what the log adds, set by the middleware around the call.
CALLER: ContextVar[tuple[Any, dict]] = ContextVar("airprompter_prompt_tool_model", default=(None, {}))


class NoModel(BaseChatModel):
    """Stands in for the model of a refused call, so the prompt's agent can be built and resumed. Whoever asks it, a middleware
    of the prompt's own included, gets the refusal."""

    call: Any = None

    @property
    def _llm_type(self) -> str:
        return "airprompter-no-model"

    def bind_tools(self, *_args: Any, **_kwargs: Any) -> Any:
        self.call.stopped = self.call.refused
        raise PromptToolError(self.call.refused)

    with_structured_output = bind_tools
    _generate = bind_tools


class ToolCall:
    """One call of a prompt tool, on the middleware copy that serves it: its variables, and the model calls it has left."""

    def __init__(self, spec: PromptTool, given: Mapping[str, Any]):
        texts = {key: given[key] for key in (REQUEST, *spec.arguments) if isinstance(given.get(key), str)}
        self.request, self.model = texts.pop(REQUEST, None), CALLER.get()[0]
        # Why it may ask no model at all; and why its latest try stopped before one.
        self.refused = "arguments_invalid" if self.request is None or len(texts) < len(spec.arguments) else "caller_model_unknown" if self.model is None else None
        self.stopped: Optional[str] = None
        self.fill, self._left = _SlotFill(texts, frozenset(spec.model_wins), retries=True), spec.max_model_calls
        # One of the prompt's own tools was called, so a failure may leave something done. None until a hook of this call has
        # looked: a resumed call that fails before that counts as acted.
        self.acted: Optional[bool] = None
        self._refusals = spec.max_model_calls
        self.resuming = True  # a human's answer may still wait in this step: until the agent starts, or a step is done

    def refuse(self, reason: str) -> AIMessage:
        """An error, or on a resume an empty message in place of the model's: an error would skip an ``interrupt()`` that one of
        the prompt's middleware raises after its model call, which a human may have answered. ``settle`` raises it then."""
        self.stopped, self._refusals = reason, self._refusals - 1
        if self.resuming and self._refusals >= 0:  # not for ever: a middleware may ask again while the answer is empty
            return AIMessage("")
        raise PromptToolError(reason)

    def settle(self) -> None:
        self.resuming = False
        if self.stopped:
            raise PromptToolError(self.stopped)

    def see(self, state: Mapping[str, Any]) -> None:
        """What the prompt's tools did before this process resumed the call: as its last model call noted, and since then any
        tool answer but a human's rejection, which LangChain marks by its words alone. A rejection it may have written another
        way, or a human's own answer, counts as an action: better one warning too many."""
        self.acted = bool(self.acted or state.get(ACTED_KEY)) or any(isinstance(message, ToolMessage) and not (message.status == "error" and message.text.startswith("User rejected the tool call for ")) for message in state["messages"])

    def spend(self) -> Optional[AIMessage]:
        self.stopped = None
        if self.refused or self._left <= 0:
            return self.refuse(self.refused or "model_call_limit")
        self._left -= 1
        return None


class WitnessState(AgentState):
    airprompter_acted: NotRequired[Annotated[bool, PrivateStateAttr]]  # a middleware may shorten the messages that show it


class Witness(AgentMiddleware):
    """First in the prompt's agent, so it knows what the prompt's tools did before another middleware can fail. It adds no step
    to a model turn."""

    name = "AirPrompterWitness"  # type: ignore[assignment]
    state_schema = WitnessState

    def __init__(self, call: ToolCall):
        super().__init__()
        self._call = call

    def before_agent(self, state: Any, runtime: Any) -> None:
        self._call.acted = self._call.resuming = False  # a new call: a resume does not come here

    def wrap_model_call(self, request: Any, handler: Any) -> Any:
        self._call.see(request.state)
        return handler(request)

    async def awrap_model_call(self, request: Any, handler: Any) -> Any:
        self._call.see(request.state)
        return await handler(request)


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

    def agent_for(model: Any, first: Sequence[Any] = (), last: Sequence[Any] = ()) -> Any:
        return create_agent(model, tools=list(spec.tools), middleware=[*first, *spec.middleware, *last], name=name)

    if spec.tools or spec.middleware:
        agent_for(NoModel())  # what LangChain refuses in them fails here, never a call that may hold a human's answer

    def begin(serving: ToolCall) -> tuple[Any, dict, dict]:
        # Built per call: it holds this call's variables. No system prompt of its own, and no checkpointer, so LangGraph
        # hands it the parent's and an interrupt inside it resumes.
        agent = agent_for(NoModel(call=serving) if serving.refused else serving.model, [Witness(serving)], [middleware._for_tool(spec.slot, serving)])
        # Every model call it may make, with a step for each hook of each middleware around it; or the caller's limit, if higher.
        hooks = 2 * (len(spec.middleware) + 2)
        steps = max(get_config().get("recursion_limit") or 0, (spec.max_model_calls + 1) * (hooks + 2) + hooks)
        return agent, {"messages": [HumanMessage(serving.request or "")]}, {"tags": [f"airprompter:tool:{name}"], "run_name": name, "recursion_limit": steps}

    def failed(error: Exception, serving: ToolCall) -> PromptToolError:
        # Refused, whatever one of the prompt's own middleware made of it, or of a model that is not there.
        refused = serving.stopped or serving.refused
        ours = PromptToolError(refused) if refused else error if isinstance(error, PromptToolError) else PromptToolError("call_failed", classify_error(error))
        ours.acted = serving.acted is not False
        say_failed(middleware._ap, name, spec, ours.reason, acted=ours.acted, **({"errorClass": ours.error_class} if ours.error_class else {}), **(CALLER.get()[1] if ours.reason == "caller_model_unknown" else {}))
        return ours

    def answered(state: Mapping[str, Any], serving: ToolCall) -> str:
        if serving.stopped:
            raise PromptToolError(serving.stopped)
        text = state["messages"][-1].text
        if not text.strip():
            raise PromptToolError("empty_answer")
        return text

    # One dict, never keyword arguments: a variable may be named ``self`` or ``config``, which LangChain's own call takes.
    def call(given: Mapping[str, Any]) -> str:
        serving = ToolCall(spec, given)
        try:
            agent, asked, config = begin(serving)
            return answered(agent.invoke(asked, config), serving)
        except GraphBubbleUp:
            raise  # an interrupt on its way up: the tool runs again on resume
        except Exception as error:  # noqa: BLE001 — a tool that fails never fails its agent
            raise failed(error, serving) from None

    async def acall(given: Mapping[str, Any]) -> str:
        serving = ToolCall(spec, given)
        try:
            agent, asked, config = begin(serving)
            return answered(await agent.ainvoke(asked, config), serving)
        except GraphBubbleUp:
            raise
        except Exception as error:  # noqa: BLE001
            raise failed(error, serving) from None

    def refusal(error: PromptToolError) -> str:
        if spec.return_direct:  # LangChain ends the turn on this tool's error too, so a customer may read it as the answer
            return "Sorry, this could not be answered right now." + (" Something may already have been done, so please check before you ask again." if error.acted else "")
        return f"{name} could not answer ({error}). " + ("Some of its actions may have run: check before you call it again." if error.acted else "No action is confirmed. Do not say that anything was done; tell the user this could not be completed now.")

    texts = {REQUEST: "What to do, with every detail needed: this is all the tool sees of the conversation.", **spec.arguments}
    schema = {"type": "object", "properties": {key: {"type": "string", "description": text} for key, text in texts.items()}, "required": list(texts)}
    return StructuredTool(name=name, description=spec.description, args_schema=schema, func=call, coroutine=acall, return_direct=spec.return_direct,
                          handle_tool_error=refusal)
