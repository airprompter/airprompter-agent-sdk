"""When a resident poll reads the CDN's edge pointer, and when it goes to the API: one small state machine, no I/O of its own
beyond ``read_edge``. The TypeScript twin is ``edgePoll.ts``; both run ``protocol/vectors/edge-poll.json``.

The pointer is unsigned: it only ever decides *when* to read the signed manifest, never what is trusted. While it answers
and names nothing newer, a poll makes no API request, except one origin pass (root document and manifest) each
``refresh_ms``: it keeps the lease, bounds a pinned pointer and picks up a renewed root. When a pointer that used to
answer stops, the fleet must not move to the API together: each host's origin passes are spread over, then spaced by,
``FALLBACK_MS`` (the heartbeat still names a newer generation at its own cadence). A pointer that never answered here
(an egress rule that allows the API only) leaves the host polling the origin at its poll interval, as with no pointer.

Example::

    read = read_edge(client, edge.url, edge.etag) if edge.reads(now) else None
    plan = edge.plan(now, read, seen=generation_held, lease_seconds=3600)
    if plan.startswith("origin"):
        edge.done(now, plan=plan, answered=sync(root=plan == "origin"), seen=generation_held, lease_seconds=3600)
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Callable, Optional

from airprompter_agent.core import RolloutHold, SyncClient, parse_rollout_holds

FALLBACK_MS = 300_000
REFRESH_MAX_MS = 3_600_000
_POINTER_URL = re.compile(r"https://[A-Za-z0-9.-]+(:[0-9]{1,5})?/[A-Za-z0-9._~/%-]*")


def pointer_url_ok(url: Any) -> bool:
    """A pointer URL the server may hand this host: https, a plain host and path; no credentials, query or fragment."""
    return isinstance(url, str) and len(url) <= 2048 and _POINTER_URL.fullmatch(url) is not None


@dataclass(frozen=True)
class EdgeRead:
    status: str  # "ok" | "not_modified" | "unavailable"
    generation: int = 0
    etag: Optional[str] = None
    holds: Optional[list[RolloutHold]] = None


def read_edge(client: SyncClient, url: str, etag: Optional[str]) -> EdgeRead:
    """The pointer, checked. Anything but a 304 or a well-formed pointer is ``unavailable``. Never raises."""
    try:
        edge = client.edge_pointer(url, etag)
        if edge.status != "ok":
            return EdgeRead(edge.status)
        pointer: Any = edge.pointer
        generation = pointer["generation"]
        if isinstance(generation, bool) or not isinstance(generation, int) or generation < 1:
            return EdgeRead("unavailable")
        return EdgeRead("ok", generation, edge.etag, parse_rollout_holds(pointer["holds"]) if "holds" in pointer else None)
    except Exception:  # noqa: BLE001 — an outage or a malformed pointer is not an answer
        return EdgeRead("unavailable")


class EdgePoll:
    """One pointer URL's state. Each poll: ``reads(now)``, then ``plan(...)``, then ``done(...)`` after an origin pass."""

    def __init__(self, url: str, poll_seconds: float, rand: Callable[[], float]):
        self.url = url
        #: Sent only once this host holds what the pointer named, so a pass that failed is never hidden behind a 304.
        self.etag: Optional[str] = None
        self.holds: Optional[list[RolloutHold]] = None
        self.failing = False
        self.answered = False
        self._poll_ms = poll_seconds * 1000
        self._rand = rand
        self._named = 0
        self._probe_ms = 0.0
        self._probe_delay = 0.0
        self._due_ms: Optional[float] = None
        self._root_due_ms = 0.0
        self._retries = 0

    def _soon(self, delay_ms: float) -> float:
        # Only ever earlier than the bound, by up to 20 %: hosts spread out and no bound is exceeded.
        return delay_ms * (0.8 + 0.2 * self._rand())

    def _refresh_ms(self, lease_seconds: float) -> float:
        # Half the lease, less one late poll, so the lease never lapses on the pointer's silence alone.
        return max(0.0, min(REFRESH_MAX_MS, lease_seconds * 500) - 1.2 * self._poll_ms)

    def reads(self, now: float) -> bool:
        """Whether this poll reads the pointer: always while it answers; a failing one is tried again with a backoff."""
        return not self.failing or now >= self._probe_ms

    def plan(self, now: float, read: Optional[EdgeRead], *, seen: int, lease_seconds: float) -> str:
        """``quiet``: the pointer names nothing newer. ``wait``: it cannot answer and the origin is not due. ``origin``: a pass
        now; ``origin_no_root``: a pass that leaves the root document out (a spaced fallback). ``seen`` is the newest generation held."""
        if self._due_ms is None:
            # Anywhere in the first window: a fleet started together must not refresh together.
            self._due_ms = self._root_due_ms = now + self._rand() * self._refresh_ms(lease_seconds)
        if read is not None and read.status == "unavailable":
            if self.answered and not self.failing:
                self._due_ms = min(self._due_ms, now + self._rand() * FALLBACK_MS)
            self.failing = True
            self._probe_delay = min(FALLBACK_MS if self.answered else REFRESH_MAX_MS, self._probe_delay * 2 or FALLBACK_MS)
            self._probe_ms = now + self._soon(self._probe_delay)
        elif read is not None:
            self.failing, self.answered, self._probe_delay = False, True, 0.0
            if read.status == "ok":
                self.holds = read.holds
                self.etag = read.etag if read.generation <= seen else None
                if read.generation > max(seen, self._named):
                    self._retries, self._due_ms = 0, now
                self._named = read.generation
        if self.failing and not self.answered:
            return "origin"
        if now < self._due_ms:
            return "wait" if self.failing or self._named > seen else "quiet"
        return "origin_no_root" if self.failing and self._retries == 0 and now < self._root_due_ms else "origin"

    def done(self, now: float, *, plan: str, answered: bool, seen: int, lease_seconds: float) -> None:
        """After an origin pass: ``answered`` when the origin's answer was taken (not refused, not unavailable)."""
        refresh = self._refresh_ms(lease_seconds)
        if answered and seen >= self._named:
            self._retries = 0
            self._due_ms = now + self._soon(min(refresh, FALLBACK_MS) if self.failing else refresh)
            if plan == "origin":
                self._root_due_ms = now + self._soon(refresh)
            return
        self._retries += 1
        self._due_ms = now + self._soon(min(FALLBACK_MS, self._poll_ms * 2 ** min(self._retries - 1, 10)))
