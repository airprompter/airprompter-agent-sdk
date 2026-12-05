"""AIR-2673: one rule for the root a host keeps (D39, "Expiry degrades, it never bricks"), whatever loaded the release:
store.json (AIR-2002), the customer's datastore or a vendored bundle. A root whose only failure is its own ``expires`` is
kept over the pinned key alone or another expired root, never over a live one. "held" reads M1 and the signing key's
window when the release was issued (a strict RFC 3339 ``issuedAt``), for the release in hand and for disables: a later
release, a key its root does not list, a key past its ``notAfter`` at issuance, a tampered payload, another scope or a
missing countersignature is refused as before, and an update is strict. The host says so: healthz ``root_expired``,
``status().root_days_left``, and ``root_expiring_soon`` / ``root_past_expires`` once per start. The hold lasts
``HELD_ROOT_GRACE_DAYS`` (60) past the root's ``expires`` or the key's ``notAfter``; disables are not cut. Parity with
``sdk-typescript/test/heldRoot.test.ts``; the restarts themselves are the no-stranding vector's."""
from __future__ import annotations

import copy
import json
import shutil
import tempfile
from typing import Any, Optional

from airprompter_agent import AirPrompterAgent
from airprompter_agent.core._util import b64url_encode, instant, iso_ms, now_ms
from airprompter_agent.core.bundle.apbundle import create_plaintext_bundle
from airprompter_agent.core.protocol.canonical_json import canonical_bytes
from airprompter_agent.core.protocol.trust import HELD_ROOT_GRACE_DAYS, held_grace_days_left, key_thumbprint, public_jwk_of, root_days_left, root_expiry_for, sign_bytes, trusted_root_from_pinned_key, verify_disables_manifest, verify_held_root, verify_manifest
from airprompter_agent.sync import MemoryReleaseDatastore, ReleaseKey, StoredReleaseRow, rollback_datastore
from airprompter_agent.sync.store.key_provider import file_key
from airprompter_agent.sync.store.slot_store import SlotStore

from .control_plane import FakeControlPlane, new_key, root_document

SCOPE = {"organizationId": "org_1", "agentId": "agt_held_root", "target": "prod"}
KW = {"organization_id": "org_1", "agent_id": "agt_held_root", "target": "prod"}
DAY = 86_400_000
#: On the wall's clock, which seals ``issuedAt``: a root that expires in 60 days, and a host clock four hours past it.
T0 = now_ms()
EXPIRES = iso_ms(T0 + 60 * DAY)
AFTER = T0 + 60 * DAY + 4 * 3_600_000
NOT_AFTER = iso_ms(T0 + 2 * 365 * DAY)


def setup(expires: str = EXPIRES) -> tuple[FakeControlPlane, dict, dict, dict]:
    plane = FakeControlPlane(SCOPE)
    root = root_document(root_key=plane.root_key, signing_keys=[plane.signing_key], environment="prod", expires=expires)
    plane.promote([plane.slot(tag="support.reply", text="Reply from generation 1")])
    pinned = trusted_root_from_pinned_key(purpose="platform", environment="prod", pinned_root=public_jwk_of(plane.root_key))
    return plane, root, plane.manifest, pinned


def bundle_of(plane: FakeControlPlane, key_set: dict, manifest: Optional[dict] = None) -> dict:
    payloads = [{"contentHash": h, "byteLength": len(b), "bytes": b64url_encode(b)} for h, b in plane.payloads.items()]
    return create_plaintext_bundle({"createdAt": iso_ms(T0), "notAfter": NOT_AFTER, "manifest": manifest or plane.manifest, "keySet": key_set, "payloads": payloads})


def signed(manifest: dict, payload: dict, key: dict) -> dict:
    return {**manifest, "payload": payload, "signatures": [{"keyId": key_thumbprint(key), "alg": "ES256", "sig": sign_bytes(canonical_bytes(payload), key)}]}


def resigned(manifest: dict) -> dict:
    return signed(manifest, manifest["payload"], new_key())


def reissued(manifest: dict, at_ms: float, key: dict) -> dict:
    return signed(manifest, {**manifest["payload"], "issuedAt": iso_ms(at_ms)}, key)


class Host:
    def __init__(self, plane: FakeControlPlane, *, now: Any = AFTER, state_dir: Optional[str] = None, **options: Any) -> None:
        self.dir = state_dir or tempfile.mkdtemp(prefix="ap-held-root-")
        self.events: list[dict[str, Any]] = []
        options.setdefault("root", {"pinned": public_jwk_of(plane.root_key)})
        self.ap = AirPrompterAgent.start(**KW, state_dir=self.dir, now=now if callable(now) else (lambda: now), logger=self.events.append, telemetry={"sink": "memory"}, **options)

    def root_events(self) -> list[dict[str, Any]]:
        return [{k: e[k] for k in ("event", "rootVersion", "expires", "daysLeft")} for e in self.events if e.get("event") in ("root_expiring_soon", "root_past_expires")]

    def stop(self) -> None:
        self.ap.stop()

    def done(self) -> None:
        self.ap.stop()
        shutil.rmtree(self.dir, ignore_errors=True)


def test_verify_held_root_keeps_an_expired_root_over_the_pinned_key_or_another_expired_root_never_over_a_live_one():
    plane, root, _manifest, pinned = setup("2027-02-25T20:19:21Z")
    now = "2027-02-26T00:00:00.000Z"
    verdict = verify_held_root(candidate=root, trusted=pinned, now=now)
    assert verdict.ok and verdict.expired
    live_verdict = verify_held_root(candidate=root, trusted=pinned, now="2027-02-25T00:00:00.000Z")
    assert live_verdict.ok and not live_verdict.expired, "a live root is not marked"
    v2 = root_document(root_key=plane.root_key, signing_keys=[plane.signing_key], environment="prod", version=2, expires="2027-02-25T23:00:00Z")
    assert verify_held_root(candidate=v2, trusted=root, now=now).expired, "a newer expired root over an expired one"
    live = root_document(root_key=plane.root_key, signing_keys=[plane.signing_key], environment="prod", version=2, expires="2028-02-25T00:00:00Z")
    v3 = root_document(root_key=plane.root_key, signing_keys=[plane.signing_key], environment="prod", version=3, expires="2027-02-25T23:00:00Z")
    assert verify_held_root(candidate=v3, trusted=live, now=now).reason == "root_expired", "never over a live root"
    stranger = root_document(root_key=new_key(), signing_keys=[plane.signing_key], environment="prod", expires="2027-02-25T20:19:21Z")
    assert verify_held_root(candidate=stranger, trusted=pinned, now=now).reason == "root_signature_invalid"
    staging = root_document(root_key=plane.root_key, signing_keys=[plane.signing_key], environment="staging", expires="2027-02-25T20:19:21Z")
    assert verify_held_root(candidate=staging, trusted=pinned, now=now).reason == "root_scope_mismatch"


def test_verify_manifest_root_expiry_held_lifts_m1_only_for_a_release_issued_before_its_root_expired():
    plane, root, manifest, _pinned = setup()
    payloads = dict(plane.payloads)
    base = {"manifest": manifest, "root": root, "now": iso_ms(AFTER), "scope": SCOPE, "stored_generation": 0, "payloads": payloads}
    assert verify_manifest(**base).reason == "root_expired", '"enforce" is the default'
    held = {**base, "root_expiry": "held"}
    assert verify_manifest(**held).ok
    assert verify_manifest(**{**held, "manifest": reissued(manifest, instant(EXPIRES) - 1, plane.signing_key)}).ok, "issued the millisecond before"
    assert verify_manifest(**{**held, "manifest": reissued(manifest, instant(EXPIRES), plane.signing_key)}).reason == "root_expired", "issued as it expired: a new release"
    assert verify_manifest(**{**held, "manifest": reissued(manifest, AFTER, plane.signing_key)}).reason == "root_expired"
    assert verify_manifest(**{**held, "manifest": {**manifest, "payload": {**manifest["payload"], "issuedAt": "yesterday"}}}).reason == "root_expired", "an unreadable issuedAt lifts nothing"
    # M3: issuedAt is read as strict RFC 3339, as the TypeScript SDK reads it; anything looser lifts nothing.
    issued = manifest["payload"]["issuedAt"]
    for loose in (issued[:10], issued.replace("T", " "), f"+00{issued}", issued[:-1] if issued.endswith("Z") else issued):
        assert verify_manifest(**{**held, "manifest": signed(manifest, {**manifest["payload"], "issuedAt": loose}, plane.signing_key)}).reason == "root_expired", loose
    offset = iso_ms(instant(issued) + 3_600_000)[:-5] + "+01:00"
    assert verify_manifest(**{**held, "manifest": signed(manifest, {**manifest["payload"], "issuedAt": offset}, plane.signing_key)}).ok, offset
    assert verify_manifest(**{**held, "manifest": resigned(manifest)}).reason == "unknown_signing_key"
    lapsed = copy.deepcopy(root)
    lapsed["signed"]["keys"][key_thumbprint(plane.signing_key)]["notAfter"] = iso_ms(T0 - DAY)
    lapsed["signatures"] = [{"keyId": key_thumbprint(plane.root_key), "alg": "ES256", "sig": sign_bytes(canonical_bytes(lapsed["signed"]), plane.root_key)}]
    assert verify_manifest(**{**held, "root": lapsed}).reason == "signing_key_expired", "past its notAfter when it signed"
    # L2: a key whose notAfter fell after the release was issued still holds it; an update reads the window now.
    rotated = copy.deepcopy(root)
    rotated["signed"]["keys"][key_thumbprint(plane.signing_key)]["notAfter"] = iso_ms(T0 + DAY)
    rotated["signatures"] = [{"keyId": key_thumbprint(plane.root_key), "alg": "ES256", "sig": sign_bytes(canonical_bytes(rotated["signed"]), plane.root_key)}]
    assert verify_manifest(**{**held, "root": rotated}).ok
    assert verify_manifest(**{**base, "root": rotated, "now": iso_ms(T0 + 2 * DAY)}).reason == "signing_key_expired"
    assert verify_manifest(**{**held, "root": rotated, "manifest": reissued(manifest, T0 + DAY, plane.signing_key)}).reason == "signing_key_expired", "issued as the key lapsed"
    content_hash = next(iter(payloads))
    assert verify_manifest(**{**held, "payloads": {content_hash: b"tampered"}}).reason == "payload_hash_mismatch"
    assert verify_manifest(**{**held, "scope": {**SCOPE, "agentId": "agt_other"}}).reason == "scope_mismatch"
    countersign_key = new_key()
    countersign_root = root_document(root_key=countersign_key, signing_keys=[countersign_key], environment="prod", purpose="countersign")
    assert verify_manifest(**held, countersign_root=countersign_root, require_countersign=True).reason == "countersign_missing"


def test_the_held_grace_60_days_past_the_roots_expires_or_the_keys_not_after_then_refused_disables_not_cut():
    assert HELD_ROOT_GRACE_DAYS == 60
    plane, root, manifest, _pinned = setup()
    held = {"manifest": manifest, "root": root, "now": iso_ms(AFTER), "scope": SCOPE, "stored_generation": 0, "payloads": dict(plane.payloads), "root_expiry": "held"}
    edge = instant(EXPIRES) + 60 * DAY
    assert verify_manifest(**{**held, "now": iso_ms(edge)}).ok, "exactly 60 days: still held"
    assert verify_manifest(**{**held, "now": iso_ms(edge + 1000)}).reason == "root_expired", "60 days and a second: refused"
    assert verify_disables_manifest(**{**held, "now": iso_ms(edge + 365 * DAY)}).ok, "disables: no cut-off"
    assert verify_disables_manifest(**{**held, "now": iso_ms(edge + DAY), "manifest": reissued(manifest, instant(EXPIRES), plane.signing_key)}).reason == "root_expired", "disables: issued at expiry still refused"
    rotated = copy.deepcopy(root)
    not_after = T0 + DAY
    rotated["signed"]["keys"][key_thumbprint(plane.signing_key)]["notAfter"] = iso_ms(not_after)
    rotated["signatures"] = [{"keyId": key_thumbprint(plane.root_key), "alg": "ES256", "sig": sign_bytes(canonical_bytes(rotated["signed"]), plane.root_key)}]
    assert verify_manifest(**{**held, "root": rotated, "now": iso_ms(not_after + 60 * DAY)}).ok, "key: exactly 60 days past notAfter"
    assert verify_manifest(**{**held, "root": rotated, "now": iso_ms(not_after + 60 * DAY + 1000)}).reason == "signing_key_expired", "key: 60 days and a second"
    assert verify_disables_manifest(**{**held, "root": rotated, "now": iso_ms(not_after + 60 * DAY + 1000)}).ok
    assert held_grace_days_left(root, iso_ms(instant(EXPIRES) + DAY)) == 59
    assert held_grace_days_left(root, iso_ms(edge + 1000)) == -1


def test_a_host_restarting_on_store_json_under_an_expired_root_is_served_within_the_grace_and_refused_past_it():
    plane, root, _manifest, _pinned = setup()
    first = Host(plane, now=T0, vendored_bundle={"bundle": bundle_of(plane, root)})
    try:
        assert first.ap.generation == 1
        first.stop()
        edge = instant(EXPIRES) + 60 * DAY
        within = Host(plane, now=edge, state_dir=first.dir)
        assert within.ap.generation == 1, "exactly 60 days: still served"
        assert [(e["daysLeft"], e["graceDaysLeft"]) for e in within.events if e.get("event") == "root_past_expires"] == [(-60, 0)]
        within.stop()
        past = Host(plane, now=edge + 1000, state_dir=first.dir)
        assert past.ap.generation == 0, "60 days and a second: no verified release"
        assert "root_expired" in past.ap.healthz()["reasons"], past.ap.healthz()["reasons"]
        assert [e["graceDaysLeft"] for e in past.events if e.get("event") == "root_past_expires"] == [-1]
        past.stop()
    finally:
        first.done()


def test_a_running_host_past_the_grace_keeps_serving_until_it_restarts_and_its_disables_stand():
    plane, root, _manifest, _pinned = setup()
    clock = {"ms": T0}
    host = Host(plane, now=lambda: clock["ms"], vendored_bundle={"bundle": bundle_of(plane, root)})
    try:
        ap = host.ap
        clock["ms"] = instant(EXPIRES) + 60 * DAY + 1000
        assert ap.prompt("support.reply").render().text == "Reply from generation 1"
        assert "root_expired" in ap.healthz()["reasons"]
        plane.promote([plane.slot(tag="support.reply", text="Reply from generation 2")], directives=[{"kind": "disable", "scope": "slot", "tag": "support.reply", "issuedAt": iso_ms(T0)}])
        refused = ap.apply_bundle(bundle_of(plane, root, reissued(plane.manifest, T0 + DAY, plane.signing_key)))
        assert (refused["outcome"], refused.get("reason")) == ("refused", "root_expired")
        assert ap.status().disabled["slots"] == ["support.reply"], "issued before expiry: stands past the grace"
    finally:
        host.done()


def test_root_days_left_whole_days_negative_once_past_none_for_the_pinned_key_30_and_29_either_side_of_the_window():
    _plane, root, _manifest, pinned = setup("2027-02-25T20:19:21Z")
    assert root_days_left(pinned, "2027-02-26T00:00:00Z") is None
    assert root_days_left(root, "2027-02-26T00:00:00Z") == -1
    assert root_days_left(root, "2027-01-26T20:19:21Z") == 30
    assert root_days_left(root, "2027-01-26T20:19:22Z") == 29


def test_a_new_host_on_a_vendored_bundle_after_its_root_expired_serves_it_and_an_update_moves_no_root():
    plane, root, _manifest, _pinned = setup()
    host = Host(plane, vendored_bundle={"bundle": bundle_of(plane, root)})
    try:
        ap = host.ap
        assert ap.generation == 1
        assert ap.prompt("support.reply").render().text == "Reply from generation 1"
        status = ap.status()
        assert status.lease_expires_at == NOT_AFTER, "the bundle's notAfter, whatever the root says"
        assert status.lease_expired is False
        assert status.root_days_left == -1
        assert ap.healthz()["reasons"] == ["root_expired"]
        assert host.root_events() == [{"event": "root_past_expires", "rootVersion": 1, "expires": EXPIRES, "daysLeft": -1}]
        plane.promote([plane.slot(tag="support.reply", text="Reply from generation 2")])
        newer = ap.apply_bundle(bundle_of(plane, root))
        assert (newer["outcome"], newer.get("reason")) == ("refused", "root_expired"), "a new release waits for a newer root"
        # A newer root, itself expired, carried by an update that fails: the host keeps the root it had (strict R5).
        key2 = new_key()
        v2 = root_document(root_key=plane.root_key, signing_keys=[key2], environment="prod", version=2, expires=iso_ms(AFTER - 6 * DAY))
        plane.promote([plane.slot(tag="support.reply", text="Reply from generation 3")], sign_with=key2)
        assert ap.apply_bundle(bundle_of(plane, v2))["outcome"] == "refused"
        assert ap.generation == 1
        assert ap.status().root_days_left == -1, "still root v1"
        host.stop()
        again = Host(plane, state_dir=host.dir)
        assert again.ap.generation == 1
        assert again.ap.status().root_days_left == -1, "store.json kept root v1"
        again.stop()
    finally:
        host.done()


def test_a_new_host_from_the_fleets_datastore_after_its_root_expired_serves_the_release_it_holds():
    plane, root, manifest, _pinned = setup()
    store = MemoryReleaseDatastore()
    row = StoredReleaseRow(generation=1, release_digest=manifest["payload"]["releaseDigest"], bundle=json.dumps(bundle_of(plane, root)), created_at=iso_ms(T0), not_after=NOT_AFTER, rollout={"applyPolicy": "auto", "experiments": [], "disabled": {"agent": False, "slots": [], "arms": []}})
    store.put_release(ReleaseKey(SCOPE["organizationId"], SCOPE["agentId"], SCOPE["target"], None), row)
    host = Host(plane, datastore={"store": store})
    try:
        assert host.ap.generation == 1
        assert host.ap.status().root_days_left == -1
        assert "root_expired" in host.ap.healthz()["reasons"]
        assert [e["event"] for e in host.root_events()] == ["root_past_expires"]
    finally:
        host.done()


def test_an_expired_root_lets_no_forged_or_later_release_through_and_is_kept_only_once_a_release_verified_under_it():
    plane, root, manifest, _pinned = setup()
    forged = Host(plane, vendored_bundle={"bundle": bundle_of(plane, root, resigned(manifest))})
    try:
        assert forged.ap.generation == 0
        assert forged.ap.status().last_refusal == "unknown_signing_key"
        assert forged.ap.healthz()["reasons"] == ["no_verified_release"]
    finally:
        forged.done()
    later = Host(plane, vendored_bundle={"bundle": bundle_of(plane, root, reissued(manifest, AFTER - 3_600_000, plane.signing_key))})
    try:
        assert later.ap.generation == 0, "issued after its root expired, by a key that root lists"
        assert later.ap.status().last_refusal == "root_expired"
        assert later.ap.status().root_days_left is None, "the expired root is not kept for a release it did not verify"
        later.stop()
        again = Host(plane, state_dir=later.dir)
        assert again.ap.status().root_days_left is None, "nor written to store.json"
        again.stop()
    finally:
        later.done()
    stranger_root = root_document(root_key=new_key(), signing_keys=[plane.signing_key], environment="prod", expires=EXPIRES)
    stranger = Host(plane, vendored_bundle={"bundle": bundle_of(plane, stranger_root)})
    try:
        assert stranger.ap.generation == 0, "the stranger's root is not kept, so its signing key is unknown"
        assert stranger.ap.status().last_refusal == "unknown_signing_key"
        assert stranger.ap.status().root_days_left is None
    finally:
        stranger.done()


def test_an_expired_root_never_displaces_a_live_one():
    plane, _root, _manifest, _pinned = setup()
    live = root_document(root_key=plane.root_key, signing_keys=[plane.signing_key], environment="prod", version=2, expires=iso_ms(AFTER + 365 * DAY))
    expired = root_document(root_key=plane.root_key, signing_keys=[plane.signing_key], environment="prod", version=3, expires=EXPIRES)
    host = Host(plane, root=live, vendored_bundle={"bundle": bundle_of(plane, expired)})
    try:
        assert host.ap.generation == 1
        assert host.ap.status().root_days_left == 365, "root v2, not the newer expired v3"
        assert host.ap.healthz()["reasons"] == []
    finally:
        host.done()


def test_store_json_under_an_expired_root_checks_the_countersignature_in_full():
    countersign_key = new_key()
    countersign_root = root_document(root_key=countersign_key, signing_keys=[countersign_key], environment="prod", purpose="countersign")
    plane = FakeControlPlane(SCOPE)
    plane.require_countersign = True
    root = root_document(root_key=plane.root_key, signing_keys=[plane.signing_key], environment="prod", expires=EXPIRES)
    sealed = plane.promote([plane.slot(tag="support.reply", text="Reply from generation 1")])
    digest = sealed["payload"]["releaseDigest"]
    countersigned = {**sealed, "countersignatures": [{"releaseDigest": digest, "keyId": key_thumbprint(countersign_key), "alg": "ES256", "sig": sign_bytes(digest.encode("utf-8"), countersign_key), "signedAt": iso_ms(T0)}]}
    first = Host(plane, now=T0, countersign_root=countersign_root, vendored_bundle={"bundle": bundle_of(plane, root, countersigned)})
    try:
        assert first.ap.generation == 1
        first.stop()
        restarted = Host(plane, state_dir=first.dir, countersign_root=countersign_root)
        assert restarted.ap.generation == 1, "rc.8 stranded it: its relaxed check dropped the countersign root"
        assert restarted.ap.healthz()["reasons"] == ["lease_expired", "root_expired"]
        restarted.stop()
    finally:
        first.done()
    plain, plain_root, _manifest, _pinned = setup()
    unsigned = Host(plain, now=T0, vendored_bundle={"bundle": bundle_of(plain, plain_root)})
    try:
        assert unsigned.ap.generation == 1
        unsigned.stop()
        stricter = Host(plain, state_dir=unsigned.dir, countersign_root=countersign_root, require_countersign=True)
        assert stricter.ap.generation == 0, "the local requirement holds under an expired root too"
        assert any(e.get("event") == "slot_unusable" and "countersign_missing" in str(e.get("reason")) for e in stricter.events), [e.get("event") for e in stricter.events]
        stricter.stop()
    finally:
        unsigned.done()


def test_root_expiring_soon_once_at_start_inside_the_30_day_window_29_days_not_at_30():
    plane, root, _manifest, _pinned = setup(iso_ms(AFTER + 30 * DAY - 1))
    inside = Host(plane, vendored_bundle={"bundle": bundle_of(plane, root)})
    try:
        assert inside.ap.status().root_days_left == 29
        assert [(e["event"], e["daysLeft"]) for e in inside.root_events()] == [("root_expiring_soon", 29)]
        assert inside.ap.healthz()["reasons"] == [], "a root that has not expired degrades nothing"
    finally:
        inside.done()
    plane, root, _manifest, _pinned = setup(iso_ms(AFTER + 30 * DAY))
    outside = Host(plane, vendored_bundle={"bundle": bundle_of(plane, root)})
    try:
        assert outside.ap.status().root_days_left == 30
        assert outside.root_events() == []
    finally:
        outside.done()


def test_root_expiry_for_held_while_the_host_holds_nothing_and_for_a_stores_slot_or_a_bundle_on_its_own():
    assert root_expiry_for() == "held"
    assert root_expiry_for(active=None, staged=None) == "held"
    assert root_expiry_for(active="A", staged=None) == "enforce"
    assert root_expiry_for(active=None, staged="B") == "enforce"


def test_store_accept_root_never_writes_a_lower_version_nor_an_expired_root_over_a_live_one():
    plane, _root, _manifest, _pinned = setup()
    state_dir = tempfile.mkdtemp(prefix="ap-held-root-")
    try:
        store = SlotStore.open(state_dir=state_dir, agent_id=SCOPE["agentId"], target=SCOPE["target"], key_provider=file_key(f"{state_dir}/store.key"))
        now = iso_ms(AFTER)
        doc = lambda version, expires: root_document(root_key=plane.root_key, signing_keys=[plane.signing_key], environment="prod", version=version, expires=expires)  # noqa: E731
        v3, v5, v6, v7 = doc(3, EXPIRES), doc(5, iso_ms(AFTER + DAY)), doc(6, EXPIRES), doc(7, iso_ms(AFTER + 2 * DAY))
        assert store.accept_root(v3, now), "an expired root over none"
        assert store.accept_root(v5, now)
        assert not store.accept_root(v3, now), "a lower version"
        assert not store.accept_root(v6, now), "an expired root over a live one"
        assert store.state["root"]["signed"]["version"] == 5
        assert store.accept_root(v7, now)
        assert not store.accept_root(v6, iso_ms(AFTER + 3 * DAY)), "a lower version, both expired"
        assert store.state["root"]["signed"]["version"] == 7
    finally:
        shutil.rmtree(state_dir, ignore_errors=True)


def test_disables_under_an_expired_root_stand_from_a_newer_expired_key_set_when_issued_before_it_expired_and_are_refused_after():
    plane, root, _manifest, _pinned = setup()
    clock = {"ms": T0}
    host = Host(plane, now=lambda: clock["ms"], vendored_bundle={"bundle": bundle_of(plane, root)})
    try:
        ap = host.ap
        assert ap.generation == 1
        clock["ms"] = AFTER
        key6 = new_key()
        v6 = root_document(root_key=plane.root_key, signing_keys=[key6], environment="prod", version=6, expires=iso_ms(instant(EXPIRES) + 3_600_000))
        plane.promote([plane.slot(tag="support.reply", text="Reply from generation 2")], sign_with=key6, directives=[{"kind": "disable", "scope": "slot", "tag": "support.reply", "issuedAt": iso_ms(T0)}])
        refused = ap.apply_bundle(bundle_of(plane, v6))
        assert (refused["outcome"], refused.get("reason")) == ("refused", "root_expired"), "an update reads R5 now"
        assert ap.generation == 1
        assert ap.status().disabled["slots"] == ["support.reply"], "signed by v6's key, issued before v6 expired"
        assert ap.status().root_days_left == -1, "root v1 kept; v6 verified the disables only"
        later = plane.promote([plane.slot(tag="support.reply", text="Reply from generation 3")], sign_with=key6, directives=[{"kind": "disable", "scope": "agent", "issuedAt": iso_ms(AFTER)}])
        assert ap.apply_bundle(bundle_of(plane, v6, reissued(later, AFTER - 60_000, key6)))["outcome"] == "refused"
        assert ap.status().disabled["agent"] is False, "issued after its root expired: refused"
        host.stop()
        again = Host(plane, now=lambda: clock["ms"], state_dir=host.dir)
        assert again.ap.status().root_days_left == -1, "store.json kept root v1"
        again.stop()
    finally:
        host.done()


def test_a_datastore_rollback_under_an_expired_root_is_an_update_refused_root_expired_and_its_root_not_taken():
    plane, root, manifest, _pinned = setup()
    store = MemoryReleaseDatastore()
    key = ReleaseKey(SCOPE["organizationId"], SCOPE["agentId"], SCOPE["target"], None)
    rollout = {"applyPolicy": "auto", "experiments": [], "disabled": {"agent": False, "slots": [], "arms": []}}
    v2 = root_document(root_key=plane.root_key, signing_keys=[plane.signing_key], environment="prod", version=2, expires=iso_ms(instant(EXPIRES) - DAY))
    store.put_release(key, StoredReleaseRow(generation=1, release_digest=manifest["payload"]["releaseDigest"], bundle=json.dumps(bundle_of(plane, v2)), created_at=iso_ms(T0), not_after=NOT_AFTER, rollout=rollout))
    second = plane.promote([plane.slot(tag="support.reply", text="Reply from generation 2")])
    store.put_release(key, StoredReleaseRow(generation=2, release_digest=second["payload"]["releaseDigest"], bundle=json.dumps(bundle_of(plane, root)), created_at=iso_ms(T0), not_after=NOT_AFTER, rollout=rollout))
    clock = {"ms": T0}
    host = Host(plane, now=lambda: clock["ms"], datastore={"store": store})
    try:
        ap = host.ap
        assert ap.generation == 2
        clock["ms"] = AFTER
        assert rollback_datastore(datastore=store, key=key, to_generation=1).ok
        assert ap.hydrate() == {"outcome": "refused", "generation": 1, "reason": "root_expired"}
        assert ap.generation == 2
        assert ap.status().root_days_left == -1, "root v1, not the rollback's expired v2"
    finally:
        host.done()
