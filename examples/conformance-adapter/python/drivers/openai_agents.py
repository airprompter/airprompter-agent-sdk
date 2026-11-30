"""The OpenAI Agents SDK driver (Python): agents built from the fixture, governed with
``govern_agent(ap, entry, slots=, model_for=, model_provider=, now=)`` and run by the real ``Runner`` over the real
``OpenAIProvider`` (Responses API) and a recorded ``httpx.MockTransport``, as a developer would. The Runner runs the tool
loop and every handoff itself. A fixture with ``baseline`` runs the same agents with no AirPrompter on a second
transport, so a passthrough proves its requests left byte for byte as the SDK alone sends them. The TypeScript twin is
``conformance/frameworks/drivers/openai-agents.mjs``; ``fixtures/openai-agents/README.md`` describes ``agent``.

Example::

    result = await drive_run(ap=ap, fixture=fixture, clock=clock)   # {"calls": [...], "runRefs": [...], "state": {...}}
"""
from __future__ import annotations

import dataclasses
import json
from typing import Any, Callable

import openai
from agents import Agent, OpenAIProvider, RunConfig, Runner, RunState, function_tool, handoff

from airprompter_agent.frameworks.openai_agents import govern_agent, held_stream
from drivers.program import feedback_of, run_input, seen_with_baseline
from drivers.recorded import openai_responses


#: The Runner's own ``prompt_cache_key`` is a fresh random value per run with no conversation, session or group id; a
#: group id makes it a hash, so the bare baseline and the governed run send the same bytes.
GROUP = "conformance"


def make_tool(spec: dict, a: dict, name: str, run: Callable[[], Any]) -> Any:
    def execute() -> str:
        if name in (a.get("failing") or []):
            raise RuntimeError("the tool failed")
        tags = (spec.get("setTags") or {}).get(name)
        if tags and run() is not None:
            run().set_tags(tags)
        return "found it"

    return function_tool(execute, name_override=name, description_override=f"the {name} tool", needs_approval=name in (a.get("approve") or []))


def build(spec: dict, run: Callable[[], Any]) -> Any:
    """The fixture's agents as a developer writes them; the entry agent is returned."""
    by_name: dict = {}
    for a in spec["agents"]:
        tools = [make_tool(spec, a, name, run) for name in a.get("tools") or []]
        model = {"model": a["model"]} if a.get("model") is not None else {}
        by_name[a["name"]] = Agent(name=a["name"], instructions=a.get("instructions") or f"The caller's own {a['name']} prompt.", tools=tools, **model)
    for a in spec["agents"]:
        by_name[a["name"]].handoffs = [by_name[h] if isinstance(h, str) else handoff(by_name[h["agent"]]) for h in a.get("handoffs") or []]
    return by_name[spec.get("entry") or spec["agents"][0]["name"]]


def provider_over(recorder: Any) -> Any:
    return OpenAIProvider(openai_client=openai.AsyncOpenAI(api_key="test-only", http_client=recorder.async_http_client(), max_retries=0))


async def drive_run(*, ap: Any, fixture: dict, clock: Any, **_: Any) -> dict:
    spec = fixture["agent"]
    refs: list = []
    provider = openai_responses(fixture["recorded"]["turns"], clock=clock)
    model_provider = provider_over(provider)
    config = RunConfig(model_provider=model_provider, tracing_disabled=not spec.get("tracing"), group_id=GROUP)
    model_for = (lambda release_id, _caller: spec["modelFor"].get(release_id)) if spec.get("modelFor") else None
    governed = govern_agent(ap, build(spec, ap.current_run), slots=spec["slots"], model_provider=model_provider, model_for=model_for, now=clock)
    input = run_input(fixture.get("input"))

    async def drain(result: Any) -> Any:
        async for _event in result.stream_events():
            pass
        return result

    mode = spec.get("mode") or "run"
    if mode in ("run", "stream"):
        with ap.run(input) as run:
            result = await drain(Runner.run_streamed(governed, "hi", run_config=config)) if mode == "stream" else await Runner.run(governed, "hi", run_config=config)
            refs.append(run.run_ref)
    elif mode == "held":
        # The stream is returned out of the run and read after it: held_stream holds the run until the events finish.
        with ap.run(input) as run:
            result = Runner.run_streamed(governed, "hi", run_config=config)
            events = held_stream(run, result)
        async for _event in events:
            pass
        refs.append(run.run_ref)
    elif mode == "no-scope":
        result = await Runner.run(governed, "hi", run_config=config)
    elif mode == "approval":
        # The run stays open across the approval: opened here, ended once the resumed run finishes.
        session = ap.open_run(input)
        with ap.with_run(session):
            first = await Runner.run(governed, "hi", run_config=config)
        saved = first.to_state().to_string()
        ref = session.run_ref
        refs.append(ref)
        resumed = await RunState.from_string(governed, saved)
        for interruption in resumed.get_interruptions():
            resumed.approve(interruption)
        same = ap.open_run(dataclasses.replace(input, resume=ref))
        with ap.with_run(same):
            result = await Runner.run(governed, resumed, run_config=config)
        refs.append(same.run_ref)
        same.end()
    else:
        raise ValueError(f"openai-agents driver: no mode {mode}")
    state = json.loads(result.to_state().to_string())
    results = feedback_of(ap, fixture, refs)

    baseline = None
    if spec.get("baseline"):
        baseline = openai_responses(fixture["recorded"]["turns"])
        bare = build({**spec, "setTags": None}, lambda: None)
        await Runner.run(bare, "hi", run_config=RunConfig(model_provider=provider_over(baseline), tracing_disabled=not spec.get("tracing"), group_id=GROUP))
    return {"calls": seen_with_baseline(provider, baseline), "runRefs": refs, "state": state, **({"results": results} if results else {})}
