"""``AirPrompterAgent`` — the runtime a customer application holds.

``start()`` reads the store before any network and serves immediately from
the last verified release (other slot → vendored bundle → generation 0 when
nothing verifies, logged as ``started_without_release``); sync runs in the
background per mode. ``prompt(tag)``
renders with trust-aware variables and hands back a content-free ``run_ref``;
``workflow(tag)`` yields steps in order; ``report()``, ``observe()`` and
``feedback()`` feed the spool. Zero network to AirPrompter on the render
path, ever; the application's own variable sources (``start(variables=)``,
``docs/variables.md``) run on ``render()`` — plain callables, on worker
threads under their timeouts — and on ``render_async()``, which also awaits
coroutine-function sources. Neither holds the agent's lock while a source runs.

Example::

    ap = AirPrompterAgent.start(organization_id="org_…", agent_id="agt_…", target="prod", api_key=os.environ["AIRPROMPTER_AGENT_KEY"],
                                root={"pinned": PINNED_ROOT_JWK},   # AirPrompter's production root: its root.json is read from api.airprompter.com
                                variables={"customer_tier": {"resolve": lambda ctx: crm.tier_of(ctx.subject), "trust": "operator"}})
    rendered = ap.prompt("support.triage", subject=customer_id).render(ticket=ticket_text)   # customer_tier looked up only if this version uses it
    ap.status().variables                                                                    # {"sources": ["customer_tier"], "unsourced": []}
    with ap.run(subject=customer_id) as run:                                                 # or ``async with``: one request, one version per slot
        placed = run.place("support.triage")                                                 # a passthrough means the framework's own prompt runs

Threads: resident mode runs its sync, heartbeat and window timers on daemon
threads; every public method is safe to call from any thread. ``stop()``
cancels the timers, waits for a pass in flight, and closes the spool.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import math
import os
import platform
import random as _random
import re
import sys
import threading
import time
from dataclasses import dataclass, field, replace
from typing import Any, Awaitable, Callable, Iterable, Literal, Mapping, Optional, Sequence, TypeVar, Union
from urllib.parse import urlsplit

from airprompter_agent.core import ERROR_CLASSES, instant
from airprompter_agent.core._util import OnceLog, iso_ms, now_ms, parse_json, random_id
from airprompter_agent.sync import UpdateWindow, parse_window, window_state
from airprompter_agent.core import DistributionKey, bundle_payload_bytes, open_bundle
from airprompter_agent.core import HoldObservation, RolloutHold, datastore_hold_observation, newer_hold_observation, servable_experiments, servable_pins, servable_slots, servable_variant_pins
from airprompter_agent.core import SUPPORTED_CAPABILITIES, protocol_line_refusal
from airprompter_agent.core import by_segment, segment_key_ids, segment_key_invalid
from airprompter_agent.core import AGENT_ID, EXPIRY_WARNING_DAYS, TARGET_SLUG, held_grace_days_left, hosted_environment_of_root, is_expiry_refusal, key_thumbprint, root_days_left, root_expiry_for, trusted_root_from_pinned_key, verify_disables_manifest, verify_held_root, verify_manifest, verify_root_metadata
from airprompter_agent.runtime import Attribution, attribution_scope, current_attribution
from airprompter_agent.core import copy_audience_tags, valid_audience_label
from airprompter_agent.core import FORCED_RUN_MARK, RunRefFacts, is_forced_run_ref, mint_run_ref, parse_run_ref, run_ref_key_from
from airprompter_agent.core import Delimiters
from airprompter_agent.core import RunRating, normalize_feedback
from airprompter_agent.telemetry import read_daemon_discovery
from airprompter_agent.telemetry import DirectorySink, MemorySink, Observation, SegmentNames, SpoolSink, SpoolWriter, WriterIdentity, epoch_minute
from airprompter_agent.sync import KeyProvider, file_key
from airprompter_agent.sync import LoadedSlot, SlotStore, StoreError, StoreHooks
from airprompter_agent.sync import HydrationPlan, ReleaseDatastore, ReleaseKey, resolve_hydration
from airprompter_agent.sync import required_models_missing
from airprompter_agent.telemetry import GrantDecision, SpoolUploader, UploadGrant, post_segment
from airprompter_agent.core import SyncClient
from airprompter_agent.core import HttpRequest, Transport, require_transport, send_once
from airprompter_agent.sync import FALLBACK_MS, EdgePoll, HoldOrder, header_word, jittered_delay_ms, must_reload, pointer_word, read_edge, sync_once
from airprompter_agent.core import evaluate_checks, output_text_of
from airprompter_agent.core import GoldenInvoke, GoldenReport, golden_reports_meet, manifest_has_golden, parse_golden_set, run_golden_set
from airprompter_agent.core import JUDGE_RUBRICS, JudgeResult, JudgeRubric, judge_prompt, judge_signals_of, parse_judge_reply, rubric_from_list, rubric_from_prompt
from airprompter_agent.runtime import ExternalTools
from airprompter_agent.runtime import PendingObservation, ObserveTarget, classify_error, observe_call, observe_call_async
from airprompter_agent.core import ReleaseSlot
from airprompter_agent.runtime import ReleaseResolver, Rendered, Workflow, WorkflowStep, copy_inference, disabled_from
from airprompter_agent.runtime import DEFAULT_RUN_IDLE_TIMEOUT_MS, Run, RunInput, RunRegistry, RunScope, RunSession, RunSplit, new_subject
from airprompter_agent.runtime import ForcedRunInput, ForceVersionUnknownError, ReleaseUnderTest, forced_pin, forced_resolved, open_forced_run, open_forced_run_async
from airprompter_agent.runtime import FilledRender, FillPlan, VariableSourceContext, VariableSourceInput, VariableSourceRegistry, fill_async, fill_sync, is_variable_source_error, plan_fill, unsourced

from airprompter_agent.core import SDK_VERSION  # one source: the distribution's metadata (tests/test_package_shape.py)

SDK_NAME = "agent-sdk-python"
#: The protocol this SDK speaks; the heartbeat names it (the manifest carries its own). One constant, core's — a
#: second copy here drifted a whole protocol bump behind it.
from airprompter_agent.core import PROTOCOL_VERSION  # noqa: E402
# A vendored bundle this close to its notAfter logs vendored_bundle_expiring_soon at start (the platform warns at the same distance).
VENDORED_BUNDLE_EXPIRY_WARNING_DAYS = EXPIRY_WARNING_DAYS
_USER_AGENT = f"{SDK_NAME}/{SDK_VERSION}"
_REFUSAL_WORD = re.compile(r"^[a-z_]+$")
#: R1–R5's refusals, the only codes a heartbeat's ``rootRefusal`` carries (0.4.3).
_ROOT_REFUSALS = frozenset({"root_scope_mismatch", "key_id_mismatch", "root_rollback", "root_signature_invalid", "root_expired"})

T = TypeVar("T")
D = TypeVar("D")


# ----------------------------------------------------------------------------- options


@dataclass
class SyncOptions:
    #: ``"resident"`` | ``"on_invoke"`` | ``"offline"``.
    mode: str = "resident"
    poll_seconds: float = 30
    #: The CDN's edge pointer. None (the default): a resident host's timer uses the one the heartbeat names (while no heartbeat is
    #: accepted, the manifest answer), https only, and goes back to the API when it is no longer named. A URL here wins over the server's. ``False``: no
    #: pointer, every poll reads the API. The pointer only says when to read the signed manifest; it is never trusted.
    edge_pointer_url: Union[str, Literal[False], None] = None
    #: Where the root document (the signing keys under the pinned root) is read. With ``root["pinned"]`` one of
    #: AirPrompter's hosted roots it defaults to that environment's (``https://api.airprompter.com/roots/prod/root.json``,
    #: ``https://api.airprompter.dev/roots/dev/root.json``); any other pinned root has no default, and a runtime that
    #: syncs refuses to start without one. What it serves is trusted only if it verifies against the pinned key.
    root_url: Optional[str] = None


#: The environment variable that names the spool folder when ``telemetry.spool_dir`` does not (``protocol/daemon.md``).
SPOOL_DIR_ENV = "AIRPROMPTER_SPOOL_DIR"


#: Where each hosted environment's API serves its root document (``GET <api>/roots/<environment>/root.json``).
_HOSTED_ROOT_URLS = {"dev": "https://api.airprompter.dev/roots/dev/root.json", "prod": "https://api.airprompter.com/roots/prod/root.json"}


def _hosted_environment(root: Mapping[str, Any]) -> str:
    """The hosted environment a pinned root is scoped to: ``root["hosted_environment"]``, default ``prod``."""
    named = root.get("hosted_environment")
    return named if named is not None else "prod"


def _root_url_for(root: Mapping[str, Any], sync: SyncOptions, *, api_key: Optional[str], base_url: Optional[str], vendored: bool) -> tuple[Optional[str], Optional[str], Optional[str]]:
    """Where this runtime reads its root document (the signing keys under the pinned root), decided at start before
    anything opens: ``(url, default_for, missing)``. An explicit ``sync.root_url`` wins. A runtime that never syncs, or
    holds a full root document, needs none. A pin that is AirPrompter's root for the environment named reads that
    environment's. Any other pin has no default: a syncing runtime refuses to start, unless a vendored bundle or the
    datastore hands it the keys (then ``missing`` says so). The URL only says where to look: what it serves is used only
    if it verifies against the pin."""
    if sync.root_url:
        return (sync.root_url, None, None)
    if "pinned" not in root or not api_key or sync.mode == "offline":
        return (None, None, None)
    environment = _hosted_environment(root)
    named = hosted_environment_of_root(root["pinned"])
    url = _HOSTED_ROOT_URLS.get(environment) if named == environment else None
    if url:
        return (url, environment, None)
    if named is not None:
        default = " (the default)" if root.get("hosted_environment") is None else ""
        raise AgentStartError("invalid_options", f'root["pinned"] is AirPrompter\'s {named} root, but root["hosted_environment"] is "{environment}"{default}. Add "hosted_environment": "{named}" to root, or pin the {environment} root.')
    # Named back without any user:password the caller put in it: this sentence reaches logs.
    base = re.sub(r"^([a-z][a-z0-9+.-]*://)[^/@]*@", r"\1", base_url, flags=re.I).rstrip("/") if base_url else ""
    service = f" For the service at {base} that is usually {base}/roots/{environment}/root.json." if base else ""
    missing = f'root["pinned"] is not one of AirPrompter\'s hosted roots, so the SDK cannot know where its root document is, and without it this runtime cannot learn the keys that sign your releases. Add sync={{"root_url": "https://<your service>/roots/{environment}/root.json"}}, the root document of the service that signs them.{service}'
    if vendored:
        return (None, None, f"{missing} Until then only the keys this host's bundle or datastore carries verify: a release signed after a key rotation is refused.")
    raise AgentStartError("invalid_options", missing)

@dataclass
class StagedRelease:
    """What the ``on_staged`` hook receives: call ``activate()`` to go live; return (or raise) without it to leave the release staged."""

    generation: int
    manifest: Mapping[str, Any]
    activate: Callable[[], None]
    unlock_request: Optional[Mapping[str, Any]]


@dataclass
class GoldenOptions:
    """T34: golden sets before activation. With ``invoke`` set, every slot of a staged release that carries a golden set is
    run against the pinned model through this call before the apply decision; a set below its pass-rate floor leaves the
    release staged (``golden_set_failed`` in the log, ``goldenPass`` counts on the arm's window) until an operator unlocks
    it deliberately. Without it, golden sets ride the release unrun (``ap.golden()`` runs them on demand)."""

    invoke: GoldenInvoke
    concurrency: Optional[int] = None


@dataclass
class ApplyOptions:
    #: A local policy this process applies on top of the host's pin (S4): ``"unlock_required"`` makes every release wait
    #: whatever the manifest or the pin says; ``"auto"`` is not a loosening. Loosening a pinned host is an operator's act.
    policy: Optional[str] = None  # "auto" | "unlock_required"
    #: T9: ``"02:00-04:00 Europe/Berlin"`` (optionally ``"… mon,tue"``), a dict, or an UpdateWindow. A local window wins over the manifest's.
    window: Optional[Union[str, Mapping[str, Any], UpdateWindow]] = None
    #: Called when a release is staged under unlock_required — the change-control integration point.
    on_staged: Optional[Callable[[StagedRelease], Any]] = None


@dataclass
class TelemetryOptions:
    sink: Optional[str] = None  # "directory" | "memory"
    instance_class: Optional[str] = None  # "resident" | "ephemeral"
    #: Serverless: the in-memory buffer (default 256 KiB); the oldest rows go past it and a ``dropped`` row says so.
    buffer_bytes: Optional[int] = None
    #: Hosts: the closed-segment budget (default 100 MiB); the oldest unsent segments go past it and a ``dropped`` row says so.
    spool_budget_bytes: Optional[int] = None
    #: S5: a resident host whose spool no live telemetry daemon ships uploads it itself — the same uploader the daemon runs,
    #: in-process, on a timer off the request path, under this runtime's own grant. When a live daemon names this process's
    #: folder the daemon uploads and this process does not (re-checked once a minute, both ways). ``False`` leaves the
    #: spool for the daemon or an operator's export.
    upload: bool = True
    #: The folder this process writes its spool to. ``None``: ``AIRPROMPTER_SPOOL_DIR``, else the folder a live telemetry
    #: daemon for this agent and target published (``<storeDir>/daemon.json``), else ``<storeDir>/spool/telemetry``. An
    #: explicit folder never moves; a discovered one is re-read once a minute (``protocol/daemon.md``).
    spool_dir: Optional[str] = None
    #: S13: where the uploader ships validated segments. ``None``: AirPrompter's sink (a grant per writer, a PUT to your prefix).
    #: ``OtlpUploadSink(...)`` from ``airprompter_agent_otel.exporter`` sends the windows to your OpenTelemetry collector
    #: instead — no grant is ever requested — and a customer's own sink takes the same segments.
    upload_sink: Optional[Any] = None
    #: S5: serverless — ``invoke()`` flushes the invocation's rows before it returns (``"await"``, the default). ``"background"``
    #: hands the flush to a thread; a platform that freezes the process at the response loses rows in flight, silently.
    flush: str = "await"
    #: AIR-2261: how long ``stop()`` may spend sending the runs it just ended (default 2000 ms). After the runs end and the
    #: windows close, ``stop()`` makes one upload pass — the uploader's, or ``flush_telemetry()`` on the memory sink — on a
    #: daemon thread and waits at most this long: a pass still running then never holds the interpreter's exit, and what
    #: did not go stays in the spool (or the memory buffer) for the next start. ``0`` makes no pass. No pass either when
    #: a telemetry daemon ships this folder or ``upload`` is ``False``.
    stop_upload_timeout_ms: Optional[float] = None


@dataclass
class DatastoreOptions:
    """T40: the customer's own datastore as the fleet's copy of each release (a ``ReleaseDatastore`` DAO the application
    implements; ``pull_to_datastore`` fills it). At start — after the host's own store, before the vendored bundle —
    the runtime hydrates from it: the row for its ``region`` (else the global rows), verified through the same chain as
    OTA, with the datastore's rollback in force. The signed manifest inside the row carries the ramp plan and the
    directives, so dial-up percentages walk on this host's clock exactly as signed. ``ap.hydrate()`` re-reads it;
    ``poll_seconds`` re-reads it on a timer. Every sealed row is opened with ``distribution_key``.

    AIR-2632: the datastore also carries ``disables.json``, the signed manifest of a release the puller verified and
    could not carry. Its signature is checked against this host's own pinned root and scope, and only its disables
    apply; a host that has staged a release at or above its generation ignores it. When the datastore cannot be read
    the host keeps serving the last verified release, reports ``datastore.last_outcome == "unavailable"`` and retries
    (on ``poll_seconds``, else with a backoff of its own). ``require_at_boot=True`` (opt-in) refuses to start instead
    (``AgentStartError("datastore_unavailable")``) when the first read fails, disables.json included. A shared disable
    survives a restart during an outage of both the datastore and the control plane only through store.json
    (``persist_refused_disables``, on by default). Known gap: a fresh host with an empty disk, while both are down, has nothing that
    tells it about a shared disable."""

    store: ReleaseDatastore
    region: Optional[str] = None
    poll_seconds: Optional[float] = None
    require_at_boot: bool = False


@dataclass
class VendoredBundle:
    #: A path to a ``.apbundle`` file, or the parsed document.
    bundle: Union[str, Mapping[str, Any]]
    distribution_key: Optional[DistributionKey] = None


# S10: the rendered shapes are the runtime's.


@dataclass
class AgentStatus:
    instance_id: str
    generation: int
    staged_generation: Optional[int]
    apply_state: str  # "active" | "staged" | "awaiting_unlock" | "refused" | "vendored_fallback"
    last_refusal: Optional[str]
    storage_protection: str  # a StorageProtection
    signing_key_id: Optional[str]
    lease_expires_at: Optional[str]
    lease_expired: bool
    last_contact_at: Optional[str]
    forced_downgrade: bool
    disabled: dict[str, Any]  # {"agent": bool, "slots": [tag]}
    unlock_requests: list[dict[str, Any]]
    window: Optional[dict[str, Any]]  # {"source", "open", "opens_at", "closes_at"}
    #: {"last_at", "next_at", "interval_seconds", "last_refusal", "consecutive_failures", "key_refused"}. ``last_refusal``: the code
    #: the server refused one with since ``last_at``. ``consecutive_failures``: how many in a row were refused or not answered; a 403
    #: is not counted. ``key_refused``: the last one got a 401, or a 403 while the manifest API refuses the key too.
    heartbeat: dict[str, Any]
    spool: dict[str, int]  # {"depth_segments", "depth_bytes"}
    source: str  # "store" | "vendored_bundle"
    last_sync_at: Optional[str]
    last_sync_outcome: Optional[str]
    consecutive_sync_failures: int
    next_sync_at: Optional[str]
    #: T34: the last golden-set run before activation — counts only; None until one ran.
    golden: Optional[dict[str, Any]] = None
    #: 0.4.3: a root document this host turned down since it last accepted one or started — ``{"reason", "at"}``, the
    #: reason the latest, ``at`` when that reason was first refused. The release in hand keeps serving: it never makes
    #: ``apply_state`` "refused", and ``last_refusal`` is only ever a release's.
    root_refusal: Optional[dict[str, str]] = None
    #: S4: the apply policy in force and where it comes from — {"effective", "source": local|pinned|operator|manifest, "manifestSaid"}.
    apply_policy: dict[str, Any] = field(default_factory=lambda: {"effective": "auto", "source": "manifest", "manifestSaid": None})
    #: S5: this process's own uploader; None when a live telemetry daemon, a memory sink or ``upload=False`` owns the spool.
    upload: Optional[dict[str, Any]] = None
    #: Where the spool goes and who ships it (``protocol/daemon.md``): ``{"sink": "directory"|"memory", "spool_dir",
    #: "spool_dir_from": "option"|"env"|"daemon"|"default", "uploaded_by": "daemon"|"self"|"none", "daemon": None |
    #: {"live", "pid", "version", "heartbeat_at", "spool_dir"}}``.
    telemetry: dict[str, Any] = field(default_factory=lambda: {"sink": "memory", "spool_dir": None, "spool_dir_from": None, "uploaded_by": "none", "daemon": None})
    #: S9: the ramp plan as this host walks it — {"experimentId", "weightBps", "arms", "step", "nextStepAt", "plan"}; None without an experiment.
    ramp: Optional[dict[str, Any]] = None
    #: S16: one entry per experiment the active manifest carries (per slot); ``ramp`` is the first of them.
    ramps: list[dict[str, Any]] = field(default_factory=list)
    #: Prompt variables and where they come from — ``{"sources": [names this application can fill],
    #: "unsourced": [{"tag", "arm", "names"}]}``: per slot and arm, the required variables neither a literal nor a
    #: source fills, so the call site must. Declarations only; no payload is read.
    variables: dict[str, Any] = field(default_factory=lambda: {"sources": [], "unsourced": []})
    #: T40: the customer's datastore this runtime hydrates from — ``{"region", "last_hydrate_at", "last_outcome",
    #: "newest_generation", "rows_from", "rollback"}``; None when none was given.
    datastore: Optional[dict[str, Any]] = None
    #: Whole days until the root document this host trusts expires, negative once past (the release in hand keeps
    #: serving; healthz says ``root_expired``); None while it trusts only its pinned key. Only a newer root renews it.
    root_days_left: Optional[int] = None
    #: D39: days left (counted up, negative once past) in the 60-day grace of the release this host holds: the least over
    #: its root's ``expires`` and its signing key's ``notAfter``, each + 60 days. Past it the release is no longer served
    #: (healthz ``grace_expired``); while nothing is served, never positive (-1 at most). None when this host holds no release.
    grace_days_left: Optional[int] = None


def _past_grace(error: BaseException) -> bool:
    """D39: a store slot refused only because it is past its 60-day grace (intact; a renewed root serves it again)."""
    return isinstance(error, StoreError) and is_expiry_refusal(error.code)


@dataclass(frozen=True)
class ReleaseChange:
    generation: int
    staged_generation: Optional[int]


def healthz_of(status: AgentStatus, *, spool_budget_bytes: Optional[int], now_ms: float) -> dict[str, Any]:
    """S14: what a probe asks, over any status document. Nothing AirPrompter does stops an agent from serving, so ``ok``
    stays True and ``status`` says whether anything needs a look. The rules, each a vector (``tests/test_healthz.py``):

    - ``degraded``: nothing verified to serve (generation 0); the lease lapsed (serving the last verified release); the
      root it trusts past its ``expires`` (``root_expired``), or past the 60-day grace of the release it holds
      (``grace_expired``, D39: the root's ``expires`` or the signing key's ``notAfter`` + 60 days); three or more consecutive sync
      failures (only the API's answer ends them, never a quiet edge pointer); the key refused
      (``heartbeat_refused``: a heartbeat got a 401, or a 403 while the manifest API refuses the key too; a 403 alone is no
      reason), or three or more heartbeats failed in a row (``heartbeat_failing``); the uploader backing off; a forced downgrade in force; the telemetry daemon's
      file went stale and nothing here uploads instead (``upload_daemon_stale``); the spool at 80 % of its budget or more.
    - ``ok`` otherwise. ``reasons`` names every rule that fired, in that order. Keys are the wire document's (camelCase),
      the same as the TypeScript SDK's."""
    reasons: list[str] = []
    # Generation 0 serves the agent's own prompt.
    if status.generation <= 0:
        reasons.append("no_verified_release")
    if status.lease_expired:
        reasons.append("lease_expired")
    # D39: within the grace ``root_expired``; past it (the root's ``expires`` or the key's ``notAfter`` + 60 days) ``grace_expired``.
    if (status.grace_days_left or 0) < 0:
        reasons.append("grace_expired")
    elif (status.root_days_left or 0) < 0:
        reasons.append("root_expired")
    if status.consecutive_sync_failures >= 3:
        reasons.append("sync_failing")
    if status.heartbeat.get("key_refused"):
        reasons.append("heartbeat_refused")
    elif status.heartbeat.get("consecutive_failures", 0) >= 3:
        reasons.append("heartbeat_failing")
    backoff_until = (status.upload or {}).get("backoffUntil")
    if backoff_until and instant(backoff_until) > now_ms:
        reasons.append("upload_backing_off")
    if status.forced_downgrade:
        reasons.append("forced_downgrade")
    telemetry = status.telemetry or {}
    daemon = telemetry.get("daemon")
    if daemon is not None and not daemon.get("live") and telemetry.get("uploaded_by") == "none":
        reasons.append("upload_daemon_stale")
    depth_bytes = int(status.spool.get("depth_bytes", 0))
    if spool_budget_bytes is not None and spool_budget_bytes > 0 and depth_bytes >= spool_budget_bytes * 0.8:
        reasons.append("spool_near_budget")
    return {
        "ok": True,
        "status": "degraded" if reasons else "ok",
        "reasons": reasons,
        "generation": status.generation,
        "stagedGeneration": status.staged_generation,
        "applyState": status.apply_state,
        "source": status.source,
        "leaseExpiresAt": status.lease_expires_at,
        "leaseExpired": status.lease_expired,
        "lastSyncAt": status.last_sync_at,
        "lastSyncOutcome": status.last_sync_outcome,
        "consecutiveSyncFailures": status.consecutive_sync_failures,
        "forcedDowngrade": status.forced_downgrade,
        "telemetry": {"uploadedBy": telemetry.get("uploaded_by", "none"), "daemon": None if daemon is None else ("live" if daemon.get("live") else "stale")},
        "spool": {"depthSegments": int(status.spool.get("depth_segments", 0)), "depthBytes": depth_bytes, "budgetBytes": spool_budget_bytes},
        "lastUploadAt": (status.upload or {}).get("lastUploadAt"),
        "backoffUntil": backoff_until,
    }


def healthz_response(healthz: Mapping[str, Any]) -> tuple[int, dict[str, str], str]:
    """An HTTP answer for any framework: ``(200, headers, body)``."""
    return (200, {"content-type": "application/json", "cache-control": "no-store"}, json.dumps(healthz, separators=(",", ":")))


class RenderRefusedError(Exception):
    """``render()`` refused by the control plane's standing instructions: a disable directive."""

    def __init__(self, reason: str, tag: str, generation: int):
        super().__init__(f"render {tag}: refused ({reason}) on generation {generation}")
        self.reason = reason
        self.tag = tag
        self.generation = generation


class AgentStartError(Exception):
    def __init__(self, code: str, message: str):  # "no_verified_release" | "kek_unavailable" | "store_corrupt" | "store_newer" | "datastore_unavailable"
        super().__init__(message)
        self.code = code


def _coerce(kind, value):
    if value is None:
        return kind()
    if isinstance(value, kind):
        return value
    if isinstance(value, Mapping):
        return kind(**value)
    raise TypeError(f"expected {kind.__name__} or a mapping, got {type(value).__name__}")


def _spool_placement(options: Mapping[str, Any], store_dir: str, at_ms: float) -> dict[str, Any]:
    """``protocol/daemon.md`` › What an SDK does: the folder this process writes — ``telemetry.spool_dir``, else
    ``AIRPROMPTER_SPOOL_DIR``, else a live daemon's published ``spoolDir``, else ``<storeDir>/spool/telemetry``."""
    discovery = read_daemon_discovery(_default_fs(), store_dir, agent_id=options["agent_id"], target=options["target"], organization_id=options.get("organization_id"), now_ms=at_ms)
    telemetry: TelemetryOptions = options["telemetry"]
    if telemetry.spool_dir:
        return {"dir": os.path.abspath(telemetry.spool_dir), "from": "option", "discovery": discovery}
    env = os.environ.get(SPOOL_DIR_ENV)
    if env:
        return {"dir": os.path.abspath(env), "from": "env", "discovery": discovery}
    if discovery["live"]:
        return {"dir": os.path.abspath(discovery["discovery"]["spoolDir"]), "from": "daemon", "discovery": discovery}
    return {"dir": os.path.join(store_dir, "spool", "telemetry"), "from": "default", "discovery": discovery}


def _same_path(a: str, b: str) -> bool:
    """Two folders are one when they resolve to the same real path (a symlinked volume)."""
    return os.path.abspath(a) == os.path.abspath(b) or os.path.realpath(a) == os.path.realpath(b)


def _default_fs() -> Any:
    from airprompter_agent.core import fs_or_default

    return fs_or_default(None)


def default_state_dir() -> str:
    home = os.environ.get("HOME") or os.environ.get("USERPROFILE") or "."
    if os.environ.get("XDG_STATE_HOME"):
        return os.environ["XDG_STATE_HOME"]
    if sys.platform == "darwin":
        return os.path.join(home, "Library", "Application Support")
    if sys.platform == "win32":
        return os.environ.get("LOCALAPPDATA") or os.path.join(home, "AppData", "Local")
    return os.path.join(home, ".local", "state")


def _host_os() -> str:
    name = platform.system().lower()
    return {"linux": "linux", "darwin": "darwin", "windows": "windows"}.get(name, "other")


# ----------------------------------------------------------------------------- the runtime


#: A changed tool list goes out on a check-in of its own, soon and at most once in this long; the next regular one has it anyway.
_TOOLS_GAP_MS = 60_000


@dataclass
class _Timer:
    thread: Optional[threading.Timer] = None

    def cancel(self) -> None:
        if self.thread is not None:
            self.thread.cancel()
            self.thread = None

    @property
    def armed(self) -> bool:
        return self.thread is not None


def _outside_run(conversation_id: Optional[str]) -> Optional[RunSplit]:
    """What a run split hashes for a render outside any run that named a conversation. As for a run, an empty string or
    a value that is not one names nothing."""
    return RunSplit(conversation_id) if isinstance(conversation_id, str) and conversation_id != "" else None


class PromptHandle:
    """One prompt slot for one subject: ``render()`` (the call site's values, literals, and plain-callable sources
    on worker threads), ``render_async()`` (coroutine-function sources too), ``needs()`` and ``variables()``, and
    ``served_segments`` / ``segments`` / ``by_segment()`` (AIR-2683, read through the slot's placed pin)."""

    def __init__(self, agent: "AirPrompterAgent", tag: str, subject: Optional[str], tags: Optional[Mapping[str,str]] = None, conversation_id: Optional[str] = None):
        self._agent, self._tag = agent, tag
        #: The caller's own subject, which a variable source sees.
        self._subject = subject
        #: One id for the whole prompt() call, so needs(), variables() and render() read the same arm with no subject.
        fresh = new_subject()
        self._fresh = _outside_run(conversation_id) or RunSplit(fresh)  # a run split never hashes the subject: outside a run it hashes this
        self._assign = subject if subject is not None else fresh
        self._tags = copy_audience_tags(tags) if tags is not None else None

    def render(self, values: Optional[Mapping[str, Any]] = None, /, **kwargs: Any) -> Rendered:
        """Synchronous: the call site's values, literal sources and plain-callable sources (each on a worker thread
        under its timeout). A coroutine-function source in the way is ``VariableSourceRequiredError``."""
        merged = {**(values or {}), **kwargs}
        return self._agent._render(self._tag, self._subject, merged, self._tags, self._assign, self._fresh)

    async def render_async(self, values: Optional[Mapping[str, Any]] = None, /, **kwargs: Any) -> Rendered:
        """The same render with every source awaited (each under its own timeout), values fenced by the stricter trust."""
        merged = {**(values or {}), **kwargs}
        return await self._agent._render_async(self._tag, self._subject, merged, self._tags, self._assign, self._fresh)

    def needs(self, values: Optional[Mapping[str, Any]] = None, /, **kwargs: Any) -> list[str]:
        """The required names a render would still lack after these values and the registered sources — check it at
        start-up. Resolves the slot as a render would, so a disabled slot raises ``RenderRefusedError`` here too."""
        merged = {**(values or {}), **kwargs}
        return unsourced(variables=self.variables(), values=merged, registry=self._agent.variables)

    def variables(self) -> list[Mapping[str, Any]]:
        return self._agent._slot_variables(self._tag, self._assign, self._tags, self._fresh)

    # AIR-2683 (audiences.md › Segments): placed as ``variables()`` is, so inside a run the run's pin; never re-measured.
    @property
    def served_segments(self) -> tuple[str, ...]:
        """The segment combination of the rule that served the slot, sorted (a tuple, so a caller cannot change the pin);
        empty when no segment rule served it: the slot's own pin, an overlap, a forced run, or a rule without
        ``segments`` (no block). Diagnostic (log or show which rule served); branch with ``by_segment``."""
        return tuple(getattr(self._agent._slot_resolved(self._tag, self._assign, self._tags, self._fresh), "served_segments", None) or ())

    @property
    def segments(self) -> tuple[str, ...]:
        """The slot's segment per attribute it was measured in (Unknown included), sorted; empty when nothing was measured."""
        return tuple(sorted(membership.id for membership in (getattr(self._agent._slot_resolved(self._tag, self._assign, self._tags, self._fresh), "segments", None) or {}).values()))

    def by_segment(self, values: Mapping[str, T], /, *, default: D) -> Union[T, D]:
        """The value of the one key (``aud_`` ids joined by ``&``, matched with AND) the slot is in, else ``default``.
        What the keys show alone raises ``TypeError`` (``code == "segment_key_invalid"``, the message naming the rule
        broken, never the key); what the deploy sets aside never raises."""
        return self._agent._by_segment(self._tag, self._assign, self._tags, values, default, self._fresh)


@dataclass(frozen=True)
class WorkflowHandle(Workflow):
    """A workflow as the facade hands it out: the runtime's ``Workflow`` plus ``render_step()`` /
    ``render_step_async()`` — a step's text with its variables filled under the workflow's declarations, the same
    precedence and the same fencing as a prompt (the resolver renders both), each step scanned on its own: a source
    is called for step 3 and not for step 1 when only step 3 uses it."""

    _render_step: Optional[Callable[[str, Mapping[str, Any]], str]] = field(default=None, repr=False, compare=False)
    _render_step_async: Optional[Callable[[str, Mapping[str, Any]], Awaitable[str]]] = field(default=None, repr=False, compare=False)

    def render_step(self, step_id: str, values: Optional[Mapping[str, Any]] = None, /, **kwargs: Any) -> str:
        assert self._render_step is not None
        return self._render_step(step_id, {**(values or {}), **kwargs})

    async def render_step_async(self, step_id: str, values: Optional[Mapping[str, Any]] = None, /, **kwargs: Any) -> str:
        assert self._render_step_async is not None
        return await self._render_step_async(step_id, {**(values or {}), **kwargs})


class _RunHost:
    """What a run needs from the agent (``runtime.run.RunHost``). Takes no agent lock: a session calls it under its own."""

    def __init__(self, agent: "AirPrompterAgent", idle_timeout_ms: float):
        self._agent = agent
        self.variables = agent.variables
        self.idle_timeout_ms = idle_timeout_ms

    def release(self) -> Union[ReleaseResolver, str]:
        agent = self._agent
        if agent._active is not None:
            return agent._resolver()
        if agent._staged_manifest is not None:
            return "awaiting_unlock"
        return "release_past_grace" if agent._grace_held is not None else "no_verified_release"

    def tags_for(self, overrides: Optional[Mapping[str, str]] = None) -> Mapping[str, str]:
        agent = self._agent
        tags = copy_audience_tags({**agent._audience_tags, **overrides}) if overrides is not None else agent._audience_tags
        agent._remember_audience_tag_keys(tags.keys())
        return tags

    def register_label(self, tag: str) -> None:
        self._agent._register_prompt_label(tag, self._agent._audience_prompt_labels.get(tag, tag))

    def stamp_lease(self) -> None:
        if self._agent._active is not None:
            self._agent._guard_lease()

    def stamp_disabled(self, generation: int, tag: Optional[str]) -> None:
        self._agent._stamp_refusal("disabled", generation, tag)

    def checks_for(self, tag: str, arm: str, variant_id: Optional[str] = None) -> list[Mapping[str, Any]]:
        active = self._agent._active
        if active is None:
            return []
        return list((self._agent._slot_on(active.manifest["payload"], tag, arm, variant_id=variant_id) or {}).get("outputChecks") or [])

    def mint_run_ref(self, run_id: str, entries: Sequence[Mapping[str, Any]], extra: Sequence[Any] = ()) -> str:
        return mint_run_ref(RunRefFacts(self._agent._o["agent_id"], self._agent._o["target"], run_id, tuple(entries), tuple(extra)), self._agent._run_ref_key)

    def parse_run_ref(self, run_ref: str) -> Optional[RunRefFacts]:
        return parse_run_ref(run_ref, self._agent._run_ref_keys)

    def log(self, event: Mapping[str, Any]) -> None:
        self._agent._log(dict(event))

    def now(self) -> float:
        return self._agent._now_ms()


class _RunRecorder:
    """Where a run's rows go (``runtime.run.RunRecorder``). The spool validates every row: one it refuses is logged and
    dropped by the session, never raised at the caller."""

    def __init__(self, agent: "AirPrompterAgent"):
        self._agent = agent

    def record_run(self, totals: Any, now_ms: float) -> None:
        self._agent.spool.record_run(totals, now_ms)

    def record_step(self, totals: Any, now_ms: float) -> None:
        self._agent.spool.record_step(totals, now_ms)

    def count_passthrough(self, reason: str) -> None:
        self._agent._count_passthrough(reason)



def _union_directives(base: list[Mapping[str, Any]], extra: list[Mapping[str, Any]]) -> list[Mapping[str, Any]]:
    """AIR-2610: ``base``, then each of ``extra`` not already in it (by sorted-key JSON, as TypeScript's canonical JSON)."""

    def key(directive: Any) -> str:
        try:
            return json.dumps(directive, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
        except (TypeError, ValueError):
            return repr(directive)

    seen = {key(d) for d in base}
    out = list(base)
    for directive in extra:
        k = key(directive)
        if k in seen:
            continue
        seen.add(k)
        out.append(directive)
    return out

class AirPrompterAgent:
    def __init__(self, options: dict[str, Any], store: Optional[SlotStore], trusted_root: Mapping[str, Any], own_instance_id: str, placement: Mapping[str, Any], run_ref_seed: Optional[str] = None):
        self._o = options
        self._store = store
        self._trusted_root: Mapping[str, Any] = trusted_root
        self._own_instance_id = own_instance_id
        self._sync_options: SyncOptions = options["sync"]
        self._apply_options: ApplyOptions = options["apply"]
        self._telemetry: TelemetryOptions = options["telemetry"]
        self._lock = threading.RLock()
        self._sync_lock = threading.Lock()
        self._heartbeat_lock = threading.Lock()
        self._active: Optional[LoadedSlot] = None
        self._source = "store"
        self._last_sync_ms: Optional[float] = None
        self._last_sync_outcome: Optional[str] = None
        self._last_sync_reason: Optional[str] = None
        self._consecutive_sync_failures = 0
        self._next_sync_ms: Optional[float] = None
        self._change_listeners: list[Callable[[ReleaseChange], None]] = []
        self._etag: Optional[str] = None
        self._edge_etag: Optional[str] = None
        #: 0.4.2: the newest rollout-hold read from any carrier — the edge pointer and the manifest answer's
        #: ``x-agent-holds`` (read at the answer's time), the datastore edge record (read at its ``holdsFetchedAt``).
        #: ``_observe_holds`` is the one place it changes; the resolver only reads it.
        self._hold_observation: Optional[HoldObservation] = None
        #: The holds of the edge pointer last fetched: a pointer 304 re-reads them.
        self._edge_holds: Optional[list[RolloutHold]] = None
        self._edge_document = ""
        #: 0.4.2: the step last computed per hold-gated experiment; outlives each resolver.
        self._ramp_steps: dict[str, int] = {}
        #: Lines said once: ``variant_rules_overlap`` per ``(generation, tag)`` (0.4.8), and ``run_split_unnamed`` per slot (a run split hashed a run that named no conversation id; ids only).
        self._once_logged = OnceLog()
        self._timer = _Timer()
        self._window_timer = _Timer()
        self._heartbeat_timer = _Timer()
        self._heartbeat_timer_lock = threading.Lock()
        self._last_refusal: Optional[str] = None
        #: D39: the release in hand that is past its grace and so no longer served (stopped on a tick, or refused at boot).
        self._grace_held: Optional[Mapping[str, Any]] = None
        #: D39: the root version and slot the dark release was last tried under, and the refusal logged then (once each).
        self._grace_tried: Optional[tuple[str, str]] = None
        #: D39: the last expiry warning logged (``_log_expiry_phase``), so each threshold is logged once.
        self._expiry_phase: Optional[str] = None
        #: 0.4.3: the root document refusal the heartbeat reports as ``rootRefusal``; cleared when a root is accepted.
        self._root_refusal: Optional[dict[str, str]] = None
        # T15: the required models the last model_unavailable refusal named; empty once a release activates.
        self._unavailable_models: list[str] = []
        self._staged_manifest: Optional[Mapping[str, Any]] = None
        self._last_golden: Optional[dict[str, Any]] = None
        self._last_contact_ms: Optional[float] = None
        #: S3: the newest generation a heartbeat named that this host does not hold (0: none); the next pass goes to the signed manifest.
        self._pointer_behind = 0
        #: The pointer the resident timer polls (``sync.edge_pointer_url``, else the heartbeat's); None: every poll is the origin's.
        self._edge: Optional[EdgePoll] = None
        self._pointer_url_refused = False
        #: Whether the pointer's rollout holds may count beside the API's.
        self._hold_order = HoldOrder()
        #: Questions only the API can settle, counted: while more were raised than settled, the next pass goes there.
        self._asks = 0
        self._asks_settled = 0
        #: ``sync_now`` with a pointer URL of your own goes past it for a question at most once in ``FALLBACK_MS`` (``EdgePoll`` spaces the polls).
        self._ask_again_ms = 0.0
        self._heartbeat_failures = 0
        self._heartbeat_key_refused = False
        #: The last heartbeat got a 403.
        self._heartbeat_forbidden = False
        #: A manifest answer has named a pointer URL.
        self._header_named = False
        self._stranded_tried: Optional[int] = None
        self._bundle_not_after: Optional[str] = None
        #: T40: what the last hydration from the customer's datastore found, and its poll timer.
        self._datastore_status: Optional[dict[str, Any]] = None
        self._datastore_timer = _Timer()
        #: AIR-2632: the retry after a datastore read failed, when no ``poll_seconds`` re-reads it anyway.
        self._datastore_retry_timer = _Timer()
        self._datastore_retry_seconds = 0.0
        #: AIR-2632: why the last read could not read disables.json; None when it could (or there is none).
        self._datastore_disables_unread: Optional[str] = None
        # T9: directives from the latest manifest whose envelope verified — honoured even when that manifest was left staged,
        # held back, or ignored as the generation already held. A Freeze reaches a fleet that never unlocks.
        self._standing_directives: Optional[tuple[int, list[Mapping[str, Any]]]] = None
        #: AIR-2610: the standing directives are a staged release's own (lifts included), not an unstaged one's disables.
        self._standing_staged = False
        # AIR-2610: the directives of the release taken whole last (staged or activated); kept when it is overwritten or
        # discarded.
        self._held_directives: Optional[tuple[int, list[Mapping[str, Any]]]] = None
        # AIR-2610 gap 3: the disables of the newest generation never staged, so an older release activated under it keeps them.
        self._refused_disables: Optional[tuple[int, list[Mapping[str, Any]]]] = None
        self._resolver_for: Optional[tuple[Any, Any, ReleaseResolver]] = None
        #: S4: what the latest verified manifest asked for, and the generation whose advisory mismatch was already logged.
        self._manifest_apply_policy: Optional[tuple[int, str]] = None
        self._apply_policy_advisory_logged = 0
        self._heartbeat_interval_seconds = min(3600, max(30, int(round(options.get("heartbeat_seconds") or 300))))
        self._last_heartbeat_ms: Optional[float] = None
        self._next_heartbeat_ms: Optional[float] = None
        self._last_heartbeat_refusal: Optional[str] = None
        # T26 / S5: the runtime's own upload grant as the last heartbeat left it, the cadence it asked for, and a hold.
        self._upload_grant: Optional[UploadGrant] = None
        self._upload_interval_seconds = 300
        self._upload_retry_after_ms: Optional[float] = None
        self._uploader: Optional[SpoolUploader] = None
        #: S6: closes the windows of a minute that has passed, so an idle writer never parks a burst's last minute in an ``.open`` file.
        self._spool_timer = _Timer()
        self._flush_lock = threading.Lock()
        #: The names of the segments a buffered sink's flush sends.
        self._flush_names = SegmentNames(own_instance_id)
        #: ``protocol/daemon.md``: the folder, where it came from, and the daemon's discovery file as last read.
        self._spool_dir: str = placement["dir"]
        self._spool_dir_from: str = placement["from"]
        self._discovery: Optional[dict[str, Any]] = placement.get("discovery")
        self._placing = threading.Lock()
        self._local_window: Optional[UpdateWindow] = parse_window(self._apply_options.window) if self._apply_options.window else None
        self._stamped_refusals: set[str] = set()
        self._stopped = False
        self._audience_tags = copy_audience_tags(options.get("tags") or {})
        self._audience_tag_keys = dict.fromkeys(self._audience_tags)
        self._audience_prompt_labels = {}
        #: AIR-2683: ``by_segment_ignored`` is said once per distinct ``(generation, tag, keys)`` (``OnceLog``, capped).
        self._by_segment_logged = OnceLog()
        for tag,label in (options.get("prompt_labels") or {}).items(): self._register_prompt_label(tag,label)
        # The run reference key derives from a secret instances share, so a ref minted on one pod parses on another. With
        # neither a secret nor an Agent key it falls back to the store's id, shared by every process on this host and nowhere else.
        run_ref_secret = options.get("run_ref_secret") or options.get("api_key")
        agent_id, target = options["agent_id"], options["target"]
        self._run_ref_key = run_ref_key_from(run_ref_secret, agent_id, target) if run_ref_secret else hmac.new((run_ref_seed or own_instance_id).encode("utf-8"), b"runRef", hashlib.sha256).digest()
        #: Every key a run reference may parse under: the current one, then a rotation's previous ones.
        self._run_ref_keys = [self._run_ref_key, *[run_ref_key_from(secret, agent_id, target) for secret in options.get("run_ref_previous_secrets") or ()]]
        if not run_ref_secret:
            self._log({"event": "run_ref_key_store_scoped"})
        #: The application's variable sources (``start(variables=...)``, ``ap.variables.provide()``).
        self.variables = VariableSourceRegistry(options.get("variables"))
        # A source stricter than the prompt's declaration is said once per slot and name for the life of the process.
        self._stricter_said: set[str] = set()
        #: ``runCounters.passthrough``: cumulative since start and never reset on read, because a retried heartbeat must not double count.
        self._passthrough_counts: dict[str, int] = {}
        self._passthrough_lock = threading.Lock()
        #: ``catalog.tools``: None unless ``start(report_tools=True)``.
        self._external_tools: Optional[ExternalTools] = ExternalTools() if options.get("report_tools") else None
        self._tools_due = False
        self._tools_sent_ms: Optional[float] = None
        self._tools_unread_said = False
        #: The open runs: one version per slot per request, one count per run.
        self._runs = RunRegistry(_RunHost(self, float(options.get("run_idle_timeout_ms") or DEFAULT_RUN_IDLE_TIMEOUT_MS)), _RunRecorder(self))
        serverless = self._sync_options.mode == "on_invoke"
        sink_kind = self._telemetry.sink or ("memory" if serverless else "directory")
        # Every closed segment gets its manifest: the writer's scope and its heartbeat report, for the telemetry daemon.
        self._directory_sink: Optional[DirectorySink] = None if sink_kind == "memory" else DirectorySink(self._spool_dir, own_instance_id, self._telemetry.spool_budget_bytes or 100 * 1024 * 1024, manifest=self._manifest_context, now=self._now_ms)
        self._sink: SpoolSink = self._directory_sink if self._directory_sink is not None else MemorySink({"instanceId": own_instance_id}, self._telemetry.buffer_bytes or 256 * 1024)
        self.spool = SpoolWriter(self._sink, WriterIdentity(own_instance_id, self._telemetry.instance_class or ("ephemeral" if serverless else "resident"), _USER_AGENT))
        self._client: Optional[SyncClient] = None
        #: Where the root document is read: sync.root_url, else the hosted default for the pinned root, else nowhere. Set once, at start.
        self._root_url: Optional[str] = None
        #: The ETag of the root document last ACCEPTED: a refused one is read again in full on the next pass, never 304'd away.
        self._root_etag: Optional[str] = None
        self._root_fetched: Optional[tuple[Any, Optional[str]]] = None
        if options.get("api_key") and self._sync_options.mode != "offline":
            self._client = SyncClient(base_url=options.get("base_url") or "https://api.airprompter.com", agent_id=options["agent_id"], target=options["target"], api_key=options["api_key"], transport=options.get("transport"), user_agent=_USER_AGENT)

    # ------------------------------------------------------------------ start

    @classmethod
    def start(
        cls,
        *,
        organization_id: str,
        agent_id: str,
        target: str,
        root: Mapping[str, Any],
        api_key: Optional[str] = None,
        base_url: Optional[str] = None,
        run_ref_secret: Optional[str] = None,
        run_ref_previous_secrets: Optional[Sequence[str]] = None,
        state_dir: Optional[str] = None,
        key_provider: Optional[KeyProvider] = None,
        countersign_root: Optional[Mapping[str, Any]] = None,
        require_countersign: Optional[bool] = None,
        sync: Optional[Union[SyncOptions, Mapping[str, Any]]] = None,
        vendored_bundle: Optional[Union[VendoredBundle, Mapping[str, Any]]] = None,
        distribution_key: Optional[DistributionKey] = None,
        datastore: Optional[Union[DatastoreOptions, Mapping[str, Any]]] = None,
        apply: Optional[Union[ApplyOptions, Mapping[str, Any]]] = None,
        golden: Optional[Union[GoldenOptions, Mapping[str, Any]]] = None,
        heartbeat_seconds: Optional[float] = None,
        models: Optional[Union[Mapping[str, Any], Sequence[str]]] = None,
        delimiters: Optional[Delimiters] = None,
        telemetry: Optional[Union[TelemetryOptions, Mapping[str, Any]]] = None,
        now: Optional[Callable[[], float]] = None,
        transport: Optional[Transport] = None,
        random: Optional[Callable[[], float]] = None,
        logger: Optional[Callable[[dict[str, Any]], None]] = None,
        variables: Optional[Mapping[str, VariableSourceInput]] = None,
        tags: Optional[Mapping[str,str]] = None,
        prompt_labels: Optional[Mapping[str,str]] = None,
        run_idle_timeout_ms: Optional[float] = None,
        auto_advance: str = "on",
        persist_refused_disables: bool = True,
        report_tools: bool = False,
    ) -> "AirPrompterAgent":
        """``root`` is ``{"pinned": <P-256 public JWK>}`` for this environment, or a full root document (from the bundle or a previous accept).
        ``api_key`` absent means offline: serve the store or the vendored bundle, never call home.
        ``run_ref_secret`` is what the run reference key derives from: instances of one agent and target must share it, so a
        ref minted on one pod parses on another. Default: ``api_key``. A host with neither (offline, or a datastore runtime
        holding only a distribution key) falls back to the store's id, which works on that one store only, and logs
        ``run_ref_key_store_scoped``. ``run_ref_previous_secrets`` are secrets a ref may have been minted under before a
        rotation: ``feedback`` still lands.
        ``variables`` is how this application fills prompt variables from its own system: a literal per name, or a
        source (``{"resolve": callable, "trust": "operator"|"end_user", ...}``) consulted for a declared variable the
        version's text uses and the call site did not pass. ``ap.variables.provide()`` adds more after start.
        ``run_idle_timeout_ms`` (default 15 minutes) ends a run with no ``place`` or record for that long. A run resumed
        after that, or on another host, counts as a second run on the same arm.
        ``auto_advance`` (0.4.2, automatic dial-up): ``"on"`` (the default) walks a hold-gated plan only as far as the
        rollout hold AirPrompter clears (by a person's click or its evidence check), and any other plan on the clock.
        ``"off"`` never walks further: each experiment stays on the step this process last served for it, or serves the
        arm weights its signed manifest states (the step AirPrompter sealed) when it never served one, so only a new
        generation moves it on. ``ap.set_auto_advance()`` flips it while running; a retreat (``disable``) still lands.
        ``persist_refused_disables`` (AIR-2610) keeps the disables of a verified release this host has not activated in
        store.json (format 3), so a restart during an outage keeps them; at start they are re-verified against the trusted
        root, and one that fails is dropped and logged (``refused_disables_rejected``). On by default (AIR-2631). The
        format-3 readers ship in the same release (1.0.0-rc.7), so an SDK or ``airprompter`` CLI of 1.0.0-rc.6 or older
        refuses a store holding the record with ``store_newer``; ``protocol/store-format.md`` › Format 3 says how to
        recover. ``False`` writes no new record and clears a kept one only when a newer release replaces it (the same
        refused release seen again leaves it); a kept record is honoured at start either way.
        ``report_tools`` (off by default) lists this application's own tools in AirPrompter, in the agent's Settings:
        each tool's name, description and input names, as the framework offers them to the model, on every check-in.
        Never a value a tool receives or returns. LangChain only for now (``frameworks.langchain``).
        Nothing to serve is not a failure: the agent starts at generation 0, logs ``started_without_release``, and every
        ``run.place`` answers ``passthrough no_verified_release`` until a release arrives."""
        # The slug feeds store paths and spool directories, so anything else never reaches the filesystem.
        if not isinstance(target, str) or not TARGET_SLUG.fullmatch(target):
            raise AgentStartError("invalid_options", "target must be a lowercase slug: a letter, then up to 31 letters, digits or hyphens")
        if not isinstance(agent_id, str) or not AGENT_ID.fullmatch(agent_id):
            raise AgentStartError("invalid_options", "agent_id must be an agent id: a letter or digit, then up to 127 letters, digits, dots, underscores, colons or hyphens")
        if auto_advance not in ("on", "off"):
            raise AgentStartError("invalid_options", f'auto_advance is "on" or "off" (got {auto_advance!r})')
        sync_options = _coerce(SyncOptions, sync)
        options: dict[str, Any] = {
            "tags": tags,
            "prompt_labels": prompt_labels,
            "organization_id": organization_id,
            "agent_id": agent_id,
            "target": target,
            "api_key": api_key,
            "base_url": base_url,
            "root": root,
            "run_ref_secret": run_ref_secret,
            "run_ref_previous_secrets": run_ref_previous_secrets,
            "countersign_root": countersign_root,
            "require_countersign": require_countersign,
            "sync": sync_options,
            "vendored_bundle": _coerce(VendoredBundle, vendored_bundle) if vendored_bundle is not None else None,
            # The fleet's X25519 distribution private key: opens every sealed bundle this host is handed — the vendored
            # one and every apply_bundle() — when neither names its own. Held by runtimes, never by the puller.
            "distribution_key": distribution_key,
            "datastore": _coerce(DatastoreOptions, datastore) if datastore is not None else None,
            "apply": _coerce(ApplyOptions, apply),
            "golden": _coerce(GoldenOptions, golden) if golden is not None else None,
            "heartbeat_seconds": heartbeat_seconds,
            "models": models,
            "delimiters": delimiters,
            "telemetry": _coerce(TelemetryOptions, telemetry),
            "now": now,
            "transport": require_transport(transport),
            "random": random,
            "logger": logger,
            "variables": variables,
            "run_idle_timeout_ms": run_idle_timeout_ms,
            "auto_advance": auto_advance,
            "persist_refused_disables": persist_refused_disables is not False,
            "report_tools": report_tools is True,
        }
        # Where the signing keys are learned, before anything opens: a syncing runtime that could never verify refuses here.
        root_url, default_for, missing = _root_url_for(root, sync_options, api_key=api_key, base_url=base_url, vendored=vendored_bundle is not None or datastore is not None)
        resolved_state_dir = state_dir or default_state_dir()
        # The root is scoped to the HOSTED environment (the public service is "prod"), never to this app's target.
        pinned_root = trusted_root_from_pinned_key(purpose="platform", environment=_hosted_environment(root), pinned_root=root["pinned"]) if "pinned" in root else root
        provider = key_provider or file_key(os.path.join(SlotStore.path(state_dir=resolved_state_dir, agent_id=agent_id, target=target), "store.key"))
        try:
            # S8: store.json records who wrote it — this SDK by default.
            store = SlotStore.open(state_dir=resolved_state_dir, agent_id=agent_id, target=target, key_provider=provider, hooks=StoreHooks(writer={"name": "agent-sdk-python", "version": SDK_VERSION}))
        except StoreError as error:
            if error.code in ("kek_unavailable", "store_corrupt", "store_newer"):
                raise AgentStartError(error.code, str(error)) from error
            raise
        # The stored root is trusted if it still chains to the pinned key (R1–R4); expired, it still loads the release in hand (D39, AIR-2002).
        stored = store.state.get("root")
        now_iso = iso_ms(now() if now else now_ms())
        trusted = stored if stored and verify_held_root(candidate=stored, trusted=pinned_root, now=now_iso).ok else pinned_root
        # S6: the instance id is the PROCESS's, never the store's — N workers on one host are N instances in the fleet view, and
        # their same-minute windows keep distinct keys at ingest (the store's own id stays store.json's identity).
        agent = cls(options, store, trusted, cls.new_instance_id(), _spool_placement(options, store.dir, now() if now else now_ms()), store.instance_id)
        agent._root_url = root_url
        if default_for:
            agent._log({"event": "root_url_default", "environment": default_for, "rootUrl": root_url})
        if missing:
            agent._log({"event": "root_url_missing", "hint": missing})
        agent._boot()
        return agent

    # ------------------------------------------------------------------ boot

    def _verify_options(self, now: str, root: Optional[Mapping[str, Any]] = None) -> dict[str, Any]:
        """The options every verify of a release under this host's trust takes (TypeScript ``verifyOptions``)."""
        return {"now": now, "root": self._trusted_root if root is None else root, "countersign_root": self._o.get("countersign_root"), "require_countersign": self._o.get("require_countersign")}

    def _scope(self) -> dict[str, str]:
        return {"organizationId": self._o["organization_id"], "agentId": self._o["agent_id"], "target": self._o["target"]}

    def _take_newer_root(self, key_set: Mapping[str, Any], now: str) -> None:
        """A root carried in a bundle or a datastore row, taken when it is newer and chains (``accept_root``: never an
        expired root over a live one). It settles a root refusal; the same root again says nothing about the root URL."""
        if key_set["signed"]["version"] <= self._trusted_root["signed"]["version"] or not verify_root_metadata(candidate=key_set, trusted=self._trusted_root, now=now).ok:
            return
        self._root_refusal = None
        assert self._store is not None
        if self._store.accept_root(key_set, now):
            self._trusted_root = key_set

    def _in_hand(self) -> Optional[Mapping[str, Any]]:
        """D39: the release this host holds: the one served, else the one kept dark past its grace."""
        return self._active.manifest if self._active is not None else self._grace_held

    def _serve(self, release: LoadedSlot) -> LoadedSlot:
        """Every activation: the release goes live and nothing is kept dark any more."""
        with self._lock:
            self._active = release
            self._grace_held = None
            self._grace_tried = None
        return release

    def _serve_slot(self, slot: str, **options: Any) -> LoadedSlot:
        """Serves the slot the store now points at; refused past its grace on a dark host, it is the release kept dark (D39)."""
        assert self._store is not None
        try:
            return self._serve(self._store.load(slot, **options))
        except StoreError as error:
            if _past_grace(error) and self._active is None:
                self._keep_dark(self._store.slot_manifest(slot), error.code)
            raise

    def _keep_dark(self, manifest: Optional[Mapping[str, Any]], refusal: str) -> None:
        """D39: ``manifest`` is kept in hand, not served; it is reloaded once the trusted root or the store's slot changes."""
        with self._lock:
            self._grace_held = manifest
            self._last_refusal = refusal
            self._grace_tried = (self._grace_key(), refusal)

    def _grace_key(self) -> str:
        return f"{self._trusted_root['signed']['version']}:{(self._store.state.get('active') if self._store is not None else None) or ''}"

    def _take_vendored_bundle(self, now: str) -> None:
        vendored: VendoredBundle = self._o["vendored_bundle"]
        try:
            if isinstance(vendored.bundle, str):
                with open(vendored.bundle, encoding="utf-8") as f:
                    bundle = json.load(f)
            else:
                bundle = vendored.bundle
            contents = open_bundle(bundle, {"agentId": self._o["agent_id"], "target": self._o["target"]}, vendored.distribution_key or self._o.get("distribution_key"))
        except Exception as error:  # noqa: BLE001
            self._log({"event": "vendored_bundle_unusable", "reason": str(error)})
            return
        self._take_bundle(contents, "vendored_bundle", now)

    def _take_bundle(self, contents: Mapping[str, Any], source: str, now: str) -> dict[str, Any]:
        """A release handed to this host as a bundle — vendored at boot, or applied at run time from the customer's own
        store. With nothing active it is the tier-3 fallback: staged through the store and activated whatever its
        generation. With a release serving it is an UPDATE like any other: above the held generation it runs the same
        chain as OTA — signatures, scope, every payload's hash — and is staged, then the host's apply policy decides
        (auto activates; unlock_required stages, then the hook, the window, ``unlock()``); the held generation changes
        nothing; one BELOW it is refused — a rollback is ``rollback()``, never an older bundle; past ``notAfter`` it is
        refused as an update and applied only as the fallback. Never raises; the outcome says what happened."""
        store = self._store
        assert store is not None
        generation = int(contents["manifest"]["payload"]["generation"])
        days_left = (instant(contents["notAfter"]) - instant(now)) // 86_400_000
        # A first release staged under unlock_required (nothing active, something staged) is a HELD generation: a bundle
        # at or below it is not a fallback to activate around the unlock, it is the update path with its rules.
        # A release kept past its grace is still the one in hand: what arrives is an update.
        root_expiry = root_expiry_for(active=self._active if self._active is not None else self._grace_held, staged=self._staged_manifest)
        updating = root_expiry == "enforce"
        if updating:
            # A renewed root in the bundle is taken before the generation decides anything (key-handling.md › Rotation).
            self._take_newer_root(contents["keySet"], now)
            held = max(int(store.state.get("generation", 0)), int(self._staged_manifest["payload"]["generation"]) if self._staged_manifest else 0)
            if generation == held:
                return {"outcome": "unchanged", "generation": generation}
            if generation < held:
                self._log({"event": f"{source}_refused", "reason": "generation_rollback", "bundleGeneration": generation, "heldGeneration": held, "message": f"the bundle is generation {generation}; this host holds {held}. A bundle never moves a host backwards — a rollback is `airprompter rollback`, never an older bundle."})
                self._last_refusal = "generation_rollback"
                return {"outcome": "refused", "generation": generation, "reason": "generation_rollback", "held": held}
            held_back = store.state.get("heldBackBelow")
            if held_back is not None and generation <= int(held_back):
                self._take_verified_disables(contents["manifest"], now, contents.get("keySet"))
                self._log({"event": f"{source}_held_back", "bundleGeneration": generation, "heldBackBelow": held_back})
                return {"outcome": "held_back", "generation": generation, "heldBackBelow": int(held_back)}
            if days_left < 0:
                self._take_verified_disables(contents["manifest"], now, contents.get("keySet"))
                self._log({"event": f"{source}_refused", "reason": "expired", "bundleGeneration": generation, "notAfter": contents["notAfter"]})
                return {"outcome": "refused", "generation": generation, "reason": "expired"}
        else:
            self._bundle_not_after = contents["notAfter"]
            if days_left < 0:
                self._log({"event": f"{source}_past_not_after", "notAfter": contents["notAfter"]})
            elif days_left < VENDORED_BUNDLE_EXPIRY_WARNING_DAYS:
                self._log({"event": f"{source}_expiring_soon", "notAfter": contents["notAfter"], "daysLeft": days_left})
        try:
            # D39: with nothing held, an expired root is kept for the release it carries, and only once that release verifies.
            held = not updating and verify_held_root(candidate=contents["keySet"], trusted=self._trusted_root, now=now).expired
            if not updating and not held:
                self._take_newer_root(contents["keySet"], now)
            payloads = bundle_payload_bytes(contents)
            # The same chain as OTA — signatures, scope, anti-rollback, every payload's hash — BEFORE a byte is staged, in
            # both branches. Staging first and letting load refuse left store.json advanced to a forged generation, and a
            # fresh host then refused every legitimate release below it: a compromised store could brick a fleet's runtimes.
            # An update is a new release: refused ``root_expired``.
            full = verify_manifest(**self._verify_options(now, contents["keySet"] if held else None), manifest=contents["manifest"], root_expiry=root_expiry, scope=self._scope(), stored_generation=int(store.state.get("generation", 0)) if updating else 0, payloads=payloads)
            if not full.ok:
                # AIR-2610: a refused release whose envelope verified contributes its disables, never a lift.
                if full.directives_stand or (updating and self._envelope_refusal(contents["manifest"], now, int(store.state.get("generation", 0)), self._disables_root(contents["keySet"], now)) is None):
                    self._take_disables(contents["manifest"]["payload"], contents["manifest"])
                line = protocol_line_refusal(contents["manifest"]["payload"]) if full.reason == "protocol_unsupported" else None
                self._log({"event": f"{source}_refused", "reason": full.reason, "bundleGeneration": generation, **(line or {})})
                self._last_refusal = full.reason
                return {"outcome": "refused", "generation": generation, "reason": full.reason, **({"detail": line["message"]} if line else {})}
            # T15: the models this application declared it can call gate a bundle exactly as they gate a release over the air.
            missing = required_models_missing(contents["manifest"]["payload"], self._declared_models())
            if missing:
                if updating:
                    self._take_disables(contents["manifest"]["payload"], contents["manifest"])
                self._unavailable_models = list(missing)
                self.spool.refusal(at=now, reason="model_unavailable", generation=generation, tag=None, at_ms=self._now_ms())
                self._log({"event": f"{source}_refused", "reason": "model_unavailable", "bundleGeneration": generation, "models": missing})
                self._last_refusal = "model_unavailable"
                return {"outcome": "refused", "generation": generation, "reason": "model_unavailable", "detail": ", ".join(missing)}
            if held and store.accept_root(contents["keySet"], now):
                self._trusted_root = contents["keySet"]
            if updating:
                # AIR-2610 (owner ruling a1): its disables stand now; its lifts only once the release is staged.
                self._take_verified(contents["manifest"]["payload"], reduce_only=True, pending=True, manifest=contents["manifest"])
                store.stage(manifest=contents["manifest"], payloads=payloads)
                self._take_verified(contents["manifest"]["payload"])
                decision = self._apply_policy(contents["manifest"])
                if decision == "staged":
                    self._log({"event": f"{source}_staged", "generation": generation})
                    self._emit_change()
                    return {"outcome": "staged", "generation": generation}
                if decision == "activated":
                    self._serve_slot(store.activate(), **self._verify_options(now))
                    with self._lock:
                        self._staged_manifest = None
                with self._lock:
                    self._source = "store"
                    self._last_refusal = None
                    self._unavailable_models = []
                self._log({"event": f"{source}_activated", "generation": self._active.generation})
                self._emit_change()
                return {"outcome": "activated", "generation": self._active.generation}
            # Stage through the store so the bundle's release becomes the encrypted A slot: verified above, like OTA.
            store.stage(manifest=contents["manifest"], payloads=payloads)
            loaded = self._serve_slot(store.activate(), **self._verify_options(now))
            with self._lock:
                self._staged_manifest = None
                self._source = "vendored_bundle" if source == "vendored_bundle" else "store"
                self._last_refusal = None
                self._unavailable_models = []
            self._log({"event": f"{source}_applied", "generation": loaded.generation})
            self._emit_change()
            return {"outcome": "activated", "generation": loaded.generation}
        except Exception as error:  # noqa: BLE001
            self._log({"event": f"{source}_unusable", "reason": str(error)})
            return {"outcome": "refused", "generation": generation, "reason": "unusable", "detail": str(error)}

    def apply_bundle(self, bundle: Union[Mapping[str, Any], str], *, distribution_key: Optional[DistributionKey] = None) -> dict[str, Any]:
        """A release from the customer's own store, at run time (T39). The fleet pattern: one puller writes the bundle
        into a database, every runtime reads the newest row and hands it here when the generation rises. The same chain
        and the same rules as a vendored bundle — verified before a byte is staged, the apply policy decides, never
        below the held generation (a restored backup or a stale replica cannot move a host backwards) — and the swap is
        atomic: renders in flight finish on the release they resolved against. Never raises on a bad bundle; the outcome
        says why."""
        if self._store is None:
            return {"outcome": "refused", "generation": None, "reason": "no_store"}
        now = self._now_iso()
        try:
            parsed = json.loads(bundle) if isinstance(bundle, str) else bundle
            vendored = self._o.get("vendored_bundle")
            key = distribution_key or self._o.get("distribution_key") or (vendored.distribution_key if vendored is not None else None)
            contents = open_bundle(parsed, {"agentId": self._o["agent_id"], "target": self._o["target"]}, key)
        except Exception as error:  # noqa: BLE001
            self._log({"event": "applied_bundle_unusable", "reason": str(error)})
            return {"outcome": "refused", "generation": None, "reason": "unusable", "detail": str(error)}
        # One pass over the store at a time, like sync_now: the pass under _sync_lock (so a sync and an apply never
        # interleave in the same slot). _take_bundle takes _lock only around the in-memory swap, so a render on another
        # thread never waits on the on_staged hook or the golden runs, and a hook that renders from a worker cannot
        # deadlock.
        with self._sync_lock:
            return self._take_bundle(contents, "applied_bundle", now)

    def _boot(self) -> None:
        """Store first (active slot, then the other), then the vendored bundle (S7: an update when newer, the fallback when nothing is held), then refuse. Zero network."""
        store = self._store
        if store is None:
            raise AgentStartError("no_verified_release", "boot without a store")
        now = self._now_iso()
        state = store.state
        active_slot = state.get("active")
        # The other slot is a fallback only when it holds a previously activated release: a release staged under
        # unlock_required and never unlocked is not approved for this host and is never served by accident.
        for slot in (active_slot, ("B" if active_slot == "A" else "A") if active_slot else None):
            if not slot or (slot != active_slot and slot == state.get("staged")):
                continue
            try:
                extra = {"expect_generation": state["generation"]} if slot == active_slot else {}
                loaded = store.load(slot, **self._verify_options(now), **extra)
                if slot != active_slot:
                    self._log({"event": "fallback_to_other_slot", "slot": slot})
                self._serve(loaded)
                self._source = "store"
                break
            except Exception as error:  # noqa: BLE001
                self._log({"event": "slot_unusable", "slot": slot, "reason": str(error)})
                # D39: the release in hand past its grace is still the one this host holds (status, healthz ``grace_expired``).
                if slot == active_slot and _past_grace(error):
                    self._keep_dark(store.slot_manifest(slot), error.code)  # type: ignore[attr-defined]
        # A staged slot left by an unanswered unlock (or a crash after staging) is still staged: report it, keep it verifiable.
        staged = state.get("staged")
        if staged and staged != active_slot:
            try:
                self._staged_manifest = store.load(staged, **self._verify_options(now)).manifest
            except Exception as error:  # noqa: BLE001
                self._log({"event": "staged_slot_unusable", "slot": staged, "reason": str(error)})
                # AIR-2610: a stage that failed part-way leaves the slot's signed manifest; its disables stand if it verifies.
                left = store.slot_manifest(staged)
                if left is not None:
                    self._take_verified_disables(left, now)
                # D39: a staged release past its grace is not corrupt; it stays staged for a renewed root to activate.
                if not _past_grace(error):
                    store.discard_staged()
        # AIR-2610 gap 2: a release left staged keeps its directives across a restart, before any sync and whatever
        # ``persist_refused_disables`` says: a staged Freeze survives an offline restart (a slot discarded above: rule 6). Outside the load's try: a logger
        # that raises here must never discard the staged release.
        if self._staged_manifest is not None and self._staged_manifest["payload"]["generation"] > (self._active.generation if self._active else 0):
            try:
                self._take_directives(self._staged_manifest["payload"])
            except Exception as error:  # noqa: BLE001 — never a reason to discard the staged release
                try:
                    self._log({"event": "staged_directives_unusable", "generation": self._staged_manifest["payload"]["generation"], "reason": str(error)})
                except Exception:  # noqa: BLE001 — the logger itself is what failed
                    pass
        self._restore_refused_disables(now)
        if self._o.get("datastore") is not None:
            hydrated = self._take_datastore(now)
            unread = (hydrated.get("detail") or "no detail") if hydrated["outcome"] == "unavailable" else self._datastore_disables_unread
            if unread is not None and self._o["datastore"].require_at_boot:
                # The host never starts: nothing of it may keep reading the datastore or writing its store.
                self._stopped = True
                self._datastore_retry_timer.cancel()
                raise AgentStartError("datastore_unavailable", f"the datastore could not be read at start and datastore.require_at_boot is set: {unread}")
        if self._o.get("vendored_bundle") is not None:
            self._take_vendored_bundle(now)
        if self._active is None and self._client is not None:
            # Nothing verified locally: one synchronous sync before serving is the only time the SDK waits on the network.
            self.sync_now()
        if self._active is None:
            # A first release staged under unlock_required (the sync just staged it, or a restart found it in the store) is
            # a host with nothing to serve yet — not a host that cannot run. T9 makes the unlock the customer's to give, and
            # a process that refuses to start can never give it: so it starts, heartbeats as generation 0 with the staged
            # generation beside it, keeps syncing, and answers unlock(), the window, or the hook. prompt() refuses until then.
            # With nothing staged either it starts the same way: generation 0, where run.place() answers passthrough.
            if self._staged_manifest is not None:
                self._log({"event": "awaiting_first_unlock", "generation": self._staged_manifest["payload"]["generation"]})
            else:
                self._log({"event": "started_without_release", "reason": f"no verified release in the store, no usable vendored bundle, and {self._describe_fetch_failure()}"})
        # At start, after the first sync; then on every tick that crosses a threshold (``_check_grace``).
        self._log_expiry_phase(self._now_iso())
        if self._client is not None and self._sync_options.mode == "resident":
            if self._sync_options.edge_pointer_url:
                self._edge = EdgePoll(self._sync_options.edge_pointer_url, self._sync_options.poll_seconds, self._rand)
            self._schedule()
            # The first heartbeat goes out right after boot so the fleet view sees the instance before its first interval.
            threading.Thread(target=self._first_heartbeat, name="airprompter-heartbeat", daemon=True).start()
        # Who ships the spool: a live telemetry daemon naming this folder, else this process (with a client, or — S13 — a
        # sink of the customer's own, offline too), else nobody until one appears. Re-checked by the spool timer.
        self.check_telemetry_daemon()
        self._schedule_spool_close()
        self._schedule_window_unlock()
        self._schedule_datastore_poll()

    def _control_plane_host(self) -> str:
        """The host control plane calls go to (``base_url``'s, never its user:password or the key), named when the key is refused."""
        return urlsplit(self._o.get("base_url") or "https://api.airprompter.com").netloc.rpartition("@")[2] or "the configured base_url"

    def _describe_fetch_failure(self) -> str:
        """Why the boot sync brought nothing, content-free."""
        scope = f"{self._o['agent_id']} on {self._o['target']}"
        if self._client is None:
            return "no control plane is configured (no api_key), so nothing could be fetched"
        outcome = self._last_sync_outcome
        if outcome is None:
            return "nothing could be fetched"
        if outcome == "nothing_promoted":
            return f"the control plane has no release promoted to {self._o['target']} for {scope} — promote one from the app's board, or check that this key is bound to this app and environment"
        if outcome == "unavailable" and self._last_sync_reason == "unauthorized":
            return f"the control plane at {self._control_plane_host()} refused this key for {scope} (HTTP 401) — the key is wrong, revoked, or minted for another environment (check base_url)"
        if outcome == "unavailable" and self._last_sync_reason == "forbidden":
            return f"the control plane at {self._control_plane_host()} forbade the read for {scope} (HTTP 403)"
        return f"the sync ended {outcome} for {scope} without a release"

    # ------------------------------------------------------------------ the customer's datastore (T40)

    def _schedule_datastore_poll(self) -> None:
        """Re-read the datastore on a timer, off the request path, when ``datastore.poll_seconds`` asks for it."""
        options: Optional[DatastoreOptions] = self._o.get("datastore")
        self._datastore_timer.cancel()
        if options is None or not options.poll_seconds or self._stopped:
            return

        def tick() -> None:
            try:
                self.hydrate()
            finally:
                self._schedule_datastore_poll()

        self._datastore_timer.thread = self._arm(max(1.0, float(options.poll_seconds)), tick)

    def hydrate(self) -> dict[str, Any]:
        """T40: hydrate from the customer's datastore now — the row for this region (else the global rows), the rollback
        in force applied. One pass over the store at a time, like ``apply_bundle``. Never raises; the outcome says what
        happened: a bundle outcome, ``rolled_back``, ``empty`` or ``unavailable``."""
        if self._o.get("datastore") is None:
            return {"outcome": "refused", "generation": None, "reason": "no_datastore"}
        if self._store is None:
            return {"outcome": "refused", "generation": None, "reason": "no_store"}
        with self._sync_lock:
            outcome = self._take_datastore(self._now_iso())
            self._check_grace()
            return outcome

    def _take_shared_disables(self, plan: HydrationPlan, now: str) -> None:
        """AIR-2632: the datastore's ``disables.json``, re-verified against this host's own root and scope; its disables
        only, and only above the generation this host has staged or activated. A record that fails is logged and
        ignored: the release in hand keeps serving. Never raises."""
        try:
            region = self._o["datastore"].region
            if plan.disables_unreadable is not None:
                self._log({"event": "datastore_disables_unreadable", "region": region, "reason": plan.disables_unreadable})
            shared = plan.disables
            if shared is None:
                return
            generation = shared.generation
            held = max(self._active.generation if self._active is not None else 0, self._staged_manifest["payload"]["generation"] if self._staged_manifest is not None else 0)
            if generation <= held:
                return
            # Already standing from this very generation or a newer one (a sync, store.json, the last hydrate): nothing moves.
            standing = self._standing_directives
            if standing and standing[0] >= generation:
                return
            manifest = shared.manifest
            payload = manifest.get("payload") if isinstance(manifest, Mapping) else None
            try:
                reason = "schema_invalid" if not isinstance(payload, Mapping) or payload.get("generation") != generation else self._envelope_refusal(manifest, now, int(self._store.state.get("generation", 0)) if self._store is not None else 0)
            except Exception:  # noqa: BLE001 — a record that cannot even be read is rejected, never raised
                reason = "schema_invalid"
            if reason is not None:
                self._log({"event": "datastore_disables_rejected", "region": region, "generation": generation, "reason": reason, "message": "the datastore's disables.json did not verify against this host's root and scope and was ignored; the release in hand keeps serving"})
                return
            self._take_disables(payload, manifest)
            self._log({"event": "datastore_disables_applied", "region": region, "generation": generation, **self._disabled_now()})
        except Exception as error:  # noqa: BLE001 — never a reason to stop serving
            try:
                self._log({"event": "datastore_disables_unusable", "reason": str(error)})
            except Exception:  # noqa: BLE001 — the logger itself is what failed
                pass

    def _schedule_datastore_retry(self, failed: bool) -> None:
        """AIR-2632: after a failed read (the datastore, or its disables.json), read again — 5 s, doubling to 5 min, ±20 %
        so a fleet that failed together does not retry together — unless ``poll_seconds`` already re-reads on a timer. A
        read that answers resets it."""
        if not failed:
            self._datastore_retry_seconds = 0.0
            return
        options: Optional[DatastoreOptions] = self._o.get("datastore")
        if self._stopped or options is None or options.poll_seconds or self._datastore_retry_timer.armed:
            return
        self._datastore_retry_seconds = min(self._datastore_retry_seconds * 2 if self._datastore_retry_seconds else 5.0, 300.0)

        def tick() -> None:
            self._datastore_retry_timer.thread = None
            if not self._stopped:
                self.hydrate()

        self._datastore_retry_timer.thread = self._arm(self._datastore_retry_seconds * _random.uniform(0.8, 1.2), tick)

    def _datastore_key(self) -> ReleaseKey:
        options: DatastoreOptions = self._o["datastore"]
        return ReleaseKey(self._o["organization_id"], self._o["agent_id"], self._o["target"], options.region)

    def _take_datastore(self, now: str) -> dict[str, Any]:
        """One read of the datastore and what it asks of this host. Without a rollback in force the newest row is an
        update like any ``apply_bundle`` (never below the held generation) — and a local hold the datastore no longer
        asks for is released first. With one in force the row it names is served: below what the host holds it is a
        forced downgrade (verified through the whole chain, stamped, ``forced_downgrade`` in the spool), and every
        generation up to the rollback's ``held_back_below`` is held back until the fleet moves past it."""
        options: DatastoreOptions = self._o["datastore"]
        store = self._store
        assert store is not None
        key = self._datastore_key()

        def record(plan: Optional[HydrationPlan], outcome: dict[str, Any]) -> dict[str, Any]:
            # AIR-2632: the shared disables apply after the row is taken, whatever became of it: a host that refused the
            # row, or holds none, still disables what the fleet's puller verified.
            if plan is not None:
                self._take_shared_disables(plan, now)
            self._datastore_disables_unread = plan.disables_unreadable if plan is not None else None
            # A read that could not confirm the shared disables is retried like one that could not read at all.
            self._schedule_datastore_retry(outcome["outcome"] == "unavailable" or (plan is not None and plan.disables_unreadable is not None))
            previous = self._datastore_status or {}
            rollback = previous.get("rollback")
            if plan is not None:
                control = plan.control
                rollback = {"generation": control.generation, "held_back_below": control.held_back_below, "scope": plan.control_scope, "set_at": control.set_at, **({"reason": control.reason} if control.reason else {})} if control else None
            self._datastore_status = {
                "region": key.region,
                "last_hydrate_at": now,
                "last_outcome": outcome["outcome"],
                "newest_generation": plan.newest if plan is not None else previous.get("newest_generation", 0),
                "rows_from": plan.rows_from if plan is not None else previous.get("rows_from"),
                "rollback": rollback,
            }
            return outcome

        try:
            plan = resolve_hydration(options.store, key)
        except Exception as error:  # noqa: BLE001 — the datastore is down: keep serving what is held
            detail = str(error)[:240]
            self._log({"event": "datastore_unavailable", "region": key.region, "reason": detail})
            return record(None, {"outcome": "unavailable", "generation": None, "detail": detail})
        if plan.missing_rollback_generation is not None:
            self._log({"event": "datastore_rollback_missing", "region": key.region, "generation": plan.missing_rollback_generation, "message": f"the datastore's rollback names generation {plan.missing_rollback_generation}, which it does not hold; serving the newest row"})
        if plan.row is None:
            return record(plan, {"outcome": "empty", "generation": None})
        try:
            vendored = self._o.get("vendored_bundle")
            contents = open_bundle(json.loads(plan.row.bundle), {"agentId": self._o["agent_id"], "target": self._o["target"]}, self._o.get("distribution_key") or (vendored.distribution_key if vendored is not None else None))
        except Exception as error:  # noqa: BLE001
            self._log({"event": "datastore_row_unusable", "region": key.region, "generation": plan.row.generation, "reason": str(error)})
            return record(plan, {"outcome": "refused", "generation": plan.row.generation, "reason": "unusable", "detail": str(error)})
        # A renewed root in the row is taken whatever its generation (key-handling.md › Rotation step 2).
        self._take_newer_root(contents["keySet"], now)
        # 0.4.2: the holds the puller last read, counted at their holdsFetchedAt, past the signed lease not at all.
        edge = plan.edge
        self._observe_holds(datastore_hold_observation({"holds": edge.holds, "holdsFetchedAt": edge.holds_fetched_at} if edge is not None else None, now_ms=self._now_ms(), lease_seconds=float(contents["manifest"]["payload"]["leaseSeconds"])))
        generation = int(contents["manifest"]["payload"]["generation"])
        control = plan.control
        if control is None:
            held_back = store.state.get("heldBackBelow")
            if held_back is not None and generation > int(store.state.get("generation", 0)):
                store.release_hold()
                self._log({"event": "datastore_hold_released", "heldBackBelow": held_back, "generation": generation})
            return record(plan, self._take_bundle(contents, "datastore", now))
        held = max(int(store.state.get("generation", 0)), int(self._staged_manifest["payload"]["generation"]) if self._staged_manifest else 0)
        if self._active is not None and self._active.generation == generation:
            outcome: dict[str, Any] = {"outcome": "unchanged", "generation": generation}
        elif self._active is not None and generation < held:
            outcome = self._take_rollback(contents, control.held_back_below, now)
        else:
            # Up to (or, with nothing active, onto) the rollback's generation: an update like any other, past a hold the
            # datastore's own rollback set — which is set again below either way.
            store.release_hold()
            outcome = self._take_bundle(contents, "datastore", now)
        store.hold_back(control.held_back_below)
        return record(plan, outcome)

    def _take_rollback(self, contents: Mapping[str, Any], held_back_below: int, now: str) -> dict[str, Any]:
        """The datastore's rollback below what the host holds — the whole chain, then a forced step down and a hold."""
        store = self._store
        assert store is not None
        generation = int(contents["manifest"]["payload"]["generation"])
        if instant(contents["notAfter"]) < instant(now):
            self._log({"event": "datastore_rollback_refused", "reason": "expired", "generation": generation, "notAfter": contents["notAfter"]})
            return {"outcome": "refused", "generation": generation, "reason": "expired"}
        try:
            payloads = bundle_payload_bytes(contents)
            # An older release is still a SIGNED release for this scope: everything but the counter is checked.
            full = verify_manifest(**self._verify_options(now), manifest=contents["manifest"], scope=self._scope(), stored_generation=0, payloads=payloads)
            if not full.ok:
                line = protocol_line_refusal(contents["manifest"]["payload"]) if full.reason == "protocol_unsupported" else None
                self._log({"event": "datastore_rollback_refused", "reason": full.reason, "generation": generation, **(line or {})})
                self._last_refusal = full.reason
                return {"outcome": "refused", "generation": generation, "reason": full.reason, **({"detail": line["message"]} if line else {})}
            missing = required_models_missing(contents["manifest"]["payload"], self._declared_models())
            if missing:
                self._log({"event": "datastore_rollback_refused", "reason": "model_unavailable", "generation": generation, "models": missing})
                return {"outcome": "refused", "generation": generation, "reason": "model_unavailable", "detail": ", ".join(missing)}
            # The inactive slot is overwritten: a staged release there is not approved for this host any more.
            if store.state.get("staged"):
                store.discard_staged()
            store.stage(manifest=contents["manifest"], payloads=payloads, force=True)
            slot = store.activate()
            store.hold_back(held_back_below)
            loaded = self._serve_slot(slot, **self._verify_options(now))
            with self._lock:
                self._staged_manifest = None
                # AIR-2610: the rollback is a signed operator act that unapproves the discarded release, so its directives
                # go with it (as they would after a restart); the target's own stand, with a newer refused generation's
                # disables on top.
                self._held_directives = None
                standing = self._standing_directives
                if standing and standing[0] > loaded.generation:
                    self._standing_directives = (standing[0], _union_directives(list(loaded.manifest["payload"].get("directives") or []), self._newer_disables(loaded.generation)))
                    self._standing_staged = False
                self._source = "store"
                self._last_refusal = None
            self.spool.refusal(at=now, reason="forced_downgrade", generation=generation, tag=None, at_ms=self._now_ms())
            self._log({"event": "datastore_rolled_back", "generation": generation, "heldBackBelow": held_back_below})
            self._emit_change()
            return {"outcome": "rolled_back", "generation": generation, "heldBackBelow": held_back_below}
        except Exception as error:  # noqa: BLE001
            self._log({"event": "datastore_rollback_unusable", "reason": str(error), "generation": generation})
            return {"outcome": "refused", "generation": generation, "reason": "unusable", "detail": str(error)}

    def _schedule_spool_close(self) -> None:
        """S6: once a minute, the windows of the minute that passed are written and the open segment closed — never the current minute."""
        self._spool_timer.cancel()
        if self._stopped or self._sync_options.mode == "on_invoke":
            return

        def tick() -> None:
            try:
                self._grace_tick()
                self._runs.sweep()
                self.spool.close_stale_windows(self._now_ms())
                self.check_telemetry_daemon()
            finally:
                self._schedule_spool_close()

        self._spool_timer.thread = self._arm(60.0, tick)

    def check_telemetry_daemon(self) -> dict[str, Any]:
        """``protocol/daemon.md``, once a minute and at boot: where to write (an explicit folder never moves; a discovered one
        follows the daemon's ``daemon.json``) and who uploads — a live daemon naming this folder does, and this process's
        own uploader stops; when the daemon goes (its file stale or gone) the uploader starts again. Never raises."""
        with self._placing:
            try:
                self._place_telemetry()
            except Exception as error:  # noqa: BLE001
                self._log({"event": "telemetry_placement_failed", "reason": str(error)})
        return self._telemetry_placement()

    def _place_telemetry(self) -> None:
        sink = self._directory_sink
        if sink is None or self._store is None or self._stopped:
            return
        placement = _spool_placement(self._o, self._store.dir, self._now_ms())
        self._discovery = placement["discovery"]
        moved = placement["dir"] != self._spool_dir
        if moved:
            # The daemon published another folder (or went away and the store's is back): new segments go there.
            sink.move_to(placement["dir"], self._now_ms())
            self._log({"event": "spool_moved", "from": self._spool_dir, "to": placement["dir"], "source": placement["from"]})
            self._spool_dir = placement["dir"]
        self._spool_dir_from = placement["from"]
        # An uploader sweeps the folder it was started on: a move stops it, and a new one starts below if it is still ours.
        daemon_ships = self._daemon_ships_spool()
        if self._uploader is not None and (moved or daemon_ships):
            self._stop_uploader("upload_handed_to_daemon" if daemon_ships else "uploader_restarted")
        if not daemon_ships and self._sync_options.mode == "resident" and self._uploader is None:
            self._start_uploader()
            found = (self._discovery or {}).get("discovery")
            if self._uploader is not None and found:
                self._log({"event": "upload_taken_back", "reason": "daemon_ships_another_folder" if (self._discovery or {}).get("live") else (self._discovery or {}).get("reason")})

    def _daemon_ships_spool(self) -> bool:
        """A live daemon for this agent and target that ships somewhere (``sink`` is not ``none``) names the folder this
        process writes (the same path, symlinks resolved)."""
        found = self._discovery
        return bool(found and found.get("live") and found["discovery"].get("sink") != "none" and _same_path(found["discovery"]["spoolDir"], self._spool_dir))

    def _stop_uploader(self, event: str) -> None:
        uploader = self._uploader
        self._uploader = None
        if uploader is not None:
            uploader.stop()
        self._log({"event": event})

    def _telemetry_placement(self) -> dict[str, Any]:
        found = (self._discovery or {}).get("discovery")
        live = bool((self._discovery or {}).get("live"))
        daemon = None
        if found and (live or (self._discovery or {}).get("reason") == "stale"):
            daemon = {"live": live, "pid": found.get("pid"), "version": (found.get("daemon") or {}).get("version", ""), "heartbeat_at": found.get("heartbeatAt"), "spool_dir": found.get("spoolDir")}
        if self._directory_sink is None:
            return {"sink": "memory", "spool_dir": None, "spool_dir_from": None, "uploaded_by": "none", "daemon": daemon}
        uploaded_by = "self" if self._uploader is not None else ("daemon" if self._daemon_ships_spool() else "none")
        return {"sink": "directory", "spool_dir": self._spool_dir, "spool_dir_from": self._spool_dir_from, "uploaded_by": uploaded_by, "daemon": daemon}

    def _manifest_context(self) -> dict[str, Any]:
        """What each closed segment's manifest carries: this writer's scope and its heartbeat report as it stands."""
        return {"organizationId": self._o["organization_id"], "agentId": self._o["agent_id"], "target": self._o["target"], "report": self.heartbeat_body()}

    def _start_uploader(self) -> None:
        """S5: the telemetry daemon is an optimisation, never a requirement — a resident host with no live daemon uploads its own spool. The same
        uploader the daemon runs, in-process, on a timer off the request path: closed segments go out under this runtime's own
        grant, a failed pass backs off, and past the budget the oldest unsent segments are dropped and counted. Never blocks a render."""
        # S13: a sink of the customer's own (the OpenTelemetry exporter) needs no client and no grant: it runs offline too.
        custom_sink = self._telemetry.upload_sink
        if self._uploader is not None or (custom_sink is None and self._client is None) or self._store is None or not self._telemetry.upload or self._stopped:
            return
        if self._directory_sink is None:
            return  # a memory sink has no directory to sweep; flush_telemetry() is its path

        def grant_for(instance_id: str, report: Optional[dict[str, Any]] = None) -> GrantDecision:
            return self.request_upload_grant(instance_id=instance_id, instance_class=self._telemetry.instance_class or "resident", report=report)

        uploader = SpoolUploader(
            directory=self._spool_dir,
            instance_id=self._own_instance_id,
            segment_names=self._directory_sink.segment_names if self._directory_sink is not None else None,
            # A shared folder: another agent's or target's segments are left for its own uploader.
            scope={"agentId": self._o["agent_id"], "target": self._o["target"]},
            **({"sink": custom_sink} if custom_sink is not None else {"grant_for": grant_for}),
            transport=self._o.get("transport"),
            now_ms=self._now_ms,
            rand=self._rand,
            logger=self._log,
            interval_seconds=self._upload_interval_seconds,
            budget_bytes=self._telemetry.spool_budget_bytes,
        )
        self._uploader = uploader
        uploader.start()
        self._log({"event": "uploader_started", "intervalSeconds": self._upload_interval_seconds, "sink": uploader.sink.kind})

    def upload_now(self) -> Optional[dict[str, Any]]:
        """S5: one upload pass now (tests and operators); ``None`` when this process runs no uploader. Never raises."""
        if self._uploader is None:
            return None
        result = self._uploader.run_once()
        return {"uploaded": len(result.uploaded), "quarantined": len(result.quarantined), "dropped": result.dropped, "held": result.held}

    def _first_heartbeat(self) -> None:
        try:
            self.heartbeat_now()
        finally:
            self._schedule_heartbeat()

    # ------------------------------------------------------------------ plumbing

    def on_change(self, listener: Callable[[ReleaseChange], None]) -> Callable[[], None]:
        """Called whenever the active or staged generation changes (sync, unlock, rollback, apply_bundle, hydrate)."""
        self._change_listeners.append(listener)
        return lambda: self._change_listeners.remove(listener) if listener in self._change_listeners else None

    def _emit_change(self) -> None:
        self._settle_refused_disables()
        change = ReleaseChange(self.generation, self.status().staged_generation)
        for listener in list(self._change_listeners):
            listener(change)

    @property
    def release(self) -> Optional[LoadedSlot]:
        """The active, verified release this process serves (manifest + payload bytes), or None."""
        return self._active

    def _log(self, event: dict[str, Any]) -> None:
        logger = self._o.get("logger")
        if logger:
            # AIR-2261: the one refusal a developer cannot read on its own says what to check, wherever it is logged.
            hint = {"hint": self._signing_key_hint()} if event.get("reason") == "unknown_signing_key" and "hint" not in event else {}
            logger({"sdk": SDK_NAME, "agentId": self._o["agent_id"], "target": self._o["target"], **event, **hint})

    def _signing_key_hint(self) -> str:
        """What to check when a manifest is signed by a key the trusted root does not name: almost always a root for another environment."""
        root = self._o.get("root") or {}
        pinned = isinstance(root, Mapping) and "pinned" in root
        service = self._o.get("base_url") or "https://api.airprompter.com"
        keys = ", ".join(sorted((self._trusted_root.get("signed") or {}).get("keys") or {})) or "none"
        root_url = self._root_url
        default = "" if self._sync_options.root_url else ", the default for that root"
        return " ".join([
            f"The manifest is signed by a key the trusted root does not name (root keys: {keys}).",
            (f"Check that root[\"pinned\"] is AirPrompter's root for the service at {service}, and that root[\"hosted_environment\"] (\"{_hosted_environment(root)}\") is that service's environment: a dev service needs the dev root and hosted_environment \"dev\"."
             if pinned else f"Check that the root document passed as root belongs to the service at {service}."),
            (f"sync.root_url ({root_url}{default}) must serve that same environment's root.json." if root_url else "Pass sync.root_url (the edge's roots/{environment}/root.json) so a signing-key rotation under the pinned root is picked up."),
            "Then check that the agent key belongs to that environment.",
        ])

    def _now_ms(self) -> float:
        now = self._o.get("now")
        return now() if now else now_ms()

    def _now_iso(self) -> str:
        return iso_ms(self._now_ms())

    def _rand(self) -> float:
        rand = self._o.get("random")
        return rand() if rand else _random.random()

    def _arm(self, delay_seconds: float, fn: Callable[[], None]) -> threading.Timer:
        timer = threading.Timer(max(0.0, delay_seconds), fn)
        timer.daemon = True
        timer.start()
        return timer

    def _schedule(self) -> None:
        self._timer.cancel()
        if self._stopped:
            return
        delay_ms = jittered_delay_ms(self._sync_options.poll_seconds, self._rand)
        self._next_sync_ms = self._now_ms() + delay_ms

        def tick() -> None:
            try:
                self._poll()
            finally:
                self._schedule()

        self._timer.thread = self._arm(delay_ms / 1000, tick)

    # ------------------------------------------------------------------ apply policy (T9)

    def _apply_policy(self, manifest: Mapping[str, Any]) -> str:
        """``auto`` activates. ``unlock_required`` stages, then: inside an open update window → activates now; the customer's
        ``on_staged`` hook may call ``activate()`` (a hook that raises or never activates leaves the release staged and says so
        in the log); otherwise the window timer, an operator's ``unlock``, or the hook later. The policy is the host's (S4):
        the pin in store.json, tightened by a manifest and never loosened by one, with this process's own ``apply.policy`` on top."""
        payload = manifest["payload"]
        self._take_apply_policy(payload)
        policy = self._effective_apply_policy()["effective"]
        # T34: verified before activate — a staged release's golden sets run first; below the floor it stays staged.
        golden_options: Optional[GoldenOptions] = self._o.get("golden")
        if golden_options is not None and manifest_has_golden(manifest) and self._store is not None:
            staged_slot = self._store.state.get("staged")
            payloads = self._store.load(staged_slot, **self._verify_options(self._now_iso())).payloads if staged_slot else {}
            reports = self._run_golden_for(manifest, payloads, golden_options.invoke, golden_options.concurrency)
            if not golden_reports_meet(reports):
                self._staged_manifest = manifest
                for report in reports:
                    if not report.meets_threshold:
                        self._log({"event": "golden_set_failed", "generation": payload["generation"], "tag": report.tag, "arm": report.arm, "passed": report.passed, "cases": report.cases, "minPassBps": report.min_pass_bps, "repeats": report.repeats})
                return "staged"
        if policy == "auto":
            return "activated"
        self._staged_manifest = manifest
        governing = self._window_in_force(manifest)
        if governing and window_state(governing[1], self._now_ms()).open:
            self._log({"event": "window_open_on_stage", "generation": payload["generation"], "source": governing[0]})
            self._staged_manifest = None
            return "activated"
        request = next((d for d in self._open_unlock_requests(payload) if d.get("releaseDigest") == payload.get("releaseDigest")), None)
        activation: list[Optional[dict[str, int]]] = []

        def activate() -> None:
            if not activation:
                activation.append(self.unlock())

        hook = self._apply_options.on_staged
        if hook is not None:
            try:
                hook(StagedRelease(payload["generation"], manifest, activate, request))
            except Exception as error:  # noqa: BLE001 — the hook refused (change control said no, or it broke)
                self._log({"event": "on_staged_hook_rejected", "generation": payload["generation"], "reason": str(error)})
        if activation and activation[0]:
            return "activated_externally"
        if self._staged_manifest is None:
            return "activated_externally"
        self._schedule_window_unlock()
        return "staged"

    def _window_in_force(self, manifest: Optional[Mapping[str, Any]]) -> Optional[tuple[str, UpdateWindow]]:
        """The window that governs this runtime: the local one, else the manifest's; None when neither is set."""
        if self._local_window:
            return ("local", self._local_window)
        carried = (manifest or {}).get("payload", {}).get("unlockWindow") if manifest else None
        if not carried:
            return None
        try:
            return ("manifest", parse_window(carried))
        except ValueError as error:
            self._log({"event": "manifest_window_unusable", "reason": str(error)})
            return None

    def _schedule_window_unlock(self) -> None:
        """While a release is staged and a window applies, wake at the next opening and activate."""
        self._window_timer.cancel()
        if self._stopped or self._staged_manifest is None:
            return
        governing = self._window_in_force(self._staged_manifest)
        if not governing:
            return
        state = window_state(governing[1], self._now_ms())
        delay_ms = max(1000, min(2_147_000_000, (0 if state.open else state.opens_at_ms - self._now_ms()) + 500))

        def fire() -> None:
            self._window_timer.thread = None
            staged = self._staged_manifest
            if staged is None:
                return
            if window_state(governing[1], self._now_ms()).open:
                self._log({"event": "window_unlock", "generation": staged["payload"]["generation"], "source": governing[0]})
                self.unlock()
            self._schedule_window_unlock()

        self._window_timer.thread = self._arm(delay_ms / 1000, fire)

    def _open_unlock_requests(self, payload: Optional[Mapping[str, Any]]) -> list[Mapping[str, Any]]:
        """Unexpired ``request_unlock`` directives from the latest verified manifest (or the active one before any sync)."""
        standing = self._standing_directives
        if standing and (payload is None or standing[0] >= payload["generation"]):
            directives = standing[1]
        else:
            directives = list(payload.get("directives", [])) if payload else []
        now = self._now_ms()
        return [d for d in directives if d.get("kind") == "request_unlock" and instant(d["expiresAt"]) > now]

    # ------------------------------------------------------------------ sync

    def _take_pointer_url(self, word: str, url: Any) -> None:
        """The server's word on the edge pointer: the heartbeat's (``pointer_word``), or a manifest answer's (``header_word``). An explicit ``sync.edge_pointer_url`` (``False`` included)
        wins; the kill switch sends the host back to the origin. The URL carries the target's token, so no log line names it."""
        if self._sync_options.mode != "resident" or self._sync_options.edge_pointer_url is not None:
            return
        if word == "keep":
            return
        if word == "refuse":
            if not self._pointer_url_refused:
                self._log({"event": "edge_pointer_refused"})
            self._pointer_url_refused = True
        if word != "use" or url is None:
            if self._edge is not None:
                self._log({"event": "edge_pointer_withdrawn"})
            self._edge = None
        elif self._edge is None or self._edge.url != url:
            self._edge = EdgePoll(url, self._sync_options.poll_seconds, self._rand)
            self._hold_order.moved()
            self._log({"event": "edge_pointer_adopted"})

    def _take_pointer_header(self, url: Optional[str]) -> None:
        """The manifest answer's word counts only while the last heartbeat was not accepted: a key or a host the heartbeat refuses."""
        with self._lock:
            word = header_word(url, self._header_named)
            self._header_named = self._header_named or word == "use"
            if self._heartbeat_failures > 0 or self._heartbeat_forbidden:
                self._take_pointer_url(word, url)

    def _held_generation(self) -> int:
        staged = self._staged_manifest
        return max(self._active.generation if self._active else 0, staged["payload"]["generation"] if staged else 0, self._store.state.get("generation", 0) if self._store else 0)

    def _seen_generation(self) -> int:
        """The newest generation this host holds or set aside on purpose."""
        return max(self._held_generation(), (self._store.state.get("heldBackBelow") if self._store else 0) or 0)

    def _poll(self) -> None:
        """The resident timer's tick: the edge pointer when there is one, and the origin only when ``EdgePoll`` says so."""
        edge, client, store = self._edge, self._client, self._store
        if edge is None or client is None or store is None:
            self._sync(None)
            return
        now = self._now_ms()
        read = read_edge(client, edge.url, edge.etag) if edge.reads(now) else None
        if self._stopped:
            return
        active = self._active
        lease = active.manifest["payload"]["leaseSeconds"] if active else 3600
        failing = edge.failing
        # Before the plan: holds this host cannot order send this same poll to the origin.
        if read is not None and read.status != "unavailable":
            said = read if read.status == "ok" else edge
            self._take_pointer_holds(said.document, said.holds, self._now_ms())
        with self._lock:
            if self._asks > self._asks_settled:
                edge.ask()
            self._asks_settled = self._asks
        # The heartbeat said the pointer lags, or the held generation must be fetched again: no pointer can answer that, so the
        # API is asked now, and with the same backoff as any failed pass when it does not answer.
        must = self._pointer_behind > 0 or must_reload(store, self._active, self._stranded_tried)
        plan = edge.plan(self._now_ms(), read, seen=self._seen_generation(), lease_seconds=lease, failures=must or self._consecutive_sync_failures > 0)
        if edge.failing != failing:
            self._log({"event": "edge_pointer_unavailable" if edge.failing else "edge_pointer_restored"})
        if plan in ("quiet", "wait"):
            with self._sync_lock:
                if plan == "quiet":
                    self._end_pass("pointer_unchanged", None)
                self._check_grace()
            return
        # This call's own pass: another thread's may have ended since.
        outcome = self._sync(None, root=must or plan == "origin")
        if outcome is not None:
            edge.done(self._now_ms(), plan=plan, answered=outcome not in ("refused", "unavailable"), seen=self._seen_generation(), lease_seconds=lease)

    def _end_pass(self, outcome: str, reason: Optional[str]) -> None:
        """The last pass's outcome. The pointer's silence is no word from the API, so it never hides or ends the API's failures."""
        with self._lock:
            if outcome == "pointer_unchanged" and self._consecutive_sync_failures > 0:
                return
            self._last_sync_ms, self._last_sync_outcome, self._last_sync_reason = self._now_ms(), outcome, reason

    def sync_now(self) -> None:
        """One sync pass now. It reads the origin, never the pointer the heartbeat named, so it sees the newest release (a
        URL you set in ``sync.edge_pointer_url`` is read first, unless the API's last pass failed or a heartbeat left it a
        question). on_invoke hosts call it from ``invoke``. Never raises."""
        self._sync(self._sync_options.edge_pointer_url or None)

    def _sync(self, pointer_url: Optional[str], *, root: bool = True) -> Optional[str]:
        """The outcome of the pass this call made; None when it made none."""
        if self._client is None or self._store is None:
            # The tick runs under the pass lock, as every other tick does (the spool minute's `_grace_tick`).
            with self._sync_lock:
                self._check_grace()
            return None
        with self._sync_lock:
            root_url = self._root_url if root else None
            with self._lock:
                # What this pass can settle: what was raised before it asked the API. A heartbeat's word that comes later stands.
                behind, asks, now = self._pointer_behind, self._asks, self._now_ms()
                asked = asks > self._asks_settled and now >= self._ask_again_ms
                if asked and pointer_url:
                    self._ask_again_ms = now + FALLBACK_MS

            def on_pointer_holds(document: str, holds: Optional[list[RolloutHold]], read_at_ms: float) -> None:
                nonlocal asks
                with self._lock:
                    self._take_pointer_holds(document, holds, read_at_ms)
                    asks = self._asks

            def on_refusal(reason: str, generation: Optional[int], detail: Optional[dict[str, Any]] = None) -> None:
                # Only a release is refused (generation set): an origin that did not answer is the sync outcome, not a refusal.
                if generation is not None:
                    self._last_refusal = reason
                self._log({"event": "sync_refused", "reason": reason, "generation": generation, **(detail or {}), **({"host": self._control_plane_host()} if reason in ("unauthorized", "forbidden") else {})})

            def on_root_refusal(reason: str) -> None:
                # R1–R5 refuse with these five only; anything else (never expected) reads as a bad signature.
                code = reason if reason in _ROOT_REFUSALS else "root_signature_invalid"
                with self._lock:
                    if self._root_refusal is None or self._root_refusal["reason"] != code:
                        self._root_refusal = {"reason": code, "at": self._now_iso()}
                self._log({"event": "root_refused", "reason": code})

            def on_root_accepted() -> None:
                with self._lock:
                    self._root_refusal = None
                    # AIR-2610: trusted from here on, so the apply decision in this pass (a golden set loading the staged slot) verifies against it.
                    self._trusted_root = (self._store.state.get("root") if self._store is not None else None) or self._trusted_root

            def on_model_unavailable(models: list[str], generation: int) -> None:
                self._unavailable_models = list(models)
                self.spool.refusal(at=self._now_iso(), reason="model_unavailable", generation=generation, tag=None, at_ms=self._now_ms())

            def on_origin_holds(observation: HoldObservation) -> None:
                with self._lock:
                    self._hold_order.heard_origin(observation.holds)
                    self._observe_holds(observation)

            result = sync_once(
                store=self._store,
                client=self._client,
                now=self._now_iso,
                scope={"organizationId": self._o["organization_id"], "agentId": self._o["agent_id"], "target": self._o["target"]},
                trusted_root=self._trusted_root,
                fetch_root=(lambda: self._fetch_root(root_url)) if root_url else None,
                active=self._active,
                etag=self._etag,
                stranded_tried=self._stranded_tried,
                edge_pointer_url=pointer_url,
                edge_etag=self._edge_etag,
                edge_holds=self._edge_holds,
                edge_document=self._edge_document,
                on_holds=on_origin_holds,
                on_pointer_holds=on_pointer_holds,
                on_pointer_url=self._take_pointer_header,
                # Only the API's answer ends its failures, and there is no retry but the caller's: a quiet pointer would hide the recovery.
                skip_pointer=behind > 0 or asked or self._consecutive_sync_failures > 0,
                require_countersign=self._o.get("require_countersign"),
                countersign_root=self._o.get("countersign_root"),
                apply_policy=self._apply_policy,
                on_refusal=on_refusal,
                on_root_refusal=on_root_refusal,
                on_root_accepted=on_root_accepted,
                on_directives=self._take_verified,
                catalog=self._declared_models(),
                on_model_unavailable=on_model_unavailable,
            )
            with self._lock:
                self._etag = result.etag
                self._stranded_tried = result.stranded_tried
                self._edge_etag = result.edge_etag
                self._edge_holds = result.edge_holds
                self._edge_document = result.edge_document
                if self._root_fetched is not None:
                    self._root_etag = self._root_fetched[1] if result.trusted_root is self._root_fetched[0] else None
                    self._root_fetched = None
                self._trusted_root = result.trusted_root
                self._end_pass(result.outcome, result.reason)
                # S3: contact is a signed manifest or the origin's authenticated answer — never the pointer's silence.
                contact = result.outcome in ("unchanged", "activated", "activated_externally", "staged", "nothing_promoted", "held_back")
                self._settle_forbidden(result.outcome, result.reason)
                if contact:
                    self._last_contact_ms = self._now_ms()
                    self._asks_settled = max(self._asks_settled, asks)
                    self._consecutive_sync_failures = 0
                elif result.outcome != "pointer_unchanged":
                    self._consecutive_sync_failures += 1
                activated = result.outcome == "activated" and result.active is not None
                if activated:
                    self._serve(result.active)
                    self._source = "store"
                    self._staged_manifest = None
                    self._last_refusal = None
                    self._unavailable_models = []
                # The pass went to the origin (any outcome but the pointer's silence): the pointer is trusted again from here.
                if result.outcome not in ("pointer_unchanged", "unavailable") and (self._pointer_behind == behind or self._held_generation() >= self._pointer_behind):
                    self._pointer_behind = 0
            if activated:
                self._emit_change()
            if result.outcome == "staged":
                self._log({"event": "release_staged", "generation": result.generation})
                self._emit_change()
            self._check_grace()
            return result.outcome

    def _declared_models(self) -> Optional[list[str]]:
        """T15: the models this application declared it can call; None when it declared nothing (then no release is refused over a model)."""
        models_option = self._o.get("models")
        if models_option is None:
            return None
        return list(models_option) if isinstance(models_option, (list, tuple)) else list(models_option.keys())

    def _take_verified(self, payload: Mapping[str, Any], *, reduce_only: bool = False, pending: bool = False, manifest: Optional[Mapping[str, Any]] = None) -> None:
        """A manifest whose envelope verified. ``reduce_only``: not (yet) staged, so only its disables stand, never a lift
        (AIR-2610, owner ruling a1); ``pending`` when it may still be staged (the policy pin may tighten), absent for a
        capability this SDK lacks. Without it, the release is staged: the policy pin, then every directive."""
        if reduce_only:
            if pending:
                self._take_apply_policy(payload)
            self._take_disables(payload, manifest)
            return
        self._take_apply_policy(payload)
        self._take_directives(payload)

    def _take_apply_policy(self, payload: Mapping[str, Any]) -> None:
        """S4: the apply policy is the customer's. The first verified manifest pins the host's policy (trust-on-first-use); a
        later manifest may tighten the pin (``auto`` → ``unlock_required``) and never loosen it — a manifest that says ``auto``
        against a pinned ``unlock_required`` is advisory, logged once per generation, and reported on the heartbeat."""
        store = self._store
        if store is None:
            return
        generation = int(payload["generation"])
        said = payload.get("applyPolicy", "auto")
        if self._manifest_apply_policy is None or generation >= self._manifest_apply_policy[0]:
            self._manifest_apply_policy = (generation, said)
        pin = store.state.get("applyPolicyPin")
        if not pin:
            store.pin_apply_policy(value=said, source="manifest", generation=generation, set_at=self._now_iso())
            self._log({"event": "apply_policy_pinned", "policy": said, "generation": generation})
            return
        if said == "unlock_required" and pin.get("value") == "auto":
            store.pin_apply_policy(value="unlock_required", source="manifest", generation=generation, set_at=self._now_iso())
            self._log({"event": "apply_policy_tightened", "from": pin.get("value"), "to": "unlock_required", "generation": generation, "previousSource": pin.get("source")})
            return
        if said == "auto" and pin.get("value") == "unlock_required" and self._apply_policy_advisory_logged < generation:
            self._apply_policy_advisory_logged = generation
            self._log({"event": "apply_policy_manifest_advisory", "manifestSaid": "auto", "pinned": "unlock_required", "pinnedBy": pin.get("source"), "generation": generation})

    def _effective_apply_policy(self) -> dict[str, Any]:
        """S4: the policy in force on this host and where it comes from (see ``AgentStatus.apply_policy``)."""
        local = self._apply_options.policy
        pin = self._store.state.get("applyPolicyPin") if self._store else None
        manifest_said = self._manifest_apply_policy[1] if self._manifest_apply_policy else None
        if local == "unlock_required":
            return {"effective": "unlock_required", "source": "local", "manifestSaid": manifest_said}
        if pin:
            return {"effective": pin["value"], "source": "operator" if pin.get("source") == "operator" else "pinned", "manifestSaid": manifest_said}
        return {"effective": local or manifest_said or "auto", "source": "local" if local else "manifest", "manifestSaid": manifest_said}

    def set_auto_advance(self, mode: str) -> None:
        """0.4.2: turn automatic dial-up on or off in this process. Off freezes each experiment at the step it serves now
        and never walks further (the signed arm weights for one never served); on walks again from there."""
        if mode not in ("on", "off"):
            raise AgentStartError("invalid_options", f'auto_advance is "on" or "off" (got {mode!r})')
        self._o["auto_advance"] = mode

    def set_apply_policy(self, value: str, *, by: Optional[str] = None) -> dict[str, Any]:
        """S4: an operator's act on this host — the one way a pinned policy loosens. ``unlock_required`` tightens the pin by
        hand; ``auto`` loosens it, and a later manifest that says ``unlock_required`` tightens it again. Logged; host-wide
        through the store (every process sharing it reads the pin). Never called by sync."""
        if value not in ("auto", "unlock_required"):
            raise ValueError("apply policy is auto or unlock_required")
        store = self._store
        if store is None:
            raise AgentStartError("no_verified_release", "no store to record the policy in")
        before = store.state.get("applyPolicyPin") or None
        store.pin_apply_policy(value=value, source="operator", generation=self._manifest_apply_policy[0] if self._manifest_apply_policy else 0, set_at=self._now_iso())
        self._log({"event": "apply_policy_set", "policy": value, "previous": before.get("value") if before else None, "previousSource": before.get("source") if before else None, **({"by": by} if by else {})})
        return self._effective_apply_policy()

    def _take_directives(self, payload: Mapping[str, Any]) -> None:
        """T9: a STAGED release's directives, a lift included (AIR-2610 a1); its disables stood from its envelope on (``_take_disables``)."""
        standing = self._standing_directives
        if standing and standing[0] > payload["generation"] and self._standing_staged:
            return
        before = self._disabled_now()
        if standing and standing[0] > payload["generation"]:
            # AIR-2610 gap 3: a newer generation is standing but was never staged (refused, held back), or a newer release
            # was held and then overwritten. This release's own directives join their disables, failing closed: nothing
            # of it is lost, and nothing of a newer generation is lifted by an older one.
            self._standing_directives = (standing[0], _union_directives(list(payload.get("directives", [])), self._newer_disables(payload["generation"])))
        else:
            self._standing_directives = (payload["generation"], list(payload.get("directives", [])))
            self._standing_staged = True
            self._held_directives = (payload["generation"], list(payload.get("directives", [])))
            self._refused_disables = None
        after = self._disabled_now()
        if before != after:
            self._log({"event": "disabled_by_directive" if after["agent"] or after["slots"] or after.get("arms") else "disable_lifted", "generation": payload["generation"], **after})
        requests = self._open_unlock_requests(payload)
        if requests:
            self._log({"event": "unlock_requested", "generation": payload["generation"], "requests": [{"releaseDigest": r.get("releaseDigest"), "expiresAt": r.get("expiresAt"), "requestedBy": r.get("requestedBy")} for r in requests]})

    def _newer_disables(self, generation: int) -> list[Mapping[str, Any]]:
        """AIR-2610: the disables above ``generation`` that no older release may lift: those of the release held last
        (staged, then overwritten or discarded) and those of the newest generation never staged."""
        held = [d for d in self._held_directives[1] if isinstance(d, Mapping) and d.get("kind") == "disable"] if self._held_directives and self._held_directives[0] > generation else []
        refused = list(self._refused_disables[1]) if self._refused_disables and self._refused_disables[0] > generation else []
        return _union_directives(held, refused)

    def _held_base(self) -> list[Mapping[str, Any]]:
        """AIR-2610 gap 4: what a manifest not staged builds on. The release staged above the active one, all of it (ruling
        a1: its lifts landed at the stage); a release held and then overwritten or discarded, by its disables only, on top
        of the active release's own; else the active release's own."""
        # D39: a release kept dark past its grace is still the one in hand; its own directives are the base too.
        in_hand = self._in_hand()
        active = list(in_hand["payload"].get("directives") or []) if in_hand is not None else []
        active_generation = int(in_hand["payload"]["generation"]) if in_hand is not None else 0
        held = self._held_directives
        if not held or held[0] <= active_generation:
            return active
        if self._staged_manifest is not None and self._staged_manifest["payload"]["generation"] == held[0]:
            return list(held[1])
        return _union_directives(active, [d for d in held[1] if isinstance(d, Mapping) and d.get("kind") == "disable"])

    def _take_disables(self, payload: Mapping[str, Any], manifest: Optional[Mapping[str, Any]] = None, *, restoring: bool = False) -> None:
        """A verified manifest this host has not staged (refused, held back, a payload missing, or about to be staged): its
        disables stand and nothing else moves; its lifts wait for the stage (AIR-2610, owner ruling a1). The held
        release's own directives (``_held_base``) plus this manifest's disables: each such manifest replaces the last."""
        with self._lock:
            standing = self._standing_directives
            if standing and standing[0] > payload["generation"]:
                return
            # The same generation already staged: every directive of it stands; its disables alone would undo its lifts.
            if standing and standing[0] == payload["generation"] and self._standing_staged:
                return
            before = self._disabled_now()
            directives = payload.get("directives")
            disables = [d for d in (directives if isinstance(directives, list) else []) if isinstance(d, Mapping) and d.get("kind") == "disable"]
            self._standing_directives = (payload["generation"], _union_directives(self._held_base(), disables))
            self._standing_staged = False
            self._refused_disables = (payload["generation"], disables)
            after = self._disabled_now()
        if before != after:
            self._log({"event": "disabled_by_directive", "generation": payload["generation"], **after})
        if not restoring:
            self._keep_refused_disables(payload, manifest if disables else None)

    def _keep_refused_disables(self, payload: Mapping[str, Any], manifest: Optional[Mapping[str, Any]]) -> None:
        """AIR-2610 (b1): store.json keeps the newest verified, unactivated manifest with a disable (with
        ``persist_refused_disables``, on unless ``False``, AIR-2631); one without clears it; an older one changes nothing."""
        store = self._store
        if store is None:
            return
        record = store.state.get("refusedDisables")
        held = record["manifest"]["payload"]["generation"] if record else None
        if held is not None and held > payload["generation"]:
            return

        def write() -> None:
            if manifest is not None and self._o.get("persist_refused_disables") is not False:
                if held != payload["generation"]:
                    store.record_refused_disables(manifest)
            # ``False`` keeps a record of this same generation (a setting never lifts a Freeze); a newer one replaces it.
            elif manifest is None or held is None or payload["generation"] > held:
                store.clear_refused_disables()

        self._store_write(payload["generation"], write)

    def _store_write(self, generation: Optional[int], write: Callable[[], None]) -> None:
        """A store that cannot be written never stops a disable in memory: logged, and it stands for this process."""
        try:
            write()
        except Exception as error:  # noqa: BLE001
            self._log({"event": "refused_disables_unsaved", "generation": generation, "reason": str(error)})

    def _settle_refused_disables(self) -> None:
        """AIR-2610: an active release at or above the kept generation supersedes the record."""
        store = self._store
        record = store.state.get("refusedDisables") if store else None
        if store is None or not record or self._active is None:
            return
        held = record["manifest"]["payload"]["generation"]
        if self._active.generation >= held:
            self._store_write(held, store.clear_refused_disables)

    def _restore_refused_disables(self, now: str) -> None:
        """AIR-2610 (b1), at start: the kept manifest's envelope is re-verified against the trusted root before its disables
        stand again; one that fails is dropped and logged. Never raises."""
        store = self._store
        assert store is not None
        record = store.state.get("refusedDisables")
        if record is None:
            return
        manifest = record.get("manifest") if isinstance(record, Mapping) else None
        payload = manifest.get("payload") if isinstance(manifest, Mapping) else None
        generation = payload.get("generation") if isinstance(payload, Mapping) else None
        if not isinstance(generation, int) or isinstance(generation, bool):
            generation = None
        try:
            reason = "schema_invalid" if generation is None else self._envelope_refusal(manifest, now, int(store.state.get("generation", 0)))
        except Exception:  # noqa: BLE001 — a record that cannot even be read is rejected, never raised
            reason = "schema_invalid"
        if reason is None and self._active is not None and generation <= self._active.generation:
            reason = "superseded"
        # A release staged at or above the kept generation supersedes it too: its own directives were taken at start.
        if reason is None and self._staged_manifest is not None and generation <= self._staged_manifest["payload"]["generation"]:
            reason = "superseded"
        if reason is not None:
            self._store_write(generation, store.clear_refused_disables)
            if reason == "superseded":
                self._log({"event": "refused_disables_superseded", "generation": generation, "activeGeneration": self._active.generation if self._active else None, "stagedGeneration": self._staged_manifest["payload"]["generation"] if self._staged_manifest is not None else None})
            else:
                self._log({"event": "refused_disables_rejected", "reason": reason, "generation": generation, "message": "the disables kept in store.json did not verify against the trusted root and were dropped; the release in hand keeps serving"})
            return
        self._take_disables(payload, manifest, restoring=True)
        self._log({"event": "refused_disables_restored", "generation": generation, **self._disabled_now()})

    def _take_verified_disables(self, manifest: Mapping[str, Any], now: str, key_set: Optional[Mapping[str, Any]] = None) -> None:
        """AIR-2610: a manifest this host will not stage contributes its disables (never a lift) when its envelope verifies
        against this host's trusted root, or against a newer root ``key_set`` that root chain-verifies. Never raises."""
        payload = manifest.get("payload") if isinstance(manifest, Mapping) else None
        generation = payload.get("generation") if isinstance(payload, Mapping) and isinstance(payload.get("generation"), int) else None
        try:
            stored = int(self._store.state.get("generation", 0)) if self._store else 0
            refusal = self._envelope_refusal(manifest, now, stored, self._disables_root(key_set, now))
            if refusal is None:
                self._take_disables(manifest["payload"], manifest)
            else:
                self._log({"event": "refused_disables_unverified", "generation": generation, "reason": refusal})
        except Exception as error:  # noqa: BLE001
            self._log({"event": "refused_disables_unusable", "generation": generation, "reason": str(error)})

    def _grace_days_left(self, now: str) -> Optional[int]:
        """D39: the grace days of the release in hand (never positive while nothing is served); None with none."""
        held = self._in_hand()
        days = held_grace_days_left(self._trusted_root, now, held) if held is not None else None
        return days if self._active is not None or days is None else min(-1, days)

    def _grace_tick(self) -> None:
        """The spool minute's grace check, under the pass lock: a pass in flight ends with its own check, so a busy lock skips this one."""
        if not self._sync_lock.acquire(blocking=False):
            return
        try:
            self._check_grace()
        finally:
            self._sync_lock.release()

    def _check_grace(self) -> None:
        """D39, on every tick (a sync pass, a datastore read, the spool minute), under the pass lock: the release in hand past
        its grace stops being served, and a dark one is reloaded once per trusted root and slot (trust-chain.md › Expiry
        degrades). Never raises."""
        try:
            now = self._now_iso()
            slot = self._store.state.get("active") if self._store is not None else None
            tried = self._grace_tried
            if self._active is None and self._grace_held is not None and slot and (tried is None or tried[0] != self._grace_key()):
                assert self._store is not None
                try:
                    loaded = self._serve(self._store.load(slot, **self._verify_options(now)))
                    self._last_refusal = None
                    self._log({"event": "release_served_again", "generation": loaded.generation})
                    self._emit_change()
                except Exception as error:  # noqa: BLE001
                    refusal = (error.detail or error.code) if isinstance(error, StoreError) else str(error)
                    if tried is None or refusal != tried[1]:
                        self._log({"event": "release_reload_refused", "slot": slot, "reason": refusal})
                    self._keep_dark(self._store.slot_manifest(slot) or self._grace_held, refusal)
            active = self._active
            grace_days = held_grace_days_left(self._trusted_root, now, active.manifest) if active is not None else None
            if active is not None and grace_days is not None and grace_days < 0:
                verdict = verify_manifest(**self._verify_options(now), manifest=active.manifest, root_expiry="held", scope=self._scope(), stored_generation=0, payloads=None)
                if not verdict.ok and is_expiry_refusal(verdict.reason):
                    with self._lock:
                        self._active = None
                    self._keep_dark(active.manifest, verdict.reason)
                    self._log({"event": "release_past_grace", "generation": active.generation, "reason": verdict.reason, "graceDaysLeft": grace_days})
                    self._emit_change()
            self._log_expiry_phase(now)
        except Exception as error:  # noqa: BLE001
            self._log({"event": "grace_check_failed", "reason": str(error)})

    def _log_expiry_phase(self, now: str) -> None:
        """The expiry warnings (``EXPIRY_WARNING_DAYS``), logged once each time a threshold is crossed: at start or on a tick."""
        days_left = root_days_left(self._trusted_root, now)
        grace_days = self._grace_days_left(now)
        if grace_days is not None and grace_days < EXPIRY_WARNING_DAYS:
            phase: Optional[str] = "grace_expired" if grace_days < 0 else "grace_ending_soon"
        elif days_left is not None and days_left < EXPIRY_WARNING_DAYS:
            phase = "root_past_expires" if days_left < 0 else "root_expiring_soon"
        else:
            phase = None
        if phase == self._expiry_phase:
            return
        self._expiry_phase = phase
        if phase:
            self._log({"event": phase, "rootVersion": self._trusted_root["signed"]["version"], "expires": self._trusted_root["signed"]["expires"], "daysLeft": days_left, "graceDaysLeft": grace_days})

    def _disables_root(self, key_set: Optional[Mapping[str, Any]], now: str) -> Mapping[str, Any]:
        """The root a refused manifest's disables verify under: a carried ``key_set`` that chains, expired too (D39); never persisted."""
        return key_set if key_set is not None and verify_held_root(candidate=key_set, trusted=self._trusted_root, now=now).ok else self._trusted_root

    def _envelope_refusal(self, manifest: Mapping[str, Any], now: str, stored_generation: int, trusted: Optional[Mapping[str, Any]] = None) -> Optional[str]:
        """None when the envelope verifies (signature, scope, generation), so its disables may stand; else why not. "held"
        (D39): the root's grace is waived for disables, the key's is not (trust-chain.md › Expiry degrades)."""
        verdict = verify_disables_manifest(**self._verify_options(now, trusted), manifest=manifest, root_expiry="held", scope=self._scope(), stored_generation=stored_generation, payloads=None)
        return None if verdict.ok or verdict.directives_stand else verdict.reason or "signature_invalid"

    def _ramp_statuses(self, manifest: Optional[Mapping[str, Any]]) -> list[dict[str, Any]]:
        """S9/S16: every experiment's plan as this host walks it — per slot, each on its own clock and retreat."""
        return [self._ramp_status_of(experiment) for experiment in servable_experiments(manifest or {})]

    def _ramp_status(self, manifest: Optional[Mapping[str, Any]]) -> Optional[dict[str, Any]]:
        statuses = self._ramp_statuses(manifest)
        return statuses[0] if statuses else None

    def _ramp_status_of(self, experiment: Mapping[str, Any]) -> dict[str, Any]:
        arms = self._resolver().arms(experiment)
        plan = list(experiment.get("ramp") or [])
        held = self._resolver().ramp_step(experiment)
        # The next step only when this host walks the plan at all.
        walks = not (experiment.get("autoAdvance") is False or self._o.get("auto_advance") == "off")
        nxt = plan[held.step + 1] if walks and held.step + 1 < len(plan) else None
        return {
            "experimentId": experiment["experimentId"],
            "tag": experiment["tag"],
            "weightBps": [arm["weightBps"] for arm in arms] if arms else list(held.weight_bps),
            "arms": [arm["arm"] for arm in experiment["arms"]],
            "step": held.step,
            "nextStepAt": nxt["notBefore"] if nxt else None,
            "plan": [{"notBefore": entry["notBefore"], "weightBps": list(entry["weightBps"])} for entry in plan],
            "holdGated": experiment.get("holdGated") is True,
        }

    def _disabled_now(self) -> dict[str, Any]:
        """What is disabled right now: the standing directives when they are as new as the active manifest, else the active manifest's own."""
        if self._active is None:
            standing = self._standing_directives
            return disabled_from(standing[1]).as_dict() if standing else {"agent": False, "slots": [], "arms": []}
        return self._resolver().disabled().as_dict()

    def _observe_holds(self, observation: Optional[HoldObservation]) -> None:
        """0.4.2: the one merge of rollout-hold reads. Every carrier hands its read here; the newest by read time is kept
        and an older one never replaces it (``newer_hold_observation``). The resolver reads it at each slot's first place."""
        with self._lock:
            self._hold_observation = newer_hold_observation(self._hold_observation, observation, self._now_ms())

    def _take_pointer_holds(self, document: str, holds: Optional[list[RolloutHold]], read_at_ms: float) -> None:
        """A read of the edge pointer's holds: counted unless the API's answer superseded it (``HoldOrder``)."""
        with self._lock:
            take, ask = self._hold_order.read_pointer(document, holds)
            self._asks += ask
            if take and holds is not None:
                self._observe_holds(HoldObservation(holds=tuple(holds), read_at_ms=read_at_ms))

    def _resolver(self) -> ReleaseResolver:
        """S10: the runtime over the active release — resolution, the ramp walk and rendering live in ``airprompter_agent.runtime``."""
        release = self._active
        if release is None:
            if self._staged_manifest is not None:
                raise AgentStartError("no_verified_release", f"no active release: generation {self._staged_manifest['payload']['generation']} is staged under unlock_required and waiting for an unlock")
            raise AgentStartError("no_verified_release", "no active release")
        cached = self._resolver_for
        if cached is not None and cached[0] is release and cached[1] is self._standing_directives:
            return cached[2]
        activation = cached is None or cached[0] is not release
        resolver = ReleaseResolver(
            release=release,
            run_ref_key=self._run_ref_key,
            tags=lambda: self._audience_tags,
            agent_id=self._o["agent_id"],
            target=self._o["target"],
            instance_id=self._own_instance_id,
            now_ms=self._now_ms,
            delimiters=self._o.get("delimiters"),
            standing_directives=self._standing_directives,
            hold_observation=lambda: self._hold_observation,
            auto_advance=lambda: self._o.get("auto_advance") or "on",
            ramp_steps=self._ramp_steps,
            on_variant_rules_overlap=lambda tag: self._log_variant_rules_overlap(release.generation, tag), on_run_split_unnamed=lambda tag, experiment_id: self._once_logged.first(("run_split_unnamed", tag)) and self._log({"event": "run_split_unnamed", "tag": tag, "experimentId": experiment_id}),
        )
        # 0.4.8: a segments block this host cannot read, whole or in part, is served, unmeasured there, and logged once per
        # activation from the block the resolver has read.
        if activation and not resolver._segments_whole:
            self._log({"event": "segments_unreadable", "generation": release.generation})
        self._resolver_for = (release, self._standing_directives, resolver)
        return resolver

    def _fetch_root(self, url: str) -> Optional[dict[str, Any]]:
        try:
            # Conditional: an unchanged root is one 304, and the trusted root stays as it is.
            headers = {"user-agent": _USER_AGENT, **({"if-none-match": self._root_etag} if self._root_etag else {})}
            response = send_once(self._o.get("transport"), HttpRequest("GET", url, headers, timeout=30.0))
            if response.status != 200:
                return None
            root = parse_json(response.text)
            self._root_fetched = (root, response.header("etag"))
            return root
        except Exception:  # noqa: BLE001
            return None

    # ------------------------------------------------------------------ heartbeat (T9)

    def heartbeat_body(self) -> dict[str, Any]:
        """The protocol's heartbeat body, built from what this process knows about itself: no prompt text, output or end-user
        identifier. The customer's own tool descriptions are in it only under ``report_tools``."""
        status = self.status()
        store_state = self._store.state if self._store else None
        models = self._declared_models() or []
        active_digest = self._active.manifest["payload"].get("releaseDigest") if self._active else None
        staged_digest = self._staged_manifest["payload"].get("releaseDigest") if self._staged_manifest else None
        apply_state = status.apply_state
        if status.apply_state == "awaiting_unlock" and self._staged_manifest is not None:
            apply_state = "awaiting_countersign" if self._o.get("require_countersign") and not self._staged_manifest.get("countersignatures") else "awaiting_unlock"
        mode = self._sync_options.mode
        source_names = self.variables.names()
        body: dict[str, Any] = {
            "protocol": PROTOCOL_VERSION,
            "capabilities": sorted(SUPPORTED_CAPABILITIES),
            "registration": {"tagKeys": sorted(self._audience_tag_keys), "prompts": [{"tag": tag, "displayName": label} for tag,label in sorted(self._audience_prompt_labels.items())]},
            # Cumulative since this process started, so a retried heartbeat cannot double count.
            "runCounters": {"passthrough": self._passthrough_snapshot()},
            "instanceId": self._own_instance_id,
            "instanceClass": self._telemetry.instance_class or ("ephemeral" if mode == "on_invoke" else "resident"),
            "sdk": {"name": SDK_NAME, "version": SDK_VERSION},
            "host": {"os": _host_os(), "arch": platform.machine()[:16] or "unknown", "runtime": f"python {platform.python_version()}"[:64]},
            "syncMode": "on_invoke" if mode == "on_invoke" else ("resident" if self._client else "offline"),
            "heartbeatIntervalSeconds": self._heartbeat_interval_seconds,
            "generation": {"active": status.generation, **({"staged": status.staged_generation} if status.staged_generation is not None else {})},
            "applyState": apply_state,
            "storageProtection": status.storage_protection,
            # The variable names this application can fill from its own sources, names and never values, so the seal can warn
            # about a `source: runtime` variable no live instance fills before the promotion, not after. An empty list says
            # "I fill nothing".
            "catalog": {"models": list(dict.fromkeys(models))[:256], "variables": source_names[:256], **({"tools": self._external_tools.list()} if self._external_tools is not None else {}), "reportedAt": self._now_iso()},
            "lease": {**({"expiresAt": status.lease_expires_at} if status.lease_expires_at else {}), "expired": status.lease_expired},
            "spool": {
                "depthSegments": status.spool["depth_segments"],
                "depthBytes": status.spool["depth_bytes"],
                "droppedSegments": status.upload["droppedSegments"] if status.upload else 0,
                "quarantinedSegments": status.upload["quarantinedSegments"] if status.upload else 0,
                **({"lastUploadAt": status.upload["lastUploadAt"]} if status.upload and status.upload.get("lastUploadAt") else {}),
                **({"backoffUntil": status.upload["backoffUntil"]} if status.upload and status.upload.get("backoffUntil") else {}),
            },
            "unlockRequestsSeen": [r["releaseDigest"] for r in status.unlock_requests][:8],
            "disabled": {"agent": status.disabled["agent"], "slots": status.disabled["slots"], **({"arms": status.disabled["arms"]} if status.disabled.get("arms") else {})},
            # S4: what this host runs under, so the fleet view can say the console's setting is advisory here.
            "applyPolicy": {"effective": status.apply_policy["effective"], "source": status.apply_policy["source"]},
        }
        if active_digest:
            body["activeReleaseDigest"] = active_digest
        if staged_digest:
            body["stagedReleaseDigest"] = staged_digest
        if status.apply_state == "refused" and status.last_refusal and _REFUSAL_WORD.match(status.last_refusal):
            body["refusal"] = status.last_refusal
            if status.last_refusal == "model_unavailable" and self._unavailable_models:
                body["unavailableModels"] = list(self._unavailable_models)[:16]
        # 0.4.3: a root document turned down is its own member; applyState and refusal stay about the release.
        if status.root_refusal:
            body["rootRefusal"] = dict(status.root_refusal)
        if status.signing_key_id:
            body["signingKeyId"] = status.signing_key_id
        if store_state is not None:
            body["localRollback"] = {"active": store_state.get("heldBackBelow") is not None, "forced": store_state.get("forcedDowngrade") is True}
        return body

    def note_tools(self, *, slot: str, step: Optional[str] = None, read: Callable[[], Iterable[Mapping[str, Any]]]) -> None:
        """For framework adapters: the customer's own tools one agent (a prompt's slot, and its step when it has a name) offers
        its model now, each ``{"name", "description", "inputs"}``. ``read`` runs only under ``start(report_tools=True)``.
        Never raises and sends nothing itself: this never fails or holds up a model call."""
        if self._external_tools is None:
            return
        try:
            if self._external_tools.note(f"{slot}\0{step or ''}", read(), self._now_ms()) and not self._tools_due:
                self._tools_due = True
                if self._heartbeat_timer.armed:
                    self._schedule_heartbeat()  # sooner; an on_invoke host sends it when the invocation ends
        except Exception as error:  # noqa: BLE001 — its text may quote the customer's code: the class alone is logged
            if not self._tools_unread_said:
                self._tools_unread_said = True
                self._log({"event": "tools_not_reported", "error": type(error).__name__})

    def heartbeat_now(self) -> None:
        """One heartbeat now (resident timers call this; on_invoke hosts send one when the interval has elapsed). Never raises."""
        if self._client is None:
            return
        with self._heartbeat_lock:
            carried, sent = self._tools_due, False
            try:
                if carried:
                    self._tools_due, self._tools_sent_ms = False, self._now_ms()
                result = self._client.heartbeat(self.heartbeat_body())
                if result.status == "ok":
                    sent = True
                    response = result.response or {}
                    behind = False
                    with self._lock:
                        self._last_heartbeat_ms = self._now_ms()
                        self._last_heartbeat_refusal = None
                        self._heartbeat_failures, self._heartbeat_key_refused = 0, False
                        self._heartbeat_forbidden = False
                        self._last_contact_ms = self._now_ms()
                        interval = response.get("heartbeatIntervalSeconds")
                        if isinstance(interval, (int, float)) and 30 <= interval <= 3600:
                            self._heartbeat_interval_seconds = int(interval)
                        self._take_grant(response)
                        self._take_pointer_url(pointer_word(response), response.get("edgePointerUrl"))
                        # S3: the heartbeat names the origin's generation; a pointer that shows less is behind.
                        latest = response.get("latestGeneration")
                        if isinstance(latest, int) and not isinstance(latest, bool) and latest >= 0:
                            seen, known = self._held_generation(), self._pointer_behind == latest
                            self._pointer_behind = latest if latest > seen else 0
                            if self._pointer_behind and not known:
                                self._log({"event": "pointer_behind", "latestGeneration": latest, "seen": seen})
                            # At every heartbeat that says so, since a host that polls a pointer spaces its own retries; one
                            # that does not asks at its next poll anyway.
                            behind = self._pointer_behind > 0 and (not known or self._edge is not None)
                    self._log({"event": "heartbeat", "intervalSeconds": self._heartbeat_interval_seconds, "expiresAt": response.get("expiresAt")})
                    if behind:
                        # Go now: the origin has something the pointer has not shown (a freeze, a dial-down, a release).
                        self.sync_now()
                elif result.status == "refused":
                    self._last_heartbeat_refusal = result.code or f"http_{result.http_status}"
                    self._heartbeat_refused(result.http_status)
                    self._log({"event": "heartbeat_refused", "httpStatus": result.http_status, "code": result.code, **({"host": self._control_plane_host()} if result.http_status in (401, 403) else {})})
                else:
                    self._heartbeat_unanswered()
                    self._log({"event": "heartbeat_failed", "httpStatus": result.http_status})
            except Exception as error:  # noqa: BLE001
                self._heartbeat_unanswered()
                self._log({"event": "heartbeat_failed", "reason": str(error)})
            if carried and not sent and not self._heartbeat_timer.armed:
                self._tools_due = True  # an on_invoke host tries again as a later invocation ends; a timer's next one carries it anyway

    def _heartbeat_refused(self, http_status: Optional[int]) -> None:
        """A 401 is the key's end. A 403 may be the heartbeat's alone (a key without its scope, one live copy over the cap), so the
        manifest API decides (``_settle_forbidden``). No refusal names the newest generation, so on all but a dead key the next
        pass asks the API: a stuck pointer hides a Freeze no longer than from a host whose heartbeats are accepted."""
        with self._lock:
            self._heartbeat_forbidden = http_status == 403
            self._heartbeat_failures = 0 if self._heartbeat_forbidden else self._heartbeat_failures + 1
            if not self._heartbeat_forbidden:
                self._heartbeat_key_refused = http_status == 401
            self._asks += http_status != 401

    def _settle_forbidden(self, outcome: str, reason: Optional[str]) -> None:
        """What a pass says of the 403 the last heartbeat got: refused there too, the key is refused; answered, it is not."""
        refused = reason in ("unauthorized", "forbidden")
        if self._heartbeat_forbidden and outcome != "pointer_unchanged" and (outcome != "unavailable" or refused):
            self._heartbeat_key_refused = refused

    def _heartbeat_unanswered(self) -> None:
        """No answer: an idle host reads the CDN, so its next pass asks the API whether it is down (``sync_failing`` at the third failed pass)."""
        with self._lock:
            self._heartbeat_failures, self._heartbeat_key_refused = self._heartbeat_failures + 1, False
            self._heartbeat_forbidden = False
            self._asks += 1

    def _take_grant(self, response: Mapping[str, Any]) -> None:
        """T26: the heartbeat's answer carries the cadence and, on a host with a key, the upload grant or a hold."""
        interval = response.get("uploadIntervalSeconds")
        if isinstance(interval, (int, float)) and not isinstance(interval, bool) and interval >= 1:
            self._upload_interval_seconds = int(interval)
        grant = UploadGrant.from_wire(response.get("uploadGrant") or {})
        if grant is not None:
            self._upload_grant = grant
            self._upload_retry_after_ms = None
        else:
            self._upload_grant = None
            retry = response.get("retryAfterSeconds")
            self._upload_retry_after_ms = self._now_ms() + float(retry) * 1000 if isinstance(retry, (int, float)) and retry > 0 else None

    def request_upload_grant(self, *, instance_id: Optional[str] = None, instance_class: Optional[str] = None, report: Optional[Mapping[str, Any]] = None) -> GrantDecision:
        """T26: an upload grant for one writer's prefix — a heartbeat carrying that writer's instance id (this runtime's own by
        default). The uploader asks once per writer whose segments sit in this folder (a sibling that exited, a reclaimed
        segment); ``report`` is that writer's own heartbeat report from its manifest, sent with this process's ``spool``
        block. Never raises."""
        if self._client is None:
            return GrantDecision("unavailable", reason="offline")
        own = instance_id is None or instance_id == self._own_instance_id
        if own:
            self.heartbeat_now()
            if self._upload_grant is not None:
                return GrantDecision("grant", grant=self._upload_grant, upload_interval_seconds=self._upload_interval_seconds)
            if self._upload_retry_after_ms is not None:
                return GrantDecision("hold", retry_after_seconds=max(1, math.ceil((self._upload_retry_after_ms - self._now_ms()) / 1000)), reason="retry_after")
            return GrantDecision("unavailable", reason=self._last_heartbeat_refusal or "heartbeat_failed")
        try:
            own_body = self.heartbeat_body()
            body = {**report, "instanceId": instance_id, "spool": own_body["spool"]} if report else {**own_body, "instanceId": instance_id, **({"instanceClass": instance_class} if instance_class else {})}
            result = self._client.heartbeat(body)
            if result.status == "ok":
                response = result.response or {}
                interval = response.get("uploadIntervalSeconds")
                if isinstance(interval, (int, float)) and not isinstance(interval, bool) and interval >= 1:
                    self._upload_interval_seconds = int(interval)
                grant = UploadGrant.from_wire(response.get("uploadGrant") or {})
                if grant is not None:
                    return GrantDecision("grant", grant=grant, upload_interval_seconds=self._upload_interval_seconds)
                retry = response.get("retryAfterSeconds")
                return GrantDecision("hold", retry_after_seconds=int(retry) if isinstance(retry, (int, float)) and retry > 0 else 900, reason="retry_after")
            return GrantDecision("unavailable", reason=(result.code or f"http_{result.http_status}") if result.status == "refused" else f"http_{result.http_status}")
        except Exception as error:  # noqa: BLE001
            return GrantDecision("unavailable", reason=f"network:{error}")

    def flush_telemetry(self) -> dict[str, Any]:
        """T26 (D25 survives on serverless): the memory sink's rows, closed as one segment and POSTed under this runtime's own
        grant. Rows that cannot go (no grant, a hold, a refused POST) are put back so the next flush carries them; past the
        buffer the sink's own eviction reports the loss. Never raises; returns what happened."""
        drain = getattr(self._sink, "drain", None)
        if not callable(drain):
            return {"status": "nothing"}
        with self._flush_lock:
            rows = drain(self._now_ms())
            if not rows:
                return {"status": "nothing"}

            def requeue() -> None:
                for row in rows:
                    self._sink.append(row, self._now_ms())

            if self._upload_grant is not None and instant(self._upload_grant.expires_at) - 60_000 > self._now_ms():
                decision = GrantDecision("grant", grant=self._upload_grant)
            else:
                decision = self.request_upload_grant()
            if decision.kind != "grant" or decision.grant is None:
                requeue()
                reason = f"retry_after:{decision.retry_after_seconds}" if decision.kind == "hold" else str(decision.reason)
                return {"status": "held", "reason": reason, "rows": len(rows)}
            segment, _n = self._flush_names.take(epoch_minute(self._now_ms()))
            data = ("\n".join(json.dumps(row, separators=(",", ":")) for row in rows) + "\n").encode("utf-8")
            outcome = post_segment(grant=decision.grant, segment=segment, data=data, transport=self._o.get("transport"), now_ms=self._now_ms)
            if outcome.status == "ok":
                self._log({"event": "telemetry_flushed", "segment": segment, "rows": len(rows)})
                return {"status": "uploaded", "segment": segment, "rows": len(rows)}
            requeue()
            if outcome.status == "refused" and outcome.expired:
                self._upload_grant = None
            reason = f"http_{outcome.http_status}" if outcome.status == "refused" else ("too_large" if outcome.status == "too_large" else f"network:{outcome.reason}")
            self._log({"event": "telemetry_flush_failed", "reason": reason, "rows": len(rows)})
            return {"status": "held", "reason": reason, "rows": len(rows)}

    def _tools_wait_ms(self) -> float:
        """How long a changed tool list still waits for its own check-in."""
        return 0.0 if self._tools_sent_ms is None else max(0.0, self._tools_sent_ms + _TOOLS_GAP_MS - self._now_ms())

    def _schedule_heartbeat(self) -> None:
        def tick() -> None:
            try:
                self.heartbeat_now()
            finally:
                self._schedule_heartbeat()

        with self._heartbeat_timer_lock:  # a model call's thread and the timer's own may both come here
            if self._stopped or self._client is None:
                self._heartbeat_timer.cancel()
                return
            delay_ms = jittered_delay_ms(self._heartbeat_interval_seconds, self._rand)
            if self._tools_due:
                # A few seconds, so the agents one request runs are in one list.
                delay_ms = min(delay_ms, jittered_delay_ms(10, self._rand) + self._tools_wait_ms())
            self._next_heartbeat_ms = self._now_ms() + delay_ms
            timer = self._arm(delay_ms / 1000, tick)  # first: when a thread cannot start, the timer already set still runs
            self._heartbeat_timer.cancel()
            self._heartbeat_timer.thread = timer

    # ------------------------------------------------------------------ serverless

    def invoke(self, handler: Callable[[], T]) -> T:
        """on_invoke mode: run the handler between two sync passes (the trailing one runs on its own thread, off the response path).
        S5: the invocation's rows are flushed before ``invoke()`` returns — a platform that freezes the process at the response
        (Lambda) would otherwise lose them with no ``dropped`` row possible. ``TelemetryOptions.flush="background"`` is the
        documented opt-out for hosts that keep running after the response."""
        # A serverless host has no spool timer, so a run idle past its timeout ends at an invocation's edges.
        self._runs.sweep()
        self.sync_now()
        if self._last_heartbeat_ms is None or self._now_ms() - self._last_heartbeat_ms >= self._heartbeat_interval_seconds * 1000:
            threading.Thread(target=self.heartbeat_now, name="airprompter-heartbeat", daemon=True).start()
        try:
            return handler()
        finally:
            self._runs.sweep()
            self.spool.close_windows(self._now_ms())
            threading.Thread(target=self.sync_now, name="airprompter-sync", daemon=True).start()
            # The check-in above left before the handler's first model call, and this host may not live to the next one.
            if self._tools_due and self._client is not None and not self._heartbeat_timer.armed and self._tools_wait_ms() == 0:
                if self._telemetry.flush == "background":
                    threading.Thread(target=self.heartbeat_now, name="airprompter-heartbeat", daemon=True).start()
                else:
                    self.heartbeat_now()
            # D25 on serverless: the invocation's rows go out under the runtime's own grant; a failure keeps them for the next one.
            if self._client is not None and callable(getattr(self._sink, "drain", None)):
                if self._telemetry.flush == "background":
                    threading.Thread(target=self.flush_telemetry, name="airprompter-flush", daemon=True).start()
                else:
                    self.flush_telemetry()

    # ------------------------------------------------------------------ unlock / rollback

    def unlock(self) -> Optional[dict[str, int]]:
        """Make a staged release live (an operator's ``airprompter unlock``, an update window, or the change-control hook)."""
        store = self._store
        assert store is not None
        with self._lock:
            if not store.state.get("staged"):
                return None
            self._window_timer.cancel()
            loaded = self._serve_slot(store.activate(), now=self._now_iso(), root=self._trusted_root, countersign_root=self._o.get("countersign_root"))
            self._staged_manifest = None
            self._source = "store"
            generation = loaded.generation
        self._emit_change()
        return {"generation": generation}

    def rollback(self) -> dict[str, Any]:
        """Instant local rollback to the other slot. Forced when it goes below the stored generation; stamped on evidence.
        Raises ``StoreError`` ``release_staged`` while a release is staged (a rollback is never a quiet unlock) and
        ``no_previous_release`` when this host has held one release only."""
        store = self._store
        assert store is not None
        with self._lock:
            before = store.state["generation"]
            loaded = self._serve_slot(store.rollback_local(), now=self._now_iso(), root=self._trusted_root, countersign_root=self._o.get("countersign_root"))
            forced = loaded.generation < before
            generation = loaded.generation
            if forced:
                self.spool.refusal(at=self._now_iso(), reason="forced_downgrade", generation=generation, tag=None, at_ms=self._now_ms())
        self._emit_change()
        return {"generation": generation, "forced": forced}

    # ------------------------------------------------------------------ guards

    def _stamp_refusal(self, reason: str, generation: int, tag: Optional[str]) -> None:
        # One row per (reason, generation, tag): the spool reports the condition, not every render that hit it.
        key = f"{reason}\0{generation}\0{tag or ''}"
        if key in self._stamped_refusals:
            return
        self._stamped_refusals.add(key)
        self.spool.refusal(at=self._now_iso(), reason=reason, generation=generation, tag=tag, at_ms=self._now_ms())

    def _lease_expires_at(self) -> Optional[str]:
        if self._active is None:
            return None
        payload = self._active.manifest["payload"]
        if self._last_contact_ms is not None:
            return iso_ms(self._last_contact_ms + payload["leaseSeconds"] * 1000)
        if self._bundle_not_after and self._source == "vendored_bundle":
            return iso_ms(instant(self._bundle_not_after))
        return iso_ms(instant(payload["issuedAt"]) + payload["leaseSeconds"] * 1000)

    def _guard_lease(self) -> None:
        """The lease: the facade's rule (it knows the origin); the runtime knows nothing of contact. A lapsed lease is staleness: the spool carries one row and rendering goes on."""
        active = self._active
        assert active is not None
        expires_at = self._lease_expires_at()
        if expires_at and instant(expires_at) <= self._now_ms():
            self._stamp_refusal("lease_expired", active.generation, None)

    def _resolve_slot(self, tag: str, subject: Optional[str], return_resolved: bool = False, tags: Optional[Mapping[str,str]] = None, split: Optional[RunSplit] = None):
        """S10: the runtime resolves; the facade turns a refusal into the spool row and the raised error, and guards the lease."""
        resolver = self._resolver()
        active = self._active
        assert active is not None
        outcome = resolver.resolve(tag, subject, tags, split)
        if not outcome.ok:
            if outcome.reason == "no_slot":
                raise KeyError(f"no slot {tag} on generation {active.generation}")
            self._stamp_refusal("disabled", active.generation, outcome.tag)
            raise RenderRefusedError("disabled", tag, active.generation)
        self._guard_lease()
        assert outcome.slot is not None
        return outcome.slot if return_resolved else (outcome.slot.slot, outcome.slot.arm, outcome.slot.bucket)

    # ------------------------------------------------------------------ render

    def set_tags(self, tags: Mapping[str,str]) -> None:
        """Replace local process tags; remember only key names for registration."""
        copied = copy_audience_tags(tags)
        with self._lock:
            self._audience_tags = copied
            self._remember_audience_tag_keys(copied.keys())

    def _remember_audience_tag_keys(self, active_keys: Any) -> None:
        active = list(dict.fromkeys(active_keys))
        active_set = set(active)
        stale = [key for key in self._audience_tag_keys if key not in active_set]
        self._audience_tag_keys = dict.fromkeys((active + stale)[:64])

    def _register_prompt_label(self, tag: str, label: str) -> None:
        if not isinstance(tag,str) or not re.fullmatch(r"[a-z0-9]+(?:[._-][a-z0-9]+)*",tag) or len(tag) > 128 or not valid_audience_label(label): raise ValueError("prompt_label_invalid")
        if tag not in self._audience_prompt_labels and len(self._audience_prompt_labels) >= 32:
            oldest = next(iter(self._audience_prompt_labels), None)
            if oldest is not None: del self._audience_prompt_labels[oldest]
        self._audience_prompt_labels[tag] = label

    def prompt(self, tag: str, *, subject: Optional[str] = None, tags: Optional[Mapping[str,str]] = None, display_name: Optional[str] = None, conversation_id: Optional[str] = None) -> PromptHandle:
        """One prompt slot for one subject. ``conversation_id`` is for a render outside any run: a test split by run hashes
        it, so calls that name one conversation share an arm. It opens no run, no other split reads it, and inside a run
        the run's own conversation stands."""
        with self._lock:
            self._register_prompt_label(tag, display_name if display_name is not None else self._audience_prompt_labels.get(tag, tag))
        return PromptHandle(self, tag, subject, tags, conversation_id)

    @dataclass(frozen=True)
    class _Prepared:
        """Everything a render captured under the lock, before any source runs: a release that activates while a
        source is being looked up must not mix generation N+1's text with generation N's run reference."""

        resolver: ReleaseResolver
        resolved: ReleaseSlot
        text: str
        plan: FillPlan
        #: The run this render belongs to, when it happens inside one: its reference replaces the one-slot ref.
        run: Optional[Any] = None
        #: AIR-2227: rendered inside a forced run, which writes nothing, even once it has ended.
        forced: bool = False

        @property
        def row(self) -> dict[str, Any]:
            return {"tag": self.resolved.slot["tag"], "artifact_id": self.resolved.slot["artifactId"], "version_id": self.resolved.slot["versionId"], "arm": self.resolved.arm, "model": self.resolved.slot["model"], "audience_ids": self.resolved.audience_ids, "run_minute": self.resolved.run_minute, "forced": self.forced}

    def _prepare(self, tag: str, subject: Optional[str], values: Mapping[str, Any], tags: Optional[Mapping[str,str]] = None, fresh: Optional[RunSplit] = None) -> "AirPrompterAgent._Prepared":
        with self._lock:
            # AIR-2227: inside a forced run that forces this slot, the release under test renders it (it may be staged).
            resolver = self._runs._forced_resolver_for(tag) or self._resolver()
            local_tags = copy_audience_tags({**self._audience_tags, **tags}) if tags is not None else self._audience_tags
            self._remember_audience_tag_keys(local_tags.keys())
            # Inside a run the slot resolves through the run's pin (rule 2 applied), so one request stays on one version.
            resolved, run = self._runs.resolve_through(tag, subject, tags, lambda run_subject, run_tags, split: self._resolve_slot(tag, run_subject, True, copy_audience_tags({**self._audience_tags, **run_tags}) if run_tags is not None else local_tags, split or fresh), entry=True)
            slot = resolved.slot
            text = resolver.text_of(slot)
            plan = plan_fill(tag=tag, variables=slot.get("variables", []), text=text, values=values, registry=self.variables)
            return AirPrompterAgent._Prepared(resolver, resolved, text, plan, run, self._runs._current_forced() is not None)

    def _finish(self, prepared: "AirPrompterAgent._Prepared", filled: FilledRender) -> Rendered:
        rendered = self._render_observed(lambda: prepared.resolver.render(prepared.resolved, filled.values, fenced=filled.fenced, text=prepared.text), prepared.row)
        self._say_stricter(rendered.tag, prepared.resolved.slot, filled)
        # The run's reference, which names every slot the run used, replaces the one-slot ref.
        run = prepared.run
        # A forced run's render keeps the run's (marked) reference even when it finishes after the run ended.
        return replace(rendered, run_ref=run.run_ref, _run_bound=True) if run is not None and (not run.is_ended or prepared.forced) else rendered

    def _context(self, prepared: "AirPrompterAgent._Prepared", tag: str, subject: Optional[str]) -> VariableSourceContext:
        return VariableSourceContext(tag=tag, name="", subject=subject, version_id=prepared.resolved.slot["versionId"], arm=prepared.resolved.arm)

    def _slot_resolved(self, tag: str, subject: str, tags: Optional[Mapping[str,str]], fresh: Optional[RunSplit] = None) -> Any:
        """The resolution ``render`` would use (an ``AudienceReleaseSlot``): inside a run, through the run's pin."""
        with self._lock:
            local_tags = copy_audience_tags({**self._audience_tags, **(tags or {})})
            resolved, _run = self._runs.resolve_through(tag, subject, tags, lambda run_subject, run_tags, split: self._resolve_slot(tag, run_subject, True, copy_audience_tags({**self._audience_tags, **run_tags}) if run_tags is not None else local_tags, split or fresh), entry=True)
            return resolved

    def _slot_variables(self, tag: str, subject: str, tags: Optional[Mapping[str,str]], fresh: Optional[RunSplit] = None) -> list[Mapping[str, Any]]:
        return list(self._slot_resolved(tag, subject, tags, fresh).slot.get("variables", []))

    def _by_segment(self, tag: str, subject: str, tags: Optional[Mapping[str,str]], values: Any, default: Any, fresh: Optional[RunSplit] = None) -> Any:
        """AIR-2683: the keys are checked before the slot is placed, then matched against the pin's segments and the
        placing release's index; a call that set anything aside logs ``by_segment_ignored`` once per (generation, tag, keys)."""
        if not isinstance(values, Mapping) or not all(isinstance(key, str) for key in values):
            raise segment_key_invalid("values are not a mapping" if not isinstance(values, Mapping) else "a key is not a string")
        branches = [{"ids": segment_key_ids(key), "value": value} for key, value in values.items()]
        by_segment(None, None, branches, default)
        resolved = self._slot_resolved(tag, subject, tags, fresh)
        held = {key: membership.id for key, membership in (getattr(resolved, "segments", None) or {}).items()}
        value, reasons = by_segment(held, getattr(resolved, "_segment_attributes", None), branches, default)
        if reasons:
            generation, keys = getattr(resolved, "_generation", None), tuple(sorted("&".join(sorted(branch["ids"])) for branch in branches))
            if self._by_segment_logged.first((generation, tag, keys)):
                self._log({"event": "by_segment_ignored", "tag": tag, "generation": generation, "keys": list(keys), "reasons": reasons})
        return value

    def _render(self, tag: str, subject: Optional[str], values: Mapping[str, Any], tags: Optional[Mapping[str,str]] = None, assign: Optional[str] = None, fresh: Optional[RunSplit] = None) -> Rendered:
        prepared = self._prepare(tag, assign if assign is not None else subject, values, tags, fresh)
        # The lock is released here: a source is the customer's code and may take its time.
        return self._finish(prepared, self._fill_observed(lambda: fill_sync(prepared.plan, self._context(prepared, tag, subject), self.variables), tag, prepared.row))

    async def _render_async(self, tag: str, subject: Optional[str], values: Mapping[str, Any], tags: Optional[Mapping[str,str]] = None, assign: Optional[str] = None, fresh: Optional[RunSplit] = None) -> Rendered:
        prepared = self._prepare(tag, assign if assign is not None else subject, values, tags, fresh)
        filled = await self._fill_observed_async(lambda: fill_async(prepared.plan, self._context(prepared, tag, subject), self.variables), tag, prepared.row)
        return self._finish(prepared, filled)

    def _render_observed(self, render: Callable[[], T], row: Mapping[str, Any]) -> T:
        """A render, observed: a ``MissingVariableError`` is also one content-free error row (``render_missing_variable``),
        so the board sees a version this host cannot render. The row names the slot, never a step (a step id is not
        a spool tag) and never a variable."""
        try:
            return render()
        except Exception as error:
            if type(error).__name__ == "MissingVariableError" or getattr(error, "code", None) == "render_missing_variable":
                self._missing_row(row)
            raise

    def _missing_row(self, row: Mapping[str, Any]) -> None:
        # Inside a run that pinned this slot, its row becomes the error row instead of a one-call run; a forced run's writes nothing.
        if row.get("forced") or self._runs.render_failed(row["tag"]):
            return
        self._observe_guarded(Observation(tag=row["tag"], artifact_id=row.get("artifact_id"), version_id=row["version_id"], arm=row["arm"], model=row["model"], status="error", error_class="render_missing_variable", latency_ms=0, usage_source="unavailable", audience_ids=row.get("audience_ids"), run_minute=row.get("run_minute")))

    def _source_failed(self, error: BaseException, tag: str, row: Mapping[str, Any]) -> None:
        """A failed source is logged by name and reason only and counted as the same error row as a missing variable —
        the window schema has no class for "a source failed", and to the board the outcome is
        the same: this host could not render the version."""
        if is_variable_source_error(error):
            self._log({"event": "variable_source_failed", "tag": tag, "name": getattr(error, "variable", None), "reason": getattr(error, "reason", None)})
            self._missing_row(row)

    def _fill_observed(self, fill: Callable[[], FilledRender], tag: str, row: Mapping[str, Any]) -> FilledRender:
        try:
            return fill()
        except Exception as error:
            self._source_failed(error, tag, row)
            raise

    async def _fill_observed_async(self, fill: Callable[[], Awaitable[FilledRender]], tag: str, row: Mapping[str, Any]) -> FilledRender:
        try:
            return await fill()
        except Exception as error:
            self._source_failed(error, tag, row)
            raise

    def _say_stricter(self, tag: str, slot: Mapping[str, Any], filled: FilledRender) -> None:
        """A source stricter than the prompt's declaration is said once per slot and name for the life of the process —
        bounded by declared names; a declaration that later loosens again is not said a second time, by design."""
        for entry in filled.filled:
            if not entry.stricter:
                continue
            key = f"{tag}\u0000{entry.name}"
            with self._lock:  # check-and-add as one step: two first renders on two threads say it once, not twice
                if key in self._stricter_said:
                    continue
                self._stricter_said.add(key)
            declared = next((v.get("trust") for v in slot.get("variables", []) if v["name"] == entry.name), None)
            self._log({"event": "variable_source_trust_stricter", "tag": tag, "name": entry.name, "declared": declared})

    def workflow(self, tag: str, *, subject: Optional[str] = None, conversation_id: Optional[str] = None) -> WorkflowHandle:
        """A workflow slot's steps in ordinal order, each with its prompt text, and ``render_step()`` /
        ``render_step_async()`` to fill a step's variables. A source sees the step id as its tag; the error row, when
        there is one, names the workflow slot. ``conversation_id`` is what it is for ``prompt``."""
        with self._lock:
            # AIR-2227: inside a forced run that forces this slot, the release under test serves its steps (it may be staged).
            resolver = self._runs._forced_resolver_for(tag) or self._resolver()
            # Inside a run the workflow slot pins through the run, so every step stays on one arm. Each step keeps its own ref.
            resolved, _run = self._runs.resolve_through(tag, subject, None, lambda run_subject, run_tags, split: self._resolve_slot(tag, run_subject, True, copy_audience_tags({**self._audience_tags, **run_tags}) if run_tags is not None else None, split or _outside_run(conversation_id)), entry=False)
            slot = resolved.slot
            workflow = resolver.workflow(resolved)
            # Inside any forced run each step's reference is the forced run's, marked: nothing files against it, on any instance.
            forced = self._runs._current_forced()
            if forced is not None:
                workflow = replace(workflow, steps=[replace(step, run_ref=self._forced_step_ref(step.run_ref, forced)) for step in workflow.steps])
        row = {"tag": tag, "artifact_id": slot["artifactId"], "version_id": slot["versionId"], "arm": workflow.arm, "model": workflow.model, "audience_ids": resolved.audience_ids, "run_minute": resolved.run_minute, "forced": forced is not None}
        declared = list(slot.get("variables", []))

        def step_of(step_id: str) -> WorkflowStep:
            step = next((entry for entry in workflow.steps if entry.step_id == step_id), None)
            if step is None:
                raise KeyError(f"no step {step_id} on {tag}")
            return step

        def finish(step: WorkflowStep, filled: FilledRender) -> str:
            text = self._render_observed(lambda: resolver.render_text(tag=step.step_id, text=step.text, variables=declared, values=filled.values, fenced=filled.fenced), row)
            self._say_stricter(step.step_id, slot, filled)
            return text

        def context(step: WorkflowStep) -> VariableSourceContext:
            return VariableSourceContext(tag=step.step_id, name="", subject=subject, version_id=step.version_id, arm=workflow.arm)

        def render_step(step_id: str, values: Mapping[str, Any]) -> str:
            step = step_of(step_id)
            plan = plan_fill(tag=step.step_id, variables=declared, text=step.text, values=values, registry=self.variables)
            return finish(step, self._fill_observed(lambda: fill_sync(plan, context(step), self.variables), step.step_id, row))

        async def render_step_async(step_id: str, values: Mapping[str, Any]) -> str:
            step = step_of(step_id)
            plan = plan_fill(tag=step.step_id, variables=declared, text=step.text, values=values, registry=self.variables)
            return finish(step, await self._fill_observed_async(lambda: fill_async(plan, context(step), self.variables), step.step_id, row))

        steps = tuple(replace(step, _run_bound=True) for step in workflow.steps) if _run is not None and not _run.is_ended else workflow.steps
        return WorkflowHandle(model=workflow.model, arm=workflow.arm, steps=steps, variables=workflow.variables, _render_step=render_step, _render_step_async=render_step_async)

    def _variables_status(self) -> dict[str, Any]:
        """Per slot and arm of the active release: the required variables neither a literal nor a source fills, so the
        call site must. Declarations only — a required variable is needed whether or not the text uses it — so no
        payload is read; ``status()`` stays cheap for a probe. Every arm override for a tag counts, since a subject may
        land on any arm."""
        sources = self.variables.names()
        payload = self._active.manifest["payload"] if self._active else None
        if not payload:
            return {"sources": sources, "unsourced": []}
        seen: dict[str, dict[str, Any]] = {}

        def consider(slot: Mapping[str, Any], arm: str) -> None:
            # A slot's variant pins serve under arm ``none`` beside the slot: their names merge under one entry.
            names = unsourced(variables=slot.get("variables", []), values={}, registry=self.variables)
            if names:
                key = f"{slot['tag']}\u0000{arm}"
                merged = list(dict.fromkeys([*seen.get(key, {}).get("names", []), *names]))
                seen[key] = {"tag": slot["tag"], "arm": arm, "names": merged}

        for pin, arm in servable_pins(payload):
            consider(pin, arm)
        return {"sources": sources, "unsourced": sorted(seen.values(), key=lambda entry: (entry["tag"], entry["arm"]))}

    # ------------------------------------------------------------------ telemetry

    def report(self, observation: Optional[Observation] = None, /, **kwargs: Any) -> None:
        """Content-free measurements for one one-call run: an ``Observation``, or its fields as keywords, with ``tool_calls`` and a ``step`` when the caller has them."""
        try:
            built = observation if observation is not None else Observation(**kwargs)
        except Exception as error:  # noqa: BLE001 — telemetry never fails the caller
            self._log({"event": "observation_dropped", "reason": str(error)})
            return
        self._observe_guarded(built)

    def _observe_guarded(self, observation: Observation) -> None:
        """A row that cannot be written is logged and dropped: telemetry never replaces what the caller is doing."""
        try:
            self.spool.observe(observation, self._now_ms())
        except Exception as error:  # noqa: BLE001 — telemetry never fails the caller
            self._log({"event": "observation_dropped", "reason": str(error)})

    def _is_forced_target(self, rendered: Any) -> bool:
        """Internal (AIR-2227): a rendered prompt or step a forced run handed out (its reference carries the mark)."""
        if getattr(rendered, "forced", False) is True:  # an attribution from a forced run's render
            return True
        run_ref = getattr(rendered, "run_ref", None)
        return isinstance(run_ref, str) and is_forced_run_ref(parse_run_ref(run_ref, self._run_ref_keys))

    def _record_observation(self, tool_calls: Optional[Mapping[str, int]], settings_left_off: bool = False, forced: bool = False) -> Callable[[Observation], None]:
        """What ``observe`` hands the writer: the observation, with the tool counts the caller gave and (protocol
        0.4.6) whether the call went out without a sealed setting. Inside a run that pinned this slot, the call folds into
        the run's counters instead: one request counts once."""

        def record(observation: Observation) -> None:
            built = replace(observation, tool_calls=tool_calls) if tool_calls else observation
            if settings_left_off:
                built = replace(built, settings_left_off=True)
            # AIR-2227: a forced run's render is taken only by a forced run, never folded into a production run's row.
            if (not forced or self._runs._current_forced() is not None) and self._runs.take(built):
                return
            if forced:  # AIR-2227: a forced run's render, observed outside the run (another thread, or after it ended): never counted
                self._log({"event": "observation_dropped", "reason": "forced_run"})
            else:
                self.spool.observe(built, self._now_ms())

        return record

    def observe(self, rendered: Union[Rendered, WorkflowStep, ObserveTarget], call: Callable[[], T], *, checks: Optional[Mapping[str, int]] = None, model: Optional[str] = None, tool_calls: Optional[Mapping[str, int]] = None, settings_left_off: bool = False) -> T:
        """Time a model call against a rendered prompt (or a workflow step) and report it: latency, ``usage`` read off the
        provider's response (OpenAI, Anthropic, Bedrock shapes, dicts or SDK objects), a raised failure classified into the
        closed error set, and (T29) the slot's declared output checks evaluated on the answer here on the host — only their
        counts leave. The result comes back unchanged; an error is re-raised after it is counted."""
        target = self._target_of(rendered, model)
        return observe_call(target, call, self._record_observation(tool_calls, settings_left_off, self._is_forced_target(rendered)), checks=checks, model=model, now=self._now_ms, evaluate=self._check_evaluator(target), log=self._log)

    async def observe_async(self, rendered: Union[Rendered, WorkflowStep, ObserveTarget], call: Callable[[], Union[Awaitable[T], T]], *, checks: Optional[Mapping[str, int]] = None, model: Optional[str] = None, tool_calls: Optional[Mapping[str, int]] = None, settings_left_off: bool = False) -> T:
        """``observe`` for a coroutine-returning call (``AsyncOpenAI``, ``AsyncAnthropic``)."""
        target = self._target_of(rendered, model)
        return await observe_call_async(target, call, self._record_observation(tool_calls, settings_left_off, self._is_forced_target(rendered)), checks=checks, model=model, now=self._now_ms, evaluate=self._check_evaluator(target), log=self._log)

    def checks(self, rendered: Union[Rendered, WorkflowStep, ObserveTarget], output: Any, *, output_tokens: Optional[int] = None, record: bool = True) -> dict[str, Any]:
        """T29: run the slot's declared output checks on an output you already have (an app that calls the model without
        ``observe()``, or one that wants the per-check results) and count them on the window. Never raises."""
        target = self._target_of(rendered, None)
        declared = self._declared_checks_of(target)
        text = output if isinstance(output, str) else output_text_of(output)
        if not declared or text is None:
            return {"passed": 0, "failed": 0, "results": []}
        outcome = evaluate_checks(declared, text, output_tokens)
        if record and (outcome["passed"] or outcome["failed"]) and not self._is_forced_target(rendered):  # AIR-2227: a forced run's counts nothing
            self.spool.checks(tag=target.tag, artifact_id=getattr(rendered, "artifact_id", None), version_id=target.version_id, arm=target.arm, model=target.model, passed=outcome["passed"], failed=outcome["failed"], at_ms=self._now_ms(), audience_ids=target.audience_ids, run_minute=target.run_minute)
        return outcome

    def _slot_on(self, payload: Mapping[str, Any], tag: str, arm: str, *, variant_id: Optional[str] = None, version_id: Optional[str] = None) -> Optional[Mapping[str, Any]]:
        """A servable slot as an arm serves it: the arm's override when it carries one, or (0.4.4) the variant pin the run
        chose, by ``variant_id``: a variant serves under arm ``none``, so the arm alone cannot tell it from the slot. A run
        reference carries no variant id, so a reader with only a reference (the ``"prompt"`` judge) names the version served."""
        experiment = next((entry for entry in servable_experiments(payload) if entry["tag"] == tag), None)
        served = next((entry for entry in (experiment or {}).get("arms", []) if entry.get("arm") == arm), None)
        override = next((entry for entry in (served or {}).get("overrides", []) if entry.get("tag") == tag), None)
        slot = next((entry for entry in servable_slots(payload) if entry.get("tag") == tag), None)
        if variant_id is not None and slot is not None:
            rules = slot.get("variants") if isinstance(slot.get("variants"), list) else []
            rule = next((entry for entry in rules if isinstance(entry, Mapping) and entry.get("variantId") == variant_id), None)
            if rule is not None and any(pin is rule.get("pin") for pin in servable_variant_pins(slot)):
                return rule["pin"]
        base = override or slot
        if version_id is None or slot is None or (base is not None and base.get("versionId") == version_id):
            return base
        return next((pin for pin in servable_variant_pins(slot) if pin.get("versionId") == version_id), base)

    def _declared_checks_of(self, target: ObserveTarget) -> list[Mapping[str, Any]]:
        """T29: the active manifest's checks for a slot on an arm (the arm's override when it carries one). A step's output is not the slot's."""
        if self._active is None or target.step is not None:
            return []
        return list((self._slot_on(self._active.manifest["payload"], target.tag, target.arm, variant_id=target.variant_id) or {}).get("outputChecks") or [])

    def _check_evaluator(self, target: ObserveTarget) -> Optional[Callable[[Any, Any], Optional[Mapping[str, int]]]]:
        declared = self._declared_checks_of(target)
        if not declared:
            return None

        def evaluate(result: Any, usage: Any) -> Optional[Mapping[str, int]]:
            text = output_text_of(result)
            if text is None:
                return None
            outcome = evaluate_checks(declared, text, usage.output if usage.source == "reported" else None)
            return {"passed": outcome["passed"], "failed": outcome["failed"]}

        return evaluate

    def _target_of(self, rendered: Union[Rendered, WorkflowStep, ObserveTarget], model: Optional[str]) -> ObserveTarget:
        if isinstance(rendered, ObserveTarget):
            return rendered
        if isinstance(rendered, WorkflowStep):
            # A workflow step reports under the slot tag with its step id in ``step``; its arm is the one its run reference carries (the workflow's).
            entry = self._first_entry(rendered.run_ref)
            tag = entry["tag"] if entry else rendered.step_id.split("#")[0]
            return ObserveTarget(tag, rendered.version_id, entry["arm"] if entry else "none", model or rendered.model or "unknown", rendered.artifact_id, rendered.audience_ids, rendered.run_minute, rendered.step_id)
        return ObserveTarget(rendered.tag, rendered.version_id, rendered.arm, rendered.model, rendered.artifact_id, rendered.audience_ids, rendered.run_minute, getattr(rendered, "step", None), getattr(rendered, "variant_id", None))

    # ------------------------------------------------------------------ the direct path's scope

    def attribute(self, rendered: Union[Rendered, WorkflowStep, ObserveTarget]):
        """``with ap.attribute(rendered):`` — every instrumented call inside the block is that render's: the caller placed the text."""
        target = self._target_of(rendered, None)
        # The observe target carries no settings; the rendered prompt (or the workflow step) does.
        return attribution_scope(Attribution(target.tag, target.version_id, target.arm, target.model, copy_inference(getattr(rendered, "inference", None)), target.audience_ids, target.run_minute, target.artifact_id, target.step, self._is_forced_target(rendered)))

    def current_attribution(self) -> Optional[Attribution]:
        """The attribution an enclosing ``attribute()`` block set, if any: how an instrumented client with no slot finds its render."""
        return current_attribution()

    def _begin_observation(self, attribution: Attribution, model: str, settings_left_off: bool = False) -> PendingObservation:
        """Internal: the adapters reach it through the contract (``runtime.instrument``), and it is in no promise. An observation whose clock starts now and that settles later (``.settle(result)`` / ``.fail(error)``), as a
        stream does. Inside a run that pinned this slot it folds into the run: one request counts once."""
        target = ObserveTarget(attribution.tag, attribution.version_id, attribution.arm, attribution.model, attribution.artifact_id, attribution.audience_ids, attribution.run_minute, attribution.step)
        return PendingObservation(target, self._record_observation(None, settings_left_off, getattr(attribution, "forced", False)), model=model, now=self._now_ms, evaluate=self._check_evaluator(target))

    def golden(self, *, invoke: Optional[GoldenInvoke] = None, tag: Optional[str] = None, staged: bool = False, concurrency: Optional[int] = None) -> list[GoldenReport]:
        """T34: run the golden sets the active (or, with ``staged=True``, the staged) release carries — every slot with one,
        on the control arm and on each arm that overrides the slot — through the customer's model call, and record
        ``goldenPass`` per case on the arm's window. Returns the reports (counts and the names of failed expectations;
        never an output). ``tag`` narrows to one slot."""
        options: Optional[GoldenOptions] = self._o.get("golden")
        call = invoke or (options.invoke if options else None)
        if call is None:
            raise ValueError("golden(): no model call — pass invoke, or start with golden=GoldenOptions(invoke=…)")
        width = concurrency if concurrency is not None else (options.concurrency if options else None)
        if staged:
            if self._store is None or not self._store.state.get("staged") or self._staged_manifest is None:
                return []
            loaded = self._store.load(self._store.state["staged"], **self._verify_options(self._now_iso()))
            return self._run_golden_for(loaded.manifest, loaded.payloads, call, width, tag)
        if self._active is None:
            return []
        return self._run_golden_for(self._active.manifest, self._active.payloads, call, width, tag)

    def _run_golden_for(self, manifest: Mapping[str, Any], payloads: Mapping[str, bytes], invoke: GoldenInvoke, concurrency: Optional[int], only_tag: Optional[str] = None) -> list[GoldenReport]:
        payload = manifest["payload"]
        # Every pin a run may serve: slots, their variant pins (0.4.4) and arm overrides.
        targets: list[tuple[Mapping[str, Any], str]] = [(pin, arm) for pin, arm in servable_pins(payload) if pin.get("goldenSet") and (not only_tag or pin["tag"] == only_tag)]
        reports: list[GoldenReport] = []
        # AIR-2227: ``invocation.run`` forces this release's pin (staged or active), never re-read from the active release.
        release = ReleaseUnderTest(manifest, payload["generation"], payloads)
        resolver = self._resolver_over(release)
        for slot, arm in targets:
            set_bytes = payloads.get(slot["goldenSet"]["contentHash"])
            text = payloads.get(slot["contentHash"])
            if set_bytes is None or text is None:
                self._log({"event": "golden_set_unavailable", "tag": slot["tag"], "arm": arm, "generation": payload["generation"]})
                continue
            golden_set = parse_golden_set(set_bytes, slot["goldenSet"])

            def open_run(_case_id: str, variables: Mapping[str, str], _repeat: int, fn: Callable[[], Any], slot: Mapping[str, Any] = slot, arm: str = arm) -> Any:
                return open_forced_run(self._runs, ForcedRunInput(release, resolver, {slot["tag"]: forced_pin(slot, arm, self._now_ms())}, variables), fn)

            report = run_golden_set(slot=slot, arm=arm, text=text.decode("utf-8"), golden_set=golden_set, invoke=invoke, concurrency=concurrency, delimiters=self._o.get("delimiters"), open_run=open_run)
            # One goldenPass per case on the arm's window: the rollout reads pass counts per arm; nothing else leaves the host.
            outcome_run_minute = iso_ms((self._now_ms() // 60_000) * 60_000)
            for result in report.results:
                self.spool.outcomes(tag=slot["tag"], artifact_id=slot["artifactId"], version_id=slot["versionId"], arm=arm, model=slot["model"], outcomes={"goldenPass": result.ok}, at_ms=self._now_ms(), outcome_run_minute=outcome_run_minute)
            self._log({"event": "golden_set_run", "generation": payload["generation"], "tag": slot["tag"], "arm": arm, "setId": golden_set["setId"], "cases": report.cases, "passed": report.passed, "minPassBps": report.min_pass_bps, "repeats": report.repeats, "met": report.meets_threshold})
            reports.append(report)
        self._last_golden = {"generation": payload["generation"], "met": golden_reports_meet(reports), "reports": [r.summary() for r in reports]}
        return reports

    def _forced_input(self, force: Mapping[str, str], variables: Optional[Mapping[str, Any]]) -> ForcedRunInput:
        """Internal (AIR-2227, ``testing(ap).run`` only): a forced run's input, each version pinned for its slot by the staged
        release, else the active one (the slot, a variant pin or an arm override); else ``ForceVersionUnknownError``."""
        staged = None
        if self._store is not None and self._store.state.get("staged") and self._staged_manifest is not None:
            staged = self._store.load(self._store.state["staged"], **self._verify_options(self._now_iso()))
        releases = [release for release in (staged, self._active) if release is not None]
        for release in releases:
            forced = {tag: forced_resolved(release.manifest["payload"], tag, version_id, self._now_ms()) for tag, version_id in force.items()}
            if all(resolved is not None for resolved in forced.values()):
                return ForcedRunInput(release, self._resolver_over(release), forced, variables)  # type: ignore[arg-type]
        missing = next(((tag, version_id) for tag, version_id in force.items() if not any(forced_resolved(r.manifest["payload"], tag, version_id, 0) for r in releases)), next(iter(force.items()), ("", "")))
        raise ForceVersionUnknownError(*missing)

    def _forced_run(self, force: Mapping[str, str], variables: Optional[Mapping[str, Any]], fn: Callable[[], Any]) -> Any:
        """Internal (AIR-2227): ``testing(ap).run``'s door. No production entry point calls it."""
        return open_forced_run(self._runs, self._forced_input(force, variables), fn)

    async def _forced_run_async(self, force: Mapping[str, str], variables: Optional[Mapping[str, Any]], fn: Callable[[], Any]) -> Any:
        """Internal (AIR-2227): ``testing(ap).arun``'s door."""
        return await open_forced_run_async(self._runs, self._forced_input(force, variables), fn)

    def _forced_release_of(self, run_ref: str) -> Any:
        """Internal (AIR-2227): the release a forced run's reference was served from (a golden case's, or
        ``testing(ap).run``'s), else None: what a judge grades it against."""
        return self._runs._forced_release_of(run_ref)

    def _forced_step_ref(self, run_ref: str, forced: Any) -> str:
        """Internal (AIR-2227): a workflow step's reference re-minted under a forced run's id, with the forced mark (the
        run's own when it cannot be)."""
        facts = parse_run_ref(run_ref, self._run_ref_keys)
        if facts is None:
            return forced.run_ref
        return mint_run_ref(replace(facts, run_id=forced.run_id, extra=(*facts.extra, dict(FORCED_RUN_MARK))), self._run_ref_key)

    def _is_forced_run(self, run_ref: str) -> bool:
        """Internal (AIR-2227): a forced run's reference, by its mark (every reference a forced run hands out carries it): nothing files against it."""
        return is_forced_run_ref(parse_run_ref(run_ref, self._run_ref_keys))

    def _resolver_over(self, release: Any) -> ReleaseResolver:
        """A resolver over a release this host is not serving (one under test), with this agent's keys, clock and tags."""
        return ReleaseResolver(release=release, run_ref_key=self._run_ref_key, tags=lambda: self._audience_tags, agent_id=self._o["agent_id"], target=self._o["target"], instance_id=self._own_instance_id, now_ms=self._now_ms, delimiters=self._o.get("delimiters"), on_variant_rules_overlap=lambda tag: self._log_variant_rules_overlap(release.generation, tag))

    def _log_variant_rules_overlap(self, generation: int, tag: str) -> None:
        """0.4.8: a release whose rules on one slot overlap (a writer's bug) is served the slot's own pin; say so once per
        distinct ``{tag, generation}``, not once per run (``OnceLog``, capped)."""
        if self._once_logged.first((generation, tag)):
            self._log({"event": "variant_rules_overlap", "tag": tag, "generation": generation})

    def judge(self, run_ref: str, output: str, rubric: Union[Sequence[str], JudgeRubric, str], invoke: Callable[[str], str]) -> JudgeResult:
        """T34: a rubric on the customer's own model, reporting only the score. ``rubric`` is one of:

        - a criteria list (a list or tuple): 1 to 7 strings of 1 to 300 UTF-16 code units, not blank, without control or
          format characters, graded in order with the protection lens after them (``rubric_from_list``; a list out of
          bounds raises);
        - a ``JudgeRubric``, graded exactly as given: no protection lens unless it carries ``protection``;
        - a template, ``"protection"`` or ``"helpfulness"``;
        - ``"prompt"``: the list items under the ``## Success criteria`` heading of the prompt the run rendered (a forced
          or golden run's: the version under test's), markers stripped, at most 7 of at most 300 UTF-16 code units each
          (more is cut, not refused), with the protection lens after them. It grades each arm against its own prompt's
          criteria, so to compare arms pass one fixed list.

        ``invoke`` receives the judge prompt and returns the reply. Grade one finished run: its ``run_ref`` and its final
        answer, once. The score lands as ``judgeScore`` on the run's arm window, a failed protection criterion as
        ``flagged`` (a forced or golden run's reference files nothing: the result is still returned); the output, the
        rubric text and the reply never reach the spool. An unknown rubric name, or a list out of bounds, raises
        ``TypeError`` before the model is asked."""
        if isinstance(rubric, JudgeRubric):
            resolved = rubric
        elif rubric == "prompt":
            resolved = self._prompt_rubric_for(run_ref)
        elif isinstance(rubric, str) and rubric in JUDGE_RUBRICS:
            resolved = JUDGE_RUBRICS[rubric]
        elif isinstance(rubric, Sequence) and not isinstance(rubric, (str, bytes)):
            resolved = rubric_from_list(rubric)
        else:
            shown = json.dumps(rubric, ensure_ascii=False) if isinstance(rubric, str) else "(not a string)"
            raise TypeError(f'judge: unknown rubric {shown}: pass a criteria list, a JudgeRubric, or "protection", "helpfulness" or "prompt"')
        reply = invoke(judge_prompt(resolved, output))
        result = parse_judge_reply(reply, resolved)
        forced = self._is_forced_run(run_ref)
        filed = not forced and self.feedback(run_ref, judge_signals_of(result))
        self._log({"event": "judged", "rubric": resolved.name, "criteria": len(resolved.criteria), "score": result.score, "flagged": result.flagged, "filed": filed, **({"notFiled": "forced_run"} if forced else {})})
        return result

    def _first_entry(self, run_ref: str) -> Optional[Mapping[str, Any]]:
        """The first slot a run reference names. None for a forged token, or one with no entries."""
        facts = parse_run_ref(run_ref, self._run_ref_keys)
        return facts.entries[0] if facts and facts.entries else None

    def _prompt_rubric_for(self, run_ref: str) -> JudgeRubric:
        """The criteria of the ``## Success criteria`` section of the prompt the run rendered: a forced run's from its
        release under test, else the active release's. A forced run whose release under test is no longer held (evicted
        from the bounded registry) has no criteria, never the active release's, logged as ``judge_prompt_unavailable``."""
        entry = self._first_entry(run_ref)
        forced = self._forced_release_of(run_ref)
        is_forced = self._is_forced_run(run_ref)
        if forced is None and is_forced:
            self._log({"event": "judge_prompt_unavailable", "reason": "forced_release_gone"})
        release = forced if forced is not None else (None if is_forced else self._active)
        payload = release.manifest["payload"] if release else None
        slot = self._slot_on(payload, entry["tag"], entry["arm"], version_id=entry.get("versionId")) if entry and payload else None
        text = release.payloads.get(slot["contentHash"]) if (slot and release) else None
        criteria = rubric_from_prompt(text.decode("utf-8")) if text else []
        return JudgeRubric(name="prompt", criteria=tuple(criteria), protection=JUDGE_RUBRICS["protection"].criteria)

    def feedback(self, run_ref: str, signals: Optional[Union[RunRating, Mapping[str, Any]]] = None, /, *, model: Optional[str] = None, slot: Optional[str] = None, **kwargs: Any) -> bool:
        """File bounded quality signals against a run. With no ``slot``, they file once per entry of the reference, each
        on that entry's own version, arm and minute; with ``slot``, on that entry only, and False when the run did not
        use it. ``model=`` names the provider model that actually answered when it overrode the slot, so on a reference
        with several entries it needs ``slot``. ``RunRating`` is how an end user rates a run, ``{"thumbs": "up"}`` or
        ``"down"``; any other catalogue signal rides in the same mapping. A star ``rating``, a value out of range, or free
        text is refused and logged by name only, never by value."""
        if not isinstance(run_ref, str):
            return False
        facts = parse_run_ref(run_ref, self._run_ref_keys)
        if facts is None or not facts.entries:
            return False
        if is_forced_run_ref(facts):  # AIR-2227: a forced (golden or testing) run is not a run: nothing files against it, on any instance
            self._log({"event": "feedback_rejected", "rejected": {"runRef": "forced_run"}})
            return False
        entries = list(facts.entries) if slot is None else [entry for entry in facts.entries if entry["tag"] == slot]
        if not entries:
            return False
        if model is not None and (not isinstance(model, str) or not 1 <= len(model) <= 128 or re.search(r"[\x00-\x1f\x7f]", model)):
            self._log({"event": "feedback_rejected", "rejected": {"model": "invalid_model"}})
            return False
        if model is not None and len(entries) > 1:
            self._log({"event": "feedback_rejected", "rejected": {"model": "slot_required"}})
            return False
        normalized = normalize_feedback({**(signals or {}), **kwargs})
        if normalized.rejected:
            self._log({"event": "feedback_rejected", "rejected": normalized.rejected})
        if not normalized.accepted:
            return False
        # Feedback rides on each run window: same dimension set, no extra count (the run was already counted).
        for entry in entries:
            self.spool.outcomes(tag=entry["tag"], artifact_id=entry["artifactId"], version_id=entry["versionId"], arm=entry["arm"], model=model or entry["model"], outcomes=normalized.outcomes, at_ms=self._now_ms(), audience_ids=entry.get("audienceIds"), outcome_run_minute=entry["runMinute"])
        return True

    def report_run(self, run_ref: str, *, input_tokens: Optional[int] = None, cached_input_tokens: Optional[int] = None, output_tokens: Optional[int] = None, error: Any = None, latency_ms: Optional[float] = None, model: Optional[str] = None, slot: Optional[str] = None) -> bool:
        """What a separate step reports for a prompt rendered earlier, by its ``run_ref``: TypeScript's ``ap.reportRun``,
        the same rules (AIR-2233 parity). Counts and a class only, no prompt, output or error message is ever written.
        ``input_tokens`` counts cached ones too, ``cached_input_tokens`` says how many; with ``output_tokens`` as well,
        the usage is ``reported``. ``error`` is an error class by name, else classified like a thrown error.
        ``latency_ms`` defaults to the time since the render minute. ``model`` names the provider model that answered
        when it was another; ``slot``, the entry when the reference names several. One one-call run on the entry's
        own version, arm and minute; False, with one log, when the report is refused."""
        def refuse(reason: str) -> bool:
            self._log({"event": "run_report_rejected", "reason": reason})
            return False

        fields: dict[str, Any] = {"inputTokens": input_tokens, "cachedInputTokens": cached_input_tokens, "outputTokens": output_tokens, "error": error, "latencyMs": latency_ms, "model": model, "slot": slot}
        if not isinstance(run_ref, str):
            return refuse("invalid_input")
        facts = parse_run_ref(run_ref, self._run_ref_keys)
        if facts is None or not facts.entries:
            return refuse("run_ref_invalid")
        if is_forced_run_ref(facts):  # AIR-2227: a forced run is never counted
            return refuse("forced_run")
        entries = list(facts.entries) if fields.get("slot") is None else [e for e in facts.entries if e["tag"] == fields["slot"]]
        if not entries:
            return refuse("slot_not_in_run")
        # Usage belongs to one model step, and one step ran one slot: it is never split across a reference's entries.
        if len(entries) > 1:
            return refuse("slot_required")
        entry = entries[0]
        model = fields.get("model") if fields.get("model") is not None else entry["model"]
        if not isinstance(model, str) or not 1 <= len(model) <= 128 or re.search(r"[\x00-\x1f\x7f]", model):
            return refuse("invalid_model")

        def is_count(value: Any) -> bool:
            return isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= 2**53 - 1

        for name in ("inputTokens", "cachedInputTokens", "outputTokens"):
            if fields.get(name) is not None and not is_count(fields[name]):
                return refuse(f"invalid_{name}")
        latency = fields.get("latencyMs")
        if latency is not None and not (isinstance(latency, (int, float)) and not isinstance(latency, bool) and math.isfinite(latency) and latency >= 0):
            return refuse("invalid_latencyMs")
        cached = fields.get("cachedInputTokens") or 0
        if fields.get("inputTokens") is not None and cached > fields["inputTokens"]:
            return refuse("invalid_cachedInputTokens")
        # ``reported`` needs both sides: half a usage would read as a cheap run on the gate's tokens per run.
        reported = fields.get("inputTokens") is not None and fields.get("outputTokens") is not None
        failed = error is not None and error is not False and error != ""
        error_class = None if not failed else (error if isinstance(error, str) and error in ERROR_CLASSES else classify_error({"message": error} if isinstance(error, str) else error))
        now = self._now_ms()
        try:
            self.spool.observe(Observation(
                tag=entry["tag"], artifact_id=entry["artifactId"], version_id=entry["versionId"], arm=entry["arm"], model=model,
                audience_ids=tuple(entry["audienceIds"]) if "audienceIds" in entry else None, run_minute=entry["runMinute"],
                status="error" if error_class else "ok", error_class=error_class,
                # The reference keeps its render minute and no finer time, so with no measured duration this is an upper bound.
                latency_ms=latency if latency is not None else max(0, now - instant(entry["runMinute"])),
                tokens={"input": fields["inputTokens"] - cached, "cachedInput": cached, "output": fields["outputTokens"]} if reported else None,
                usage_source="reported" if reported else "unavailable",
            ), now)
        except Exception as error_:  # noqa: BLE001 — telemetry never fails the caller
            self._log({"event": "observation_dropped", "reason": str(error_)})
            return False
        return True

    def explain(self, run_ref: str) -> Optional[list[Mapping[str, Any]]]:
        """Why a run got the versions it did: the reference's entries, or None when it does not verify. Reads no release, writes nothing."""
        if not isinstance(run_ref, str):
            return None
        facts = parse_run_ref(run_ref, self._run_ref_keys)
        return [dict(entry) for entry in facts.entries] if facts is not None else None

    # ------------------------------------------------------------------ runs

    def open_run(self, input: Optional[RunInput] = None, /, **fields: Any) -> RunSession:
        """Open a run, or get the live one named by ``resume``: its slots stay on one version, and it counts once.
        ``fields`` are ``RunInput``'s: ``subject``, ``conversation_id``, ``tags``, ``variables``, ``resume``, ``run_split_id``."""
        return self._runs.open(input if input is not None else RunInput(**fields))

    def _find_run(self, run_ref: str) -> Optional[RunSession]:
        """Internal (the adapter contract's ``_find_run``): the live run a verified reference names; never opens one."""
        return self._runs._find_live(run_ref)

    def current_run(self) -> Optional[RunSession]:
        """The run this context is inside, if any, and only this agent's. A worker thread sees it when run in ``contextvars.copy_context()``."""
        return self._runs.current()

    def with_run(self, run: RunSession) -> RunScope:
        """``with ap.with_run(run):`` (or ``async with``): the run is current inside the block, and a long tool there never looks idle to the sweep."""
        return self._runs.with_run(run)  # type: ignore[arg-type]

    def run(self, input: Optional[RunInput] = None, /, **fields: Any) -> Run:
        """One request as one run: ``with ap.run(subject=user_id) as run:`` or ``async with``. It ends when the block
        does, with the class of an exception that leaves it; the exception is not swallowed."""
        return self._runs.run(input if input is not None else RunInput(**fields))

    def log(self, event: Mapping[str, Any]) -> None:
        """A line through this agent's logger, for an adapter. Never put a value, prompt or output in it."""
        self._log(dict(event))

    def _count_passthrough(self, reason: str) -> None:
        with self._passthrough_lock:
            self._passthrough_counts[reason] = self._passthrough_counts.get(reason, 0) + 1

    def _passthrough_snapshot(self) -> dict[str, int]:
        with self._passthrough_lock:
            return dict(self._passthrough_counts)

    # ------------------------------------------------------------------ status

    def healthz(self) -> dict[str, Any]:
        """S14: the in-process healthz — the rules of ``healthz_of`` over this process's own status. Never raises."""
        directory = callable(getattr(self._sink, "depth", None)) and not callable(getattr(self._sink, "drain", None))
        budget = (self._telemetry.spool_budget_bytes or 100 * 1024 * 1024) if directory else None
        return healthz_of(self.status(), spool_budget_bytes=budget, now_ms=self._now_ms())

    def healthz_response(self) -> tuple[int, dict[str, str], str]:
        """S14: ``(status_code, headers, body)`` for a ``GET /healthz`` handler in any framework."""
        return healthz_response(self.healthz())

    def status(self) -> AgentStatus:
        state = self._store.state if self._store else None
        manifest = self._active.manifest["payload"] if self._active else None
        lease_expires_at = self._lease_expires_at()
        depth_of = getattr(self._sink, "depth", None)
        depth = depth_of() if callable(depth_of) else {"segments": 0, "bytes": 0}
        if self._staged_manifest is not None:
            apply_state = "awaiting_unlock"
        elif self._last_refusal:
            apply_state = "refused"
        elif self._source == "vendored_bundle":
            apply_state = "vendored_fallback"
        else:
            apply_state = "active"
        governing = self._window_in_force(self._staged_manifest or (self._active.manifest if self._active else None))
        window = None
        if governing:
            ws = window_state(governing[1], self._now_ms())
            window = {"source": governing[0], "open": ws.open, "opens_at": iso_ms(ws.opens_at_ms), "closes_at": iso_ms(ws.closes_at_ms)}
        return AgentStatus(
            instance_id=self._own_instance_id,
            generation=self._active.generation if self._active else 0,
            staged_generation=self._staged_manifest["payload"]["generation"] if self._staged_manifest else None,
            apply_state=apply_state,
            last_refusal=self._last_refusal,
            storage_protection=self._store.storage_protection if self._store else "custom",
            signing_key_id=self._active.signing_key_id if self._active else None,
            lease_expires_at=lease_expires_at,
            lease_expired=instant(lease_expires_at) <= self._now_ms() if lease_expires_at else False,
            last_contact_at=None if self._last_contact_ms is None else iso_ms(self._last_contact_ms),
            forced_downgrade=bool(state and state.get("forcedDowngrade") is True),
            disabled=self._disabled_now(),
            unlock_requests=[{k: d[k] for k in ("releaseDigest", "requestedBy", "requestedAt", "expiresAt", "note") if k in d} for d in self._open_unlock_requests(manifest or (self._staged_manifest["payload"] if self._staged_manifest else None))],
            window=window,
            heartbeat={
                "last_at": None if self._last_heartbeat_ms is None else iso_ms(self._last_heartbeat_ms),
                "next_at": None if self._next_heartbeat_ms is None or not self._heartbeat_timer.armed else iso_ms(self._next_heartbeat_ms),
                "interval_seconds": self._heartbeat_interval_seconds,
                "last_refusal": self._last_heartbeat_refusal,
                "consecutive_failures": self._heartbeat_failures,
                "key_refused": self._heartbeat_key_refused,
            },
            spool={"depth_segments": depth["segments"], "depth_bytes": depth["bytes"]},
            source=self._source,
            last_sync_at=None if self._last_sync_ms is None else iso_ms(self._last_sync_ms),
            last_sync_outcome=self._last_sync_outcome,
            consecutive_sync_failures=self._consecutive_sync_failures,
            next_sync_at=None if self._next_sync_ms is None or not self._timer.armed else iso_ms(self._next_sync_ms),
            golden=self._last_golden,
            root_refusal=dict(self._root_refusal) if self._root_refusal else None,
            root_days_left=root_days_left(self._trusted_root, self._now_iso()),
            grace_days_left=self._grace_days_left(self._now_iso()),
            apply_policy=self._effective_apply_policy(),
            upload=self._uploader.status() if self._uploader is not None else None,
            telemetry=self._telemetry_placement(),
            ramp=self._ramp_status(manifest),
            ramps=self._ramp_statuses(manifest),
            variables=self._variables_status(),
            datastore=(self._datastore_status or {"region": self._o["datastore"].region, "last_hydrate_at": None, "last_outcome": None, "newest_generation": 0, "rows_from": None, "rollback": None}) if self._o.get("datastore") is not None else None,
        )

    @property
    def generation(self) -> int:
        return self._active.generation if self._active else 0

    @property
    def manifest(self) -> Optional[Mapping[str, Any]]:
        return self._active.manifest if self._active else None

    @property
    def trusted_root_key_ids(self) -> list[str]:
        return list(self._trusted_root["signed"]["keys"].keys())

    @property
    def instance_id(self) -> str:
        """The runtime's own random id — this process's, fresh at every start (S6); never a hostname, never the store's."""
        return self._own_instance_id

    @staticmethod
    def thumbprint(jwk: Mapping[str, Any]) -> str:
        return key_thumbprint(jwk)

    @staticmethod
    def new_instance_id() -> str:
        return random_id()

    def drain_memory_sink(self) -> list[dict[str, Any]]:
        """The memory sink's rows on serverless hosts (the host's uploader takes them at invocation end); a ``dropped`` row closes an over-budget invocation."""
        drain = getattr(self._sink, "drain", None)
        return drain(self._now_ms()) if callable(drain) else []

    def refusal_row(self, *, at: str, reason: str, generation: int, tag: Optional[str]) -> None:
        self.spool.refusal(at=at, reason=reason, generation=generation, tag=tag, at_ms=self._now_ms())

    def stop(self) -> None:
        """Stop timers and uploads, and close the spool."""
        self._stopped = True
        self._timer.cancel()
        self._window_timer.cancel()
        self._spool_timer.cancel()
        with self._heartbeat_timer_lock:
            self._heartbeat_timer.cancel()
        self._datastore_timer.cancel()
        self._datastore_retry_timer.cancel()
        # AIR-2261: the uploader's timer first. A pass in flight cannot see a segment closed after it listed the folder: the
        # drain below waits for it and lists the folder again, inside the bound (AIR-2677), so it never holds stop(). With
        # no drain (no bound, or upload off) stop() waits for that pass here, as TypeScript's does, before the client closes.
        with self._placing:
            uploader = self._uploader
            if uploader is not None:
                uploader.stop(wait=self._stop_bound_ms() <= 0)
        # A pass or a heartbeat in flight finishes first.
        with self._heartbeat_lock:
            pass
        with self._sync_lock:
            pass
        # Open runs end by the idle rule before the windows close, so their rows are in them.
        self._runs.end_all()
        self.spool.close_windows(self._now_ms())
        self._last_upload(uploader)
        # AIR-2677: never silent. What stop() could not send waits in the spool, each segment beside its manifest. Counted once
        # the drain has settled or been abandoned at the bound; an abandoned drain ships nothing after its deadline, and a
        # segment leaves the spool only on its ack, so a POST still finishing is counted (an overcount at worst, never an
        # undercount). stop() never raises: a spool it cannot list counts none.
        left = 0
        if uploader is not None:
            try:
                left = uploader.depth()["segments"]
            except Exception:  # noqa: BLE001 — the listing failed; the segments, if any, are still on disk for the next start
                pass
        if left > 0:
            self._log({"event": "stop_upload_left", "segments": left})
        if self._client is not None:
            self._client.close()

    def _stop_bound_ms(self) -> float:
        """The bound on the upload at ``stop()``: ``telemetry.stop_upload_timeout_ms`` (default 2000); 0 when upload is off."""
        if not self._telemetry.upload:
            return 0.0
        return 2000.0 if self._telemetry.stop_upload_timeout_ms is None else float(self._telemetry.stop_upload_timeout_ms)

    def _last_upload(self, uploader: Optional[SpoolUploader]) -> None:
        """AIR-2261: a short-lived process's last runs go out before ``stop()`` returns, not at the next start. One pass on a
        daemon thread, joined for at most ``telemetry.stop_upload_timeout_ms`` (default 2000, ``0`` skips): a pass still
        running then cannot hold the interpreter's exit, and what it did not send stays. AIR-2677: the uploader's drain, so a
        backoff from a failed upload before the stop, or one segment failing in it, never keeps the others from going; its
        deadline is the bound's, so a drain abandoned there ships nothing more. Never raises."""
        bound_ms = self._stop_bound_ms()
        if not bound_ms > 0:
            return
        deadline = time.monotonic() + bound_ms / 1000
        work: Optional[Callable[[], bool]] = None
        # A directory sink with no uploader of its own (a daemon's folder, or an on_invoke host's) is not this process's to ship.
        if uploader is not None:
            work = lambda: uploader.drain(deadline=deadline).held  # noqa: E731
        elif self._directory_sink is None and self._client is not None and callable(getattr(self._sink, "drain", None)):
            work = lambda: self.flush_telemetry().get("status") == "held"  # noqa: E731
        if work is None:
            return
        held: list[bool] = []

        def run() -> None:
            try:
                held.append(work())
            except Exception:  # noqa: BLE001 — both passes never raise; this is belt and braces on a thread nobody joins past the bound
                held.append(True)

        thread = threading.Thread(target=run, name="airprompter-stop-upload", daemon=True)
        thread.start()
        thread.join(bound_ms / 1000)
        if thread.is_alive():
            self._log({"event": "stop_upload_bounded", "boundMs": bound_ms})
        elif held and held[0]:
            self._log({"event": "stop_upload_held"})

    def __enter__(self) -> "AirPrompterAgent":
        return self

    def __exit__(self, *exc: Any) -> None:
        self.stop()
