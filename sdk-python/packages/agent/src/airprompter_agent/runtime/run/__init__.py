"""The run session: what one request is. See ``types.py`` for the shape an adapter sees, ``session.py`` for the rules,
and ``pin.py`` for what a reduction does to a pinned slot. Nothing here imports the telemetry or sync code: rows leave
through ``RunRecorder``.

Example::

    from airprompter_agent.runtime.run import RunRegistry, RunInput

    runs = RunRegistry(host, recorder)
    with runs.run(RunInput(subject=user_id)) as run:
        run.place("support.reply")
"""

from .forced import MAX_FORCED_RELEASES, ForcedRunInput, ForceVersionUnknownError, ReleaseUnderTest, forced_pin, forced_resolved, open_forced_run, open_forced_run_async
from .pin import PinVerdict, pin_verdict
from .placement import SlotFill
from .ports import RunHost, RunRecorder
from .registry import DEFAULT_RUN_IDLE_TIMEOUT_MS, MAX_OPEN_RUNS, Run, RunRegistry, RunScope
from .session import Session
from .types import UNAVAILABLE_REASONS, AgentRuntime, Approved, ModelResolver, Passthrough, Placement, RunInput, RunSession

__all__ = [
    "DEFAULT_RUN_IDLE_TIMEOUT_MS",
    "MAX_FORCED_RELEASES",
    "MAX_OPEN_RUNS",
    "ForceVersionUnknownError",
    "ForcedRunInput",
    "UNAVAILABLE_REASONS",
    "AgentRuntime",
    "Approved",
    "ModelResolver",
    "Passthrough",
    "PinVerdict",
    "Placement",
    "Run",
    "RunHost",
    "RunInput",
    "RunRecorder",
    "RunRegistry",
    "RunScope",
    "ReleaseUnderTest",
    "RunSession",
    "Session",
    "SlotFill",
    "forced_pin",
    "forced_resolved",
    "open_forced_run",
    "open_forced_run_async",
    "pin_verdict",
]
