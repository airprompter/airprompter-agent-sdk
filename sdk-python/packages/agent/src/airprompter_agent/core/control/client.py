"""The three reads a runtime makes, over outbound HTTPS with the Agent key:
the edge pointer (no key), the manifest (ETag / 304), and payloads by
content hash (inline or a presigned redirect, which the client follows).
Nothing here decides anything; the trust chain runs on what comes back.

Example::

    client = SyncClient(base_url="https://api.airprompter.com", agent_id="agt_1", target="prod", api_key=agent_key)
    fetched = client.manifest(if_none_match=last_etag)   # status: ok | not_modified | not_found | unauthorized | forbidden | error
    if fetched.status == "ok":
        data = client.payload(fetched.manifest["payload"]["slots"][0]["contentHash"])   # bytes, or None for a 404
    client.close()
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, Optional
from urllib.parse import quote, urlencode

from .._util import parse_json
from ..http import HttpRequest, HttpResponse, Transport, close_transport, default_transport, require_transport, send
from ..protocol.live_ramp_step import parse_rollout_holds
from ..protocol.types import RolloutHold


#: How long the edge pointer may take: it is a few hundred bytes from a CDN, and the origin is the fallback.
EDGE_TIMEOUT_SECONDS = 5.0


@dataclass
class ManifestFetch:
    status: str  # "ok" | "not_modified" | "not_found" | "unauthorized" | "forbidden" | "error"
    manifest: Optional[dict[str, Any]] = None
    etag: Optional[str] = None
    generation: Optional[int] = None
    code: Optional[str] = None
    http_status: Optional[int] = None
    #: The edge pointer this target's answers name (``x-agent-edge-pointer-url``); None on a deployment without an edge.
    edge_pointer_url: Optional[str] = None
    #: 0.4.2: what ``x-agent-holds`` said on a 200 or a 304; None when absent or malformed (no read at all).
    holds: Optional[list[RolloutHold]] = None


@dataclass
class EdgePointerFetch:
    status: str  # "ok" | "not_modified" | "unavailable"
    pointer: Optional[dict[str, Any]] = None
    etag: Optional[str] = None


@dataclass
class HeartbeatResult:
    status: str  # "ok" | "refused" | "error"
    response: Optional[dict[str, Any]] = None
    http_status: Optional[int] = None
    code: Optional[str] = None


def holds_header(value: Optional[str]) -> Optional[list[RolloutHold]]:
    """``x-agent-holds`` as rollout holds: JSON in the edge pointer's ``holds`` shape, or None (absent, not JSON, malformed)."""
    if value is None:
        return None
    try:
        return parse_rollout_holds(parse_json(value))
    except ValueError:
        return None


def _refusal_code(text: str) -> Optional[str]:
    try:
        details = parse_json(text).get("details") or {}
        code = details.get("code")
        return str(code) if code is not None else None
    except (ValueError, AttributeError):
        return None


class SyncClient:
    def __init__(self, *, base_url: str, agent_id: str, target: str, api_key: str, transport: Optional[Transport] = None, user_agent: str = "airprompter-agent-sdk-python", timeout: float = 30.0):
        self._base_url = base_url.rstrip("/")
        self._agent_id = agent_id
        self._target = target
        self._api_key = api_key
        self._user_agent = user_agent
        self._timeout = timeout
        self._transport = require_transport(transport) or default_transport()

    def close(self) -> None:
        close_transport(self._transport)

    def _send(self, method: str, url: str, headers: dict[str, str], content: bytes = b"") -> HttpResponse:
        # A payload may answer with a presigned redirect: every read follows one, and the key stays on this origin.
        return send(self._transport, HttpRequest(method, url, headers, content, timeout=self._timeout))

    def _headers(self, **extra: str) -> dict[str, str]:
        return {"authorization": f"Bearer {self._api_key}", "user-agent": self._user_agent, **extra}

    def edge_pointer(self, url: str, etag: Optional[str]) -> EdgePointerFetch:
        # The URL may be the server's word (the heartbeat, a manifest answer): no key goes with it, a redirect is no answer
        # (so it never leads to another scheme or host), and an unreachable CDN holds a pass for seconds, not the full timeout.
        headers = {"user-agent": self._user_agent}
        if etag:
            headers["if-none-match"] = etag
        response = self._transport(HttpRequest("GET", url, headers, timeout=min(EDGE_TIMEOUT_SECONDS, self._timeout)))
        if response.status == 304:
            return EdgePointerFetch("not_modified")
        if response.status != 200:
            return EdgePointerFetch("unavailable")
        return EdgePointerFetch("ok", pointer=parse_json(response.text), etag=response.header("etag"))

    def manifest(self, *, if_none_match: Optional[str] = None, wait: Optional[int] = None) -> ManifestFetch:
        url = f"{self._base_url}/v1/agents/{quote(self._agent_id, safe='')}/targets/{self._target}/manifest"
        if wait:
            url += "?" + urlencode({"wait": str(wait)})
        headers = self._headers(**({"if-none-match": if_none_match} if if_none_match else {}))
        response = self._send("GET", url, headers)
        status = response.status
        edge_pointer_url = response.header("x-agent-edge-pointer-url")
        # 0.4.2: the rollout holds as they stand at this answer, on a 200 and a 304 alike.
        holds = holds_header(response.header("x-agent-holds"))
        if status == 304:
            return ManifestFetch("not_modified", edge_pointer_url=edge_pointer_url, holds=holds)
        if status == 404:
            return ManifestFetch("not_found")
        if status == 401:
            return ManifestFetch("unauthorized")
        if status == 403:
            return ManifestFetch("forbidden", code=_refusal_code(response.text))
        if status != 200:
            return ManifestFetch("error", http_status=status)
        generation = response.header("x-agent-generation")
        return ManifestFetch("ok", manifest=parse_json(response.text), etag=response.header("etag"), generation=int(generation) if generation else None, edge_pointer_url=edge_pointer_url, holds=holds)

    def heartbeat(self, body: dict[str, Any]) -> HeartbeatResult:
        """T9: the heartbeat. Content-free by schema; the response carries the cadence, the expiry and (T12) the upload grant."""
        url = f"{self._base_url}/v1/agents/{quote(self._agent_id, safe='')}/targets/{self._target}/heartbeat"
        response = self._send("POST", url, self._headers(**{"content-type": "application/json"}), json.dumps(body).encode("utf-8"))
        status = response.status
        if status == 200:
            return HeartbeatResult("ok", response=parse_json(response.text))
        if status in (400, 401, 403, 429):
            return HeartbeatResult("refused", http_status=status, code=_refusal_code(response.text))
        return HeartbeatResult("error", http_status=status)

    def payload(self, content_hash: str) -> Optional[bytes]:
        url = f"{self._base_url}/v1/agents/{quote(self._agent_id, safe='')}/payloads/{content_hash}"
        response = self._send("GET", url, self._headers())
        if response.status == 404:
            return None
        if response.status != 200:
            raise RuntimeError(f"payload {content_hash}: HTTP {response.status}")
        return response.content
