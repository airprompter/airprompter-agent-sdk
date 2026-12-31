"""The resident poll and the CDN's edge pointer. Parity with ``sdk-typescript/test/edgePoll.test.ts``: the shared vectors
(``edge-poll.json``), a fleet's API load when the CDN fails, then a real agent whose heartbeat names the pointer."""
from __future__ import annotations

import itertools
import json
import os
import random
import threading
import time
from urllib.parse import urlsplit

import pytest

from airprompter_agent.agent import AirPrompterAgent, RenderRefusedError, SyncOptions
from airprompter_agent.core import HttpRequest, HttpResponse, parse_rollout_holds
from airprompter_agent.core._util import iso_ms
from airprompter_agent.core.protocol.trust import public_jwk_of, release_digest
from airprompter_agent.sync.sync.edge_poll import EdgePoll, EdgeRead, HoldOrder, header_word, pointer_url_ok, pointer_word

from .control_plane import FakeControlPlane

SCOPE = {"organizationId": "org_1", "agentId": "agt_edge", "target": "prod"}
EDGE = "https://edge.test/g/token/generation.json"

with open(os.path.join(os.path.dirname(__file__), "..", "..", "protocol", "vectors", "edge-poll.json"), encoding="utf-8") as f:
    VECTORS = json.load(f)


@pytest.mark.parametrize("case", VECTORS["cases"], ids=lambda case: case["name"])
def test_edge_poll_vectors(case):
    edge = EdgePoll(EDGE, case["pollSeconds"], lambda: case["random"])
    for step in case["steps"]:
        at, lease = step["at"], case["leaseSeconds"]
        assert edge.reads(at) is (step["read"] is not None), f"{at}: reads the pointer"
        read = EdgeRead(**step["read"]) if step["read"] else None
        if step.get("ask"):
            edge.ask()
        assert edge.plan(at, read, seen=step["seen"], lease_seconds=lease, failures=step.get("failures", False)) == step["plan"], at
        if "etag" in step:
            assert edge.etag == step["etag"], at
        if "after" in step:
            edge.done(at, plan=step["plan"], answered=step["after"]["answered"], seen=step["after"]["seen"], lease_seconds=lease)


@pytest.mark.parametrize("case", VECTORS["holds"], ids=lambda case: case["name"])
def test_edge_poll_holds_vectors(case):
    order = HoldOrder()
    for i, step in enumerate(case["steps"]):
        if "origin" in step:
            order.heard_origin(parse_rollout_holds(step["origin"]))
        elif step.get("moved"):
            order.moved()
        else:
            holds = None if step["holds"] is None else parse_rollout_holds(step["holds"])
            assert order.read_pointer(step["pointer"], holds) == (step["take"], step["ask"]), i


@pytest.mark.parametrize("case", VECTORS["heartbeats"], ids=lambda case: case["name"])
def test_heartbeat_vectors_what_an_answer_says_about_the_pointer(case):
    assert pointer_word(case["answer"]) == case["word"]


@pytest.mark.parametrize("case", VECTORS["headers"], ids=lambda case: case["name"])
def test_header_vectors_what_a_manifest_answer_says_about_the_pointer(case):
    assert header_word(case["url"], case["named"]) == case["word"]


def test_pointer_url_vectors():
    assert [url for url in VECTORS["urls"]["accepted"] if not pointer_url_ok(url)] == []
    assert [url for url in VECTORS["urls"]["refused"] if pointer_url_ok(url)] == []


def test_a_cdn_outage_never_moves_the_fleet_to_the_api_together():
    rand = random.Random(7).random
    hosts, lease, poll = 1000, 3600, 30_000
    calls: list[tuple[float, int]] = []
    for _ in range(hosts):
        edge, at = EdgePoll(EDGE, 30, rand), rand() * poll
        while at < 3_600_000:
            up = at < 600_000
            read = (EdgeRead("not_modified") if edge.etag else EdgeRead("ok", 1, "a")) if up else EdgeRead("unavailable")
            plan = edge.plan(at, read if edge.reads(at) else None, seen=1, lease_seconds=lease)
            if plan.startswith("origin"):
                calls.append((at, 2 if plan == "origin" else 1))
                edge.done(at, plan=plan, answered=True, seen=1, lease_seconds=lease)
            at += poll * (0.8 + 0.4 * rand())
    minutes = [sum(n for at, n in calls if m * 60_000 <= at < (m + 1) * 60_000) for m in range(60)]
    # A poll of root and manifest every 30 s was 4 requests a minute per host, for every host.
    assert max(minutes[:10]) < 0.12 * hosts, "a healthy CDN leaves the refresh only"
    assert max(minutes[10:]) < 0.4 * hosts, "an outage costs under a tenth of what polling did"
    assert min(minutes[16:]) > 0, "and every host still reads the origin"


class Rig:
    """A plane behind a transport that keeps every request and can take the CDN down."""

    def __init__(self, state_dir, *, edge_url=EDGE, header=EDGE, refusal=None, hold_at=None, **sync):
        self.plane = FakeControlPlane(SCOPE)
        self.plane.heartbeat_edge_pointer_url, self.plane.edge_pointer_url, self.plane.heartbeat_refusal = edge_url, header, refusal
        self.slot = self.plane.slot(tag="support.reply", text="Reply to {{name}}", variables=[{"name": "name", "required": False, "trust": "operator"}])
        if hold_at is None:
            self.plane.promote([self.slot])
        else:
            # A hold-gated rollout whose four steps are all past on the clock: the hold alone decides.
            candidate = self.plane.slot(tag="support.reply", text="Answer {{name}}", version_id="ver_b", variables=self.slot["variables"])
            ramp = [{"notBefore": iso_ms(1_789_900_000_000 + i * 3_600_000), "weightBps": [10000 - share, share]} for i, share in enumerate((1000, 2500, 5000, 10000))]
            arms = [{"arm": "control", "weightBps": 10000, "releaseDigest": release_digest([self.slot]), "overrides": []}, {"arm": "candidate", "weightBps": 0, "releaseDigest": release_digest([candidate]), "overrides": [candidate]}]
            self.plane.promote([self.slot], required_capabilities=["rollout_hold"], experiments=[{"experimentId": "exp_a", "tag": "support.reply", "salt": "AAECAwQFBgcICQoLDA0ODw", "subjectKey": "request", "autoAdvance": True, "holdGated": True, "ramp": ramp, "arms": arms}])
            self.hold(hold_at)
        self.clock = 1_790_000_000_000
        self.requests: list[HttpRequest] = []
        self.events: list[dict] = []
        self.edge_answer = None
        #: The paths of the API that do not answer.
        self.down: list[str] = []
        #: What the manifest API answers instead of the manifest.
        self.manifest_status = None
        #: Runs once while the next manifest answer is on its way.
        self.during = None
        inner = self.inner = self.plane.transport()

        def transport(request: HttpRequest) -> HttpResponse:
            self.requests.append(request)
            if any(request.url.endswith(path) for path in self.down):
                raise ConnectionError("connect refused")
            if self.manifest_status and request.url.endswith("/manifest"):
                return HttpResponse(self.manifest_status, {})
            if urlsplit(request.url).hostname == "edge.test" and self.edge_answer is not None:
                return self.edge_answer(request)
            response = inner(request)
            if self.during and request.url.endswith("/manifest"):
                during, self.during = self.during, None
                during()
            return response

        self._start = lambda: AirPrompterAgent.start(
            organization_id="org_1", agent_id="agt_edge", target="prod", api_key=self.plane.api_key, base_url="https://api.test", state_dir=str(state_dir),
            root={"pinned": public_jwk_of(self.plane.root_key)}, sync=SyncOptions(**{"mode": "resident", "poll_seconds": 30, "root_url": "https://api.test/roots/prod/root.json", **sync}),
            transport=transport, now=lambda: self.clock, random=lambda: 0.5, telemetry={"sink": "memory"}, logger=self.events.append,
        )
        self._boot()

    def _boot(self):
        self.ap = self._start()
        # The timers would race the test: each tick is made by hand.
        self.ap._timer.cancel()
        self.ap._heartbeat_timer.cancel()
        self.ap.heartbeat_now()

    def sync(self, times=1):
        """The same of ``sync_now``, as an invocation makes it."""
        return self.poll(times, self.ap.sync_now)

    def poll(self, times=1, tick=None):
        """The paths each poll asked for, by host."""
        seen = []
        for _ in range(times):
            self.clock += 30_000
            before = len(self.requests)
            (tick or self.ap._poll)()
            seen.append([f"{urlsplit(r.url).hostname}:{urlsplit(r.url).path.rsplit('/', 1)[-1]}" for r in self.requests[before:] if not r.url.endswith("/heartbeat")])
        return seen

    def restart(self):
        self.ap.stop()
        self._boot()

    def hold(self, at_step_index):
        self.plane.set_holds([{"experimentId": "exp_a", "atStepIndex": at_step_index}])

    def step(self):
        return self.ap.status().ramps[0]["step"]

    def stick(self):
        """The CDN keeps answering with the pointer as it is now."""
        now = self.inner(HttpRequest("GET", EDGE, {}))
        self.edge_answer = lambda request: HttpResponse(304, {}) if request.headers.get("if-none-match") == now.header("etag") else now

    def reasons(self):
        return self.ap.healthz()["reasons"]

    def logged(self, event):
        return len([e for e in self.events if e.get("event") == event])

    def freeze(self):
        self.plane.promote([self.slot], directives=[{"kind": "disable", "scope": "agent", "issuedAt": "2026-09-13T12:00:00Z", "reason": "incident"}])

    def frozen(self):
        with pytest.raises(RenderRefusedError):
            self.ap.prompt("support.reply").render(name="x")
        return True


POINTER, ORIGIN = ["edge.test:generation.json"], ["api.test:root.json", "api.test:manifest"]


@pytest.fixture
def rig(tmp_path):
    rigs = []

    def make(**options):
        rigs.append(Rig(tmp_path / str(len(rigs)), **options))
        return rigs[-1]

    yield make
    for made in rigs:
        made.ap.stop()


def test_an_idle_poll_asks_the_cdn_only_and_carries_no_key(rig):
    r = rig()
    assert r.poll(3) == [POINTER] * 3
    assert r.ap.status().last_sync_outcome == "pointer_unchanged"
    asked = [q for q in r.requests if q.url == EDGE]
    assert all("authorization" not in {k.lower() for k in q.headers} for q in asked)
    r.freeze()
    assert r.poll() == [POINTER + ORIGIN]
    assert r.frozen()
    assert r.poll() == [POINTER]


def test_a_forced_sync_reads_the_origin_past_a_pinned_pointer(rig):
    r = rig()
    r.plane.pinned_pointer = 1
    r.poll()
    r.freeze()
    assert r.poll() == [POINTER], "the pinned pointer hides it from a poll"
    r.ap.sync_now()
    assert r.frozen()


def test_the_kill_switch_the_opt_out_and_an_explicit_url(rig):
    r = rig()
    assert r.poll() == [POINTER]
    r.plane.heartbeat_edge_pointer_url = None
    r.ap.heartbeat_now()
    assert r.poll() == [ORIGIN]
    assert r.logged("edge_pointer_withdrawn") == 1
    assert rig(edge_pointer_url=False).poll() == [ORIGIN]
    mine = rig(edge_pointer_url="https://mirror.test/generation.json")
    assert mine.poll() == [["mirror.test:generation.json"]]


@pytest.mark.parametrize("url", ["http://edge.test/g/token/generation.json", "https://key:secret@edge.test/g/token/generation.json"])
def test_an_unsafe_url_is_refused_once_and_the_origin_serves(rig, url):
    r = rig(edge_url=url)
    r.ap.heartbeat_now()
    assert r.poll(2) == [ORIGIN] * 2
    assert r.logged("edge_pointer_refused") == 1


def test_a_cdn_that_stops_answering_leaves_the_origin_spaced_and_a_freeze_still_lands_by_heartbeat(rig):
    r = rig()
    assert r.poll() == [POINTER]
    r.edge_answer = lambda _request: HttpResponse(302, {"location": "http://evil.test/generation.json"})
    polls = r.poll(20)  # ten minutes
    assert not any(urlsplit(q.url).hostname == "evil.test" for q in r.requests), "a redirect is never followed"
    assert [p for p in polls if "api.test:manifest" in p] == [["api.test:manifest"]] * 2, "one manifest read each five minutes, no root document"
    assert r.logged("edge_pointer_unavailable") == 1
    assert r.ap.healthz()["status"] == "ok"
    r.freeze()
    r.ap.heartbeat_now()
    assert r.frozen()
    r.edge_answer = None
    r.poll(11)
    assert r.logged("edge_pointer_restored") == 1
    assert r.poll() == [POINTER]


def test_a_host_that_can_never_reach_the_cdn_polls_the_origin_as_before(rig):
    r = rig()

    def blocked(_request):
        raise TimeoutError("connect timeout")

    r.edge_answer = blocked
    polls = r.poll(40)  # twenty minutes
    assert all(p[-2:] == ORIGIN for p in polls)
    assert len([p for p in polls if p[0] == POINTER[0]]) == 3, "the pointer is tried ever more rarely"
    assert r.logged("edge_pointer_unavailable") == 1


def test_a_pass_the_origin_fails_after_the_pointer_moved_is_retried(rig):
    r = rig()
    r.poll()
    r.freeze()
    manifest, r.plane.api_key = r.plane.api_key, "revoked"
    assert r.poll() == [POINTER + ORIGIN]
    r.plane.api_key = manifest
    assert r.poll() == [POINTER + ORIGIN]
    assert r.frozen()


WHOSE = pytest.mark.parametrize("sync", [{}, {"edge_pointer_url": EDGE}], ids=["the server's URL", "an explicit URL"])


@WHOSE
def test_a_hold_the_api_answered_outlives_a_stuck_pointer(rig, sync):
    r = rig(hold_at=3, **sync)
    r.poll(2)
    assert r.step() == 3
    r.stick()
    r.hold(0)
    r.poll()
    assert r.step() == 3, "the stuck pointer hides the re-hold until the refresh"
    r.clock += 1_800_000
    assert r.poll() == [POINTER + ORIGIN]
    assert r.step() == 0
    assert r.poll(3) == [POINTER] * 3
    assert r.step() == 0, "each 304 is still the document that answer superseded"
    r.edge_answer = None
    r.hold(2)
    r.poll()
    assert r.step() == 2, "a pointer that changed counts again"


@WHOSE
def test_a_restart_behind_a_stuck_pointer_asks_the_api_on_its_first_poll(rig, sync):
    r = rig(hold_at=3, **sync)
    r.poll()
    r.stick()
    r.hold(0)
    r.restart()
    assert r.step() == 0, "no read yet: the first step"
    assert r.poll() == [POINTER + ORIGIN]
    assert r.step() == 0
    assert r.poll(2) == [POINTER] * 2
    assert r.step() == 0


def test_a_revoked_key_degrades_healthz_at_the_next_heartbeat_and_a_quiet_cdn_never_hides_it(rig):
    r = rig()
    r.poll()
    key, r.plane.api_key = r.plane.api_key, "revoked"
    r.ap.heartbeat_now()
    assert r.reasons() == ["heartbeat_refused"]
    r.poll(3)
    assert r.reasons() == ["heartbeat_refused"]
    r.plane.api_key = key
    r.ap.heartbeat_now()
    assert r.ap.healthz()["status"] == "ok"


@pytest.mark.parametrize("code", ["scope_missing", "instance_cap_reached"])
def test_a_heartbeat_403_the_manifest_api_does_not_share_is_shown_never_a_reason(rig, code):
    r = rig()
    r.poll()
    r.plane.heartbeat_refusal = {"status": 403, "code": code}
    for _ in range(4):
        r.ap.heartbeat_now()
        assert r.reasons() == [], "not before the API was asked either"
        assert r.poll(10) == [POINTER + ORIGIN] + [POINTER] * 9, "the next poll asks it"
        assert r.ap.healthz()["status"] == "ok"
    heartbeat = r.ap.status().heartbeat
    assert (heartbeat["last_refusal"], heartbeat["key_refused"], heartbeat["consecutive_failures"]) == (code, False, 0)


def test_a_heartbeat_403_the_manifest_api_shares_is_heartbeat_refused_until_the_api_answers_again(rig):
    r = rig()
    r.poll()
    r.plane.heartbeat_refusal = {"status": 403, "code": "target_mismatch"}
    r.manifest_status = 403
    r.ap.heartbeat_now()
    assert r.reasons() == []
    r.poll()
    assert r.reasons() == ["heartbeat_refused"]
    r.ap.heartbeat_now()
    assert r.reasons() == ["heartbeat_refused"], "no flapping at the next 403"
    r.manifest_status = None
    r.poll(2)
    assert r.reasons() == []


def test_a_pointer_adopted_after_failed_polls_does_not_outlive_the_recovery(rig):
    r = rig(edge_url=None)
    r.down = ["/heartbeat", "/manifest"]
    r.poll(3)
    assert r.reasons() == ["sync_failing"]
    r.down = ["/manifest"]
    r.plane.heartbeat_edge_pointer_url = EDGE
    r.ap.heartbeat_now()
    assert r.poll(2) == [POINTER + ORIGIN] * 2, "asked at once, then after 30 seconds"
    r.down = []
    r.poll(2)
    assert r.reasons() == []
    assert r.poll() == [POINTER]


def test_failed_sync_now_calls_do_not_outlive_the_recovery(rig):
    r = rig()
    r.poll()
    r.down = ["/manifest"]
    for _ in range(3):
        r.ap.sync_now()
    assert r.reasons() == ["sync_failing"]
    r.down = []
    assert r.poll(2) == [POINTER + ORIGIN, POINTER]
    assert r.reasons() == []


def test_a_host_whose_heartbeats_are_refused_takes_the_pointer_and_its_withdrawal_from_the_manifest_answer(rig):
    r = rig(refusal={"status": 403, "code": "scope_missing"})
    assert r.poll(2) == [ORIGIN, POINTER]
    r.freeze()
    r.plane.pinned_pointer = 1
    r.poll()
    r.ap.heartbeat_now()
    r.poll()
    assert r.frozen()
    r.plane.pinned_pointer = None
    r.plane.edge_pointer_url = None
    r.clock += 300_000
    r.ap.heartbeat_now()
    assert r.poll(2) == [POINTER + ORIGIN, ORIGIN]
    assert r.logged("edge_pointer_withdrawn") == 1
    r.plane.edge_pointer_url = "http://edge.test/g/token/generation.json"
    assert r.poll(2) == [ORIGIN] * 2
    assert r.logged("edge_pointer_refused") == 1


def test_an_accepted_heartbeats_word_beats_the_manifest_answers_and_a_header_never_sent_withdraws_nothing(rig):
    assert rig(edge_url=None).poll(2) == [ORIGIN] * 2, "the manifest answer names one, the heartbeat does not"
    silent = rig(header=None)
    silent.down = ["/heartbeat"]
    silent.ap.heartbeat_now()
    assert silent.poll(2) == [POINTER + ORIGIN, POINTER]
    assert silent.logged("edge_pointer_withdrawn") == 0


def test_a_lagging_cdn_location_never_undoes_a_newer_hold(rig):
    r = rig(hold_at=3)
    r.poll()
    r.stick()
    lagging, r.edge_answer = r.edge_answer, None
    r.hold(0)
    r.poll()
    assert r.step() == 0
    r.edge_answer = lagging
    assert r.poll() == [POINTER + ORIGIN]
    assert r.step() == 0
    r.poll(3)
    assert r.step() == 0


def test_an_api_that_is_down_is_sync_failing_four_polls_after_the_heartbeat_that_failed_and_only_its_answer_ends_it(rig):
    r = rig()
    r.poll()
    r.down = ["/heartbeat", "/manifest"]
    r.ap.heartbeat_now()
    assert r.ap.healthz()["status"] == "ok", "one failed heartbeat is a bad minute"
    assert r.poll(4) == [POINTER + ORIGIN, POINTER + ORIGIN, POINTER, POINTER + ORIGIN]
    assert r.reasons() == ["sync_failing"]
    assert r.poll() == [POINTER]
    status = r.ap.status()
    assert (r.reasons(), status.last_sync_outcome, status.consecutive_sync_failures) == (["sync_failing"], "unavailable", 3), "a quiet poll is no word from the API"
    r.ap.heartbeat_now()
    r.ap.heartbeat_now()
    assert r.reasons() == ["sync_failing", "heartbeat_failing"]
    r.down = []
    r.ap.heartbeat_now()
    assert r.reasons() == ["sync_failing"], "the manifest has not answered yet"
    r.poll(10)
    assert r.ap.healthz()["status"] == "ok"
    assert r.ap.status().last_sync_outcome == "pointer_unchanged"


def test_a_manifest_api_that_fails_alone_is_sync_failing_after_its_first_failed_refresh_and_two_retries(rig):
    r = rig()
    r.poll()
    r.down = ["/manifest"]
    r.clock += 900_000
    r.poll(4)
    r.ap.heartbeat_now()
    assert r.reasons() == ["sync_failing"]


def test_a_heartbeat_that_names_neither_a_pointer_nor_a_generation_keeps_the_pointer(rig):
    r = rig()
    r.plane.heartbeat_edge_pointer_url = None
    r.plane.heartbeat_latest_generation = False
    r.ap.heartbeat_now()
    assert r.poll() == [POINTER]
    assert r.logged("edge_pointer_withdrawn") == 0


def test_a_due_refresh_counts_its_own_pass_not_one_that_ended_since(rig):
    r = rig()
    r.poll()
    r.down = ["/manifest"]
    r.clock += 900_000
    own = r.ap._sync

    def then_another_thread(*args, **kwargs):
        outcome = own(*args, **kwargs)
        r.ap._last_sync_outcome = "unchanged"
        return outcome

    r.ap._sync = then_another_thread
    assert r.poll() == [POINTER + ORIGIN]
    r.ap._sync = own
    assert r.poll() == [POINTER + ORIGIN], "its own pass failed, so it is retried"


def test_an_on_invoke_host_stays_on_the_origin(rig):
    r = rig(mode="on_invoke")
    before = len(r.requests)
    r.ap.invoke(lambda: None)
    assert not any("edge.test" in q.url for q in r.requests[before:])


ON_INVOKE_MINE = {"mode": "on_invoke", "edge_pointer_url": EDGE}
# A sync with a URL of your own reads the root document, then the pointer, and the manifest only when it moved.
QUIET, MOVED = [ORIGIN[0], *POINTER], [ORIGIN[0], *POINTER, ORIGIN[1]]


def test_an_on_invoke_host_with_its_own_url_asks_the_api_until_its_failures_end(rig):
    r = rig(**ON_INVOKE_MINE)
    assert r.sync(2) == [QUIET] * 2
    r.freeze()
    r.manifest_status = 503
    assert r.sync(3) == [MOVED, ORIGIN, ORIGIN], "the pointer's 304 never hides the pass that failed"
    assert r.reasons() == ["sync_failing"]
    r.manifest_status = None
    assert r.sync() == [ORIGIN]
    assert r.reasons() == [] and r.frozen()
    assert r.sync(2) == [QUIET] * 2


def test_an_on_invoke_host_with_its_own_url_asks_the_api_about_a_heartbeat_403_at_most_every_five_minutes(rig):
    r = rig(refusal={"status": 403, "code": "scope_missing"}, **ON_INVOKE_MINE)
    asked = []
    for _ in range(20):
        asked += r.sync()
        r.ap.heartbeat_now()
    assert [i for i, paths in enumerate(asked) if paths == ORIGIN] == [0, 10], "one question each five minutes"
    assert r.reasons() == []
    r.manifest_status = 403
    r.sync(10)
    assert sorted(r.reasons()) == ["heartbeat_refused", "sync_failing"]
    r.manifest_status = None
    r.sync()
    assert r.reasons() == []


@pytest.mark.parametrize("status", [503, 409, 401])
def test_a_manifest_that_fails_after_a_heartbeat_named_a_new_generation_is_retried_with_the_backoff(rig, status):
    r = rig()
    r.poll()
    r.plane.pinned_pointer = 1
    r.freeze()
    r.manifest_status = status
    r.ap.heartbeat_now()
    assert [i for i, paths in enumerate(r.poll(20)) if ORIGIN[1] in paths] == [0, 1, 3, 7, 15], "at once, then after 30 seconds, 1, 2 and 4 minutes"
    r.ap.heartbeat_now()
    assert r.logged("pointer_behind") == 1
    r.manifest_status = None
    assert r.poll() == [POINTER]
    r.ap.heartbeat_now()
    assert r.frozen(), "the first heartbeat the API answers lands it, whatever the backoff"
    r.poll(12)
    assert r.ap.healthz()["reasons"] == []


@pytest.mark.parametrize("mine", [False, True], ids=["resident", "on_invoke with its own URL"])
def test_a_heartbeat_403_while_a_pass_is_in_flight_still_sends_the_next_one_to_the_api(rig, mine):
    r = rig(**(ON_INVOKE_MINE if mine else {}))
    tick = r.sync if mine else r.poll
    tick()
    r.freeze()
    r.plane.heartbeat_refusal = {"status": 403, "code": "target_mismatch"}
    r.during = r.ap.heartbeat_now
    assert ORIGIN[1] in tick()[0]
    assert r.during is None
    r.manifest_status = 403
    assert tick()[0][-2:] == ORIGIN, "that pass was asked before the refusal, so it did not settle it"
    assert r.reasons() == ["heartbeat_refused"]


def test_a_generation_named_while_a_pass_is_in_flight_is_fetched_after_it(rig):
    r = rig()
    r.poll()
    r.plane.pinned_pointer = 1
    r.clock += 1_800_000
    beats = []

    def beat():
        r.freeze()
        beats.append(threading.Thread(target=r.ap.heartbeat_now))
        beats[0].start()
        deadline = time.monotonic() + 5
        while not r.logged("pointer_behind") and time.monotonic() < deadline:
            time.sleep(0.001)

    r.during = beat
    r.poll()
    beats[0].join(5)
    assert r.logged("pointer_behind") == 1
    r.poll()
    assert r.frozen()


# Every way a host runs, through an API outage: the passes it may make in an hour of ticks, one each 30 seconds
# (docs/change-notification.md › A resident host), and what makes the mode. An accepted heartbeat that names a generation
# this host lacks adds a pass of its own (once, on a host that polls no pointer).
SPACED, BEATS, EVERY_TICK = 20, 12, 120
MODES = {
    "resident, the server's pointer": (SPACED, {}),
    "resident, its own URL": (SPACED + BEATS, {"edge_pointer_url": EDGE, "promoted": True}),
    "resident, the pointer turned off": (EVERY_TICK, {"edge_pointer_url": False}),
    "resident, no pointer named": (EVERY_TICK, {"edge_url": None, "header": None}),
    "resident, the CDN stopped answering": (SPACED, {"cdn": "stopped"}),
    "resident, the CDN never answered": (EVERY_TICK, {"cdn": "never"}),
    "resident, CDN locations that disagree": (SPACED + BEATS, {"cdn": "split", "promoted": True}),
    "resident, heartbeats refused": (SPACED, {"refusal": {"status": 403, "code": "scope_missing"}, "edge_pointer_url": EDGE, "promoted": True}),
    "resident, heartbeats not answered": (SPACED, {"silent": True}),
    "resident, heartbeats name a newer generation": (SPACED + BEATS, {"promoted": True, "pinned": True}),
    "resident, a stored release to fetch again": (SPACED, {"unloaded": True}),
    "resident, a forced sync each tick": (EVERY_TICK, {"forced": True}),
    "on_invoke, no pointer": (EVERY_TICK, {"mode": "on_invoke", "forced": True}),
    "on_invoke, its own URL": (EVERY_TICK + 1, {**ON_INVOKE_MINE, "forced": True, "promoted": True}),
    "on_invoke, its own URL, heartbeats refused": (EVERY_TICK, {**ON_INVOKE_MINE, "forced": True, "promoted": True, "refusal": {"status": 403, "code": "scope_missing"}}),
}


@pytest.mark.parametrize("ticks", [1, 10, 120])
@pytest.mark.parametrize("mode", MODES)
def test_every_mode_stays_under_its_bound_in_an_outage_and_is_ok_at_the_first_answer(rig, mode, ticks):
    bound, options = MODES[mode]
    options = dict(options)
    cdn, silent, promoted, pinned, unloaded, forced = (options.pop(name, None) for name in ("cdn", "silent", "promoted", "pinned", "unloaded", "forced"))
    r = rig(**options)
    tick = r.sync if forced else r.poll

    def broken(_request):
        raise TimeoutError("connect timeout")

    if cdn == "never":
        r.edge_answer = broken
    tick(2)
    if cdn == "stopped":
        r.edge_answer = broken
    if pinned:
        r.plane.pinned_pointer = 1
    if promoted:
        r.plane.promote([r.slot])
    if cdn == "split":
        answers = itertools.count(1)
        r.edge_answer = lambda _request: HttpResponse(200, {}, json.dumps({"generation": 1 + next(answers) % 2}).encode())
    r.manifest_status = 503
    r.down = ["/heartbeat"] if silent else []
    for _ in range(3):
        r.ap.sync_now()
    if unloaded:
        r.ap._active = None
    before = len(r.requests)
    for i in range(ticks):
        tick()
        if i % 10 == 9:
            r.ap.heartbeat_now()
    asked = [urlsplit(q.url).path.rsplit("/", 1)[-1] for q in r.requests[before:] if q.url.startswith("https://api.test")]
    assert asked.count("manifest") <= bound and asked.count("root.json") <= bound, asked.count("manifest")
    assert "sync_failing" in r.reasons()
    r.manifest_status, r.down, before = None, [], len(r.requests)
    r.ap.heartbeat_now()
    for _ in range(11):
        if any(q.url.endswith("/manifest") for q in r.requests[before:]):
            break
        tick()
    assert len([q for q in r.requests[before:] if q.url.endswith("/manifest")]) == 1, "within the five minutes of the longest backoff"
    assert r.reasons() == []
