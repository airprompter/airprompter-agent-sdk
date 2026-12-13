"""The LiteLLM driver (Python): the real ``litellm`` 1.111 over its real OpenAI path, its provider client (``client=``,
LiteLLM's own option) on a recorded ``httpx.MockTransport``, so what the fixture reads is what the provider was sent.
Two programs, as the adapter's docs say to write them:

- by default, ``instrument(ap, litellm, slot=, model_for=, now=)``, running the fixture's program (``program.py``):
  ``completion`` calls, plain or streamed, with the application's own tool loop, and a bare ``litellm`` baseline when
  the fixture asks for one. ``agent.async: true`` runs the same program on ``acompletion`` inside ``async with ap.run``.
- ``agent.callback: true``: the callback in ``litellm.callbacks``, for a stream marked with ``litellm_metadata``:
  ``(run, placed)`` inside ``ap.run`` with ``litellm_params(placed)`` and the approved text first (LiteLLM logs it after
  the stream ends, on a worker thread without the caller's context), or a prompt rendered outside any run (a one-call
  row). Every step streams.

Example::

    result = drive_run(ap=ap, fixture=fixture, clock=clock)   # {"calls": [...], "runRefs": [...]}
"""
from __future__ import annotations

import asyncio
import os
import threading
from typing import Any, Callable

# The bundled model map, never a fetch: it decides which settings LiteLLM accepts per model, so it is pinned with LiteLLM.
os.environ.setdefault("LITELLM_LOCAL_MODEL_COST_MAP", "True")

import litellm  # noqa: E402
import openai  # noqa: E402

from airprompter_agent.frameworks.litellm import AirPrompterLiteLLMCallback, instrument, litellm_metadata, litellm_params  # noqa: E402
from drivers.program import model_for_of, run_input, run_program, seen_with_baseline  # noqa: E402
from drivers.recorded import httpx, openai_chat  # noqa: E402

#: How long the logger may take after a stream ends; past it the case fails rather than reading a missing record as none.
LOGGER_WAIT_S = 20
MAX_TURNS_PER_STEP = 12


def _tool(name: str) -> dict:
    return {"type": "function", "function": {"name": name, "description": f"the {name} tool", "parameters": {"type": "object", "properties": {}}}}


def _request(step: dict, history: list) -> dict:
    if not history:
        if step.get("system") is not None:
            history.append({"role": "system", "content": step["system"]})
        history.append({"role": "user", "content": step.get("user", "hi")})
    request = {"model": step["model"], "messages": list(history), **({"tools": [_tool(n) for n in step["tools"]]} if step.get("tools") else {}), **(step.get("params") or {})}
    if step.get("stream"):
        request["stream"] = True  # no ``stream_options``: LiteLLM asks the provider for a stream's usage itself
    return request


def _fold(chunk: Any, state: dict) -> None:
    delta = chunk.choices[0].delta if chunk.choices else None
    if delta is None:
        return
    state["content"] += delta.content or ""
    for call in delta.tool_calls or []:
        state["calls"][call.index] = {"id": call.id, "type": "function", "function": {"name": call.function.name, "arguments": call.function.arguments or "{}"}}


def _answered(out: Any, step: dict, state: dict, history: list) -> list:
    """The application's tool loop: the tools the model asked for, run, with their results in the history."""
    if not step.get("stream"):
        message = out.choices[0].message
        state["content"] = message.content or ""
        state["calls"] = {i: {"id": c.id, "type": "function", "function": {"name": c.function.name, "arguments": c.function.arguments}} for i, c in enumerate(message.tool_calls or [])}
    tool_calls = [state["calls"][i] for i in sorted(state["calls"])]
    if not tool_calls:
        return []
    history.append({"role": "assistant", "content": state["content"], "tool_calls": tool_calls})
    history.extend({"role": "tool", "tool_call_id": call["id"], "content": "found it"} for call in tool_calls)
    return [call["function"]["name"] for call in tool_calls]


def _turn(llm: Any, client: Any, step: dict, history: list) -> list:
    state: dict = {"content": "", "calls": {}}
    out = llm.completion(**_request(step, history), client=client)
    if step.get("stream"):
        for chunk in out:
            _fold(chunk, state)
    return _answered(out, step, state, history)


async def _aturn(llm: Any, client: Any, step: dict, history: list) -> list:
    state: dict = {"content": "", "calls": {}}
    out = await llm.acompletion(**_request(step, history), client=client)
    if step.get("stream"):
        async for chunk in out:
            _fold(chunk, state)
    return _answered(out, step, state, history)


async def _run_async(ap: Any, fixture: dict, turn: Callable[..., Any], *, scope: Any = None) -> list:
    """``run_program`` on ``acompletion``: the same steps, inside ``async with ap.run`` (or with no run)."""
    refs: list = []
    agent = fixture["agent"]

    async def body(run: Any) -> None:
        for step in agent["steps"]:
            history: list = []
            for _ in range(MAX_TURNS_PER_STEP):
                if not await turn(step, history):
                    break
            if run is not None:
                refs.append(run.run_ref)

    if (scope or agent.get("scope") or "run") == "run":
        async with ap.run(run_input(fixture.get("input"))) as run:
            await body(run)
    else:
        await body(None)
    return refs


def _program(ap: Any, fixture: dict, llms: list, provider: Any, *, scope: Any = None) -> list:
    agent = fixture["agent"]
    if agent.get("async"):
        client = openai.AsyncOpenAI(api_key="test-only", http_client=httpx.AsyncClient(transport=httpx.MockTransport(provider.handler)), max_retries=0)
        return asyncio.run(_run_async(ap, fixture, lambda step, history: _aturn(llms[step.get("client", 0)], client, step, history), scope=scope))
    client = openai.OpenAI(api_key="test-only", http_client=provider.http_client(), max_retries=0)
    return run_program(ap, fixture, lambda step, history, run: _turn(llms[step.get("client", 0)], client, step, history), scope=scope)


def _drive_instrumented(ap: Any, fixture: dict, clock: Any) -> dict:
    provider = openai_chat(fixture["recorded"]["turns"], clock=clock)
    llms = [instrument(ap, litellm, slot=spec.get("slot"), model_for=model_for_of(spec.get("modelFor")), now=clock) for spec in fixture["agent"]["clients"]]
    refs = _program(ap, fixture, llms, provider)
    baseline = None
    if fixture["agent"].get("baseline"):
        baseline = openai_chat(fixture["recorded"]["turns"])
        _program(ap, fixture, [litellm] * len(llms), baseline, scope="none")
    return {"calls": seen_with_baseline(provider, baseline), "runRefs": refs}


class _Callback(AirPrompterLiteLLMCallback):
    """The callback, counting the logger's calls marked for AirPrompter, so the case waits for each stream's log."""

    logged: threading.Semaphore

    def _observe(self, call_kwargs: Any, *args: Any, **kwargs: Any) -> None:
        try:
            super()._observe(call_kwargs, *args, **kwargs)
        finally:
            metadata = ((call_kwargs or {}).get("litellm_params") or {}).get("metadata") or (call_kwargs or {}).get("metadata") or {}
            if isinstance(metadata, dict) and "airprompter" in metadata:
                self.logged.release()


def _callback(ap: Any) -> Any:
    """One callback for the process, pointed at this fixture's agent. LiteLLM copies ``litellm.callbacks`` into its own
    success lists the first time it sees them, so a callback swapped in later is never called; an application
    registers one at start-up, and so does this driver."""
    callback = getattr(litellm, "_airprompter_conformance_callback", None)
    if callback is None:
        callback = _Callback(ap)
        litellm._airprompter_conformance_callback = callback
        litellm.callbacks = [*litellm.callbacks, callback]
    callback._ap = ap
    callback._said = set()
    callback.logged = threading.Semaphore(0)
    return callback


def _drive_callback(ap: Any, fixture: dict, clock: Any) -> dict:
    logged = _callback(ap).logged
    provider = openai_chat(fixture["recorded"]["turns"], clock=clock)
    client = openai.OpenAI(api_key="test-only", http_client=provider.http_client(), max_retries=0)
    agent, refs = fixture["agent"], []

    def stream(kwargs: dict) -> None:
        for _ in litellm.completion(**kwargs, client=client):
            pass
        if not logged.acquire(timeout=LOGGER_WAIT_S):  # the logger runs after the stream, on its own thread
            raise TimeoutError(f"LiteLLM's logger did not fire within {LOGGER_WAIT_S} s of the stream's end")

    for step in agent["steps"]:
        assert step.get("stream"), "a callback fixture streams every step: the callback's case is a stream"
    if (agent.get("scope") or "run") == "none":
        for step in agent["steps"]:
            # No run: a prompt rendered outside any run, marked on the call; the callback writes its one-call row.
            rendered = ap.prompt(agent["clients"][step.get("client", 0)]["slot"]).render({})
            stream({"model": rendered.model, "messages": [{"role": "system", "content": rendered.text}, {"role": "user", "content": step.get("user", "hi")}], "stream": True, "metadata": litellm_metadata(rendered)})
        return {"calls": provider.seen(), "runRefs": refs}
    with ap.run(run_input(fixture.get("input"))) as run:
        for step in agent["steps"]:
            slot = agent["clients"][step.get("client", 0)]["slot"]
            placed = run.place(slot)
            params = litellm_params(placed)
            if step.get("sendModel") == "caller":
                params = {k: v for k, v in params.items() if k != "model"}  # the call site dropped the release's model
            stream({"model": step["model"], **params, "messages": [{"role": "system", "content": placed.instructions}, {"role": "user", "content": step.get("user", "hi")}], "stream": True, "metadata": litellm_metadata((run, placed))})
            refs.append(run.run_ref)
    return {"calls": provider.seen(), "runRefs": refs}


def drive_run(*, ap: Any, fixture: dict, clock: Any, **_: Any) -> dict:
    return _drive_callback(ap, fixture, clock) if fixture["agent"].get("callback") else _drive_instrumented(ap, fixture, clock)
