"""The Python side of the ``no-stranding`` section (AIR-2002): ``serve_after`` runs one case of
``protocol/vectors/no-stranding.json`` on a real agent, as ``conformance/adapters/no-stranding.mjs`` does for TypeScript.
A fake control plane seals the release the host verifies, then the case's events happen to it (a restart on the same state
directory, or a new host from the fleet's datastore or a vendored bundle, among them), and the answer says what the host
serves afterwards and what its healthz reports. ``tests/test_no_stranding.py`` runs it directly, and the
conformance adapter (``examples/conformance-adapter/python/run_ops.py``) answers ``serveAfter`` with it.

Example::

    from tests.no_stranding import serve_after
    serve_after({"slot": "support.reply", "verified": {"text": "Reply"}, "events": [{"kind": "control_plane", "status": 503, "failures": 3}]})
    # {"started": True, "renders": True, "placement": "approved", "text": "Reply", "generation": 1, "healthz": "degraded", ...}
"""
from __future__ import annotations

import base64
import json
import shutil
import tempfile
import time
from typing import Any, Optional

from airprompter_agent import AirPrompterAgent
from airprompter_agent.agent import SyncOptions, TelemetryOptions
from airprompter_agent.core import HttpRequest, HttpResponse, create_plaintext_bundle
from airprompter_agent.core._util import instant, iso_ms
from airprompter_agent.core.protocol.canonical_json import canonical_bytes
from airprompter_agent.core.protocol.trust import key_thumbprint, public_jwk_of, sign_bytes
from airprompter_agent.sync import MemoryReleaseDatastore, ReleaseKey, StoredReleaseRow

from .control_plane import FakeControlPlane, new_key, root_document

SCOPE = {"organizationId": "org_ns", "agentId": "agt_no_stranding", "target": "prod"}
KW = {"organization_id": "org_ns", "agent_id": "agt_no_stranding", "target": "prod"}
ROOT_URL = "https://edge.test/roots/prod/root.json"
#: Events that only move the clock, the service's state or the fleet's copy: no sync pass follows them.
_CLOCK_ONLY = ("lease_lapsed", "root_expired", "recovered", "fleet_copy_resigned", "fleet_copy_reissued", "fleet_copy_issued_at", "fleet_copy_backdated")
#: ``fleet_copy_issued_at``: the copy's own ``issuedAt``, written looser than RFC 3339 (a date alone, a space, an extended
#: year, no offset) or wrapped in what a lenient reader would trim (a byte-order mark, U+0085, a leading space).
_LOOSE = {"date_only": lambda t: t[:10], "space_separator": lambda t: t.replace("T", " ", 1), "extended_year": lambda t: f"+00{t}", "no_offset": lambda t: t[:-1] if t.endswith("Z") else t, "bom": lambda t: f"\ufeff{t}", "next_line": lambda t: f"{t}\u0085", "leading_space": lambda t: f" {t}"}


def serve_after(args: dict[str, Any]) -> dict[str, Any]:
    """One case: ``{"slot", "verified": {"text", "leaseSeconds"?} | None, "events": [...]}`` → what the host serves."""
    slot: str = args["slot"]
    verified: Optional[dict[str, Any]] = args.get("verified")
    events: list[dict[str, Any]] = args["events"]
    dirs = [tempfile.mkdtemp(prefix="ap-no-stranding-")]
    plane = FakeControlPlane(SCOPE)
    # The agent's clock starts at the wall's (the fake seals ``issuedAt`` from the wall) and moves only by the case's events.
    clock = {"ms": time.time() * 1000.0}
    plane.now = lambda: clock["ms"]
    # What the service does now: answers, refuses (a status), or is gone (``timeout``); and whether this host's key still works.
    # Every root document expires a year after its ceremony on the case's clock, never on a fixed date.
    def root_expires() -> str:
        return iso_ms(clock["ms"] + 365 * 86_400_000)

    first_root = root_document(root_key=plane.root_key, signing_keys=[plane.signing_key], environment="prod", expires=root_expires())
    # ``fleet_copy``: the fleet's copy of the release this host verified, taken when it was sealed: what a puller writes to the
    # customer's datastore, or a bundle committed beside the code. Its notAfter is two years on, past the root's own expiry.
    # ``fleet_signer``: the key that sealed that copy; a rotation may retire it, and a thief may still hold it.
    state: dict[str, Any] = {"outage": None, "revoked": False, "root": first_root, "root_key": plane.root_key, "signer": plane.signing_key, "fleet_copy": None, "fleet_signer": None}
    served = plane.transport()

    def transport(request: HttpRequest) -> HttpResponse:
        if state["outage"] == "timeout":
            raise TimeoutError("The operation was aborted due to timeout")
        if state["outage"] is not None:
            return HttpResponse(int(state["outage"]), {"content-type": "application/json"}, b'{"error":"unavailable"}')
        path = request.url.split("?", 1)[0]
        if path.endswith("/root.json"):
            return HttpResponse(200, {"content-type": "application/json"}, json.dumps(state["root"]).encode("utf-8"))
        if state["revoked"] and "/v1/" in path:
            return HttpResponse(401, {"content-type": "application/json"}, b'{"error":"Unauthorized"}')
        return served(request)

    def promote(text: str, *, drop_payload: bool = False, protocol: Optional[str] = None, required_capabilities: Optional[list[str]] = None, lease_seconds: Optional[int] = None) -> None:
        sealed = plane.slot(tag=slot, text=text)
        if drop_payload:
            plane.payloads.pop(sealed["contentHash"], None)
        plane.promote([sealed], sign_with=state["signer"], protocol=protocol, required_capabilities=required_capabilities, **({"lease_seconds": lease_seconds} if lease_seconds else {}))

    def start(**source: Any) -> AirPrompterAgent:
        return AirPrompterAgent.start(**KW, api_key=plane.api_key, base_url="https://api.test", state_dir=dirs[-1], root={"pinned": public_jwk_of(plane.root_key)}, sync=SyncOptions(mode="on_invoke", root_url=ROOT_URL), transport=transport, now=lambda: clock["ms"], random=lambda: 0.5, telemetry=TelemetryOptions(upload=False), logger=lambda event: None, **source)

    def from_fleet_copy(source: str) -> dict[str, Any]:
        """A new host on an empty disk, its release from the fleet's copy: a datastore row, or a vendored bundle."""
        dirs.append(tempfile.mkdtemp(prefix="ap-no-stranding-"))
        copy = state["fleet_copy"]
        bundle = create_plaintext_bundle(copy)
        if source == "vendored_bundle":
            return {"vendored_bundle": {"bundle": bundle}}
        store = MemoryReleaseDatastore()
        payload = copy["manifest"]["payload"]
        store.put_release(ReleaseKey(SCOPE["organizationId"], SCOPE["agentId"], SCOPE["target"], None), StoredReleaseRow(generation=payload["generation"], release_digest=payload["releaseDigest"], bundle=json.dumps(bundle), created_at=copy["createdAt"], not_after=copy["notAfter"], rollout={"applyPolicy": "auto", "experiments": [], "disabled": {"agent": False, "slots": [], "arms": []}}))
        return {"datastore": {"store": store}}

    def passes(ap: AirPrompterAgent, n: int) -> None:
        for _ in range(n):
            ap.sync_now()

    def apply(event: dict[str, Any]) -> None:
        kind = event["kind"]
        if kind == "key_revoked":
            state["revoked"] = True
        elif kind == "control_plane":
            state["outage"] = event["status"]
        elif kind == "recovered":
            state["outage"] = None
            state["revoked"] = False
        elif kind == "lease_lapsed":
            clock["ms"] += event["seconds"] * 1000.0
        elif kind == "root_expired":
            # The clock moves a day past the root document's own expiry (and with it every lease).
            clock["ms"] = instant(state["root"]["signed"]["expires"]) + 86_400_000.0
        elif kind == "payload_missing":
            promote(event["text"], drop_payload=True)
        elif kind == "next_manifest":
            promote(event["text"])
        elif kind == "next_manifest_protocol":
            promote(event["text"], protocol=event["protocol"])
        elif kind == "next_manifest_capability":
            promote(event["text"], required_capabilities=[event["capability"]])
        elif kind == "root_rotated":
            # A ceremony: root version + 1 lists a new signing key that signs from then on, signed by the root key the host
            # trusts. The old signing key stays beside it unless ``retireOldKey``; with ``notAfterSeconds`` it stays with a
            # ``notAfter`` that many seconds from now, with ``notBeforeSeconds`` a ``notBefore``. With ``newRootKey`` the root key itself moves (R4): the old root key
            # signs to authorize the new one, and the new one signs as the next document will need.
            nxt = new_key()
            next_root = new_key() if event.get("newRootKey") else state["root_key"]
            document = root_document(root_key=next_root, signing_keys=[nxt] if event.get("retireOldKey") else [state["signer"], nxt], environment="prod", version=state["root"]["signed"]["version"] + 1, expires=root_expires())
            if event.get("notAfterSeconds") is not None:
                document["signed"]["keys"][key_thumbprint(state["signer"])]["notAfter"] = iso_ms(clock["ms"] + event["notAfterSeconds"] * 1000)
            if event.get("notBeforeSeconds") is not None:
                document["signed"]["keys"][key_thumbprint(state["signer"])]["notBefore"] = iso_ms(clock["ms"] + event["notBeforeSeconds"] * 1000)
            signers = [state["root_key"]] if next_root is state["root_key"] else [state["root_key"], next_root]
            state["root"] = {"signed": document["signed"], "signatures": [{"keyId": key_thumbprint(key), "alg": "ES256", "sig": sign_bytes(canonical_bytes(document["signed"]), key)} for key in signers]}
            state["root_key"] = next_root
            state["signer"] = nxt
        elif kind == "fleet_copy_resigned":
            # The fleet's copy re-signed by a key its own root does not list: no host may take it, expired root or not.
            stranger = new_key()
            copy = state["fleet_copy"]
            payload = copy["manifest"]["payload"]
            state["fleet_copy"] = {**copy, "manifest": {**copy["manifest"], "signatures": [{"keyId": key_thumbprint(stranger), "alg": "ES256", "sig": sign_bytes(canonical_bytes(payload), stranger)}]}}
        elif kind == "fleet_copy_reissued":
            # The fleet's copy issued now, after its root expired, by a key that root lists: a new release, not the one in hand.
            copy = state["fleet_copy"]
            payload = {**copy["manifest"]["payload"], "issuedAt": iso_ms(clock["ms"])}
            signer = state["signer"]
            state["fleet_copy"] = {**copy, "manifest": {**copy["manifest"], "payload": payload, "signatures": [{"keyId": key_thumbprint(signer), "alg": "ES256", "sig": sign_bytes(canonical_bytes(payload), signer)}]}}
        elif kind in ("fleet_copy_issued_at", "fleet_copy_backdated"):
            # Re-signed by the key that sealed the copy: its own issuedAt written loosely, or, that key retired since,
            # backdated to an hour before its own root's expiry.
            copy = state["fleet_copy"]
            issued_at = _LOOSE[event["form"]](copy["manifest"]["payload"]["issuedAt"]) if kind == "fleet_copy_issued_at" else iso_ms(instant(copy["keySet"]["signed"]["expires"]) - 3_600_000)
            payload = {**copy["manifest"]["payload"], "issuedAt": issued_at}
            signer = state["fleet_signer"]
            state["fleet_copy"] = {**copy, "manifest": {**copy["manifest"], "payload": payload, "signatures": [{"keyId": key_thumbprint(signer), "alg": "ES256", "sig": sign_bytes(canonical_bytes(payload), signer)}]}}
        elif kind == "root_untrusted":
            # A root document the host cannot follow (not signed by a key it trusts), and releases signed under it.
            nxt = new_key()
            state["root"] = root_document(root_key=new_key(), signing_keys=[nxt], environment="prod", version=state["root"]["signed"]["version"] + 1, expires=root_expires())
            state["signer"] = nxt
        else:
            raise ValueError(f"unknown event {kind}")

    ap: Optional[AirPrompterAgent] = None
    try:
        # A cold start (``verified: None``): the events are in force from the first request, the start's own pass included.
        if verified:
            promote(verified["text"], lease_seconds=verified.get("leaseSeconds", 3600))
            payloads = [{"contentHash": content_hash, "byteLength": len(data), "bytes": base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")} for content_hash, data in plane.payloads.items()]
            state["fleet_signer"] = state["signer"]
            state["fleet_copy"] = {"createdAt": iso_ms(clock["ms"]), "notAfter": iso_ms(clock["ms"] + 2 * 365 * 86_400_000), "manifest": plane.manifest, "keySet": state["root"], "payloads": payloads}
        else:
            for event in events:
                apply(event)
        try:
            ap = start()
        except Exception as error:  # noqa: BLE001 - a start that throws is the answer
            return {"started": False, "renders": False, "placement": "passthrough", "reason": getattr(error, "code", "start_failed"), "generation": 0, "healthz": "degraded", "healthzReasons": [], "refusal": None, "rootRefusal": None}
        for event in events:
            if event["kind"] == "restart":
                ap.stop()
                ap = None
                ap = start(**(from_fleet_copy(event["from"]) if event.get("from") else {}))
                passes(ap, event.get("failures", 0))
                continue
            if verified:
                apply(event)
            if event["kind"] not in _CLOCK_ONLY:
                passes(ap, event.get("failures", 1))
        return _answer(ap, slot)
    finally:
        if ap is not None:
            ap.stop()
        for directory in dirs:
            shutil.rmtree(directory, ignore_errors=True)


def _answer(ap: AirPrompterAgent, slot: str) -> dict[str, Any]:
    """What the host serves now: the placement a run gets, the release behind it, and healthz in its own words."""
    run = ap.open_run()
    try:
        placed = run.place(slot)
    finally:
        run.end()
    status = ap.status()
    health = ap.healthz()
    answer: dict[str, Any] = {"started": True, "renders": placed.kind == "approved", "placement": placed.kind}
    if placed.kind == "approved":
        answer["text"] = placed.instructions  # type: ignore[union-attr]
    else:
        answer["reason"] = placed.reason  # type: ignore[union-attr]
    answer.update({
        "generation": status.generation,
        "healthz": health["status"],
        "healthzReasons": list(health["reasons"]),
        "refusal": status.last_refusal,
        "rootRefusal": (status.root_refusal or {}).get("reason"),
    })
    return answer
