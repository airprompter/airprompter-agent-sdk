"""AIR-2673: one rule for the root a host keeps (D39, "Expiry degrades, it never bricks"), whatever loaded the release:
store.json (AIR-2002), the customer's datastore or a vendored bundle. A root whose only failure is its own ``expires`` is
kept over the pinned key alone or another expired root, never over a live one. "held" reads M1 and the signing key's
``notAfter`` when the release was issued (a strict RFC 3339 ``issuedAt``), and a key's ``notBefore`` now, for the
release in hand and for disables: a later release, a key its root does not list, a key past its ``notAfter`` at
issuance, a tampered payload, another scope or a missing countersignature is refused as before, and an update is strict.
The hold lasts ``HELD_ROOT_GRACE_DAYS`` (60) past the root's ``expires`` or the key's ``notAfter``; a running host stops
serving on its next tick past it. Disables waive only the root's grace. The host says so: healthz ``root_expired``
within the grace and ``grace_expired`` past it, ``status().root_days_left`` and ``grace_days_left``, and the expiry
warnings each time a threshold is crossed. Parity with ``sdk-typescript/test/heldRoot.test.ts``; the restarts themselves
are the no-stranding vector's."""
from __future__ import annotations

import copy
import json
import shutil
import tempfile
import threading
from typing import Any, Optional

import pytest

from airprompter_agent import AirPrompterAgent
from airprompter_agent.core._util import b64url_encode, instant, iso_ms, now_ms
from airprompter_agent.core.bundle.apbundle import create_plaintext_bundle
from airprompter_agent.core.protocol.canonical_json import canonical_bytes
from airprompter_agent.core.protocol.trust import HELD_ROOT_GRACE_DAYS, held_grace_days_left, key_thumbprint, public_jwk_of, root_days_left, root_expiry_for, sign_bytes, trusted_root_from_pinned_key, verify_disables_manifest, verify_held_root, verify_manifest
from airprompter_agent.sync import MemoryReleaseDatastore, ReleaseKey, StoredReleaseRow, rollback_datastore
from airprompter_agent.sync.store.key_provider import file_key
from airprompter_agent.sync.store.slot_store import SlotStore, StoreError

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


def _resigned_root(root: dict, signer: dict, **fields: Any) -> dict:
    out = copy.deepcopy(root)
    out["signed"]["keys"][key_thumbprint(signer)].update(fields)
    return out


def _sign_root(root: dict, root_key: dict) -> dict:
    root["signatures"] = [{"keyId": key_thumbprint(root_key), "alg": "ES256", "sig": sign_bytes(canonical_bytes(root["signed"]), root_key)}]
    return root


def test_the_held_grace_60_days_past_the_roots_expires_or_the_keys_not_after_then_refused_disables_keep_the_keys_cut_off():
    assert HELD_ROOT_GRACE_DAYS == 60
    plane, root, manifest, _pinned = setup()
    held = {"manifest": manifest, "root": root, "now": iso_ms(AFTER), "scope": SCOPE, "stored_generation": 0, "payloads": dict(plane.payloads), "root_expiry": "held"}
    edge = instant(EXPIRES) + 60 * DAY
    assert verify_manifest(**{**held, "now": iso_ms(edge)}).ok, "exactly 60 days: still held"
    assert verify_manifest(**{**held, "now": iso_ms(edge + 1000)}).reason == "root_expired", "60 days and a second: refused"
    # The root's grace is waived for disables (availability only: a disable only takes away).
    assert verify_disables_manifest(**{**held, "now": iso_ms(edge + 365 * DAY)}).ok, "disables: no root cut-off"
    assert verify_disables_manifest(**{**held, "now": iso_ms(edge + DAY), "manifest": reissued(manifest, instant(EXPIRES), plane.signing_key)}).reason == "root_expired", "disables: issued at expiry still refused"
    not_after = T0 + DAY
    rotated = _sign_root(_resigned_root(root, plane.signing_key, notAfter=iso_ms(not_after)), plane.root_key)
    assert verify_manifest(**{**held, "root": rotated, "now": iso_ms(not_after + 60 * DAY)}).ok, "key: exactly 60 days past notAfter"
    assert verify_manifest(**{**held, "root": rotated, "now": iso_ms(not_after + 60 * DAY + 1000)}).reason == "signing_key_expired", "key: 60 days and a second"
    # A retired key cannot backdate disables forever: its notAfter + 60 days bounds them too.
    assert verify_disables_manifest(**{**held, "root": rotated, "now": iso_ms(not_after + 60 * DAY)}).ok, "disables: key exactly 60 days past notAfter"
    assert verify_disables_manifest(**{**held, "root": rotated, "now": iso_ms(not_after + 60 * DAY + 1000)}).reason == "signing_key_expired", "disables: key 60 days and a second"


def test_held_grace_days_left_the_least_bound_plus_60_days_counted_up_so_the_last_day_reads_1():
    plane, root, manifest, pinned = setup()
    edge = instant(EXPIRES) + 60 * DAY
    assert held_grace_days_left(root, EXPIRES) == 60
    assert held_grace_days_left(root, iso_ms(instant(EXPIRES) + DAY)) == 59
    assert held_grace_days_left(root, iso_ms(instant(EXPIRES) + DAY + 1000)) == 59
    assert held_grace_days_left(root, iso_ms(edge - 1000)) == 1, "the last day reads 1"
    assert held_grace_days_left(root, iso_ms(edge)) == 0
    assert held_grace_days_left(root, iso_ms(edge + 1000)) == -1
    assert held_grace_days_left(pinned, iso_ms(edge)) is None, "the pinned key alone: no bound"
    rotated = _resigned_root(root, plane.signing_key, notAfter=iso_ms(T0 + DAY))
    assert held_grace_days_left(rotated, iso_ms(T0 + 2 * DAY), manifest) == 59, "the key's notAfter is the nearer bound"
    assert held_grace_days_left(rotated, iso_ms(T0 + 2 * DAY)) == held_grace_days_left(root, iso_ms(T0 + 2 * DAY)), "no release: the root's bound alone"


def test_held_reads_a_keys_not_before_now_so_a_key_valid_from_after_the_release_was_issued_does_not_strand_it():
    plane, root, manifest, _pinned = setup()
    held = {"manifest": manifest, "root": root, "now": iso_ms(AFTER), "scope": SCOPE, "stored_generation": 0, "payloads": dict(plane.payloads), "root_expiry": "held"}
    later = _sign_root(_resigned_root(root, plane.signing_key, notBefore=iso_ms(instant(manifest["payload"]["issuedAt"]) + DAY)), plane.root_key)
    assert verify_manifest(**{**held, "root": later}).ok, "notBefore after issuedAt, before now: held"
    assert verify_disables_manifest(**{**held, "root": later}).ok
    future = _sign_root(_resigned_root(root, plane.signing_key, notBefore=iso_ms(AFTER + DAY)), plane.root_key)
    assert verify_manifest(**{**held, "root": future}).reason == "signing_key_expired", "notBefore after now: not yet valid"


def test_a_strict_issued_at_surrounding_whitespace_lifts_nothing():
    plane, root, manifest, _pinned = setup()
    held = {"manifest": manifest, "root": root, "now": iso_ms(AFTER), "scope": SCOPE, "stored_generation": 0, "payloads": dict(plane.payloads), "root_expiry": "held"}
    issued = manifest["payload"]["issuedAt"]
    for loose in (f"\ufeff{issued}", f"{issued}\u0085", f" {issued}"):
        assert verify_manifest(**{**held, "manifest": signed(manifest, {**manifest["payload"], "issuedAt": loose}, plane.signing_key)}).reason == "root_expired", repr(loose)


def test_a_host_restarting_on_store_json_under_an_expired_root_is_served_within_the_grace_and_refused_past_it_with_grace_expired():
    plane, root, _manifest, _pinned = setup()
    first = Host(plane, now=T0, vendored_bundle={"bundle": bundle_of(plane, root)})
    try:
        assert first.ap.generation == 1
        first.stop()
        edge = instant(EXPIRES) + 60 * DAY
        within = Host(plane, now=edge - 1000, state_dir=first.dir)
        assert within.ap.generation == 1, "the last second of the grace: still served"
        assert within.ap.status().grace_days_left == 1, "the last day reads 1"
        assert [r for r in within.ap.healthz()["reasons"] if r != "lease_expired"] == ["root_expired"]
        assert [(e["daysLeft"], e["graceDaysLeft"]) for e in within.events if e.get("event") == "grace_ending_soon"] == [(-60, 1)]
        within.stop()
        past = Host(plane, now=edge + 1000, state_dir=first.dir)
        assert past.ap.generation == 0, "60 days and a second: no verified release"
        assert [r for r in past.ap.healthz()["reasons"] if r != "lease_expired"] == ["no_verified_release", "grace_expired"]
        assert past.ap.status().grace_days_left == -1
        assert past.ap.status().last_refusal == "root_expired"
        assert [e["graceDaysLeft"] for e in past.events if e.get("event") == "grace_expired"] == [-1]
        past.stop()
    finally:
        first.done()


def test_a_running_host_past_the_grace_stops_serving_on_its_next_tick_its_disables_stand_and_a_renewed_root_serves_it_again():
    plane, root, _manifest, _pinned = setup()
    clock = {"ms": T0}
    host = Host(plane, now=lambda: clock["ms"], vendored_bundle={"bundle": bundle_of(plane, root)})
    try:
        ap = host.ap
        clock["ms"] = instant(EXPIRES) + DAY
        ap.sync_now()
        assert ap.generation == 1, "within the grace: served"
        assert ap.healthz()["reasons"] == ["root_expired"], "day 1"
        assert [e["graceDaysLeft"] for e in host.events if e.get("event") == "root_past_expires"] == [59], "crossing a threshold on a tick logs it"
        plane.promote([plane.slot(tag="support.reply", text="Reply from generation 2")], directives=[{"kind": "disable", "scope": "slot", "tag": "support.reply", "issuedAt": iso_ms(T0)}])
        refused = ap.apply_bundle(bundle_of(plane, root, reissued(plane.manifest, T0 + DAY, plane.signing_key)))
        assert (refused["outcome"], refused.get("reason")) == ("refused", "root_expired")
        assert ap.status().disabled["slots"] == ["support.reply"]
        clock["ms"] = instant(EXPIRES) + 60 * DAY + 1000
        ap.sync_now()
        ap.sync_now()
        assert ap.generation == 0, "past the grace: no longer served"
        assert ap.status().grace_days_left == -1
        assert ap.healthz()["reasons"] == ["no_verified_release", "grace_expired"], "day 61"
        assert [(e["generation"], e["reason"]) for e in host.events if e.get("event") == "release_past_grace"] == [(1, "root_expired")], "logged once"
        assert ap.status().disabled["slots"] == ["support.reply"], "issued before expiry: stands past the grace"
        # A renewed root (a later version, live) arrives in a bundle whose release is refused; the next tick serves the release in hand again.
        renewed = root_document(root_key=plane.root_key, signing_keys=[plane.signing_key], environment="prod", version=2, expires=iso_ms(clock["ms"] + 365 * DAY))
        plane.promote([plane.slot(tag="support.reply", text="Reply from generation 3")])
        forged = ap.apply_bundle(bundle_of(plane, renewed, resigned(plane.manifest)))
        assert (forged["outcome"], forged.get("reason")) == ("refused", "unknown_signing_key")
        assert ap.status().root_days_left == 365, "the renewed root is kept"
        ap.sync_now()
        assert ap.generation == 1, "served again"
        assert [e["generation"] for e in host.events if e.get("event") == "release_served_again"] == [1]
        assert ap.healthz()["reasons"] == []
    finally:
        host.done()


def test_a_release_kept_dark_keeps_its_own_directives_and_a_disable_taken_while_dark_joins_them_once_served_again():
    plane = FakeControlPlane(SCOPE)
    root = root_document(root_key=plane.root_key, signing_keys=[plane.signing_key], environment="prod", expires=EXPIRES)
    plane.promote([plane.slot(tag="support.reply", text="r1"), plane.slot(tag="support.other", text="o1")], directives=[{"kind": "disable", "scope": "slot", "tag": "support.other", "issuedAt": iso_ms(T0)}])
    clock = {"ms": T0}
    host = Host(plane, now=lambda: clock["ms"], vendored_bundle={"bundle": bundle_of(plane, root)})
    try:
        ap = host.ap
        clock["ms"] = instant(EXPIRES) + 60 * DAY + 1000
        ap.sync_now()
        assert ap.generation == 0
        plane.promote([plane.slot(tag="support.reply", text="r2"), plane.slot(tag="support.other", text="o2")], directives=[{"kind": "disable", "scope": "slot", "tag": "support.reply", "issuedAt": iso_ms(T0)}])
        refused = ap.apply_bundle(bundle_of(plane, root, reissued(plane.manifest, T0 + DAY, plane.signing_key)))
        assert (refused["outcome"], refused.get("reason")) == ("refused", "root_expired")
        assert ap.status().disabled["slots"] == ["support.other", "support.reply"], "dark: the held release's own disable and the new one"
        renewed = root_document(root_key=plane.root_key, signing_keys=[plane.signing_key], environment="prod", version=2, expires=iso_ms(clock["ms"] + 365 * DAY))
        plane.promote([plane.slot(tag="support.reply", text="r3")])
        ap.apply_bundle(bundle_of(plane, renewed, resigned(plane.manifest)))
        ap.sync_now()
        assert ap.generation == 1, "served again"
        assert ap.status().disabled["slots"] == ["support.other", "support.reply"], "served again: neither is lifted"
    finally:
        host.done()


def test_a_renewed_root_that_no_longer_lists_the_dark_releases_key_keeps_it_dark_logged_once_and_tried_again_only_on_a_change():
    plane, root, _manifest, _pinned = setup()
    clock = {"ms": T0}
    host = Host(plane, now=lambda: clock["ms"], vendored_bundle={"bundle": bundle_of(plane, root)})
    try:
        ap = host.ap
        clock["ms"] = instant(EXPIRES) + 60 * DAY + 1000
        ap.sync_now()
        assert ap.generation == 0
        renewed = root_document(root_key=plane.root_key, signing_keys=[new_key()], environment="prod", version=2, expires=iso_ms(clock["ms"] + 365 * DAY))
        plane.promote([plane.slot(tag="support.reply", text="r2")])
        ap.apply_bundle(bundle_of(plane, renewed, resigned(plane.manifest)))
        assert ap.status().root_days_left == 365, "the renewed root is kept"
        for _ in range(3):
            ap.sync_now()
        clock["ms"] += 60_000
        ap.sync_now()
        assert ap.generation == 0, "still dark"
        assert ap.status().grace_days_left == -1, "never positive while nothing is served"
        assert ap.healthz()["reasons"] == ["no_verified_release", "grace_expired"]
        assert ap.status().last_refusal == "unknown_signing_key"
        assert [e["reason"] for e in host.events if e.get("event") == "release_reload_refused"] == ["unknown_signing_key"], "once, under the renewed root: going dark already tried the old one"
        assert not [e for e in host.events if e.get("event") == "grace_check_failed"]
    finally:
        host.done()


def test_a_same_generation_bundle_carrying_a_renewed_root_is_taken_before_the_generation_decides():
    plane, root, gen1, _pinned = setup()
    clock = {"ms": T0}
    host = Host(plane, now=lambda: clock["ms"], vendored_bundle={"bundle": bundle_of(plane, root)})
    try:
        ap = host.ap
        plane.promote([plane.slot(tag="support.reply", text="Reply from generation 2")])
        assert ap.apply_bundle(bundle_of(plane, root))["outcome"] == "activated"
        clock["ms"] = instant(EXPIRES) + 60 * DAY + 1000
        ap.sync_now()
        assert ap.generation == 0
        stranger = root_document(root_key=new_key(), signing_keys=[plane.signing_key], environment="prod", version=2, expires=iso_ms(clock["ms"] + 365 * DAY))
        assert ap.apply_bundle(bundle_of(plane, stranger))["outcome"] == "unchanged"
        assert (ap.status().root_days_left or 0) < 0, "a root that does not chain is not taken"
        renewed = root_document(root_key=plane.root_key, signing_keys=[plane.signing_key], environment="prod", version=2, expires=iso_ms(clock["ms"] + 365 * DAY))
        assert ap.apply_bundle(bundle_of(plane, renewed)) == {"outcome": "unchanged", "generation": 2}
        assert ap.status().root_days_left == 365
        ap.sync_now()
        assert ap.generation == 2, "served again"
        older = ap.apply_bundle(bundle_of(plane, renewed, gen1))
        assert (older["outcome"], older.get("reason")) == ("refused", "generation_rollback"), "the manifest's own rules are unchanged"
        v3 = root_document(root_key=plane.root_key, signing_keys=[plane.signing_key], environment="prod", version=3, expires=iso_ms(clock["ms"] + 400 * DAY))
        assert ap.apply_bundle(bundle_of(plane, v3))["outcome"] == "unchanged"
        assert ap.status().root_days_left == 400, "an active host renews from the same generation too"
    finally:
        host.done()


def test_rollback_while_dark_keeps_the_rollbacks_target_in_hand_and_a_renewed_root_serves_it():
    plane, root, _manifest, _pinned = setup()
    clock = {"ms": T0}
    host = Host(plane, now=lambda: clock["ms"], vendored_bundle={"bundle": bundle_of(plane, root)})
    try:
        ap = host.ap
        plane.promote([plane.slot(tag="support.reply", text="Reply from generation 2")])
        assert ap.apply_bundle(bundle_of(plane, root))["outcome"] == "activated"
        clock["ms"] = instant(EXPIRES) + 60 * DAY + 1000
        ap.sync_now()
        assert ap.generation == 0
        with pytest.raises(StoreError) as raised:
            ap.rollback()
        assert raised.value.code == "root_expired"
        assert ap.generation == 0
        assert "grace_expired" in ap.healthz()["reasons"]
        renewed = root_document(root_key=plane.root_key, signing_keys=[plane.signing_key], environment="prod", version=2, expires=iso_ms(clock["ms"] + 365 * DAY))
        ap.apply_bundle(bundle_of(plane, renewed))
        ap.sync_now()
        assert ap.generation == 1, "the rollback's target serves"
        assert [e["generation"] for e in host.events if e.get("event") == "release_served_again"] == [1]
    finally:
        host.done()


def test_the_grace_check_runs_under_the_pass_lock_the_spool_minute_skips_while_a_pass_holds_it_and_sync_now_waits():
    """Deterministic: the pass lock is held from another thread, so nothing below races on timing."""
    plane, root, _manifest, _pinned = setup()
    clock = {"ms": T0}
    host = Host(plane, now=lambda: clock["ms"], vendored_bundle={"bundle": bundle_of(plane, root)})
    try:
        ap = host.ap
        clock["ms"] = instant(EXPIRES) + 60 * DAY + 1000
        holding, done = threading.Event(), threading.Event()

        def a_pass_in_flight() -> None:
            with ap._sync_lock:
                holding.set()
                done.wait(10)

        holder = threading.Thread(target=a_pass_in_flight)
        holder.start()
        assert holding.wait(10)
        ap._grace_tick()
        assert ap.generation == 1, "the spool minute skips: the pass in flight ends with its own check"
        waiting = threading.Thread(target=ap.sync_now)
        waiting.start()
        assert ap.generation == 1, "sync_now's own check waits for the lock"
        done.set()
        holder.join(10)
        waiting.join(10)
        assert not waiting.is_alive()
        assert ap.generation == 0, "once the lock is free, the check runs"
        ap._grace_tick()
        assert [e["generation"] for e in host.events if e.get("event") == "release_past_grace"] == [1]
    finally:
        host.done()


def test_past_the_grace_a_stores_slot_is_refused_with_its_expiry_code_and_a_staged_one_is_kept():
    plane, root, _manifest, _pinned = setup()
    first = Host(plane, now=T0, vendored_bundle={"bundle": bundle_of(plane, root)})
    try:
        plane.promote([plane.slot(tag="support.reply", text="Reply from generation 2")], apply_policy="unlock_required")
        assert first.ap.apply_bundle(bundle_of(plane, root))["outcome"] == "staged"
        first.stop()
        past = instant(EXPIRES) + 60 * DAY + 1000
        again = Host(plane, now=past, state_dir=first.dir)
        again.stop()
        assert any(e.get("event") == "staged_slot_unusable" for e in again.events)
        store = SlotStore.open(state_dir=first.dir, agent_id=SCOPE["agentId"], target=SCOPE["target"], key_provider=file_key(f"{SlotStore.path(state_dir=first.dir, agent_id=SCOPE['agentId'], target=SCOPE['target'])}/store.key"))
        assert store.state.get("staged"), "the staged slot is kept"
        for slot in (store.state["active"], store.state["staged"]):
            try:
                store.load(slot, now=iso_ms(past), root=root)
                raise AssertionError(f"{slot} loaded past the grace")
            except StoreError as error:
                assert (error.code, error.detail) == ("root_expired", None), slot
        assert store.load(store.state["active"], now=iso_ms(past - 2000), root=root).generation == 1, "within the grace it loads"
    finally:
        first.done()


def test_root_days_left_whole_days_negative_once_past_none_for_the_pinned_key_30_and_29_either_side_of_the_window():
    _plane, root, _manifest, pinned = setup("2027-02-25T20:19:21Z")
    assert root_days_left(pinned, "2027-02-26T00:00:00Z") is None
    assert root_days_left(root, "2027-02-26T00:00:00Z") == -1
    assert root_days_left(root, "2027-02-25T20:19:21Z") == -1, "at expires the root counts as expired"
    assert root_days_left(root, "2027-02-25T20:19:20Z") == 0, "the root's last second"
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


def test_root_expiry_for_held_while_the_host_holds_nothing_active_or_staged():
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
