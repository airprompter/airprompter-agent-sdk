"""AIR-2673: one rule for the root a host keeps (D39, "Expiry degrades, it never bricks"), whatever loaded the release:
store.json (AIR-2002), the customer's datastore or a vendored bundle. A root whose only failure is its own ``expires`` is
kept over the pinned key or another expired root, never over a live one, and lifts M1 alone for the release in hand: a
key its root does not list, a key past its ``notAfter``, a tampered payload, another scope or a missing countersignature
is refused as before. The host says so: ``lease_expired``, ``status().root_days_left`` and ``root_expiring_soon`` once
per start. Parity with ``sdk-typescript/test/heldRoot.test.ts``; the restarts themselves are the no-stranding vector's
(``protocol/vectors/no-stranding.json``)."""
from __future__ import annotations

import copy
import shutil
import tempfile
from typing import Any, Optional

from airprompter_agent import AirPrompterAgent
from airprompter_agent.core._util import b64url_encode, instant, iso_ms
from airprompter_agent.core.bundle.apbundle import create_plaintext_bundle
from airprompter_agent.core.protocol.canonical_json import canonical_bytes
from airprompter_agent.core.protocol.trust import key_thumbprint, public_jwk_of, root_days_left, sign_bytes, trusted_root_from_pinned_key, verify_held_manifest, verify_held_root

from .control_plane import FakeControlPlane, new_key, root_document

SCOPE = {"organizationId": "org_1", "agentId": "agt_held_root", "target": "prod"}
KW = {"organization_id": "org_1", "agent_id": "agt_held_root", "target": "prod"}
#: The production root's own expiry (root v1), and a host clock four hours past it.
EXPIRES = "2027-02-25T20:19:21Z"
AFTER = instant("2027-02-26T00:00:00Z")
DAY = 86_400_000


def setup(expires: str = EXPIRES) -> tuple[FakeControlPlane, dict, dict, dict]:
    plane = FakeControlPlane(SCOPE)
    root = root_document(root_key=plane.root_key, signing_keys=[plane.signing_key], environment="prod", expires=expires)
    plane.promote([plane.slot(tag="support.reply", text="Reply from generation 1")])
    pinned = trusted_root_from_pinned_key(purpose="platform", environment="prod", pinned_root=public_jwk_of(plane.root_key))
    return plane, root, plane.manifest, pinned


def bundle_of(plane: FakeControlPlane, key_set: dict, manifest: Optional[dict] = None) -> dict:
    payloads = [{"contentHash": h, "byteLength": len(b), "bytes": b64url_encode(b)} for h, b in plane.payloads.items()]
    return create_plaintext_bundle({"createdAt": iso_ms(AFTER - 30 * DAY), "notAfter": "2028-06-01T00:00:00Z", "manifest": manifest or plane.manifest, "keySet": key_set, "payloads": payloads})


def resigned(manifest: dict, key: Optional[dict] = None) -> dict:
    key = key or new_key()
    return {**manifest, "signatures": [{"keyId": key_thumbprint(key), "alg": "ES256", "sig": sign_bytes(canonical_bytes(manifest["payload"]), key)}]}


class Offline:
    def __init__(self, plane: FakeControlPlane, bundle: dict, now: float = AFTER) -> None:
        self.dir = tempfile.mkdtemp(prefix="ap-held-root-")
        self.events: list[dict[str, Any]] = []
        self.ap = AirPrompterAgent.start(**KW, state_dir=self.dir, root={"pinned": public_jwk_of(plane.root_key)}, vendored_bundle={"bundle": bundle}, now=lambda: now, logger=self.events.append, telemetry={"sink": "memory"})

    def done(self) -> None:
        self.ap.stop()
        shutil.rmtree(self.dir, ignore_errors=True)


def test_verify_held_root_keeps_an_expired_root_over_the_pinned_key_or_another_expired_root_never_over_a_live_one():
    plane, root, _manifest, pinned = setup()
    now = iso_ms(AFTER)
    assert verify_held_root(candidate=root, trusted=pinned, now=now).ok
    v2 = root_document(root_key=plane.root_key, signing_keys=[plane.signing_key], environment="prod", version=2, expires="2027-02-25T23:00:00Z")
    assert verify_held_root(candidate=v2, trusted=root, now=now).ok, "a newer expired root over an expired one"
    live = root_document(root_key=plane.root_key, signing_keys=[plane.signing_key], environment="prod", version=2, expires="2028-02-25T00:00:00Z")
    v3 = root_document(root_key=plane.root_key, signing_keys=[plane.signing_key], environment="prod", version=3, expires="2027-02-25T23:00:00Z")
    assert verify_held_root(candidate=v3, trusted=live, now=now).reason == "root_expired", "never over a live root"
    stranger = root_document(root_key=new_key(), signing_keys=[plane.signing_key], environment="prod", expires=EXPIRES)
    assert verify_held_root(candidate=stranger, trusted=pinned, now=now).reason == "root_signature_invalid"
    staging = root_document(root_key=plane.root_key, signing_keys=[plane.signing_key], environment="staging", expires=EXPIRES)
    assert verify_held_root(candidate=staging, trusted=pinned, now=now).reason == "root_scope_mismatch"


def test_verify_held_manifest_lifts_m1_alone():
    plane, root, manifest, _pinned = setup()
    payloads = dict(plane.payloads)
    base = {"manifest": manifest, "root": root, "now": iso_ms(AFTER), "scope": SCOPE, "stored_generation": 0, "payloads": payloads}
    assert verify_held_manifest(**base).ok
    assert verify_held_manifest(**{**base, "manifest": resigned(manifest)}).reason == "unknown_signing_key"
    lapsed = copy.deepcopy(root)
    lapsed["signed"]["keys"][key_thumbprint(plane.signing_key)]["notAfter"] = "2027-01-01T00:00:00Z"
    lapsed["signatures"] = [{"keyId": key_thumbprint(plane.root_key), "alg": "ES256", "sig": sign_bytes(canonical_bytes(lapsed["signed"]), plane.root_key)}]
    assert verify_held_manifest(**{**base, "root": lapsed}).reason == "signing_key_expired"
    content_hash = next(iter(payloads))
    assert verify_held_manifest(**{**base, "payloads": {content_hash: b"tampered"}}).reason == "payload_hash_mismatch"
    assert verify_held_manifest(**{**base, "scope": {**SCOPE, "agentId": "agt_other"}}).reason == "scope_mismatch"
    countersign_key = new_key()
    countersign_root = root_document(root_key=countersign_key, signing_keys=[countersign_key], environment="prod", purpose="countersign")
    assert verify_held_manifest(**base, countersign_root=countersign_root, require_countersign=True).reason == "countersign_missing"


def test_root_days_left_whole_days_negative_once_past_none_for_the_pinned_key():
    _plane, root, _manifest, pinned = setup()
    assert root_days_left(pinned, iso_ms(AFTER)) is None
    assert root_days_left(root, iso_ms(AFTER)) == -1
    assert root_days_left(root, "2027-01-26T20:19:21Z") == 30
    assert root_days_left(root, "2027-01-26T20:19:22Z") == 29


def test_a_new_host_on_a_vendored_bundle_after_its_root_expired_serves_degraded_and_refuses_a_newer_bundle():
    plane, root, _manifest, _pinned = setup()
    host = Offline(plane, bundle_of(plane, root))
    try:
        ap = host.ap
        assert ap.generation == 1
        assert ap.prompt("support.reply").render().text == "Reply from generation 1"
        status = ap.status()
        assert status.lease_expires_at == "2027-02-25T20:19:21.000Z", "the bundle's notAfter is later: the root's expiry caps the lease"
        assert status.lease_expired is True
        assert status.root_days_left == -1
        assert ap.healthz()["reasons"] == ["lease_expired"]
        assert [{k: e[k] for k in ("rootVersion", "expires", "daysLeft")} for e in host.events if e.get("event") == "root_expiring_soon"] == [{"rootVersion": 1, "expires": EXPIRES, "daysLeft": -1}]
        plane.promote([plane.slot(tag="support.reply", text="Reply from generation 2")])
        outcome = ap.apply_bundle(bundle_of(plane, root))
        assert outcome["outcome"] == "refused" and outcome["reason"] == "root_expired", "a new release waits for a newer root"
        assert ap.generation == 1
    finally:
        host.done()


def test_an_expired_root_lets_no_forged_release_through():
    plane, root, manifest, _pinned = setup()
    forged = Offline(plane, bundle_of(plane, root, resigned(manifest)))
    try:
        assert forged.ap.generation == 0
        assert forged.ap.status().last_refusal == "unknown_signing_key"
        assert forged.ap.healthz()["reasons"] == ["no_verified_release"]
    finally:
        forged.done()
    stranger_root = root_document(root_key=new_key(), signing_keys=[plane.signing_key], environment="prod", expires=EXPIRES)
    host = Offline(plane, bundle_of(plane, stranger_root))
    try:
        assert host.ap.generation == 0, "the stranger's root is not kept, so its signing key is unknown"
        assert host.ap.status().last_refusal == "unknown_signing_key"
        assert host.ap.status().root_days_left is None, "only the pinned key is trusted"
    finally:
        host.done()


def test_root_expiring_soon_once_at_start_inside_the_30_day_window_only():
    plane, root, _manifest, _pinned = setup("2027-03-08T00:00:00Z")
    near = Offline(plane, bundle_of(plane, root))
    try:
        assert near.ap.status().root_days_left == 10
        assert [e["daysLeft"] for e in near.events if e.get("event") == "root_expiring_soon"] == [10]
        assert near.ap.healthz()["reasons"] == [], "a root that has not expired degrades nothing"
    finally:
        near.done()
    plane, root, _manifest, _pinned = setup("2027-04-07T00:00:00Z")
    far = Offline(plane, bundle_of(plane, root))
    try:
        assert far.ap.status().root_days_left == 40
        assert not any(e.get("event") == "root_expiring_soon" for e in far.events)
    finally:
        far.done()
