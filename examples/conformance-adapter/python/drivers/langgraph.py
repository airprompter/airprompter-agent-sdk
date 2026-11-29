"""The LangGraph driver (Python): a hand-built ``StateGraph`` over ``MessagesState``, each node calling
``airprompter_chat_model(ap, ChatOpenAI(...), slots=, model_for=, now=)``, with a ``ToolNode`` loop per node that has
tools, over the real ``ChatOpenAI`` and a recorded ``httpx`` transport, as a developer would wire it and as
``conformance/frameworks/drivers/langgraph.mjs`` does for TypeScript. ``with ap.run(...)`` around ``graph.invoke`` is the
run; a graph that interrupts opens its run with ``ap.open_run`` and parks it, as the adapter's docstring says.

``fixture.agent``: ``slots``; ``nodes`` (in order, each ``{name, systemPrompt?, tools?}``; default one node ``agent``
with the agent's own ``systemPrompt`` and ``tools``); ``model`` and ``modelParams``; ``modelFor`` (release id to the id
sent, ``None`` declines); ``stream``; ``scope: "none"``; ``checkpointer`` with ``resume`` (``{value, advanceMs?}``);
``runs``; ``baseline``; ``feedback``. A tool: a name (answers "found it"), ``{name, interrupt: true}`` (asks a human),
``{name, tags}`` (the developer's ``ap.current_run().set_tags``).

Example::

    result = drive_run(ap=ap, fixture=fixture, clock=clock)   # {"calls": [...], "runRefs": [...], "state": [...]}
"""

import json
from typing import Any, Optional

from langchain_core.messages import HumanMessage, SystemMessage
from langchain_core.tools import StructuredTool
from langchain_openai import ChatOpenAI
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode
from langgraph.types import Command, interrupt

from airprompter_agent import RunInput
from airprompter_agent.frameworks.langgraph import airprompter_chat_model
from drivers.program import feedback_of, seen_with_baseline
from drivers.recorded import openai_chat


def _tool(ap: Any, spec: Any) -> Any:
    spec = {"name": spec} if isinstance(spec, str) else spec

    def call() -> str:
        if spec.get("interrupt"):
            return f"approved: {interrupt('approve?')}"
        if spec.get("tags") and ap.current_run() is not None:
            ap.current_run().set_tags(spec["tags"])
        return "found it"

    return StructuredTool.from_function(func=call, name=spec["name"], description=f"the {spec['name']} tool")


def _graph(ap: Any, agent: dict, model: Any) -> Any:
    nodes = agent.get("nodes") or [{"name": "agent", "systemPrompt": agent.get("systemPrompt"), "tools": agent.get("tools")}]
    graph = StateGraph(MessagesState)
    for index, node in enumerate(nodes):
        tools = [_tool(ap, spec) for spec in node.get("tools") or []]
        bound = model.bind_tools(tools) if tools else model
        prompt = [SystemMessage(node["systemPrompt"])] if node.get("systemPrompt") else []
        after = nodes[index + 1]["name"] if index + 1 < len(nodes) else END
        graph.add_node(node["name"], lambda state, bound=bound, prompt=prompt: {"messages": [bound.invoke([*prompt, *state["messages"]])]})
        if tools:
            graph.add_node(f"{node['name']}_tools", ToolNode(tools))
            graph.add_edge(f"{node['name']}_tools", node["name"])
            graph.add_conditional_edges(node["name"], lambda state, name=node["name"], after=after: f"{name}_tools" if state["messages"][-1].tool_calls else after, [f"{node['name']}_tools", after])
        else:
            graph.add_edge(node["name"], after)
    graph.add_edge(START, nodes[0]["name"])
    return graph.compile(checkpointer=InMemorySaver() if agent.get("checkpointer") else None)


def drive_run(*, ap: Any, fixture: dict, clock: Any, **_: Any) -> dict:
    run_input = RunInput(**{k: v for k, v in (fixture.get("input") or {}).items() if k in ("subject", "tags", "variables")})

    def program(recorder: Any, with_airprompter: bool) -> tuple[list, list]:
        refs, states = [], []
        for override in fixture["agent"].get("runs") or [{}]:
            agent = {**fixture["agent"], **override}
            chat = lambda model_id: ChatOpenAI(model=model_id, api_key="test-only", max_retries=0, http_client=recorder.http_client(), stream_usage=True if agent.get("stream") else None, **(agent.get("modelParams") or {}))  # noqa: E731
            caller = chat(agent.get("model", "gpt-5"))
            model_for = (lambda release_id, _caller, _map=agent["modelFor"]: None if _map.get(release_id) is None else chat(_map[release_id])) if agent.get("modelFor") else None
            model = airprompter_chat_model(ap, caller, slots=agent["slots"], model_for=model_for, now=clock) if with_airprompter else caller
            graph = _graph(ap, agent, model)
            config = {"configurable": {"thread_id": "thread-1"}} if agent.get("checkpointer") else {}

            def go(request: Any) -> Any:
                if not agent.get("stream"):
                    return graph.invoke(request, config)
                values = None
                for mode, chunk in graph.stream(request, config, stream_mode=["messages", "values"]):
                    values = chunk if mode == "values" else values
                return values

            request = {"messages": [HumanMessage("hi")]}
            if not with_airprompter or agent.get("scope") == "none":
                go(request)
            elif not agent.get("checkpointer"):
                with ap.run(run_input) as run:
                    go(request)
                    refs.append(run.run_ref)
            else:
                # A graph that interrupts owns its run: parked on the pause, reopened by its reference on the resume.
                run = ap.open_run(run_input)
                with ap.with_run(run):
                    out = go(request)
                refs.append(run.run_ref)
                if not (out or {}).get("__interrupt__") or not agent.get("resume"):
                    run.end()
                else:
                    run.end(interrupted=True)
                    clock.ms += agent["resume"].get("advanceMs", 0)
                    same = ap.open_run(RunInput(subject=run_input.subject, tags=run_input.tags, variables=run_input.variables, resume=run.run_ref))
                    with ap.with_run(same):
                        go(Command(resume=agent["resume"].get("value", "yes")))
                    refs.append(same.run_ref)
                    same.end()
            if agent.get("checkpointer") and with_airprompter:
                # What the checkpointer holds after the run: AirPrompter's text must never be in it.
                states.append(json.loads(json.dumps(graph.get_state(config).values, default=str)))
        return refs, states

    provider = openai_chat(fixture["recorded"]["turns"], clock=clock)
    refs, states = program(provider, True)
    results = feedback_of(ap, fixture, refs)
    baseline: Optional[Any] = None
    if fixture["agent"].get("baseline"):
        baseline = openai_chat(fixture["recorded"]["turns"])
        program(baseline, False)
    return {"calls": seen_with_baseline(provider, baseline), "runRefs": refs, **({"state": states} if states else {}), **({"results": results} if results else {})}
