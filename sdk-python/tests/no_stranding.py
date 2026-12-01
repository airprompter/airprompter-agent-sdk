"""The Python side of the ``no-stranding`` section (AIR-2002): ``serve_after`` runs one case of
``protocol/vectors/no-stranding.json`` on a real agent, as ``conformance/adapters/no-stranding.mjs`` does for TypeScript.
A fake control plane seals the release the host verifies, then the case's events happen to it, and the answer says what
the host serves afterwards and what its healthz reports. ``tests/test_no_stranding.py`` runs it directly, and the
conformance adapter (``examples/conformance-adapter/python/run_ops.py``) answers ``serveAfter`` with it.

Example::

    from tests.no_stranding import serve_after
    serve_after({"slot": "support.reply", "verified": {"text": "Reply"}, "events": [{"kind": "control_plane", "status": 503, "failures": 3}]})
    # {"started": True, "renders": True, "placement": "approved", "text": "Reply", "generation": 1, "healthz": "degraded", ...}
"""
from __future__ import annotations

import json
import shutil
import tempfile
import time
from typing import Any, Optional

from airprompter_agent import AirPrompterAgent
from airprompter_agent.agent import SyncOptions, TelemetryOptions
from airprompter_agent.core import HttpRequest, HttpResponse
from airprompter_agent.core.protocol.canonical_json import canonical_bytes
from airprompter_agent.core.protocol.trust import key_thumbprint, public_jwk_of, sign_bytes

from .control_plane import FakeControlPlane, new_key, root_document

SCOPE = {"organizationId": "org_ns", "agentId": "agt_no_stranding", "target": "prod"}
KW = {"organization_id": "org_ns", "agent_id": "agt_no_stranding", "target": "prod"}
ROOT_URL = "https://edge.test/roots/prod/root.json"


def serve_after(args: dict[str, Any]) -> dict[str, Any]:
    """One case: ``{"slot", "verified": {"text", "leaseSeconds"?} | None, "events": [...]}`` → what the host serves."""
    slot: str = args["slot"]
    verified: Optional[dict[str, Any]] = args.get("verified")
    events: list[dict[str, Any]] = args["events"]
    work = tempfile.mkdtemp(prefix="ap-no-stranding-")
    plane = FakeControlPlane(SCOPE)
    # The agent's clock starts at the wall's (the fake seals ``issuedAt`` from the wall) and moves only by the case's events.
    clock = {"ms": time.time() * 1000.0}
    plane.now = lambda: clock["ms"]
    # What the service does now: answers, refuses (a status), or is gone (``timeout``); and whether this host's key still works.
    state: dict[str, Any] = {"outage": None, "revoked": False, "root": plane.root, "root_key": plane.root_key, "signer": plane.signing_key}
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

    def start() -> AirPrompterAgent:
        return AirPrompterAgent.start(**KW, api_key=plane.api_key, base_url="https://api.test", state_dir=work, root={"pinned": public_jwk_of(plane.root_key)}, sync=SyncOptions(mode="on_invoke", root_url=ROOT_URL), transport=transport, now=lambda: clock["ms"], random=lambda: 0.5, telemetry=TelemetryOptions(upload=False), logger=lambda event: None)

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
        elif kind == "payload_missing":
            promote(event["text"], drop_payload=True)
        elif kind == "next_manifest":
            promote(event["text"])
        elif kind == "next_manifest_protocol":
            promote(event["text"], protocol=event["protocol"])
        elif kind == "next_manifest_capability":
            promote(event["text"], required_capabilities=[event["capability"]])
        elif kind == "root_rotated":
            # A ceremony: root version + 1 lists a new signing key (and, unless ``retireOldKey``, the old one beside it), signed
            # by the root key the host trusts. With ``newRootKey`` the root key itself moves too (R4): the old key signs to
            # authorize the new one, and the new one signs as the next document will need.
            nxt = new_key()
            next_root = new_key() if event.get("newRootKey") else state["root_key"]
            document = root_document(root_key=next_root, signing_keys=[nxt] if event.get("retireOldKey") else [state["signer"], nxt], environment="prod", version=state["root"]["signed"]["version"] + 1)
            if next_root is not state["root_key"]:
                old = state["root_key"]
                document = {"signed": document["signed"], "signatures": [{"keyId": key_thumbprint(old), "alg": "ES256", "sig": sign_bytes(canonical_bytes(document["signed"]), old)}, *document["signatures"]]}
            state["root"] = document
            state["root_key"] = next_root
            state["signer"] = nxt
        elif kind == "root_untrusted":
            # A root document the host cannot follow (not signed by a key it trusts), and releases signed under it.
            nxt = new_key()
            state["root"] = root_document(root_key=new_key(), signing_keys=[nxt], environment="prod", version=state["root"]["signed"]["version"] + 1)
            state["signer"] = nxt
        else:
            raise ValueError(f"unknown event {kind}")

    ap: Optional[AirPrompterAgent] = None
    try:
        # A cold start (``verified: None``): the events are in force from the first request, the start's own pass included.
        if verified:
            promote(verified["text"], lease_seconds=verified.get("leaseSeconds", 3600))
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
                ap = start()
                passes(ap, event.get("failures", 0))
                continue
            if verified:
                apply(event)
            if event["kind"] not in ("lease_lapsed", "recovered"):
                passes(ap, event.get("failures", 1))
        return _answer(ap, slot)
    finally:
        if ap is not None:
            ap.stop()
        shutil.rmtree(work, ignore_errors=True)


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
