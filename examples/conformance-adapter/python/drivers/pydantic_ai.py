"""The Pydantic AI driver (Python): agents built from the fixture with ``AirPrompter(ap, slots=, input=, model_for=,
now=)`` in their ``capabilities``, run by the real ``Agent`` on the real ``OpenAIChatModel`` over a recorded
``httpx.MockTransport``, as a developer would write it. Pydantic AI runs the tool loop, the nested agents (called from a
tool) and the deferred-tool pause itself. A fixture with ``baseline`` runs the same program with no capability on a
second transport, so a passthrough proves its requests left byte for byte as Pydantic AI alone sends them.
``fixtures/pydantic-ai/README.md`` describes ``agent``.

Example::

    result = await drive_run(ap=ap, fixture=fixture, clock=clock)   # {"calls": [...], "runRefs": [...], "state": [...]}
"""
from __future__ import annotations

import dataclasses
import os
from typing import Any

os.environ.setdefault("PYDANTIC_AI_NO_BANNER", "1")

import openai
from pydantic_ai import Agent, DeferredToolRequests, DeferredToolResults, ModelRetry, RunContext
from pydantic_ai.capabilities import ModelFallback
from pydantic_ai.messages import ModelResponse
from pydantic_ai.models.openai import OpenAIChatModel
from pydantic_ai.providers.openai import OpenAIProvider
from pydantic_ai.run import AgentRunResultEvent

from airprompter_agent.frameworks.pydantic_ai import RUN_REF_KEY, AirPrompter
from drivers.program import feedback_of, run_input, seen_with_baseline
from drivers.recorded import openai_chat


def model_on(recorder: Any, model_id: str) -> Any:
    return OpenAIChatModel(model_id, provider=OpenAIProvider(openai_client=openai.AsyncOpenAI(api_key="test-only", http_client=recorder.async_http_client(), max_retries=0)))


def program(spec: dict, recorder: Any, capability: Any) -> Any:
    """The fixture's agents as a developer writes them; answers the entry agent."""
    built: dict = {}

    def tool(entry: Any) -> Any:
        entry = {"name": entry} if isinstance(entry, str) else entry

        async def call(ctx: RunContext[dict]) -> str:
            if entry.get("raises"):
                raise ValueError("the tool failed")
            if entry.get("retry"):
                raise ModelRetry("try again")
            if entry.get("sets"):
                ctx.deps.update(entry["sets"])  # a classifier: the custom input reads it as tags (late-tag)
            if entry.get("agent"):
                return (await build(entry["agent"]).run("hi", deps=ctx.deps)).output
            return "found it"

        call.__doc__ = f"the {entry['name']} tool"
        return call, entry

    def build(key: str) -> Agent:
        if key not in built:
            agent = spec if key == "__top__" else spec["agents"][key]
            extra = [ModelFallback(model_on(recorder, spec["fallback"]))] if spec.get("fallback") else []
            built[key] = Agent(model_on(recorder, agent.get("model") or spec.get("model") or "gpt-5"), name=agent.get("name"), deps_type=dict,
                               instructions=agent.get("instructions", "The caller's own prompt."), system_prompt=agent.get("systemPrompt") or (),
                               output_type=[str, DeferredToolRequests] if spec.get("mode") == "deferred" else str,
                               model_settings=spec.get("modelSettings"), capabilities=[*([capability] if capability else []), *extra])
            for function, entry in (tool(t) for t in agent.get("tools") or []):
                built[key].tool(name=entry["name"], requires_approval=bool(entry.get("approve")), retries=2)(function)
        return built[key]

    return build("__top__")


async def drive_run(*, ap: Any, fixture: dict, clock: Any, **_: Any) -> dict:
    spec = fixture["agent"]
    provider = openai_chat(fixture["recorded"]["turns"], clock=clock)
    tags_from = spec.get("tagsFrom") or []

    def given(ctx: RunContext[dict]) -> Any:  # the run input, with the tags a classifier tool wrote to deps
        base = run_input(fixture.get("input"))
        found = {key: ctx.deps[key] for key in tags_from if key in (ctx.deps or {})}
        return dataclasses.replace(base, tags={**(base.tags or {}), **found}) if found else base

    model_for = (lambda release_id, _caller: None if spec["modelFor"].get(release_id) is None else model_on(provider, spec["modelFor"][release_id])) if spec.get("modelFor") else None

    async def run_all(recorder: Any, governed: bool) -> tuple:
        refs, state = [], []
        for override in spec.get("runs") or [{}]:
            merged = {**spec, **override}
            capability = AirPrompter(ap, slots=merged["slots"], input=given, model_for=model_for, now=clock) if governed else None
            agent = program(merged, recorder, capability)
            mode = merged.get("mode") or "run"
            if mode == "stream":  # the event stream: every model call streams, and the final result carries the reference
                async with agent.run_stream_events("hi", deps={}) as events:
                    result = [event async for event in events if isinstance(event, AgentRunResultEvent)][-1].result
            else:
                result = await agent.run("hi", deps={})
            if mode == "deferred" and isinstance(result.output, DeferredToolRequests):
                refs.append(result.response.metadata.get(RUN_REF_KEY) if governed and result.response.metadata else None)
                clock.ms += (merged.get("resume") or {}).get("advanceMs", 0) if governed else 0
                approvals = DeferredToolResults(approvals={call.tool_call_id: True for call in result.output.approvals})
                result = await agent.run(message_history=result.all_messages(), deferred_tool_results=approvals, deps={})
            refs.append((result.response.metadata or {}).get(RUN_REF_KEY))
            state += [message.metadata for message in result.all_messages() if isinstance(message, ModelResponse)]
        return [ref for ref in refs if isinstance(ref, str)], state

    refs, state = await run_all(provider, True)
    baseline = None
    if spec.get("baseline"):
        baseline = openai_chat(fixture["recorded"]["turns"])
        await run_all(baseline, False)
    results = feedback_of(ap, fixture, refs)
    # ``state``: what AirPrompter wrote into framework state, each response's metadata (the history's rendered
    # ``ModelRequest.instructions`` are Pydantic AI's own, the customer's, and not checked here).
    return {"calls": seen_with_baseline(provider, baseline), "runRefs": refs, "state": state, **({"results": results} if results else {})}
