"""AIR-2610, owner rulings 2026-11-30. Parity with ``sdk-typescript/test/refusedDisables.test.ts``.

(a1) A lift takes effect only once its release is staged. A refused or unstaged release, or a sync pass with a payload
missing, contributes its disables and never a lift, on the sync path and the bundle path alike; the next pass that stages
the release applies the lift; the last verified release keeps serving throughout.

(b1) With ``persist_refused_disables`` (on by default since AIR-2631), those disables are kept in store.json (format 3) as the signed manifest and
re-verified against the trusted root at start: a restart keeps them, a tampered record is dropped and logged, and the
release in hand keeps serving. A format-2 store still loads.
"""
from __future__ import annotations

import json
import os
import shutil
import tempfile

import httpx
import pytest

from airprompter_agent.agent import AirPrompterAgent, RenderRefusedError, SyncOptions
from airprompter_agent.core.bundle.apbundle import DistributionKey
from airprompter_agent.core.bundle.hpke import generate_x25519_key_pair
from airprompter_agent.core.protocol.trust import public_jwk_of
from airprompter_agent.sync.store.slot_store import SlotStore

from .control_plane import FakeControlPlane, transport_of
from .test_apply_bundle import ReleaseTable, clock, puller

SCOPE = {"organizationId": "org_1", "agentId": "agt_1", "target": "prod"}
KW = {"organization_id": "org_1", "agent_id": "agt_1", "target": "prod"}


def disable(tag: str) -> dict:
    return {"kind": "disable", "scope": "slot", "tag": tag, "issuedAt": "2026-11-30T10:00:00Z"}


def _no_network(request: httpx.Request) -> httpx.Response:
    raise httpx.ConnectError("offline", request=request)


def release(plane: FakeControlPlane, version: int = 1) -> list[dict]:
    return [plane.slot(tag="support.reply", text=f"Reply v{version}.", version_id=f"ver_r{version}"), plane.slot(tag="support.triage", text=f"Triage v{version}.", version_id=f"ver_t{version}")]


def start(plane: FakeControlPlane, directory: str, **extra) -> AirPrompterAgent:
    options = {**KW, "api_key": plane.api_key, "base_url": "https://api.test", "state_dir": directory, "root": {"pinned": public_jwk_of(plane.root_key)}, "sync": SyncOptions(mode="resident", poll_seconds=3600, root_url="https://edge.test/roots/prod/root.json"), "transport": plane.transport(), **extra}
    return AirPrompterAgent.start(**options)


def is_disabled(ap: AirPrompterAgent, tag: str) -> bool:
    try:
        ap.prompt(tag).render()
        return False
    except RenderRefusedError as error:
        assert error.reason == "disabled"
        return True


def store_path(directory: str) -> str:
    return os.path.join(SlotStore.path(state_dir=directory, agent_id=SCOPE["agentId"], target=SCOPE["target"]), "store.json")


def read_store(directory: str) -> dict:
    with open(store_path(directory), encoding="utf-8") as f:
        return json.load(f)


def promote_without_payloads(plane: FakeControlPlane, version: int, directives: list):
    """Promote a release whose new payloads the plane will not serve: the sync pass refuses it with payload_missing."""
    slots = release(plane, version)
    held = {slot["contentHash"]: plane.payloads.pop(slot["contentHash"]) for slot in slots}
    plane.promote(slots, directives=directives)
    return lambda: plane.payloads.update(held)


@pytest.fixture
def state_dir():
    path = tempfile.mkdtemp(prefix="ap-refused-disables-")
    yield path
    shutil.rmtree(path, ignore_errors=True)


def test_sync_a_refused_release_carrying_a_lift_does_not_lift_until_the_next_pass_stages_it(state_dir):
    plane = FakeControlPlane(SCOPE)
    plane.promote(release(plane, 1), directives=[disable("support.reply")])
    events: list[dict] = []
    ap = start(plane, state_dir, logger=events.append)
    try:
        assert ap.generation == 1 and ap.status().disabled["slots"] == ["support.reply"]
        restore = promote_without_payloads(plane, 2, [])
        ap.sync_now()
        assert ap.status().last_refusal == "payload_missing"
        assert ap.generation == 1, "the last verified release keeps serving"
        assert ap.status().disabled["slots"] == ["support.reply"], "a release never staged lifts nothing"
        assert is_disabled(ap, "support.reply")
        assert ap.prompt("support.triage").render().text == "Triage v1.", "the rest serves"
        assert not any(e.get("event") == "disable_lifted" for e in events), events
        restore()
        ap.sync_now()
        assert ap.generation == 2
        assert ap.status().disabled["slots"] == []
        assert ap.prompt("support.reply").render().text == "Reply v2."
    finally:
        ap.stop()


def test_sync_a_refused_releases_disables_still_apply(state_dir):
    plane = FakeControlPlane(SCOPE)
    plane.promote(release(plane, 1))
    ap = start(plane, state_dir)
    try:
        promote_without_payloads(plane, 2, [disable("support.triage")])
        ap.sync_now()
        assert ap.generation == 1
        assert ap.status().disabled["slots"] == ["support.triage"], "a Freeze rides a release the host cannot take"
        assert ap.prompt("support.reply").render().text == "Reply v1.", "serving continues"
        plane.promote(release(plane, 1), directives=[disable("support.reply")], required_capabilities=["capability_from_the_future"])
        ap.sync_now()
        assert ap.status().last_refusal == "protocol_unsupported"
        assert ap.status().disabled["slots"] == ["support.reply"]
        assert ap.prompt("support.triage").render().text == "Triage v1."
    finally:
        ap.stop()


def test_sync_a_release_staged_under_unlock_required_lifts_once_staged(state_dir):
    plane = FakeControlPlane(SCOPE)
    plane.promote(release(plane, 1), directives=[disable("support.reply")], apply_policy="unlock_required")
    ap = start(plane, state_dir)
    try:
        ap.unlock()
        assert ap.generation == 1 and ap.status().disabled["slots"] == ["support.reply"]
        plane.promote(release(plane, 2), directives=[], apply_policy="unlock_required")
        ap.sync_now()
        assert ap.status().staged_generation == 2 and ap.generation == 1
        assert ap.status().disabled["slots"] == [], "staged is staged: the lift stands"
    finally:
        ap.stop()


def test_persisted_a_restart_during_the_outage_keeps_the_disable_until_a_release_supersedes_it(state_dir):
    plane = FakeControlPlane(SCOPE)
    plane.promote(release(plane, 1))
    first = start(plane, state_dir)
    assert read_store(state_dir)["version"] == 2, "a store with nothing only format 3 can say is format 2"
    restore = promote_without_payloads(plane, 2, [disable("support.reply")])
    first.sync_now()
    assert first.status().disabled["slots"] == ["support.reply"]
    kept = read_store(state_dir)
    assert kept["version"] == 3 and kept["refusedDisables"]["manifest"]["payload"]["generation"] == 2
    first.stop()

    events: list[dict] = []
    offline = start(plane, state_dir, transport=transport_of(_no_network), logger=events.append)
    try:
        assert offline.generation == 1, "serving the last verified release"
        assert offline.status().disabled["slots"] == ["support.reply"], "the restart keeps the disable"
        assert is_disabled(offline, "support.reply")
        assert offline.prompt("support.triage").render().text == "Triage v1."
        assert any(e.get("event") == "refused_disables_restored" and e.get("generation") == 2 for e in events), events
    finally:
        offline.stop()

    restore()
    online = start(plane, state_dir)
    try:
        online.sync_now()
        assert online.generation == 2
        assert online.status().disabled["slots"] == ["support.reply"], "generation 2's own disable"
        assert "refusedDisables" not in read_store(state_dir) and read_store(state_dir)["version"] == 2
    finally:
        online.stop()


def test_persisted_a_tampered_record_is_rejected_at_start_and_logged_while_the_release_serves(state_dir):
    plane = FakeControlPlane(SCOPE)
    plane.promote(release(plane, 1))
    first = start(plane, state_dir)
    promote_without_payloads(plane, 2, [disable("support.reply")])
    first.sync_now()
    first.stop()

    tampered = read_store(state_dir)
    tampered["refusedDisables"]["manifest"]["payload"]["directives"] = [disable("support.triage")]
    with open(store_path(state_dir), "w", encoding="utf-8") as f:
        json.dump(tampered, f, indent=2)
    events: list[dict] = []
    ap = start(plane, state_dir, transport=transport_of(_no_network), logger=events.append)
    try:
        assert ap.generation == 1
        assert ap.status().disabled["slots"] == [], "nothing from a record that does not verify"
        assert ap.prompt("support.triage").render().text == "Triage v1."
        assert ap.prompt("support.reply").render().text == "Reply v1."
        rejected = next(e for e in events if e.get("event") == "refused_disables_rejected")
        assert rejected["reason"] == "signature_invalid" and rejected["generation"] == 2
        assert "refusedDisables" not in read_store(state_dir) and read_store(state_dir)["version"] == 2
    finally:
        ap.stop()

    # A record signed for another agent is rejected as such.
    other = FakeControlPlane({**SCOPE, "agentId": "agt_other"})
    other.signing_key = plane.signing_key
    foreign = other.promote([other.slot(tag="support.reply", text="x")], directives=[disable("support.reply")], generation=7)
    current = read_store(state_dir)
    with open(store_path(state_dir), "w", encoding="utf-8") as f:
        json.dump({**current, "version": 3, "refusedDisables": {"manifest": foreign, "recordedAt": "2026-11-30T10:00:00Z"}}, f, indent=2)
    again: list[dict] = []
    ap2 = start(plane, state_dir, transport=transport_of(_no_network), logger=again.append)
    try:
        assert ap2.status().disabled["slots"] == []
        assert next(e for e in again if e.get("event") == "refused_disables_rejected")["reason"] == "scope_mismatch"
    finally:
        ap2.stop()


def test_persisted_by_default_air_2631_a_restart_during_the_outage_keeps_the_disable(state_dir):
    plane = FakeControlPlane(SCOPE)
    plane.promote(release(plane, 1))
    first = start(plane, state_dir)
    promote_without_payloads(plane, 2, [disable("support.reply")])
    first.sync_now()
    first.stop()
    assert read_store(state_dir)["version"] == 3, "the default writes the record"
    assert read_store(state_dir)["refusedDisables"]["manifest"]["payload"]["generation"] == 2
    events: list = []
    offline = start(plane, state_dir, transport=transport_of(_no_network), logger=events.append)
    try:
        assert offline.generation == 1
        assert offline.status().disabled["slots"] == ["support.reply"], "the restart keeps the disable with no option set"
        assert any(e.get("event") == "refused_disables_restored" and e.get("generation") == 2 for e in events), events
    finally:
        offline.stop()


def test_persisted_with_the_option_false_nothing_is_written_and_a_record_left_by_a_writer_is_honoured(state_dir):
    plane = FakeControlPlane(SCOPE)
    plane.promote(release(plane, 1))
    ap = start(plane, state_dir, persist_refused_disables=False)
    promote_without_payloads(plane, 2, [disable("support.reply")])
    ap.sync_now()
    assert ap.status().disabled["slots"] == ["support.reply"]
    assert read_store(state_dir)["version"] == 2 and "refusedDisables" not in read_store(state_dir)
    ap.stop()

    with_record = tempfile.mkdtemp(prefix="ap-refused-disables-")
    try:
        recorder = start(plane, with_record)
        recorder.sync_now()
        recorder.stop()
        assert read_store(with_record)["version"] == 3
        reader = start(plane, with_record, transport=transport_of(_no_network), persist_refused_disables=False)
        assert reader.status().disabled["slots"] == ["support.reply"], "a reader honours the record whatever its own option"
        reader.stop()
        assert read_store(with_record)["version"] == 3, "turning the option off does not drop a kept record"

        # Online with False: a sync pass that sees the same refused generation 2 again leaves the record alone.
        online = start(plane, with_record, persist_refused_disables=False)
        online.sync_now()
        assert online.generation != 2, "generation 2 is still refused"
        online.stop()
        kept = read_store(with_record)
        assert kept["version"] == 3, "the same refused release seen again keeps the record"
        assert kept["refusedDisables"]["manifest"]["payload"]["generation"] == 2
        offline_again = start(plane, with_record, transport=transport_of(_no_network), persist_refused_disables=False)
        assert offline_again.status().disabled["slots"] == ["support.reply"], "an offline restart after that sync keeps the Freeze"
        offline_again.stop()

        # A newer refused release with a disable replaces the record under False (documented): cleared, not rewritten.
        promote_without_payloads(plane, 3, [disable("support.triage")])
        newer = start(plane, with_record, persist_refused_disables=False)
        newer.sync_now()
        assert newer.status().disabled["slots"] == ["support.triage"], "generation 3's disable stands in memory"
        newer.stop()
        assert read_store(with_record)["version"] == 2 and "refusedDisables" not in read_store(with_record)
        after_newer = start(plane, with_record, transport=transport_of(_no_network), persist_refused_disables=False)
        assert after_newer.status().disabled["slots"] == [], "with False, nothing of generation 3 is kept across an offline restart"
        after_newer.stop()
    finally:
        shutil.rmtree(with_record, ignore_errors=True)


def test_bundle_a_bundle_refused_at_the_stage_contributes_its_disables_never_its_lift(state_dir):
    plane = FakeControlPlane(SCOPE)
    plane.promote(release(plane, 1), directives=[disable("support.reply")])
    fleet = generate_x25519_key_pair()
    key = DistributionKey(fleet.private_key, fleet.public_raw)
    table = ReleaseTable()
    pull = puller(plane, table, fleet.public_raw)
    pull()
    ap = AirPrompterAgent.start(**KW, now=clock, state_dir=state_dir, root={"pinned": public_jwk_of(plane.root_key)}, transport=transport_of(_no_network), distribution_key=key, vendored_bundle={"bundle": json.loads(table.newest()["bundle"])})
    try:
        assert ap.status().disabled["slots"] == ["support.reply"]
        stage = ap._store.stage

        def refuse(**_kwargs):
            raise OSError("ENOSPC: no space left on device")

        ap._store.stage = refuse
        plane.promote(release(plane, 2), directives=[disable("support.triage")])
        pull()
        assert ap.apply_bundle(table.newest()["bundle"])["outcome"] == "refused"
        assert ap.generation == 1, "serving generation 1 throughout"
        assert ap.status().disabled["slots"] == ["support.reply", "support.triage"], "the new disable lands; the lift does not"
        assert is_disabled(ap, "support.reply")

        ap._store.stage = stage
        assert ap.apply_bundle(table.newest()["bundle"])["outcome"] == "activated"
        assert ap.generation == 2
        assert ap.status().disabled["slots"] == ["support.triage"], "staged: the lift lands with it"
        assert ap.prompt("support.reply").render().text == "Reply v2."
    finally:
        ap.stop()
