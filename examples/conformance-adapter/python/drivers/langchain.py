"""The LangChain driver (Python): ``create_agent`` with ``airprompter(ap, slots=, input=, model_for=, now=)`` last in its
middleware, over the real ``ChatOpenAI`` and a recorded ``httpx`` transport, as a developer would write it, as
``conformance/frameworks/drivers/langchain.mjs`` does for TypeScript. The run input rides on the invocation's context.

``fixture.agent``: ``slots`` (a slot, or a map from agent name to slot); ``name``; ``model`` (the caller's model id) and
``modelParams`` (its constructor options); ``systemPrompt``; ``tools``; ``agents`` (nested agents by key, each
``{name, systemPrompt?, tools?}``, sharing the one middleware); ``promptTools`` (the ``tools`` option: name to
``{slot, description}``); ``modelFor``; ``tagsFrom`` (state keys a custom
``input`` reads as tags); ``stream``; ``checkpointer`` with ``resume`` (``{value, advanceMs?}``: the run is resumed on
its thread, after the clock moves); ``runs`` (one invocation per entry, each overriding the agent's fields);
``baseline`` (the same program with no middleware, so a passthrough is judged byte for byte); ``feedback``.

A tool: a name (answers "found it"), or ``{name, sets}`` (writes state keys), ``{name, agent}`` (invokes a nested
agent), ``{name, interrupt: true}`` (asks a human), ``{name, raises: true}``.

Example::

    result = drive_run(ap=ap, fixture=fixture, clock=clock)   # {"calls": [...], "runRefs": [...], "state": [...]}
"""

import json
from typing import Any, Optional, TypedDict

from langchain.agents import create_agent
from langchain.agents.middleware import AgentState
from langchain_core.messages import HumanMessage, ToolMessage
from langchain.tools import ToolRuntime
from langchain_core.tools import StructuredTool
from langchain_openai import ChatOpenAI
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.types import Command, interrupt
from typing_extensions import NotRequired

from airprompter_agent import RunInput
from airprompter_agent.frameworks.langchain import PromptTool, airprompter
from drivers.program import seen_with_baseline
from drivers.recorded import openai_chat


class _TaggedState(AgentState):
    intent: NotRequired[str]


class _Context(TypedDict, total=False):
    airprompter: dict


def _tool(spec: Any, build_agent: Any) -> Any:
    spec = {"name": spec} if isinstance(spec, str) else spec

    def call(runtime: ToolRuntime) -> Any:
        if spec.get("raises"):
            raise ValueError("the tool failed")
        if spec.get("interrupt"):
            return f"approved: {interrupt('approve?')}"
        if spec.get("agent"):
            # A nested agent, invoked in the tool as a developer would: the caller's context passes on.
            return build_agent(spec["agent"]).invoke({"messages": [HumanMessage("hi")]}, context=runtime.context)["messages"][-1].text
        if spec.get("sets"):
            return Command(update={**spec["sets"], "messages": [ToolMessage("done", tool_call_id=runtime.tool_call_id)]})
        return "found it"

    return StructuredTool.from_function(func=call, name=spec["name"], description=f"the {spec['name']} tool")


def drive_run(*, ap: Any, fixture: dict, clock: Any, **_: Any) -> dict:
    spec = fixture["agent"]
    provider = openai_chat(fixture["recorded"]["turns"], clock=clock)

    def chat(agent: dict, recorder: Any) -> Any:
        return ChatOpenAI(model=agent.get("model", "gpt-5"), api_key="test-only", max_retries=0, http_client=recorder.http_client(), stream_usage=True if agent.get("stream") else None, **(agent.get("modelParams") or {}))

    def program(recorder: Any, with_airprompter: bool) -> tuple[list, list]:
        refs, states = [], []
        for override in spec.get("runs") or [{}]:
            agent = {**spec, **override}
            tags_from = agent.get("tagsFrom")
            # A custom input that reads graph state: tags a classifier tool wrote reach a later slot (late-tag).
            given = (lambda context, state: RunInput(subject=(context or {}).get("airprompter", {}).get("subject"), tags={k: state[k] for k in tags_from if k in state})) if tags_from else None
            middleware = airprompter(ap, slots=agent["slots"], input=given, model_for=(lambda release_id, _caller, _map=agent.get("modelFor"): None if _map.get(release_id) is None else chat({**agent, "model": _map[release_id]}, recorder)) if agent.get("modelFor") else None, now=clock,
                                     tools={name: PromptTool(**tool) for name, tool in agent["promptTools"].items()} if agent.get("promptTools") else None) if with_airprompter else None
            built: dict = {}

            def build(key: str, top: bool = False) -> Any:
                if key not in built:
                    nested = agent if top else agent["agents"][key]
                    built[key] = create_agent(chat(agent, recorder), tools=[_tool(t, build) for t in nested.get("tools") or []], system_prompt=nested.get("systemPrompt"), name=nested.get("name"), context_schema=_Context,
                                              middleware=[middleware] if middleware else [], state_schema=_TaggedState if tags_from else None,
                                              checkpointer=InMemorySaver() if top and agent.get("checkpointer") else None)
                return built[key]

            graph = build("__top__", top=True)
            config = {"configurable": {"thread_id": agent.get("thread", "thread-1")}} if agent.get("checkpointer") else {}
            context = {"airprompter": fixture.get("input") or {}}
            request: Any = {"messages": [HumanMessage("hi")]}
            for turn in [None, *([agent["resume"]] if agent.get("resume") else [])]:
                if turn is not None:
                    clock.ms += turn.get("advanceMs", 0)
                    request = Command(resume=turn.get("value", "yes"))
                if agent.get("stream"):
                    result = None
                    for mode, chunk in graph.stream(request, config, context=context, stream_mode=["messages", "values"]):
                        result = chunk if mode == "values" else result
                else:
                    result = graph.invoke(request, config, context=context)
                ref = (result or {}).get("airprompter_run_ref")
                if isinstance(ref, str):
                    refs.append(ref)
            if config:
                states.append(json.loads(json.dumps(graph.get_state(config).values, default=str)))
        return refs, states

    refs, states = program(provider, True)
    results = {"feedback": ap.feedback(refs[-1], spec["feedback"])} if spec.get("feedback") and refs else None
    baseline: Optional[Any] = None
    if spec.get("baseline"):
        baseline = openai_chat(fixture["recorded"]["turns"])
        program(baseline, False)
    return {"calls": seen_with_baseline(provider, baseline), "runRefs": refs, **({"state": states} if states else {}), **({"results": results} if results else {})}
