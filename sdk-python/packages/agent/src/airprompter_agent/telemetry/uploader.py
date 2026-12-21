"""The spool uploader (T26 P4, D52/D66; S5 brings it to hosts with no daemon).

Closed segments from ANY writer in ``<store>/spool/telemetry/`` are validated
line by line against the spool row contract: an unknown field is stripped, a
row a later 0.4.x wrote is skipped and counted, and only corruption quarantines
a segment. What is left is POSTed straight to S3 under the heartbeat's presigned grant — one
in flight per host, oldest first, exponential backoff with full jitter
(1 s → 5 min), acknowledged segments deleted (S6), ``quarantine/`` and
``exported/`` capped in bytes and swept by age, the host budget enforced
across writers with the loss written as a ``dropped`` row. Nothing here reads a row for
anything but its shape. Parity with ``sdk-typescript/packages/telemetry/src/uploader.ts``.

A grant is per INSTANCE prefix (``org/{org}/agent/{agent}/{target}/{instance}/``):
``grant_for(instance_id)`` is the heartbeat carrying that writer's instance
id — the runtime's own on a host with no daemon (S5).

Example::

    uploader = SpoolUploader(directory=spool_dir, instance_id="i-hostprocess000",
                             grant_for=lambda instance_id: ap.request_upload_grant(instance_id=instance_id, instance_class="resident"),   # a heartbeat per writer
                             interval_seconds=300)
    uploader.start()                 # a pass every interval, phase-jittered so a fleet does not upload together
    result = uploader.run_once()     # or one pass now: result.uploaded, result.quarantined, result.dropped, result.held, result.left
    uploader.stop()
    uploader.drain(deadline=time.monotonic() + 2)   # at exit: the last pass, bounded (AIR-2677)
"""

from __future__ import annotations

import inspect
import json
import math
import os
import random as _random
import re
import secrets
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Mapping, Optional

from airprompter_agent.core import instant
from airprompter_agent.core._util import iso_ms, parse_json
from airprompter_agent.core import FsPort, OsFs, fs_failure_code
from airprompter_agent.core import outcome_totals_fit, valid_audience_ids, valid_audience_minute
from airprompter_agent.core._util import iso_seconds
from airprompter_agent.core import SLOT_TAG, STEP_STATUSES, WINDOW_STATUSES, utf16_length, valid_step_name
from airprompter_agent.core import UploadOutcome, UploadSegment, UploadSink, sink_status
from airprompter_agent.core import HttpRequest, Transport, require_transport, send_once
from .spool.manifest import MANIFEST_GRACE_MS, MANIFEST_NAME, manifest_name_of, read_segment_manifest, segment_name_of_manifest, sha256_hex
from .spool.writer import HOST_SPOOL_BUDGET_BYTES, LATENCY_BUCKET_EDGES_MS, SEGMENT_MAX_BYTES, SegmentNames, epoch_minute

UPLOAD_BACKOFF_BASE_MS = 1000
UPLOAD_BACKOFF_CAP_MS = 5 * 60 * 1000
QUARANTINE_RETENTION_MS = 24 * 60 * 60 * 1000
#: S6: ``quarantine/`` and ``exported/`` are capped in bytes, oldest first — a buggy third-party writer cannot fill the disk through quarantine.
QUARANTINE_CAP_BYTES = 10 * 1024 * 1024
EXPORTED_CAP_BYTES = 10 * 1024 * 1024
#: S6: an ``.open`` segment untouched this long has no writer behind it; it is closed and uploaded like any other.
OPEN_SEGMENT_RECLAIM_MS = 60 * 60 * 1000
#: S6: the uploader stamps its last acknowledged upload here, so ``airprompter status`` can say it without a daemon.
LAST_UPLOAD_MARKER = ".last-upload"
#: A grant is refreshed this long before its ``expiresAt``, so an upload never starts on one about to lapse.
GRANT_REFRESH_MARGIN_MS = 60 * 1000
SEGMENT_NAME = re.compile(r"^seg-([A-Za-z0-9._~-]{8,64})-(\d+)-(\d+)\.ndjson$")
OPEN_SEGMENT_NAME = re.compile(r"^seg-([A-Za-z0-9._~-]{8,64})-(\d+)-(\d+)\.ndjson\.open$")

# ---------------------------------------------------------------------------
# Row validation: the spool contract, structurally
# ---------------------------------------------------------------------------

_INSTANCE_ID = re.compile(r"^[A-Za-z0-9._~-]{8,64}$")
_TAG = SLOT_TAG
_ARM = SLOT_TAG
_ARTIFACT_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")
_OUTCOME_NAME = re.compile(r"^[a-z][a-zA-Z0-9]{0,31}$")
_DATE_TIME = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$", re.ASCII)
#: A later 0.4.x may add an error class, a usage source or a refusal reason: a reader takes the shape, not the list.
_SLUG = re.compile(r"[a-z][a-z0-9_]{0,31}")
_ROW_VERSIONS = {"window": 5, "step": 2, "refusal": 1, "dropped": 1}
_TOKEN_MOMENTS = ("input", "cachedInput", "output", "inputOutput", "inputCached", "cachedOutput")
_WINDOW_FIELDS = ("type", "v", "artifactId", "audienceIds", "outcomeRunMinute", "minute", "instanceId", "instanceClass", "tag", "versionId", "arm", "model", "status", "errorClass", "usageSource", "toolsReported", "count", "modelCalls", "agentRun", "callsReportedRuns", "settingsLeftOffRuns", "tools", "latencyMs", "tokens", "tokensSq", "checks", "outcomes", "sdk")
_STEP_FIELDS = ("type", "v", "artifactId", "audienceIds", "minute", "instanceId", "instanceClass", "tag", "versionId", "arm", "model", "step", "status", "errorClass", "usageSource", "toolsReported", "modelCalls", "latencyMs", "tokens", "tools", "sdk")
_WINDOW_ONLY_FIELDS = ("tokensSq", "count", "outcomes", "checks")
_REFUSAL_FIELDS = ("type", "v", "at", "instanceId", "reason", "generation", "tag")
_DROPPED_FIELDS = ("type", "v", "at", "instanceId", "segments", "lines", "bytes")


def _is_int(value: Any, minimum: int = 0) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= minimum


def _is_str(value: Any, maximum: int) -> bool:
    return isinstance(value, str) and utf16_length(value) <= maximum


def _is_finite(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:  # an integer past every double
        return False


def _is_moment(value: Any) -> bool:
    return _is_finite(value) and value >= 0


def _is_slug(value: Any) -> bool:
    return isinstance(value, str) and _SLUG.fullmatch(value) is not None


def _histogram_fits(latency: Any) -> bool:
    return isinstance(latency, Mapping) and isinstance(latency.get("buckets"), list) and len(latency["buckets"]) == len(LATENCY_BUCKET_EDGES_MS) and all(_is_int(b) for b in latency["buckets"]) and _is_int(latency.get("sum"))


def _tokens_fit(tokens: Any) -> bool:
    return isinstance(tokens, Mapping) and _is_int(tokens.get("input")) and _is_int(tokens.get("output")) and ("cachedInput" not in tokens or _is_int(tokens["cachedInput"]))


def _tools_fit(tools: Any) -> bool:
    return isinstance(tools, Mapping) and _is_int(tools.get("calls")) and _is_int(tools.get("errors"))


def _pick(obj: Mapping[str, Any], fields: tuple[str, ...], path: str, stripped: list[str]) -> dict[str, Any]:
    """Only the named fields survive; what went is named in ``stripped``, path first. No value is ever read."""
    kept: dict[str, Any] = {}
    for key, value in obj.items():
        if key in fields:
            kept[key] = value
        else:
            stripped.append(f"{path}{key}")
    return kept


def _pick_nested(row: Mapping[str, Any], stripped: list[str]) -> dict[str, Any]:
    """The nested objects of a window or step row, down to what this reader knows."""
    nested = dict(row)
    for field_name, fields in (("latencyMs", ("buckets", "sum")), ("tokens", ("input", "cachedInput", "output")), ("tools", ("calls", "errors")), ("tokensSq", _TOKEN_MOMENTS), ("checks", ("passed", "failed"))):
        if isinstance(row.get(field_name), Mapping):
            nested[field_name] = _pick(row[field_name], fields, f"{field_name}.", stripped)
    if isinstance(row.get("outcomes"), Mapping):
        nested["outcomes"] = {name: _pick(entry, ("n", "sum", "sumSq"), f"outcomes.{name}.", stripped) if isinstance(entry, Mapping) else entry for name, entry in row["outcomes"].items()}
    return nested


def _dimension_reason(value: Mapping[str, Any]) -> Optional[str]:
    """The fields a run dimension shares between window and step rows, in the order a reason names them."""
    if not _is_str(value.get("artifactId"), 128) or not _ARTIFACT_ID.fullmatch(value["artifactId"]):
        return "artifactId"
    if "audienceIds" in value and not valid_audience_ids(value["audienceIds"]):
        return "audienceIds"
    if not valid_audience_minute(value.get("minute")):
        return "minute"
    if value.get("instanceClass") not in ("resident", "ephemeral"):
        return "instanceClass"
    if not _is_str(value.get("tag"), 128) or not _TAG.fullmatch(value["tag"]):
        return "tag"
    if not _is_str(value.get("versionId"), 128):
        return "versionId"
    if not _is_str(value.get("arm"), 32) or not _ARM.fullmatch(value["arm"]):
        return "arm"
    if not _is_str(value.get("model"), 128):
        return "model"
    error_class = value.get("errorClass")
    if error_class is not None and not _is_slug(error_class):
        return "errorClass"
    if not _is_slug(value.get("usageSource")):
        return "usageSource"
    if not isinstance(value.get("toolsReported"), bool):
        return "toolsReported"
    if not _is_int(value.get("modelCalls")):
        return "modelCalls"
    if not _tools_fit(value.get("tools")):
        return "tools"
    if not _histogram_fits(value.get("latencyMs")):
        return "latencyMs"
    if not _tokens_fit(value.get("tokens")):
        return "tokens"
    if "sdk" in value and not _is_str(value["sdk"], 64):
        return "sdk"
    return None


def _window_reason(value: Mapping[str, Any]) -> Optional[str]:
    dimension = _dimension_reason(value)
    if dimension:
        return dimension
    if value.get("status") not in WINDOW_STATUSES:
        return "status"
    count = value.get("count")
    if not _is_int(count):
        return "count"
    if not _is_int(value.get("agentRun")) or value["agentRun"] > count:
        return "agentRun"
    # Protocol 0.4.1. Absent: an earlier writer, which says nothing about its calls.
    if "callsReportedRuns" in value and (not _is_int(value["callsReportedRuns"]) or value["callsReportedRuns"] > count):
        return "callsReportedRuns"
    # 0.4.6 (AIR-2576): runs that made a call without a sealed setting. Absent: none, or an earlier writer.
    if "settingsLeftOffRuns" in value and (not _is_int(value["settingsLeftOffRuns"]) or value["settingsLeftOffRuns"] > count):
        return "settingsLeftOffRuns"
    filing, original = value["minute"], value.get("outcomeRunMinute")
    if "outcomeRunMinute" in value and (not valid_audience_minute(original) or instant(original) > instant(filing)):
        return "outcomeRunMinute"
    outcomes = value.get("outcomes")
    if count == 0 and (original is None or not isinstance(outcomes, Mapping) or not outcomes):
        return "outcomeRunMinute"
    if count > 0 and original is not None and instant(original) != instant(filing):
        return "outcomeRunMinute"
    latency, tokens, tools = value["latencyMs"], value["tokens"], value["tools"]
    checks = value.get("checks")
    if count == 0 and (value.get("toolsReported") is not False or value["modelCalls"] != 0 or tools["calls"] != 0 or tools["errors"] != 0 or latency["sum"] != 0 or tokens["input"] != 0 or tokens["output"] != 0 or (tokens.get("cachedInput") or 0) != 0 or "tokensSq" in value or (isinstance(checks, Mapping) and ((checks.get("passed") or 0) != 0 or (checks.get("failed") or 0) != 0))):
        return "feedback_measurements"
    if count > 0:
        moments = value.get("tokensSq")
        if not isinstance(moments, Mapping) or not all(_is_moment(moments.get(name)) for name in _TOKEN_MOMENTS):
            return "tokensSq"
    if "checks" in value and (not isinstance(checks, Mapping) or ("passed" in checks and not _is_int(checks["passed"])) or ("failed" in checks and not _is_int(checks["failed"]))):
        return "checks"
    if "outcomes" in value:
        if not isinstance(outcomes, Mapping):
            return "outcomes"
        for name, entry in outcomes.items():
            if not _OUTCOME_NAME.fullmatch(name) or not isinstance(entry, Mapping) or not _is_int(entry.get("n")) or not _is_finite(entry.get("sum")) or not _is_moment(entry.get("sumSq")):
                return f"outcomes:{name}"
    if sum(latency["buckets"]) != count:
        return "histogram"
    return None


def _step_reason(value: Mapping[str, Any]) -> Optional[str]:
    dimension = _dimension_reason(value)
    if dimension:
        return dimension
    if not valid_step_name(value.get("step")):
        return "step"
    if value.get("status") not in STEP_STATUSES:
        return "status"
    if sum(value["latencyMs"]["buckets"]) != value["modelCalls"]:
        return "histogram"
    return None


@dataclass
class RowVerdict:
    """``row``: the line as it may leave this host, holding only the fields this reader knows; ``stripped`` names the rest.
    ``later``: a row this reader cannot read and a later 0.4.x may have written. It is skipped and counted, and only the
    line goes. Anything else refused is corruption, and quarantines the segment."""

    ok: bool
    reason: Optional[str] = None
    row: Optional[dict[str, Any]] = None
    stripped: list[str] = field(default_factory=list)
    later: bool = False


def validate_spool_row(value: Any) -> RowVerdict:
    """One parsed line against the contract. The reason names the first field that does not fit, never the value."""
    if not isinstance(value, Mapping):
        return RowVerdict(False, "not_an_object")
    kind = value.get("type")
    if not isinstance(kind, str) or kind not in _ROW_VERSIONS:
        return RowVerdict(False, "unknown_type", later=True)
    version = value.get("v")
    if isinstance(version, bool) or version != _ROW_VERSIONS[kind]:
        return RowVerdict(False, "v", later=True)
    instance_id = value.get("instanceId")
    if not _is_str(instance_id, 64) or not _INSTANCE_ID.fullmatch(instance_id):
        return RowVerdict(False, "instanceId")
    stripped: list[str] = []
    if kind == "window" or kind == "step":
        # A member of the other row form is a crossed row, not a later one: the two forms never mix.
        crossed = next((name for name in (("step",) if kind == "window" else _WINDOW_ONLY_FIELDS) if name in value), None)
        if crossed:
            return RowVerdict(False, f"unknown_field:{crossed}")
        reason = _window_reason(value) if kind == "window" else _step_reason(value)
        if reason is not None:
            # A status is a closed list per row type: one this reader lacks is a later writer's, skipped and counted.
            return RowVerdict(False, reason, later=reason == "status")
        row = _pick_nested(_pick(value, _WINDOW_FIELDS if kind == "window" else _STEP_FIELDS, "", stripped), stripped)
        # AIR-2318: a catalogue outcome whose totals its signal cannot reach goes alone, named in ``stripped``; the row
        # keeps its runs. A feedback-only row left with nothing is corruption.
        outcomes = row.get("outcomes") if kind == "window" else None
        if isinstance(outcomes, Mapping):
            unfit = [name for name, entry in outcomes.items() if not outcome_totals_fit(name, entry)]
            if unfit and len(unfit) == len(outcomes) and value["count"] == 0:
                return RowVerdict(False, f"outcomes:{unfit[0]}")
            stripped.extend(f"outcomes.{name}" for name in unfit)
            if unfit and len(unfit) == len(outcomes):
                del row["outcomes"]
            elif unfit:
                row["outcomes"] = {name: entry for name, entry in outcomes.items() if name not in unfit}
        return RowVerdict(True, row=row, stripped=stripped)
    if not _is_str(value.get("at"), 64) or not _DATE_TIME.fullmatch(value["at"]):
        return RowVerdict(False, "at")
    if kind == "refusal":
        if not _is_slug(value.get("reason")):
            return RowVerdict(False, "reason")
        if not _is_int(value.get("generation")):
            return RowVerdict(False, "generation")
        if "tag" not in value or not (value["tag"] is None or (_is_str(value["tag"], 128) and _TAG.fullmatch(value["tag"]))):
            return RowVerdict(False, "tag")
        return RowVerdict(True, row=_pick(value, _REFUSAL_FIELDS, "", stripped), stripped=stripped)
    if "lines" in value and not _is_int(value["lines"], 1):
        return RowVerdict(False, "lines")
    if not _is_int(value.get("segments"), 0 if "lines" in value else 1):
        return RowVerdict(False, "segments")
    if not _is_int(value.get("bytes")):
        return RowVerdict(False, "bytes")
    return RowVerdict(True, row=_pick(value, _DROPPED_FIELDS, "", stripped), stripped=stripped)


@dataclass
class SegmentInspection:
    #: What may leave this host: known rows, known fields, and one ``dropped`` row when lines were skipped.
    rows: list[dict[str, Any]] = field(default_factory=list)
    #: Corruption, by line (1-based) and reason; empty means the segment may ship.
    invalid: list[dict[str, Any]] = field(default_factory=list)
    #: Lines a later 0.4.x may have written: skipped one by one, counted in the ``dropped`` row.
    skipped: list[dict[str, Any]] = field(default_factory=list)
    #: Fields this reader does not know, by line. They never leave the host.
    stripped: list[dict[str, Any]] = field(default_factory=list)
    #: A last line without its newline (a crashed writer): skipped, never counted as invalid.
    partial_tail: bool = False
    #: The whole lines to send: the file's own bytes when nothing was changed, else ``rows`` serialised again.
    payload: bytes = b""


def _row_line(row: Mapping[str, Any]) -> bytes:
    text = json.dumps(row, separators=(",", ":"), ensure_ascii=False) + "\n"
    try:
        return text.encode("utf-8")
    except UnicodeEncodeError:  # a lone surrogate, which UTF-8 cannot carry, stays escaped
        return (json.dumps(row, separators=(",", ":")) + "\n").encode("utf-8")


def inspect_segment(data: bytes, instance_id: str, now_ms: Optional[float] = None) -> SegmentInspection:
    """Every line of a segment against the contract; ``instance_id`` (from the file name) is authoritative for every row."""
    text = data.decode("utf-8", errors="replace")
    partial_tail = len(text) > 0 and not text.endswith("\n")
    lines = text.split("\n")
    lines.pop()  # the partial tail, or the empty string after the final newline
    inspection = SegmentInspection(partial_tail=partial_tail)
    skipped_bytes = 0
    for index, line in enumerate(lines):
        if not line.strip():
            continue
        try:
            parsed = parse_json(line)
        except ValueError:
            inspection.invalid.append({"line": index + 1, "reason": "not_json"})
            continue
        verdict = validate_spool_row(parsed)
        if verdict.ok and verdict.row is not None:
            if verdict.row.get("instanceId") != instance_id:
                inspection.invalid.append({"line": index + 1, "reason": "instance_mismatch"})
            else:
                inspection.rows.append(verdict.row)
                inspection.stripped.extend({"line": index + 1, "field": name} for name in verdict.stripped)
        elif verdict.later:
            inspection.skipped.append({"line": index + 1, "reason": verdict.reason})
            skipped_bytes += len(line.encode("utf-8", "surrogatepass")) + 1
        else:
            inspection.invalid.append({"line": index + 1, "reason": verdict.reason})
    if inspection.skipped:
        inspection.rows.append({"type": "dropped", "v": 1, "at": iso_seconds(time.time() * 1000 if now_ms is None else now_ms), "instanceId": instance_id, "segments": 0, "lines": len(inspection.skipped), "bytes": skipped_bytes})
    whole = data[: data.rfind(b"\n") + 1] if partial_tail else data
    inspection.payload = whole if not inspection.skipped and not inspection.stripped else b"".join(_row_line(row) for row in inspection.rows)
    return inspection


# ---------------------------------------------------------------------------
# The POST: a presigned S3 POST policy, multipart/form-data, fields verbatim then key then file
# ---------------------------------------------------------------------------


@dataclass
class UploadGrant:
    grant_id: str
    url: str
    fields: dict[str, str]
    key_prefix: str
    expires_at: str
    max_object_bytes: int
    content_type: str = "application/x-ndjson"

    @classmethod
    def from_wire(cls, value: Mapping[str, Any]) -> Optional["UploadGrant"]:
        if not isinstance(value, Mapping) or not isinstance(value.get("url"), str):
            return None
        return cls(str(value.get("grantId", "")), value["url"], {str(k): str(v) for k, v in (value.get("fields") or {}).items()}, str(value.get("keyPrefix", "")), str(value.get("expiresAt", "")), int(value.get("maxObjectBytes", SEGMENT_MAX_BYTES)), str(value.get("contentType") or "application/x-ndjson"))


@dataclass
class GrantDecision:
    kind: str  # "grant" | "hold" | "unavailable"
    grant: Optional[UploadGrant] = None
    upload_interval_seconds: Optional[int] = None
    retry_after_seconds: Optional[int] = None
    reason: Optional[str] = None


def multipart_body(boundary: str, fields: list[tuple[str, str]], file_name: str, content_type: str, data: bytes) -> bytes:
    parts: list[bytes] = []
    for name, value in fields:
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode("utf-8"))
    parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{file_name}"\r\nContent-Type: {content_type}\r\n\r\n'.encode("utf-8"))
    parts.append(data)
    parts.append(f"\r\n--{boundary}--\r\n".encode("utf-8"))
    return b"".join(parts)


@dataclass
class PostOutcome:
    status: str  # "ok" | "refused" | "too_large" | "network"
    key: Optional[str] = None
    http_status: Optional[int] = None
    expired: bool = False
    byte_count: Optional[int] = None
    reason: Optional[str] = None


def post_segment(*, grant: UploadGrant, segment: str, data: bytes, transport: Optional[Transport] = None, now_ms: Optional[Callable[[], float]] = None, boundary: Optional[str] = None, timeout: float = 30.0) -> PostOutcome:
    """One segment under one grant. S3 PUT is idempotent by key, so a replay after a lost response overwrites identically."""
    if len(data) > grant.max_object_bytes:
        return PostOutcome("too_large", byte_count=len(data))
    now = now_ms() if now_ms else time.time() * 1000
    if instant(grant.expires_at) <= now:
        return PostOutcome("refused", http_status=403, expired=True)
    key = f"{grant.key_prefix}{segment}"
    content_type = grant.content_type or "application/x-ndjson"
    # The policy's own fields first, verbatim; `key` and `Content-Type` are what the policy conditions check; `file` last, as S3 requires.
    fields = [(name, value) for name, value in grant.fields.items() if name != "key" and name.lower() != "content-type"] + [("key", key), ("Content-Type", content_type)]
    bnd = boundary or f"----airprompter{secrets.token_hex(8)}{int(now):x}"
    body = multipart_body(bnd, fields, segment, content_type, data)
    try:
        # No ``content-length`` (or any framing header): the transport derives it from the body, as fetch does in the TS SDK.
        response = send_once(transport, HttpRequest("POST", grant.url, {"content-type": f"multipart/form-data; boundary={bnd}"}, body, timeout=timeout))
        if 200 <= response.status < 300:
            return PostOutcome("ok", key=key)
        text = response.text or ""
        return PostOutcome("refused", http_status=response.status, expired=response.status == 403 and re.search(r"expired|Policy expired|signature", text, re.IGNORECASE) is not None)
    except Exception as error:  # noqa: BLE001 — the network is a reason, never an exception on this path
        return PostOutcome("network", reason=str(error))


def backoff_delay_ms(attempt: int, rand: Callable[[], float] = _random.random) -> int:
    """Full jitter: uniform in [0, min(cap, base × 2^attempt)]."""
    ceiling = min(UPLOAD_BACKOFF_CAP_MS, UPLOAD_BACKOFF_BASE_MS * (2 ** max(0, attempt)))
    return max(0, round(rand() * ceiling))


# ---------------------------------------------------------------------------
# The uploader: a directory of segments from any writer, one grant per writer instance
# ---------------------------------------------------------------------------


@dataclass
class PassResult:
    uploaded: list[str] = field(default_factory=list)
    quarantined: list[str] = field(default_factory=list)
    dropped: int = 0
    #: The pass left a segment for a hold, a failure, a backoff, or its deadline; ``left`` names them.
    held: bool = False
    #: The closed segments the pass listed and left in the spool, each with its manifest, for a later pass: the ones a hold,
    #: a failure, a backoff or the deadline kept from going, and the ones still waiting for a manifest. Another pair's are
    #: not here once read (see ``scope``).
    left: list[str] = field(default_factory=list)


#: AIR-2677: a drain ends at this many failed segments in a row: the receiver is down, not one segment wrong.
_DRAIN_FAILURES_IN_A_ROW = 2


def _takes_report(grant_for: Callable[..., GrantDecision]) -> bool:
    """Whether a ``grant_for`` accepts the writer's report as a second argument; an older one takes the id alone."""
    try:
        parameters = list(inspect.signature(grant_for).parameters.values())
    except (TypeError, ValueError):
        return False
    if any(p.kind == inspect.Parameter.VAR_POSITIONAL for p in parameters):
        return True
    return len([p for p in parameters if p.kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD)]) >= 2


class AirPrompterUploadSink:
    """AirPrompter's sink (S13): one grant per writer prefix (a heartbeat carrying that writer's instance id and its report), a
    POST of exactly the whole lines to the customer's own prefix. A lapsed grant is replaced once; a throttled heartbeat is
    a hold; a refused or unreachable bucket is a failure under backoff, the segment kept."""

    kind = "airprompter"

    def __init__(self, *, grant_for: Callable[..., GrantDecision], transport: Optional[Transport] = None, now_ms: Optional[Callable[[], float]] = None, on_grant: Optional[Callable[[GrantDecision], None]] = None):
        self._grant_for_writer = grant_for
        self._grant_takes_report = _takes_report(grant_for)
        self._transport = require_transport(transport)
        self._now_ms = now_ms or (lambda: time.time() * 1000)
        self._on_grant = on_grant
        self.grants: dict[str, UploadGrant] = {}

    def status(self) -> dict[str, Any]:
        return {"grants": [{"instanceId": instance_id, "expiresAt": grant.expires_at} for instance_id, grant in self.grants.items()]}

    def grant_for(self, instance_id: str, report: Optional[dict[str, Any]] = None) -> GrantDecision:
        held = self.grants.get(instance_id)
        if held is not None and instant(held.expires_at) - GRANT_REFRESH_MARGIN_MS > self._now_ms():
            return GrantDecision("grant", grant=held)
        self.grants.pop(instance_id, None)
        decision = self._grant_for_writer(instance_id, report) if self._grant_takes_report else self._grant_for_writer(instance_id)
        if decision.kind == "grant" and decision.grant is not None:
            self.grants[instance_id] = decision.grant
            if self._on_grant is not None:
                self._on_grant(decision)
        return decision

    def ship(self, segment: UploadSegment) -> UploadOutcome:
        until = None if segment.timeout is None else time.monotonic() + segment.timeout

        def left() -> float:
            """Seconds left before a drain's deadline, never below 0; the default POST timeout outside a drain."""
            return 30.0 if until is None else max(0.0, until - time.monotonic())

        # No request, the grant's heartbeat included, starts once a drain's deadline has passed: the uploader ends the
        # drain there and counts no failure (the heartbeat is the caller's own call, with its own timeout).
        out_of_time = UploadOutcome("failed", reason="network:deadline")
        if left() <= 0:
            return out_of_time
        decision = self.grant_for(segment.instance_id, segment.report)
        if decision.kind == "hold":
            return UploadOutcome("hold", reason=decision.reason, retry_after_ms=int(decision.retry_after_seconds or 900) * 1000)
        if decision.kind != "grant" or decision.grant is None:
            return UploadOutcome("failed", reason=f"grant:{decision.reason}")
        timeout = left()
        if timeout <= 0:
            return out_of_time
        outcome = post_segment(grant=decision.grant, segment=segment.segment, data=segment.data, transport=self._transport, now_ms=self._now_ms, timeout=timeout)
        if outcome.status == "refused" and outcome.expired:
            # The grant lapsed between the check and the bucket's clock: one fresh grant, one more try.
            self.grants.pop(segment.instance_id, None)
            fresh = self.grant_for(segment.instance_id, segment.report) if left() > 0 else None
            timeout = left()
            if fresh is not None and fresh.kind == "grant" and fresh.grant is not None and timeout > 0:
                outcome = post_segment(grant=fresh.grant, segment=segment.segment, data=segment.data, transport=self._transport, now_ms=self._now_ms, timeout=timeout)
        if outcome.status == "ok":
            return UploadOutcome("ok")
        if outcome.status == "too_large":
            return UploadOutcome("too_large", byte_count=outcome.byte_count)
        return UploadOutcome("failed", reason=f"http_{outcome.http_status}" if outcome.status == "refused" else f"network:{outcome.reason}")


class SpoolUploader:
    def __init__(
        self,
        *,
        directory: str,
        instance_id: str,
        grant_for: Optional[Callable[..., GrantDecision]] = None,
        transport: Optional[Transport] = None,
        now_ms: Optional[Callable[[], float]] = None,
        fs: Optional[FsPort] = None,
        rand: Optional[Callable[[], float]] = None,
        logger: Optional[Callable[[dict[str, Any]], None]] = None,
        budget_bytes: Optional[int] = None,
        quarantine_retention_ms: Optional[int] = None,
        quarantine_cap_bytes: Optional[int] = None,
        exported_cap_bytes: Optional[int] = None,
        open_reclaim_ms: Optional[int] = None,
        interval_seconds: int = 300,
        sink: Optional[UploadSink] = None,
        scope: Optional[Mapping[str, str]] = None,
        manifest_grace_ms: Optional[int] = None,
        on_pass: Optional[Callable[[PassResult], None]] = None,
        segment_names: Optional[SegmentNames] = None,
    ):
        """``scope`` (``{"agentId", "target"}``, ``protocol/daemon.md``): a segment whose manifest names another pair is left
        alone for that pair's uploader. ``manifest_grace_ms``: how long a manifest-less segment waits for its writer to
        add one (60 s with a scope, 0 without); an orphan manifest is deleted after the same wait. ``grant_for`` may take
        ``(instance_id, report)`` — the writer's heartbeat report from its manifest, ``None`` without one. ``on_pass`` is called
        after every pass with what it did; a raise from it is ignored. ``segment_names``: the names a
        writer under the same ``instance_id`` in this process has used: pass its ``DirectorySink.segment_names``, so neither
        reuses the other's. Not needed under an id of its own."""
        self._segment_names = segment_names if segment_names is not None else SegmentNames(instance_id)
        self._on_pass = on_pass
        self.dir = directory
        self._scope = dict(scope) if scope else None
        self._grace_ms = manifest_grace_ms if manifest_grace_ms is not None else (MANIFEST_GRACE_MS if scope else 0)
        #: When this uploader first saw a manifest-less segment or an orphan manifest, on its own clock.
        self._first_seen: dict[str, float] = {}
        self._foreign_segments = 0
        self.instance_id = instance_id
        self._now_ms = now_ms
        self._fs: FsPort = fs or OsFs()
        self._rand = rand or _random.random
        self._logger = logger
        self.budget_bytes = budget_bytes
        self._quarantine_retention_ms = quarantine_retention_ms if quarantine_retention_ms is not None else QUARANTINE_RETENTION_MS
        self.quarantine_cap_bytes = quarantine_cap_bytes if quarantine_cap_bytes is not None else QUARANTINE_CAP_BYTES
        self.exported_cap_bytes = exported_cap_bytes if exported_cap_bytes is not None else EXPORTED_CAP_BYTES
        self._open_reclaim_ms = open_reclaim_ms if open_reclaim_ms is not None else OPEN_SEGMENT_RECLAIM_MS
        self._reclaimed_segments = 0
        self._cap_evicted_files = 0
        self._interval_seconds = interval_seconds
        # S13: where validated segments go. AirPrompter's sink unless the caller brings one (the OpenTelemetry bridge, their own).
        if sink is not None:
            self._sink: UploadSink = sink
        else:
            if grant_for is None:
                raise ValueError("SpoolUploader: a sink, or grant_for for AirPrompter's, is required")

            def on_grant(decision: GrantDecision) -> None:
                if decision.upload_interval_seconds and decision.upload_interval_seconds >= 1:
                    self._interval_seconds = int(decision.upload_interval_seconds)

            self._sink = AirPrompterUploadSink(grant_for=grant_for, transport=transport, now_ms=self._now, on_grant=on_grant)
        self._last_upload_ms: Optional[float] = None
        self._last_error: Optional[str] = None
        self._backoff_until_ms: Optional[float] = None
        #: Whether ``_backoff_until_ms`` is the receiver's own hold (a refused grant, a Retry-After), which even a drain honours.
        self._backoff_from_hold = False
        self._attempt = 0
        self._in_flight = threading.Lock()
        self._next_pass_ms: Optional[float] = None
        self._sent_segments = 0
        self._quarantined_segments = 0
        self._dropped_segments = 0
        self._timer: Optional[threading.Timer] = None
        self._stopped = False
        #: Filesystem failures by code — a sweep that could not stat, an evict that found the file gone (S2).
        self.fs_faults: dict[str, int] = {}
        self._fs.mkdirp(os.path.join(directory, "quarantine"), 0o700)
        self._fs.mkdirp(os.path.join(directory, "exported"), 0o700)

    # ------------------------------------------------------------------ plumbing

    def _now(self) -> float:
        return self._now_ms() if self._now_ms else time.time() * 1000

    def _log(self, event: dict[str, Any]) -> None:
        if self._logger:
            self._logger({"component": "uploader", **event})

    def _guard(self, step: str, run: Callable[[], Any]) -> bool:
        """Run a filesystem step; a failure is counted by code and returns False (a segment a sibling took away is not an error)."""
        try:
            run()
            return True
        except Exception as error:  # noqa: BLE001
            code = fs_failure_code(error)
            self.fs_faults[code] = self.fs_faults.get(code, 0) + 1
            self._log({"event": "fs_fault", "step": step, "code": code})
            return False

    def closed_segments(self) -> list[str]:
        """Closed, unsent segments, oldest first (by epoch minute, then n, then name)."""
        names = [name for name in self._fs.list(self.dir) if SEGMENT_NAME.match(name)]

        def key(name: str) -> tuple[int, int, str]:
            match = SEGMENT_NAME.match(name)
            assert match is not None
            return (int(match.group(2)), int(match.group(3)), name)

        return sorted(names, key=key)

    def depth(self) -> dict[str, int]:
        segments = self.closed_segments()
        total = 0
        for name in segments:
            def stat(name: str = name) -> None:
                nonlocal total
                total += self._fs.stat(os.path.join(self.dir, name))[0]
            self._guard("stat_segment", stat)
        return {"segments": len(segments), "bytes": total}

    def _dir_bytes(self, sub: str) -> tuple[list[str], int]:
        """Files under one subdirectory, oldest-first by name, and their bytes."""
        directory = os.path.join(self.dir, sub)
        names: list[str] = []
        self._guard("list_dir", lambda: names.extend(sorted(self._fs.list(directory))))
        total = 0
        for name in names:
            def stat(name: str = name) -> None:
                nonlocal total
                total += self._fs.stat(os.path.join(directory, name))[0]
            self._guard("stat_file", stat)
        return names, total

    def tree(self) -> dict[str, int]:
        """S6: the invariant's terms as they stand — what a host actually has parked under the spool."""
        closed = self.depth()
        open_segments = 0
        open_bytes = 0
        names: list[str] = []
        self._guard("list_spool", lambda: names.extend(self._fs.list(self.dir)))
        for name in names:
            if not OPEN_SEGMENT_NAME.match(name):
                continue
            open_segments += 1
            def stat(name: str = name) -> None:
                nonlocal open_bytes
                open_bytes += self._fs.stat(os.path.join(self.dir, name))[0]
            self._guard("stat_open", stat)
        quarantine_bytes = self._dir_bytes("quarantine")[1]
        exported_bytes = self._dir_bytes("exported")[1]
        return {"openSegments": open_segments, "openBytes": open_bytes, "quarantineBytes": quarantine_bytes, "exportedBytes": exported_bytes, "totalBytes": closed["bytes"] + open_bytes + quarantine_bytes + exported_bytes}

    def bound(self, writers: int) -> int:
        """S6: the published bound for this uploader's settings — ``budget + writers × 1 MiB + quarantine cap + exported cap``."""
        return (self.budget_bytes if self.budget_bytes is not None else HOST_SPOOL_BUDGET_BYTES) + writers * SEGMENT_MAX_BYTES + self.quarantine_cap_bytes + self.exported_cap_bytes

    def enforce_budget(self) -> int:
        """Over the host budget the OLDEST unsent segments go and the loss is one ``dropped`` row under this uploader's own id."""
        budget = self.budget_bytes if self.budget_bytes is not None else HOST_SPOOL_BUDGET_BYTES
        segments: list[tuple[str, int]] = []
        for name in self.closed_segments():
            def stat(name: str = name) -> None:
                segments.append((name, self._fs.stat(os.path.join(self.dir, name))[0]))
            self._guard("stat_segment", stat)
        total = sum(size for _, size in segments)
        evicted = 0
        evicted_bytes = 0
        for name, size in segments:
            if total <= budget:
                break
            removed = self._guard("evict_segment", lambda name=name: self._fs.unlink(os.path.join(self.dir, name)))
            total -= size
            if not removed:
                continue
            self._remove_manifest(name)
            evicted += 1
            evicted_bytes += size
        if evicted > 0:
            at = self._now()
            row = {"type": "dropped", "v": 1, "at": re.sub(r"\.\d{3}Z$", "Z", iso_ms(at)), "instanceId": self.instance_id, "segments": evicted, "bytes": evicted_bytes}
            name, _n = self._segment_names.take(epoch_minute(at), 0, lambda used: self._fs.exists(os.path.join(self.dir, used)) or self._fs.exists(os.path.join(self.dir, f"{used}.open")))
            self._guard("write_dropped_row", lambda: self._fs.write_file(os.path.join(self.dir, name), (json.dumps(row, separators=(",", ":")) + "\n").encode("utf-8"), 0o600))
            # Written whole by this uploader: no writer will add a manifest, so it waits for no grace.
            self._first_seen[name] = -math.inf
            self._dropped_segments += evicted
            self._log({"event": "spool_evicted", "segments": evicted, "bytes": evicted_bytes})
        return evicted

    def _waited(self, name: str) -> bool:
        """Whether ``name`` has waited out the grace since this uploader first saw it (always, with no grace)."""
        if self._grace_ms <= 0:
            return True
        now = self._now()
        seen = self._first_seen.get(name)
        if seen is None:
            self._first_seen[name] = now
            return False
        return now - seen >= self._grace_ms

    def _remove_manifest(self, segment: str) -> None:
        """A segment's manifest goes with it: after the ack, the eviction, the sink's drop. Gone already is fine."""
        path = os.path.join(self.dir, manifest_name_of(segment))
        try:
            if self._fs.exists(path):
                self._fs.unlink(path)
        except OSError:
            pass  # a sibling took it; the sweep deletes an orphan anyway

    def _read_segment(self, path: str) -> Optional[bytes]:
        data: list[bytes] = []
        self._guard("read_segment", lambda: data.append(self._fs.read_file(path)))
        return data[0] if data else None

    def sweep(self) -> None:
        """S6: ``quarantine/`` entries older than their retention are deleted; ``quarantine/`` and ``exported/`` are held under their
        byte caps, oldest first; an ``.open`` segment untouched past the reclaim age has no writer behind it and is closed so it
        uploads (a partial last line is skipped at inspection) and counts against the budget like any other."""
        at = self._now()
        quarantine = os.path.join(self.dir, "quarantine")
        for name in self._fs.list(quarantine):
            path = os.path.join(quarantine, name)

            def step(path: str = path) -> None:
                if at - self._fs.stat(path)[1] > self._quarantine_retention_ms:
                    self._fs.unlink(path)

            self._guard("sweep", step)
        for sub, cap in (("quarantine", self.quarantine_cap_bytes), ("exported", self.exported_cap_bytes)):
            names, total = self._dir_bytes(sub)
            for name in names:
                if total <= cap:
                    break
                path = os.path.join(self.dir, sub, name)
                size = 0
                try:
                    size = self._fs.stat(path)[0]
                except Exception:  # noqa: BLE001
                    pass
                if self._guard("cap_evict", lambda path=path: self._fs.unlink(path)):
                    self._cap_evicted_files += 1
                    self._log({"event": "cap_evicted", "dir": sub, "file": name, "bytes": size})
                total -= size
        names: list[str] = []
        self._guard("list_spool", lambda: names.extend(self._fs.list(self.dir)))
        for name in names:
            if not OPEN_SEGMENT_NAME.match(name):
                continue
            path = os.path.join(self.dir, name)

            def reclaim(path: str = path, name: str = name) -> None:
                if at - self._fs.stat(path)[1] <= self._open_reclaim_ms:
                    return
                self._fs.rename(path, path[: -len(".open")])
                self._reclaimed_segments += 1
                self._log({"event": "open_segment_reclaimed", "segment": name[: -len(".open")]})

            self._guard("reclaim_open", reclaim)
        # A manifest whose segment is gone (acknowledged by a sibling, evicted), or a writer's temp file left by a crash, once past the grace.
        present = set(names)
        for seen in list(self._first_seen):
            if (seen[len("orphan:"):] if seen.startswith("orphan:") else seen) not in present:
                del self._first_seen[seen]
        for name in names:
            if MANIFEST_NAME.match(name):
                segment = segment_name_of_manifest(name)
                orphan = segment not in present and f"{segment}.open" not in present
            else:
                orphan = re.match(r"^seg-.+\.manifest\.json\.[0-9a-f]+\.tmp$", name) is not None
            if not orphan:
                continue
            key = f"orphan:{name}"
            now = self._now()
            first = self._first_seen.get(key)
            if first is None:
                self._first_seen[key] = now
            elif now - first >= max(self._grace_ms, MANIFEST_GRACE_MS):
                self._guard("sweep_manifest", lambda name=name: self._fs.unlink(os.path.join(self.dir, name)))
                self._first_seen.pop(key, None)

    def _quarantine(self, name: str, reason: str, detail: Any = None) -> None:
        self._guard("quarantine", lambda: self._fs.rename(os.path.join(self.dir, name), os.path.join(self.dir, "quarantine", name)))
        # The pair moves together, so an operator reads the segment beside what its writer said about it.
        manifest = manifest_name_of(name)
        if self._fs.exists(os.path.join(self.dir, manifest)):
            self._guard("quarantine_manifest", lambda: self._fs.rename(os.path.join(self.dir, manifest), os.path.join(self.dir, "quarantine", manifest)))
        self._quarantined_segments += 1
        self._log({"event": "segment_quarantined", "segment": name, "reason": reason, **({"detail": detail} if detail is not None else {})})

    @property
    def sink(self) -> UploadSink:
        return self._sink

    # ------------------------------------------------------------------ the pass

    def run_once(self) -> PassResult:
        """One pass: sweep, budget, then each closed segment oldest first — validate, grant, POST, move — until the spool is empty, a hold, or a failure. Never raises; one in flight at a time."""
        with self._in_flight:
            result = self._pass(drain=False)
        return self._passed(result)

    def _timer_pass(self) -> None:
        """The timer's pass. ``_stopped`` is checked again under the lock: a tick that passed the first check as ``stop(wait=False)``
        ran must not ship after ``stop()`` returned (the agent's client closed, a drain waiting for the lock)."""
        with self._in_flight:
            if self._stopped:
                return
            result = self._pass(drain=False)
        self._passed(result)

    def drain(self, *, deadline: Optional[float] = None) -> PassResult:
        """AIR-2677: the last pass before the process goes (``AirPrompterAgent.stop``). It waits for a pass in flight, then
        lists the folder itself, so it sees the segments closed since. It offers every segment once whatever a failure's
        backoff, so one failed segment never keeps the ones after it from going; two failures in a row end it, and so does a
        hold, or a backoff a hold set: the receiver asked for none. What does not go stays in the spool with its manifest,
        for the next start, and is named in ``left``. Never raises.

        ``deadline`` is a ``time.monotonic()`` instant: the drain ships nothing once it has passed (checked before each
        segment, and the sink's request is given what is left), so a caller that stops waiting for it at the deadline
        never has it shipping behind its back."""
        if not self._in_flight.acquire(timeout=-1 if deadline is None else max(0.0, deadline - time.monotonic())):
            # The pass in flight outlasted the deadline: nothing offered, every closed segment still on disk.
            listed: list[list[str]] = []
            self._guard("list_segments", lambda: listed.append(self.closed_segments()))
            return PassResult(held=True, left=listed[0] if listed else [])
        try:
            result = self._pass(drain=True, deadline=deadline)
        finally:
            self._in_flight.release()
        return self._passed(result)

    def _passed(self, result: PassResult) -> PassResult:
        if self._on_pass is not None:
            try:
                self._on_pass(result)
            except Exception:  # noqa: BLE001 — the hook is the caller's; a pass is never undone by it
                pass
        return result

    def _pass(self, *, drain: bool, deadline: Optional[float] = None) -> PassResult:
        result = PassResult()
        try:
            self.sweep()
            result.dropped = self.enforce_budget()
            names = self.closed_segments()

            def leave(start: int) -> PassResult:
                result.left.extend(names[start:])
                result.held = True
                return result

            # A drain is the last chance before the process goes, bounded by its deadline: a failure's backoff waits for no
            # one then. A hold's does: the receiver asked for nothing until then, and a short-lived host would otherwise defeat it.
            if self._backoff_until_ms is not None and self._now() < self._backoff_until_ms and (not drain or self._backoff_from_hold):
                return leave(0)
            failures = 0

            def out_of_time() -> bool:
                return deadline is not None and time.monotonic() >= deadline

            for index, name in enumerate(names):
                if out_of_time():
                    return leave(index)
                path = os.path.join(self.dir, name)
                match = SEGMENT_NAME.match(name)
                assert match is not None
                instance_id = match.group(1)
                data = self._read_segment(path)
                # Taken away between the listing and the read (a sibling's eviction): nothing to upload, nothing lost here.
                if data is None:
                    continue
                # protocol/daemon.md: the manifest says whose segment this is and what it must be.
                report: Optional[dict[str, Any]] = None
                found: list[Optional[dict[str, Any]]] = []
                self._guard("read_manifest", lambda: found.append(read_segment_manifest(self._fs, self.dir, name)))
                manifest = found[0] if found else None
                if manifest is None:
                    # Its writer may be about to add one: wait out the grace before shipping it under this uploader's own scope.
                    if not self._waited(name):
                        result.left.append(name)
                        continue
                elif not manifest["ok"]:
                    self._quarantine(name, manifest["reason"])
                    result.quarantined.append(name)
                    continue
                else:
                    body = manifest["manifest"]
                    if self._scope and (body.get("agentId") != self._scope.get("agentId") or body.get("target") != self._scope.get("target")):
                        # Another agent's or target's: its own uploader ships it.
                        self._foreign_segments += 1
                        continue
                    if body.get("bytes") != len(data) or body.get("sha256") != sha256_hex(data):
                        self._quarantine(name, "manifest_mismatch")
                        result.quarantined.append(name)
                        continue
                    report = body.get("report")
                if len(data) > SEGMENT_MAX_BYTES:
                    self._quarantine(name, "oversize", len(data))
                    result.quarantined.append(name)
                    continue
                inspection = inspect_segment(data, instance_id, self._now_ms())
                if inspection.skipped or inspection.stripped:
                    self._log({"event": "segment_cleaned", "segment": name, "skippedRows": len(inspection.skipped), "strippedFields": len(inspection.stripped)})
                if inspection.invalid:
                    self._quarantine(name, "invalid_rows", inspection.invalid[:5])
                    result.quarantined.append(name)
                    continue
                if not inspection.rows:
                    # Nothing to say (an empty or partial-only segment): acknowledged locally, never uploaded.
                    if self._guard("ack_segment", lambda: self._fs.unlink(path)):
                        self._remove_manifest(name)
                    continue
                # The partial tail (a crashed writer's last line) is not sent: the bytes shipped are exactly the whole lines, cleaned.
                outcome = self._sink.ship(UploadSegment(instance_id=instance_id, segment=name, rows=inspection.rows, data=inspection.payload, report=report, timeout=None if deadline is None else max(0.0, deadline - time.monotonic())))
                if outcome.status == "hold":
                    retry_ms = int(outcome.retry_after_ms or 900_000)
                    self._backoff_until_ms = self._now() + retry_ms
                    self._backoff_from_hold = True
                    self._last_error = f"hold:{outcome.reason or 'retry_after'}"
                    self._log({"event": "upload_held", "retryAfterSeconds": round(retry_ms / 1000), "reason": outcome.reason})
                    return leave(index)
                # Only the sink's answers reset the count: a quarantined, foreign or manifest-less segment between two
                # failures is not offered, so the two are still in a row.
                if outcome.status != "failed":
                    failures = 0
                if outcome.status == "dropped":
                    # S13: the sink gave this segment up for good (the bridge's drop-and-count): deleted, counted, never silent.
                    if self._guard("drop_segment", lambda: self._fs.unlink(path)):
                        self._remove_manifest(name)
                    self._dropped_segments += 1
                    result.dropped += 1
                    self._log({"event": "segment_dropped_by_sink", "segment": name, "sink": self._sink.kind, "reason": outcome.reason})
                    continue
                if outcome.status == "ok":
                    # S6: delete on ack. The object key is the file name, so a lost response replays to the same key; nothing is kept here.
                    # The segment first, then its manifest: a crash between leaves an orphan manifest the sweep deletes.
                    if self._guard("ack_segment", lambda: self._fs.unlink(path)):
                        self._remove_manifest(name)
                    self._guard("stamp_upload", lambda: self._fs.write_file(os.path.join(self.dir, LAST_UPLOAD_MARKER), (iso_ms(self._now()) + "\n").encode("utf-8"), 0o600))
                    self._sent_segments += 1
                    self._last_upload_ms = self._now()
                    self._last_error = None
                    self._attempt = 0
                    self._backoff_until_ms = None
                    self._backoff_from_hold = False
                    result.uploaded.append(name)
                    continue
                if outcome.status == "too_large":
                    self._quarantine(name, "oversize", outcome.byte_count)
                    result.quarantined.append(name)
                    continue
                if out_of_time():
                    # The deadline ran out under the request: the stop's doing, not the receiver's. No failure is counted
                    # (no attempt, no backoff, no ``upload_failed``); the drain ends and the segment stays.
                    return leave(index)
                self._fail(outcome.reason or "failed")
                # AIR-2677: in a drain one segment's failure is that segment's, and the next is still offered; two in a row end it.
                failures += 1
                if drain and failures < _DRAIN_FAILURES_IN_A_ROW:
                    result.left.append(name)
                    result.held = True
                    continue
                return leave(index)
            return result
        except Exception as error:  # noqa: BLE001
            self._fail(f"pass:{error}")
            result.held = True
            return result

    def _fail(self, reason: str) -> None:
        delay = backoff_delay_ms(self._attempt, self._rand)
        self._attempt += 1
        self._backoff_until_ms = self._now() + delay
        self._backoff_from_hold = False
        self._last_error = reason
        self._log({"event": "upload_failed", "reason": reason, "attempt": self._attempt, "backoffMs": delay})

    # ------------------------------------------------------------------ the timer

    def start(self) -> None:
        """Passes every ``interval_seconds`` (the grant's ``uploadIntervalSeconds`` once one has answered), with a random phase offset so a fleet does not upload together."""
        self._stopped = False
        self._schedule(self._rand() * self._interval_seconds * 1000)

    def _schedule(self, delay_ms: float) -> None:
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None
        if self._stopped:
            return
        self._next_pass_ms = self._now() + delay_ms

        def tick() -> None:
            # A tick that fired as stop() cancelled it: no pass after the stop, and no timer after it either.
            if self._stopped:
                return
            try:
                self._timer_pass()
            finally:
                wait = (self._backoff_until_ms - self._now()) if self._backoff_until_ms is not None and self._backoff_until_ms > self._now() else self._interval_seconds * 1000
                self._schedule(max(250.0, wait))

        timer = threading.Timer(max(0.0, delay_ms / 1000), tick)
        timer.daemon = True
        timer.start()
        self._timer = timer

    def stop(self, *, wait: bool = True) -> None:
        """Stops the timer and, with ``wait``, waits for a pass in flight. ``wait=False`` returns at once: ``drain`` waits
        for that pass itself, up to its deadline (``AirPrompterAgent.stop``)."""
        self._stopped = True
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None
        self._next_pass_ms = None
        if wait:
            with self._in_flight:
                pass

    def status(self) -> dict[str, Any]:
        now = self._now()
        return {
            "lastUploadAt": None if self._last_upload_ms is None else iso_ms(self._last_upload_ms),
            "lastError": self._last_error,
            "backoffUntil": None if self._backoff_until_ms is None or self._backoff_until_ms <= now else iso_ms(self._backoff_until_ms),
            "attempt": self._attempt,
            "inFlight": self._in_flight.locked(),
            "intervalSeconds": self._interval_seconds,
            "nextPassAt": None if self._next_pass_ms is None or self._timer is None else iso_ms(self._next_pass_ms),
            "sentSegments": self._sent_segments,
            "quarantinedSegments": self._quarantined_segments,
            "droppedSegments": self._dropped_segments,
            "foreignSegments": self._foreign_segments,
            "sink": self._sink.kind,
            "grants": list(sink_status(self._sink).get("grants") or []),
            "depth": self.depth(),
            "tree": self.tree(),
            "reclaimedSegments": self._reclaimed_segments,
            "capEvictedFiles": self._cap_evicted_files,
        }
