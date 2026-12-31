"""A forced run (AIR-2227): one run pinned to a version under test, so a golden case (or a customer's CI through
``testing(ap).run``) can run the whole agent on a candidate that may still be staged. It is an ordinary run session in
every way a framework sees: ``ap.current_run()`` answers it, ``place(tag)`` serves the forced version, and a framework
that opens a run of its own inside it gets this one. It differs in three ways:

- its release is the release under test, handed in by the caller (the golden runner's manifest and payloads, never
  re-read from the active release);
- it writes nothing: no run row, no step row, no passthrough count, no lease or disable stamp, no prompt label (a golden
  run is not a run);
- only its opener ends it: an ``end()`` from a framework inside does nothing.

Each forced run's id maps to its release under test in a small bounded registry (``ForcedReleases``), so a judge given
the run's reference can grade it against that release (the ``"prompt"`` judge reads its success criteria), not the
active one. The twin of the TypeScript ``runtime/run/forced.ts``.

Example::

    forced = forced_resolved(release.manifest["payload"], "support.reply", "ver_2", now_ms)
    answer = open_forced_run(runs, ForcedRunInput(release, resolver, {"support.reply": forced}, {"name": "Ada"}), lambda: agent.invoke(message))
    runs._forced_release_of(run_ref)   # the release under test, for a judge
"""

from __future__ import annotations

import inspect
import threading
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Any, Callable, Mapping, Optional, Sequence, TypeVar

from airprompter_agent.core import FORCED_RUN_MARK, ReleaseSlot, minute_of, servable_pins

from ..release.resolver import AudienceReleaseSlot, ReleaseResolver
from .ports import RunHost
from .session import Session
from .types import RunInput

T = TypeVar("T")

#: Forced runs whose release a judge (and the feedback refusal) can still find, newest kept: one golden pass is up to 50 cases × 5 repeats per pin, and an entry only points at a release already held.
MAX_FORCED_RELEASES = 4096


class ForceVersionUnknownError(Exception):
    """A forced version that neither the active nor the staged release pins for that slot (as the slot, a variant pin or an
    arm override). ``code`` is ``force_version_unknown``."""

    code = "force_version_unknown"

    def __init__(self, slot: str, version_id: str):
        super().__init__(f"force_version_unknown: neither the active nor the staged release pins {version_id} for {slot}")
        self.slot = slot
        self.version_id = version_id


class NoRows:
    """A forced run writes nothing."""

    def record_run(self, totals: Any, now_ms: float) -> None:
        return None

    def record_step(self, totals: Any, now_ms: float) -> None:
        return None

    def count_passthrough(self, reason: str) -> None:
        return None


@dataclass(frozen=True)
class ReleaseUnderTest:
    """A verified release this host is not serving (one under test): a ``LoadedRelease``."""

    manifest: Mapping[str, Any]
    generation: int
    payloads: Mapping[str, bytes]


@dataclass
class ForcedRunInput:
    """What opening a forced run takes: the release under test, a resolver over it, and the version each forced slot serves."""

    release: Any
    resolver: ReleaseResolver
    forced: Mapping[str, ReleaseSlot]
    variables: Optional[Mapping[str, Any]] = field(default=None)


def forced_pin(pin: Mapping[str, Any], arm: str, now_ms: float) -> ReleaseSlot:
    """A pin served under an arm, as a resolution with no bucket: what a forced run serves for the pin's slot."""
    return AudienceReleaseSlot(slot=pin, arm=arm, bucket=None, run_minute=minute_of(now_ms))


def forced_resolved(payload: Mapping[str, Any], slot: str, version_id: str, now_ms: float) -> Optional[ReleaseSlot]:
    """The pin a release serves for a slot at a version, as a resolution: the slot itself or a variant pin (arm ``none``),
    or an arm override (its arm). None when the release pins no such version for the slot."""
    for pin, arm in servable_pins(payload):
        if pin.get("tag") == slot and pin.get("versionId") == version_id:
            return forced_pin(pin, arm, now_ms)
    return None


class ForcedHost:
    """The run host a forced run sees: the release under test, every write a run makes turned off, and references marked forced."""

    def __init__(self, base: RunHost, resolver: ReleaseResolver):
        self._base = base
        self._resolver = resolver
        self.variables = base.variables
        self.idle_timeout_ms = base.idle_timeout_ms

    def release(self) -> ReleaseResolver:
        return self._resolver

    def tags_for(self, overrides: Optional[Mapping[str, str]] = None) -> Mapping[str, str]:
        return self._base.tags_for(overrides)

    def register_label(self, tag: str) -> None:
        return None

    def stamp_lease(self) -> None:
        return None

    def stamp_disabled(self, generation: int, tag: Optional[str]) -> None:
        return None

    def checks_for(self, tag: str, arm: str, variant_id: Optional[str] = None) -> Sequence[Mapping[str, Any]]:
        return []

    def mint_run_ref(self, run_id: str, entries: Sequence[Mapping[str, Any]], extra: Sequence[Any] = ()) -> str:
        return self._base.mint_run_ref(run_id, entries, (*extra, dict(FORCED_RUN_MARK)))

    def parse_run_ref(self, run_ref: str) -> Any:
        return self._base.parse_run_ref(run_ref)

    def log(self, event: Mapping[str, Any]) -> None:
        self._base.log(event)

    def now(self) -> float:
        return self._base.now()


class ForcedSession(Session):
    #: The discriminant the registry branches on (no ``isinstance`` on an SDK class).
    forced_run = True

    def __init__(self, run_id: str, input: RunInput, host: RunHost, hooks: Any, release: Any, resolver: ReleaseResolver, forced: Mapping[str, ReleaseSlot]):
        super().__init__(run_id, input, host, hooks)
        self.release = release
        self.resolver = resolver
        self._forced = dict(forced)
        # Pinned before anything places: ``place`` and the direct path both serve these, and the run's reference names them.
        for slot, resolved in self._forced.items():
            self.resolve_through(slot, lambda _subject, _tags, _split, resolved=resolved: resolved, entry=True)

    def forces(self, slot: str) -> bool:
        """Whether this run forces a version for the slot."""
        return slot in self._forced

    def end(self, error_class: Optional[str] = None, interrupted: bool = False) -> None:
        """Only the opener ends a forced run: a framework inside it may call ``end`` as it would on a run of its own."""
        return None

    def close(self) -> None:
        """The opener's end. Writes nothing (the recorder is ``NoRows``)."""
        self.end_idle()


class ForcedReleases:
    """Forced run id → its release under test, bounded: the oldest is forgotten first."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._by_run_id: "OrderedDict[str, Any]" = OrderedDict()

    def remember(self, run_id: str, release: Any) -> None:
        with self._lock:
            self._by_run_id.pop(run_id, None)
            self._by_run_id[run_id] = release
            while len(self._by_run_id) > MAX_FORCED_RELEASES:
                self._by_run_id.popitem(last=False)

    def release_of(self, run_id: str) -> Any:
        with self._lock:
            return self._by_run_id.get(run_id)


def open_forced_run(runs: Any, input: ForcedRunInput, fn: Callable[[], T]) -> T:
    """Open a forced run, run ``fn`` inside its scope, and end it however ``fn`` returns. An ``fn`` that returns an
    awaitable is refused with ``TypeError``: the run would end before the awaitable ran, and the agent would then place
    the active release. Async code uses ``open_forced_run_async`` (``testing(ap).arun``)."""
    session = runs._open_forced(input)
    try:
        with runs.with_run(session):
            result = fn()
            if inspect.isawaitable(result):
                # A coroutine never started: closing it spares the "never awaited" warning. A Task or Future is already
                # scheduled, outside this run once it ends: cancelling it keeps it from placing the active release.
                stop = getattr(result, "close", None) or getattr(result, "cancel", None)
                if callable(stop):
                    stop()
                done = getattr(result, "done", None)
                if callable(done) and done() and not result.cancelled():
                    try:
                        result.exception()  # a Task that already failed: retrieved, so asyncio logs no "never retrieved"
                    except BaseException:
                        pass
                raise TypeError("a forced run's fn returned an awaitable: fn must finish before it returns (in tests use testing(ap).arun(...); in a golden invoke run the coroutine to completion inside fn, e.g. with asyncio.run)")
            return result
    finally:
        session.close()


async def open_forced_run_async(runs: Any, input: ForcedRunInput, fn: Callable[[], Any]) -> Any:
    """The same, for an ``fn`` that returns an awaitable: the run stays open until it settles."""
    session = runs._open_forced(input)
    try:
        async with runs.with_run(session):
            result = fn()
            return await result if inspect.isawaitable(result) else result
    finally:
        session.close()
