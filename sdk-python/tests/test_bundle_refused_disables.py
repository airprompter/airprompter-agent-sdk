"""AIR-2610 follow-ups (2026-11-30). Parity with ``sdk-typescript/test/bundleRefusedDisables.test.ts``.

(a) A bundle this host holds back or refuses as expired still carries a Freeze: its disables stand when its envelope
verifies against this host's own trusted root, exactly as on a sync pass, and never its lifts. A bundle whose envelope
does not verify (a rogue signing key) contributes nothing.

(b) A ``store.stage`` that fails after it cleared the staged slot's payloads leaves a staged release that cannot load at
restart; the disables of the manifest still in that slot stand at start when its envelope verifies.
"""
from __future__ import annotations

import json
import shutil
import tempfile
from datetime import datetime, timezone

import httpx
import pytest

from airprompter_agent.agent import AirPrompterAgent
from airprompter_agent.core._util import b64url_encode
from airprompter_agent.core.bundle.apbundle import DistributionKey, create_encrypted_bundle
from airprompter_agent.core.bundle.hpke import generate_x25519_key_pair
from airprompter_agent.core.protocol.trust import public_jwk_of
from airprompter_agent.sync.store import slot_store

from .control_plane import FakeControlPlane, transport_of

SCOPE = {"organizationId": "org_1", "agentId": "agt_bundle", "target": "prod"}
KW = {"organization_id": "org_1", "agent_id": "agt_bundle", "target": "prod"}


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def disable(tag: str) -> dict:
    return {"kind": "disable", "scope": "slot", "tag": tag, "issuedAt": _now()}


def _no_network(request: httpx.Request) -> httpx.Response:
    raise httpx.ConnectError("offline", request=request)


def bundle_of(plane: FakeControlPlane, manifest: dict, public_raw: bytes, not_after: str = "2099-01-01T00:00:00Z") -> str:
    contents = {"createdAt": _now(), "notAfter": not_after, "manifest": manifest, "keySet": plane.root, "payloads": [{"contentHash": h, "byteLength": len(b), "bytes": b64url_encode(b)} for h, b in plane.payloads.items()]}
    return json.dumps(create_encrypted_bundle(contents, public_raw))


def release(plane: FakeControlPlane, version: int) -> list[dict]:
    return [plane.slot(tag="support.reply", text=f"Reply v{version}.", version_id=f"ver_r{version}"), plane.slot(tag="support.triage", text=f"Triage v{version}.", version_id=f"ver_t{version}")]


@pytest.fixture
def state_dir():
    directory = tempfile.mkdtemp(prefix="ap-bundle-disables-")
    yield directory
    shutil.rmtree(directory, ignore_errors=True)


def boot(plane: FakeControlPlane, state_dir: str, key: DistributionKey, first: str, **extra) -> AirPrompterAgent:
    return AirPrompterAgent.start(**KW, state_dir=state_dir, root={"pinned": public_jwk_of(plane.root_key)}, transport=transport_of(_no_network), distribution_key=key, vendored_bundle={"bundle": json.loads(first)}, **extra)


def test_an_expired_bundles_verified_disable_stands_and_its_lift_does_not_a_rogue_one_adds_nothing(state_dir):
    plane = FakeControlPlane(SCOPE)
    fleet = generate_x25519_key_pair()
    key = DistributionKey(fleet.private_key, fleet.public_raw)
    first = bundle_of(plane, plane.promote(release(plane, 1), directives=[disable("support.reply")]), fleet.public_raw)
    events: list = []
    ap = boot(plane, state_dir, key, first, logger=events.append)
    try:
        assert ap.status().disabled["slots"] == ["support.reply"]
        expired = bundle_of(plane, plane.promote(release(plane, 2), directives=[disable("support.triage")]), fleet.public_raw, "2020-01-01T00:00:00Z")
        outcome = ap.apply_bundle(expired)
        assert outcome.get("reason") == "expired"
        assert ap.generation == 1
        assert ap.status().disabled["slots"] == ["support.reply", "support.triage"], "the Freeze reaches the host; the lift does not"

        rogue = FakeControlPlane(SCOPE, "apa_live_testkey")  # its own root and signing key; its root rides as the keySet
        forged = rogue.promote([rogue.slot(tag="support.reply", text="x", version_id="ver_x")], directives=[{"kind": "disable", "scope": "agent", "issuedAt": _now()}], generation=3)
        contents = {"createdAt": _now(), "notAfter": "2020-01-01T00:00:00Z", "manifest": forged, "keySet": rogue.root, "payloads": [{"contentHash": h, "byteLength": len(b), "bytes": b64url_encode(b)} for h, b in rogue.payloads.items()]}
        assert ap.apply_bundle(json.dumps(create_encrypted_bundle(contents, fleet.public_raw))).get("reason") == "expired"
        assert ap.status().disabled["agent"] is False, "an envelope that does not verify adds nothing"
        assert any(e.get("event") == "refused_disables_unverified" and e.get("generation") == 3 for e in events), events
    finally:
        ap.stop()


def test_a_held_back_bundles_verified_disable_stands_as_on_a_sync_pass(state_dir):
    plane = FakeControlPlane(SCOPE)
    fleet = generate_x25519_key_pair()
    key = DistributionKey(fleet.private_key, fleet.public_raw)
    ap = boot(plane, state_dir, key, bundle_of(plane, plane.promote(release(plane, 1)), fleet.public_raw))
    try:
        ap._store.hold_back(3)  # the fleet's rollback, as a datastore rollback sets it on this host
        frozen = bundle_of(plane, plane.promote(release(plane, 2), directives=[disable("support.triage")]), fleet.public_raw)
        assert ap.apply_bundle(frozen)["outcome"] == "held_back"
        assert ap.generation == 1
        assert ap.status().disabled["slots"] == ["support.triage"], "a held-back release's disable reaches the host"
        assert ap.prompt("support.reply").render().text == "Reply v1."
    finally:
        ap.stop()


@pytest.mark.parametrize("persist", [False, None])
def test_a_stage_that_fails_after_clearing_the_staged_slot_keeps_the_staged_freeze_at_restart(state_dir, monkeypatch, persist):
    plane = FakeControlPlane(SCOPE)
    fleet = generate_x25519_key_pair()
    key = DistributionKey(fleet.private_key, fleet.public_raw)
    first = bundle_of(plane, plane.promote(release(plane, 1)), fleet.public_raw)
    ap = boot(plane, state_dir, key, first, **({} if persist is None else {"persist_refused_disables": persist}))
    try:
        staged = bundle_of(plane, plane.promote(release(plane, 2), directives=[disable("support.reply")], apply_policy="unlock_required"), fleet.public_raw)
        assert ap.apply_bundle(staged)["outcome"] == "staged"
        assert ap.status().disabled["slots"] == ["support.reply"]
        write = slot_store._write_file_synced

        def failing(path, *args, **kwargs):
            if "payloads" in path:
                raise OSError("ENOSPC: no space left on device")
            return write(path, *args, **kwargs)

        monkeypatch.setattr(slot_store, "_write_file_synced", failing)
        third = bundle_of(plane, plane.promote(release(plane, 3), apply_policy="unlock_required"), fleet.public_raw)
        assert ap.apply_bundle(third)["outcome"] == "refused"
        monkeypatch.setattr(slot_store, "_write_file_synced", write)
    finally:
        ap.stop()
    events: list = []
    again = boot(plane, state_dir, key, first, **({} if persist is None else {"persist_refused_disables": persist}), logger=events.append)
    try:
        assert again.generation == 1
        assert again.status().disabled["slots"] == ["support.reply"], events
        assert again.prompt("support.triage").render().text == "Triage v1."
    finally:
        again.stop()
    # The slot is discarded at that start; a second restart keeps the Freeze only through the store.json record.
    later = boot(plane, state_dir, key, first, **({} if persist is None else {"persist_refused_disables": persist}))
    try:
        assert later.status().disabled["slots"] == (["support.reply"] if persist is not False else [])
    finally:
        later.stop()
