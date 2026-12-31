"""Rollout holds (protocol 0.4.2, AIR-2251): a hold-gated plan waits at each step until AirPrompter clears it. Parity with
``sdk-typescript/test/rolloutHold.test.ts``: the protocol's vectors (``live-step.json``, ``ramp.json › holds``), then a
real agent over the fake control plane with a fake clock — each carrier (edge pointer, ``x-agent-holds``, the datastore
edge record), the one merge in ``agent.py``, the local switch, and a run in flight keeping its pin across a clear."""
from __future__ import annotations

import json
import os
import shutil
import tempfile
from typing import Any, Optional

import httpx
import pytest

from airprompter_agent.agent import AgentStartError, AirPrompterAgent, DistributionKey
from airprompter_agent.core._util import iso_ms, now_ms
from airprompter_agent.core.bundle.hpke import generate_x25519_key_pair
from airprompter_agent.core.control.client import SyncClient, holds_header
from airprompter_agent.core.protocol import SUPPORTED_CAPABILITIES, HoldObservation, datastore_hold_observation, held_ramp_step, live_ramp_step, newer_hold_observation, parse_rollout_holds
from airprompter_agent.core.protocol.trust import public_jwk_of, release_digest, trusted_root_from_pinned_key
from airprompter_agent.core._util import instant
from airprompter_agent.runtime.run import Approved
from airprompter_agent.sync import MemoryReleaseDatastore, ReleaseKey, pull_to_datastore

from .control_plane import FakeControlPlane, transport_of

VECTORS = os.path.join(os.path.dirname(__file__), "..", "..", "protocol", "vectors")


def _vectors(name: str) -> Any:
    with open(os.path.join(VECTORS, name), encoding="utf-8") as f:
        return json.load(f)


def test_live_step_vectors_agree():
    cases = _vectors("live-step.json")["cases"]
    assert len(cases) >= 12
    for case in cases:
        assert live_ramp_step(case["plan"], at=case["at"], at_step_index=case["atStepIndex"]) == case["expected"], case["name"]


def test_ramp_hold_vectors_the_newest_valid_read_then_held_ramp_step():
    for case in _vectors("ramp.json")["holds"]:
        now = instant(case["now"])
        observation: Optional[HoldObservation] = None
        for read in case["reads"]:
            if read["carrier"] == "datastore":
                next_read = datastore_hold_observation({"holds": read["holds"], "holdsFetchedAt": read["readAt"]}, now_ms=now, lease_seconds=case["leaseSeconds"])
            else:
                next_read = HoldObservation(holds=tuple(parse_rollout_holds(read["holds"]) or ()), read_at_ms=instant(read["readAt"]))
            observation = newer_hold_observation(observation, next_read, now)
        for experiment in case["experiments"]:
            held = held_ramp_step(experiment=experiment, now_ms=now, observation=observation, auto_advance=case["localAutoAdvance"], last_index=case["lastSteps"].get(experiment["experimentId"]))
            assert {"step": held.step, "weightBps": held.weight_bps} == case["expected"][experiment["experimentId"]], f"{case['name']} ({experiment['experimentId']})"


def test_holds_on_the_wire():
    assert holds_header('[{"experimentId":"exp_a","atStepIndex":2}]') == [{"experimentId": "exp_a", "atStepIndex": 2}]
    assert holds_header(None) is None
    assert holds_header("not json") is None
    assert holds_header('[{"experimentId":"exp_a","atStepIndex":8}]') is None, "past the eighth step"
    assert holds_header('[{"experimentId":"exp_a","atStepIndex":true}]') is None
    assert parse_rollout_holds([{"experimentId": "exp_a", "atStepIndex": 3}, {"experimentId": "exp_a", "atStepIndex": 1}]) == [{"experimentId": "exp_a", "atStepIndex": 1}]
    assert "rollout_hold" in SUPPORTED_CAPABILITIES
    newer = HoldObservation(holds=(), read_at_ms=2)
    assert newer_hold_observation(newer, HoldObservation(holds=({"experimentId": "x", "atStepIndex": 3},), read_at_ms=1), 10) is newer, "an older read never replaces a newer one"
    assert newer_hold_observation(newer, HoldObservation(holds=({"experimentId": "x", "atStepIndex": 3},), read_at_ms=11), 10) is newer, "a read stamped after now is not a read yet"
    assert parse_rollout_holds([{"experimentId": "exp_a", "atStepIndex": 1.0}]) == [{"experimentId": "exp_a", "atStepIndex": 1}], "1.0 is the integer 1, as in JavaScript"
    assert datastore_hold_observation({"holds": [], "holdsFetchedAt": "2026-11-01"}, now_ms=instant("2026-11-02T00:00:00Z"), lease_seconds=999999) is None, "holdsFetchedAt is an RFC 3339 instant"


SCOPE = {"organizationId": "org_1", "agentId": "agt_hold", "target": "prod"}
TAG = "support.reply"
TAG_B = "support.triage"
H = 3_600_000


class Fixture:
    def __init__(self) -> None:
        self.plane = FakeControlPlane(SCOPE)
        # The fake plane signs with the real clock, so the plan starts at the next whole hour from now.
        self.t0 = float(now_ms() // H * H + H)
        self.clock = [self.t0]
        self.plane.now = lambda: self.clock[0]
        self.net_up = True
        self.dirs: list[str] = []
        self.agents: list[AirPrompterAgent] = []
        base = self.plane.httpx_transport()

        def handler(request: httpx.Request) -> httpx.Response:
            if not self.net_up:
                raise httpx.ConnectError("connect ECONNREFUSED", request=request)
            return base.handle_request(request)

        self.transport = transport_of(handler)

    @property
    def plan(self) -> list[dict[str, Any]]:
        """Steps at +1 h, +2 h, +4 h and +8 h: 10 %, 25 %, 50 %, 100 % on the candidate."""
        return [{"notBefore": iso_ms(self.t0 + hours * H), "weightBps": weights} for hours, weights in ((1, [9000, 1000]), (2, [7500, 2500]), (4, [5000, 5000]), (8, [0, 10000]))]

    def at(self, hours: float) -> None:
        self.clock[0] = self.t0 + hours * H

    def start(self, **extra: Any) -> AirPrompterAgent:
        state_dir = tempfile.mkdtemp(prefix="ap-hold-")
        self.dirs.append(state_dir)
        options: dict[str, Any] = {
            "organization_id": "org_1", "agent_id": SCOPE["agentId"], "target": SCOPE["target"], "api_key": self.plane.api_key, "base_url": "https://api.test",
            "state_dir": state_dir, "root": {"pinned": public_jwk_of(self.plane.root_key)},
            "sync": {"mode": "resident", "poll_seconds": 3600, "root_url": "https://edge.test/roots/prod/root.json"},
            "transport": self.transport, "telemetry": {"sink": "memory"}, "now": lambda: self.clock[0],
            **extra,
        }
        agent = AirPrompterAgent.start(**options)
        self.agents.append(agent)
        return agent

    def slot(self, tag: str, text: str, version_id: str) -> dict[str, Any]:
        return self.plane.slot(tag=tag, text=text, version_id=version_id, model="gpt", variables=[])

    def experiment(self, experiment_id: str, control: dict, candidate: dict, base: Optional[str] = None, **flags: Any) -> dict[str, Any]:
        return {
            "experimentId": experiment_id, "tag": control["tag"], "salt": "AAECAwQFBgcICQoLDA0ODw", "subjectKey": "request",
            "arms": [
                {"arm": "control", "weightBps": 10000, "releaseDigest": base or release_digest([control]), "overrides": []},
                {"arm": "candidate", "weightBps": 0, "releaseDigest": release_digest([candidate]), "overrides": [candidate]},
            ],
            "ramp": self.plan, **(flags if flags else {"autoAdvance": True, "holdGated": True}),
        }

    def promote_gated(self, **flags: Any) -> None:
        a, b = self.slot(TAG, "Version A", "ver_a"), self.slot(TAG, "Version B", "ver_b")
        self.plane.promote([a], required_capabilities=["rollout_hold"], experiments=[self.experiment("exp_a", a, b, **flags)])

    @staticmethod
    def step(ap: AirPrompterAgent, experiment_id: str = "exp_a") -> int:
        return next(entry for entry in ap.status().ramps if entry["experimentId"] == experiment_id)["step"]

    @staticmethod
    def share(ap: AirPrompterAgent) -> float:
        subjects = [f"user-{i}" for i in range(400)]
        return sum(1 for s in subjects if ap.prompt(TAG, subject=s).render().arm == "candidate") / len(subjects)


@pytest.fixture
def fx():
    fixture = Fixture()
    yield fixture
    for agent in fixture.agents:
        try:
            agent.stop()
        except Exception:  # noqa: BLE001 — a test that stopped it already
            pass
    for path in fixture.dirs:
        shutil.rmtree(path, ignore_errors=True)


def test_with_no_clear_at_all_no_host_on_a_hold_gated_plan_ever_leaves_step_0(fx):
    fx.promote_gated()
    ap = fx.start()
    for hour in range(1, 13):
        fx.at(hour + 1 / 60)
        if hour == 6:
            fx.plane.set_holds([{"experimentId": "exp_a", "atStepIndex": 0}])
        ap.sync_now()
        assert fx.step(ap) == 0, f"hour {hour}"
    assert 0.04 < fx.share(ap) < 0.17
    assert ap.heartbeat_body()["capabilities"] == ["rollout_hold", "run_split", "scenario_input", "scenario_repeats", "segment_rules", "segments", "variable_details", "variant_rules"]


def test_a_host_steps_only_on_a_read_after_the_boundary_and_never_past_the_signed_plan(fx):
    fx.promote_gated()
    ap = fx.start()
    fx.at(1.5)
    fx.plane.set_holds([{"experimentId": "exp_a", "atStepIndex": 1}])
    ap.sync_now()
    assert fx.step(ap) == 0, "cleared to 1, read before step 1's boundary"
    fx.at(3)
    assert fx.step(ap) == 0, "the boundary passed and nothing was read after it"
    ap.sync_now()  # the pointer's 304: its holds read again, now
    assert fx.step(ap) == 1
    assert 0.17 < fx.share(ap) < 0.33
    fx.at(5)
    ap.sync_now()
    assert fx.step(ap) == 1, "two boundaries passed, one cleared: one step up"
    fx.plane.set_holds([{"experimentId": "exp_a", "atStepIndex": 7}])
    ap.sync_now()
    assert fx.step(ap) == 2
    fx.at(9)
    assert fx.step(ap) == 2
    ap.sync_now()
    assert fx.step(ap) == 3
    assert fx.share(ap) == 1
    fx.plane.set_holds([{"experimentId": "exp_a", "atStepIndex": 1}])
    ap.sync_now()
    assert fx.step(ap) == 1, "a re-hold brings the next run back down"


def test_a_stale_or_missing_read_stops_the_step(fx):
    fx.promote_gated()
    ap = fx.start()
    fx.at(2.5)
    fx.plane.set_holds([{"experimentId": "exp_a", "atStepIndex": 3}])
    ap.sync_now()
    assert fx.step(ap) == 1
    fx.net_up = False
    fx.at(10)
    ap.sync_now()
    assert ap.status().last_sync_outcome == "unavailable"
    assert fx.step(ap) == 1, "silence moves nothing"


def test_the_local_auto_advance_off_switch(fx):
    fx.promote_gated()
    fx.plane.set_holds([{"experimentId": "exp_a", "atStepIndex": 3}])
    ap = fx.start(auto_advance="off")
    for hour in (1.5, 3, 9):
        fx.at(hour)
        ap.sync_now()
        assert fx.step(ap) == -1
        assert ap.status().ramps[0]["nextStepAt"] is None
    assert fx.share(ap) == 0, "the arms say 0 % on the candidate"
    with pytest.raises(AgentStartError) as refused:
        fx.start(auto_advance="sometimes")
    assert refused.value.code == "invalid_options"


def test_switching_off_freezes_a_host_at_the_step_it_serves(fx):
    fx.promote_gated()
    ap = fx.start()
    fx.at(4.5)
    fx.plane.set_holds([{"experimentId": "exp_a", "atStepIndex": 3}])
    ap.sync_now()
    assert fx.step(ap) == 2
    ap.set_auto_advance("off")
    fx.at(9)
    ap.sync_now()
    assert fx.step(ap) == 2, "never dropped back, never walked on"
    assert ap.status().ramps[0]["nextStepAt"] is None
    ap.set_auto_advance("on")
    ap.sync_now()
    assert fx.step(ap) == 3, "on again: it walks from there"
    with pytest.raises(AgentStartError):
        ap.set_auto_advance("sometimes")


def test_autoadvance_false_is_not_walked_and_a_plan_not_hold_gated_walks_on_the_clock(fx):
    fx.promote_gated(autoAdvance=False, holdGated=True)
    ap = fx.start()
    fx.at(9)
    ap.sync_now()
    assert fx.step(ap) == -1
    timed = Fixture()
    try:
        timed.promote_gated(holdGated=False)
        host = timed.start()
        timed.at(5)
        assert timed.step(host) == 2, "no holds asked for: the clock"
        host.stop()
    finally:
        for path in timed.dirs:
            shutil.rmtree(path, ignore_errors=True)


def test_holds_delivered_only_by_the_manifest_header(fx):
    fx.plane.edge_pointer_url = None
    fx.plane.holds_carriers = {"pointer": False, "header": True}
    fx.promote_gated()
    ap = fx.start()
    fx.at(4.5)
    fx.plane.set_holds([{"experimentId": "exp_a", "atStepIndex": 2}])
    ap.sync_now()
    assert ap.status().last_sync_outcome == "unchanged"
    assert fx.step(ap) == 2


def test_two_experiments_on_one_target_are_held_independently(fx):
    a, b = fx.slot(TAG, "A", "ver_a"), fx.slot(TAG, "B", "ver_b")
    c, d = fx.slot(TAG_B, "C", "ver_c"), fx.slot(TAG_B, "D", "ver_d")
    base = release_digest(sorted([a, c], key=lambda slot: slot["tag"]))
    fx.plane.promote([a, c], required_capabilities=["rollout_hold"], experiments=[fx.experiment("exp_a", a, b, base), fx.experiment("exp_b", c, d, base)])
    ap = fx.start()
    fx.at(9)
    fx.plane.set_holds([{"experimentId": "exp_a", "atStepIndex": 0}, {"experimentId": "exp_b", "atStepIndex": 3}])
    ap.sync_now()
    assert (fx.step(ap, "exp_a"), fx.step(ap, "exp_b")) == (0, 3)
    fx.plane.set_holds([{"experimentId": "exp_a", "atStepIndex": 1}])
    ap.sync_now()
    assert (fx.step(ap, "exp_a"), fx.step(ap, "exp_b")) == (1, 3), "a read with no entry for exp_b keeps it where it was"


def test_a_run_in_progress_keeps_its_pin_across_a_clear_and_the_next_run_uses_the_new_step(fx):
    fx.promote_gated()
    ap = fx.start()
    fx.at(9)
    fx.plane.set_holds([{"experimentId": "exp_a", "atStepIndex": 0}])
    ap.sync_now()
    subject = next(s for s in (f"user-{i}" for i in range(50)) if ap.prompt(TAG, subject=s).render().arm == "control")
    run = ap.open_run(subject=subject)
    first = run.place(TAG)
    assert isinstance(first, Approved) and first.instructions == "Version A"
    fx.plane.set_holds([{"experimentId": "exp_a", "atStepIndex": 3}])
    ap.sync_now()
    assert run.place(TAG) == first, "the step is read once per run, at the slot's first place"
    run.end()
    with ap.run(subject=subject) as next_run:
        placed = next_run.place(TAG)
    assert isinstance(placed, Approved) and placed.instructions == "Version B"


def test_a_min_runs_per_step_window_is_reached_by_100_runs_not_by_100_model_calls(fx):
    fx.promote_gated()
    ap = fx.start()
    fx.at(1.5)
    usage = {"input": 1, "cached_input": 0, "output": 1, "source": "reported"}
    for i in range(100):
        with ap.run(subject=f"user-{i}") as run:
            run.place(TAG)
            for _ in range(3):
                run.record_model_call(TAG, model="gpt", latency_ms=1, usage=usage)
    with ap.run(subject="busy") as run:
        run.place(TAG)
        for _ in range(100):
            run.record_model_call(TAG, model="gpt", latency_ms=1, usage=usage)
    ap.spool.close_windows(fx.clock[0] + 120_000)
    rows = [row for row in ap.drain_memory_sink() if row.get("type") == "window"]
    assert (sum(row["count"] for row in rows), sum(row["modelCalls"] for row in rows)) == (101, 400)


def test_datastore_holds_count_at_holds_fetched_at_expire_after_the_lease_and_an_older_read_never_replaces_a_newer_one(fx):
    fx.promote_gated()
    fleet = generate_x25519_key_pair()
    key = DistributionKey(fleet.private_key, fleet.public_raw)
    datastore = MemoryReleaseDatastore()
    client = SyncClient(base_url="https://api.test", agent_id=SCOPE["agentId"], target=SCOPE["target"], api_key=fx.plane.api_key, transport=fx.plane.transport())
    trusted_root = trusted_root_from_pinned_key(purpose="platform", environment="prod", pinned_root=public_jwk_of(fx.plane.root_key))
    edge = httpx.Client(transport=fx.plane.httpx_transport())
    global_key = ReleaseKey(SCOPE["organizationId"], SCOPE["agentId"], SCOPE["target"], None)

    def pull():
        return pull_to_datastore(datastore=datastore, client=client, scope=SCOPE, trusted_root=trusted_root, fetch_root=lambda: edge.get("https://edge.test/roots/prod/root.json").json(), now=lambda: iso_ms(fx.clock[0]), distribution_public_key=fleet.public_raw)

    def no_network(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("no network", request=request)

    def runtime() -> AirPrompterAgent:
        state_dir = tempfile.mkdtemp(prefix="ap-hold-ds-")
        fx.dirs.append(state_dir)
        agent = AirPrompterAgent.start(organization_id="org_1", agent_id=SCOPE["agentId"], target=SCOPE["target"], state_dir=state_dir, root={"pinned": public_jwk_of(fx.plane.root_key)}, transport=transport_of(no_network), distribution_key=key, datastore={"store": datastore}, telemetry={"sink": "memory"}, now=lambda: fx.clock[0])
        fx.agents.append(agent)
        return agent

    fx.at(4.5)
    fx.plane.set_holds([{"experimentId": "exp_a", "atStepIndex": 3}])
    assert pull().status == "ok"
    stored = datastore.edge(global_key)
    assert stored is not None and (stored.holds, stored.holds_fetched_at) == ([{"experimentId": "exp_a", "atStepIndex": 3}], iso_ms(fx.t0 + 4.5 * H))
    fx.at(5)
    ap = runtime()
    assert fx.step(ap) == 2, "read at holdsFetchedAt"
    fx.at(9)
    ap.hydrate()
    assert fx.step(ap) == 2, "fetched before step 3's boundary: stays"

    fx.at(6)
    fresh = runtime()
    assert fx.step(fresh) == 0, "past the lease (3600 s) a fresh host takes no read from them"
    assert pull().status == "unchanged"
    assert datastore.edge(global_key).holds_fetched_at == iso_ms(fx.t0 + 6 * H), "the pointer's 304 re-reads the holds"
    fresh.hydrate()
    assert fx.step(fresh) == 2

    fx.at(9)
    fx.plane.set_holds([{"experimentId": "exp_a", "atStepIndex": 0}])
    assert pull().status == "unchanged"  # the datastore: hold 0, fetched at 9 h
    fx.plane.set_holds([{"experimentId": "exp_a", "atStepIndex": 3}])
    fx.at(9.5)
    both = fx.start(distribution_key=key, datastore={"store": datastore})
    both.sync_now()
    assert fx.step(both) == 3, "the pointer read at 9.5 h"
    both.hydrate()
    assert fx.step(both) == 3, "the datastore's read at 9 h is older and never replaces it"

    fx.at(10)
    fx.plane.set_holds(None)
    assert pull().status == "unchanged"
    cleared = datastore.edge(global_key)
    assert (cleared.holds, cleared.holds_fetched_at) == ([], iso_ms(fx.t0 + 10 * H)), "a pointer that stops carrying holds holds nothing"
