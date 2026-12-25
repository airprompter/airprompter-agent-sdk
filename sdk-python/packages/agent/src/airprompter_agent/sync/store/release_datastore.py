"""The release datastore (T40): the customer's own database, bucket or config service as the fleet's copy of what
AirPrompter sealed. The SDK owns no connection: the application hands in a ``ReleaseDatastore`` — a DAO over its
Postgres table, its DynamoDB item, its Redis hash — and the puller writes through it (``pull_to_datastore``) while
every runtime hydrates from it (``AirPrompterAgent.start(datastore=...)``, ``ap.hydrate()``).

A row holds the sealed ``.apbundle`` — ciphertext to the fleet's distribution key, signed end to end — so the
datastore is a carrier, never a root of trust: a runtime verifies every row through the same chain as OTA before a
byte is served. Beside it the row keeps a content-free ``rollout`` summary (the arms, their dial-up percentages and
ramp steps, the disabled scopes) for the customer's own queries; hydration never reads it — the signed manifest inside
the bundle is what serves, so a ramp keeps walking on each host's clock exactly as signed.

Two things live only here, because they are the fleet's and not the control plane's: the ROLLBACK in force
(``ReleaseControl``: serve an older row, held until the fleet moves past the generation it stepped down from), and the
REGION: every row and control is keyed by ``(organizationId, agentId, target, region)``. A region with rows of its own
serves them; one with none reads the global rows (``region=None``). A rollback set for a region binds that region
only; one set globally binds every region without one of its own. The same rules as ``releaseDatastore.ts``.

Most applications never implement ``ReleaseDatastore`` themselves: ``kv_release_datastore(kv)`` implements it over a
``KvStore`` (four operations; ``airprompter-datastore-s3``, ``-postgres``, ``-redis``, ``-azure-blob`` and ``-gcs`` ship
five) in the shared
format of ``protocol/datastore-format.md``, so a Python puller and a TypeScript runtime read each other's rows.

Example::

    from airprompter_datastore_postgres import postgres_kv_store
    releases = kv_release_datastore(postgres_kv_store(connection=psycopg.connect(url, autocommit=True)))
    pull_to_datastore(datastore=releases, region="eu-west-1", client=client, scope=scope, trusted_root=root,
                      fetch_root=fetch_root, now=now_iso, distribution_public_key=fleet_public_raw)
    ap = AirPrompterAgent.start(..., distribution_key=fleet_key, datastore={"store": releases, "region": "eu-west-1"})
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Mapping, Optional, Protocol

from airprompter_agent.core import servable_experiments

from ..sync.pull_bundle import PullEdgeState
from .datastore_records import DatastoreRecordError, datastore_keys, decode_datastore_record, encode_datastore_record, generation_of_release_key
from .kv_store import KvStore, MemoryKvStore


@dataclass(frozen=True)
class ReleaseKey:
    """Where a row lives: the signed scope, and the region the customer deploys to (``None``: every region without its own)."""

    organization_id: str
    agent_id: str
    target: str
    region: Optional[str] = None

    def global_key(self) -> "ReleaseKey":
        return ReleaseKey(self.organization_id, self.agent_id, self.target, None)


@dataclass
class StoredReleaseRow:
    """One generation as the datastore carries it. ``bundle`` is the ``.apbundle`` as JSON text; ``rollout`` the
    content-free summary (``rollout_of``) — for queries, never for serving."""

    generation: int
    release_digest: str
    bundle: str
    created_at: str
    not_after: str
    rollout: dict[str, Any] = field(default_factory=dict)


@dataclass
class ReleaseControl:
    """The fleet's rollback in force: serve ``generation`` while the newest row is at or below ``held_back_below``."""

    generation: int
    held_back_below: int
    set_at: str
    reason: Optional[str] = None
    set_by: Optional[str] = None


#: ``set_control``'s "no expectation": write whatever the control is now.
UNSET: Any = object()


@dataclass(frozen=True)
class DisablesRecord:
    """0.4.6 (AIR-2632): the signed manifest of the newest generation the puller verified and could not carry
    (a payload missing, a payload refused), whose disables stand fleet-wide. A carrier like every row: each reader
    re-verifies the manifest against its own pinned root and scope and takes its disables only; a reader that has
    staged a release at or above ``generation`` ignores it. Never deleted to lift."""

    generation: int
    manifest: dict[str, Any]
    recorded_at: str
    #: Why the puller could not carry it (``payload_missing``, a refusal code); for operators, never read when serving.
    reason: Optional[str] = None


class ReleaseDatastore(Protocol):
    """What the puller writes and every runtime reads. Every method may raise (the datastore is down): the puller
    reports it, a runtime keeps serving what it holds. No method needs a transaction: the puller writes the row
    (``put_release``), then the edge state (``put_edge``) — never the edge before its row. A row is immutable once
    written. ``set_control`` with ``expected`` (what the caller read, ``None`` for none) writes only if the control is
    still that and answers ``False`` when another operator changed it first. ``prune(key, keep)`` is optional."""

    def latest(self, key: ReleaseKey) -> Optional[StoredReleaseRow]: ...
    def get(self, key: ReleaseKey, generation: int) -> Optional[StoredReleaseRow]: ...
    def generations(self, key: ReleaseKey) -> list[int]: ...
    def put_release(self, key: ReleaseKey, row: StoredReleaseRow) -> None: ...
    def edge(self, key: ReleaseKey) -> Optional[PullEdgeState]: ...
    def put_edge(self, key: ReleaseKey, edge: PullEdgeState) -> None: ...
    def control(self, key: ReleaseKey) -> Optional[ReleaseControl]: ...
    def set_control(self, key: ReleaseKey, control: Optional[ReleaseControl], expected: Any = UNSET) -> bool: ...


def rollout_of(manifest: Mapping[str, Any]) -> dict[str, Any]:
    """The rollout summary of a manifest — what the signed payload says, copied as data (camelCase, as the TS SDK writes it).
    A puller carries releases it cannot read (a ``requiredCapabilities`` it lacks skips M13–M15), so the summary takes only
    what it can read as the ``datastore-record`` schema says it: an experiment whose arms or ramp are another shape, and a
    directive that is not an object, are left out. A summary that raised stranded the fleet's datastore on its last row
    (AIR-2610)."""
    payload = manifest["payload"]
    experiments = [summary for summary in (_rollout_experiment_of(experiment) for experiment in servable_experiments(payload)) if summary is not None]
    disabled: dict[str, Any] = {"agent": False, "slots": [], "arms": []}
    directives = payload.get("directives")
    for directive in directives if isinstance(directives, list) else []:
        if not isinstance(directive, Mapping) or directive.get("kind") != "disable":
            continue
        if directive.get("scope") == "agent":
            disabled["agent"] = True
        elif directive.get("scope") == "slot" and isinstance(directive.get("tag"), str) and directive["tag"]:
            disabled["slots"].append(directive["tag"])
        elif directive.get("scope") == "arm" and isinstance(directive.get("arm"), str) and directive["arm"]:
            disabled["arms"].append({"arm": directive["arm"], "experimentId": directive["experimentId"] if isinstance(directive.get("experimentId"), str) else None})
    return {"applyPolicy": payload.get("applyPolicy"), "experiments": experiments, "disabled": disabled}


def _is_weight(value: Any) -> bool:
    """A whole number of basis points, read as JavaScript reads it: ``10000.0`` is ``10000``."""
    return isinstance(value, (int, float)) and not isinstance(value, bool) and float(value).is_integer() and 0 <= value <= 10_000


def _rollout_experiment_of(experiment: Any) -> Optional[dict[str, Any]]:
    """One experiment as the summary records it, or ``None`` when any part of it is a shape this reader cannot read."""
    if not isinstance(experiment, Mapping) or not isinstance(experiment.get("experimentId"), str) or not experiment["experimentId"] or not isinstance(experiment.get("tag"), str):
        return None
    arms = experiment.get("arms")
    if not isinstance(arms, list) or not all(isinstance(arm, Mapping) and isinstance(arm.get("arm"), str) and arm["arm"] and _is_weight(arm.get("weightBps")) for arm in arms):
        return None
    ramp = experiment.get("ramp")
    ramp = [] if ramp is None else ramp
    if not isinstance(ramp, list) or not all(isinstance(step, Mapping) and isinstance(step.get("notBefore"), str) and isinstance(step.get("weightBps"), list) and all(_is_weight(w) for w in step["weightBps"]) for step in ramp):
        return None
    return {
        "experimentId": experiment["experimentId"],
        "tag": experiment["tag"],
        "arms": [{"arm": arm["arm"], "weightBps": int(arm["weightBps"])} for arm in arms],
        "ramp": [{"notBefore": step["notBefore"], "weightBps": [int(w) for w in step["weightBps"]]} for step in ramp],
    }


@dataclass
class HydrationPlan:
    """What a runtime should serve: the row, the newest generation held, the rollback in force (with its scope) and
    where the rows came from."""

    row: Optional[StoredReleaseRow]
    newest: int
    control: Optional[ReleaseControl] = None
    control_scope: Optional[str] = None  # "region" | "global"
    rows_from: Optional[str] = None  # "region" | "global"
    missing_rollback_generation: Optional[int] = None
    #: 0.4.2: the edge state beside the rows served (its ``holds`` and ``holds_fetched_at`` are a hold read); None when
    #: there is none or it could not be read — a datastore whose edge record is unreadable still serves its rows.
    edge: Optional[PullEdgeState] = None
    #: AIR-2632: the shared disables record beside the rows (the region's own, else the global one), unverified: the
    #: runtime checks its signature before a disable applies. None when there is none, the datastore keeps none, or it
    #: could not be read (``disables_unreadable`` says why) — rows still serve.
    disables: Optional[DisablesRecord] = None
    disables_unreadable: Optional[str] = None


def _read_disables(datastore: ReleaseDatastore, keys: list[ReleaseKey]) -> dict[str, Any]:
    """AIR-2632: the newest disables record under ``keys`` (the rows' own key; with no rows, the region's and the global
    one). A record that cannot be read never blocks the rows."""
    reader = getattr(datastore, "disables", None)
    if reader is None:
        return {}
    try:
        newest = None
        for key in keys:
            record = reader(key)
            if record is not None and (newest is None or record.generation > newest.generation):
                newest = record
        return {"disables": newest} if newest is not None else {}
    except Exception as error:  # noqa: BLE001 — the rows still serve; the runtime's own floor holds
        return {"disables_unreadable": str(error)[:240]}


def _edge_or_none(datastore: ReleaseDatastore, key: ReleaseKey) -> Optional[PullEdgeState]:
    try:
        return datastore.edge(key)
    except Exception:  # noqa: BLE001 — the rows still serve
        return None


def resolve_hydration(datastore: ReleaseDatastore, key: ReleaseKey) -> HydrationPlan:
    """Rows: the region's own when it has any, else the global ones. Rollback: the region's own control, else the
    global one — in force while the newest row is at or below its ``held_back_below``; a promotion past that ends it."""
    regional = key.region is not None
    rows_key, rows_from = key, ("region" if regional else "global")
    newest_row = datastore.latest(key)
    if newest_row is None and regional:
        rows_key, rows_from = key.global_key(), "global"
        newest_row = datastore.latest(rows_key)
    if newest_row is None:
        return HydrationPlan(row=None, newest=0, **_read_disables(datastore, [key, key.global_key()] if regional else [key]))
    edge = _edge_or_none(datastore, rows_key)
    # A region serving the global rows reads its own record too: its puller may have refused before writing any row.
    shared = _read_disables(datastore, [key, rows_key] if regional and rows_from == "global" else [rows_key])
    control, scope = datastore.control(key), ("region" if regional else "global")
    if control is None and regional:
        control, scope = datastore.control(key.global_key()), "global"
    if control is None or newest_row.generation > control.held_back_below:
        return HydrationPlan(row=newest_row, newest=newest_row.generation, rows_from=rows_from, edge=edge, **shared)
    if control.generation == newest_row.generation:
        return HydrationPlan(row=newest_row, newest=newest_row.generation, control=control, control_scope=scope, rows_from=rows_from, edge=edge, **shared)
    target = datastore.get(rows_key, control.generation)
    if target is None:
        return HydrationPlan(row=newest_row, newest=newest_row.generation, rows_from=rows_from, missing_rollback_generation=control.generation, edge=edge, **shared)
    return HydrationPlan(row=target, newest=newest_row.generation, control=control, control_scope=scope, rows_from=rows_from, edge=edge, **shared)


@dataclass
class DatastoreRollbackResult:
    ok: bool
    control: Optional[ReleaseControl] = None
    reason: Optional[str] = None  # "no_release" | "no_previous_release" | "generation_missing" | "not_a_rollback" | "conflict"


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def rollback_datastore(*, datastore: ReleaseDatastore, key: ReleaseKey, to_generation: Optional[int] = None, reason: Optional[str] = None, set_by: Optional[str] = None, now: Optional[str] = None) -> DatastoreRollbackResult:
    """Roll the fleet in ``key.region`` (or every region, with ``region=None``) back to an older row — one step down
    from what serves without ``to_generation``. Held until a generation above today's newest is promoted, or
    ``clear_datastore_rollback`` ends it. ``conflict`` when another operator changed this key's rollback meanwhile."""
    before = datastore.control(key)
    plan = resolve_hydration(datastore, key)
    if plan.row is None:
        return DatastoreRollbackResult(ok=False, reason="no_release")
    rows_key = key.global_key() if plan.rows_from == "global" else key
    held = sorted(datastore.generations(rows_key), reverse=True)
    serving = plan.row.generation
    target = to_generation if to_generation is not None else next((g for g in held if g < serving), None)
    if target is None:
        return DatastoreRollbackResult(ok=False, reason="no_previous_release")
    if target not in held:
        return DatastoreRollbackResult(ok=False, reason="generation_missing")
    if target >= plan.newest:
        return DatastoreRollbackResult(ok=False, reason="not_a_rollback")
    control = ReleaseControl(generation=target, held_back_below=plan.newest, set_at=now or _now_iso(), reason=reason, set_by=set_by)
    if not datastore.set_control(key, control, before):
        return DatastoreRollbackResult(ok=False, reason="conflict")
    return DatastoreRollbackResult(ok=True, control=control)


def clear_datastore_rollback(*, datastore: ReleaseDatastore, key: ReleaseKey) -> None:
    """End the rollback set for exactly this key: the newest row serves again on the next hydrate."""
    datastore.set_control(key, None)


def prune_datastore(*, datastore: ReleaseDatastore, key: ReleaseKey, keep: int) -> int:
    """Delete all but the newest ``keep`` rows for exactly this key (never the one a rollback names)."""
    if not isinstance(keep, int) or keep < 1:
        raise ValueError("keep must be a positive integer")
    prune = getattr(datastore, "prune", None)
    if prune is None:
        raise ValueError("this datastore does not prune")
    return int(prune(key, keep))


_MAX_CAS_ATTEMPTS = 8


def _row_of(record: Mapping[str, Any]) -> StoredReleaseRow:
    return StoredReleaseRow(generation=record["generation"], release_digest=record["releaseDigest"], bundle=json.dumps(record["bundle"]), created_at=record["createdAt"], not_after=record["notAfter"], rollout=record["rollout"])


def _control_of(record: Mapping[str, Any]) -> ReleaseControl:
    return ReleaseControl(generation=record["generation"], held_back_below=record["heldBackBelow"], set_at=record["setAt"], reason=record.get("reason"), set_by=record.get("setBy"))


def _control_fields(control: ReleaseControl) -> dict[str, Any]:
    return {"kind": "control", "generation": control.generation, "heldBackBelow": control.held_back_below, "setAt": control.set_at, "reason": control.reason, "setBy": control.set_by}


def _same_control(a: Optional[ReleaseControl], b: Optional[ReleaseControl]) -> bool:
    if a is None or b is None:
        return a is b
    return encode_datastore_record(_control_fields(a)) == encode_datastore_record(_control_fields(b))


class KvReleaseDatastore:
    """``ReleaseDatastore`` over any ``KvStore``, in the shared format (``protocol/datastore-format.md``): what one SDK
    writes, every other reads. Writes are ordered, never transactional: the release (``if_absent``), then
    ``latest.json`` moved forward only, then the edge state, never back past a later ``lastOriginAt``."""

    def __init__(self, kv: KvStore, prefix: str = "airprompter/") -> None:
        self.kv = kv
        self.prefix = prefix

    def _keys(self, key: ReleaseKey):
        return datastore_keys(self.prefix, key)

    def latest(self, key: ReleaseKey) -> Optional[StoredReleaseRow]:
        pointer = self.kv.get(self._keys(key).latest)
        if pointer is not None:
            row = self.get(key, decode_datastore_record(pointer.value, "latest")["generation"])
            if row is not None:
                return row
        # No pointer (a crash between the release and its pointer, or rows written by hand): the highest release.
        generations = self.generations(key)
        return self.get(key, generations[0]) if generations else None

    def get(self, key: ReleaseKey, generation: int) -> Optional[StoredReleaseRow]:
        entry = self.kv.get(self._keys(key).release(generation))
        return _row_of(decode_datastore_record(entry.value, "release", generation)) if entry is not None else None

    def generations(self, key: ReleaseKey) -> list[int]:
        keys = self._keys(key)
        found = {generation_of_release_key(keys.releases_prefix, name) for name in self.kv.list(keys.releases_prefix)}
        return sorted((g for g in found if g is not None), reverse=True)

    def put_release(self, key: ReleaseKey, row: StoredReleaseRow) -> None:
        keys = self._keys(key)
        text = encode_datastore_record({"kind": "release", "generation": row.generation, "releaseDigest": row.release_digest, "createdAt": row.created_at, "notAfter": row.not_after, "bundle": json.loads(row.bundle), "rollout": row.rollout})
        self.kv.put(keys.release(row.generation), text, if_absent=True)  # False: already held — immutable
        latest_text = encode_datastore_record({"kind": "latest", "generation": row.generation})
        for _ in range(_MAX_CAS_ATTEMPTS):
            current = self.kv.get(keys.latest)
            if current is not None and decode_datastore_record(current.value, "latest")["generation"] >= row.generation:
                return
            if self.kv.put(keys.latest, latest_text, **({"if_version": current.version} if current is not None else {"if_absent": True})):
                return
        raise RuntimeError(f"latest.json kept moving under {_MAX_CAS_ATTEMPTS} attempts to advance it to {row.generation}")

    def edge(self, key: ReleaseKey) -> Optional[PullEdgeState]:
        entry = self.kv.get(self._keys(key).edge)
        if entry is None:
            return None
        record = decode_datastore_record(entry.value, "edge")
        return PullEdgeState(record["pointerUrl"], record["pointerEtag"], record["manifestEtag"], record["lastOriginAt"], record.get("holds"), record.get("holdsFetchedAt"))

    def put_edge(self, key: ReleaseKey, edge: PullEdgeState) -> None:
        edge_key = self._keys(key).edge
        fields: dict[str, Any] = {"kind": "edge", "pointerUrl": edge.pointer_url, "pointerEtag": edge.pointer_etag, "manifestEtag": edge.manifest_etag, "lastOriginAt": edge.last_origin_at}
        if edge.holds is not None and edge.holds_fetched_at is not None:
            fields.update(holds=edge.holds, holdsFetchedAt=edge.holds_fetched_at)
        text = encode_datastore_record(fields)
        for _ in range(_MAX_CAS_ATTEMPTS):
            current = self.kv.get(edge_key)
            if current is not None:
                held = decode_datastore_record(current.value, "edge")
                # Another puller already recorded a later answer from the origin: this state is older, not newer. Holds read
                # later than the ones held still land on the same answer (a pointer poll reads holds without the origin).
                if (held["lastOriginAt"] or "") > (edge.last_origin_at or "") or current.value == text:
                    return
                if (held["lastOriginAt"] or "") == (edge.last_origin_at or "") and (held.get("holdsFetchedAt") or "") > (edge.holds_fetched_at or ""):
                    return
            if self.kv.put(edge_key, text, **({"if_version": current.version} if current is not None else {"if_absent": True})):
                return
        raise RuntimeError(f"edge.json kept moving under {_MAX_CAS_ATTEMPTS} attempts")

    def control(self, key: ReleaseKey) -> Optional[ReleaseControl]:
        entry = self.kv.get(self._keys(key).control)
        return _control_of(decode_datastore_record(entry.value, "control")) if entry is not None else None

    def set_control(self, key: ReleaseKey, control: Optional[ReleaseControl], expected: Any = UNSET) -> bool:
        control_key = self._keys(key).control
        current = self.kv.get(control_key)
        held = _control_of(decode_datastore_record(current.value, "control")) if current is not None else None
        if expected is not UNSET and not _same_control(held, expected):
            return False
        if control is None:
            if current is not None:
                self.kv.delete(control_key)
            return True
        text = encode_datastore_record(_control_fields(control))
        return self.kv.put(control_key, text, **({"if_version": current.version} if current is not None else {"if_absent": True}))

    def disables(self, key: ReleaseKey) -> Optional[DisablesRecord]:
        """AIR-2632: the shared disables record for exactly this key, None when none."""
        entry = self.kv.get(self._keys(key).disables)
        if entry is None:
            return None
        record = decode_datastore_record(entry.value, "disables")
        return DisablesRecord(generation=record["generation"], manifest=record["manifest"], recorded_at=record["recordedAt"], reason=record.get("reason"))

    def put_disables(self, key: ReleaseKey, record: DisablesRecord) -> bool:
        """AIR-2632: the puller's write, forward only — a record at or above ``record.generation`` already held wins, and
        so does one a newer writer wrote in a format this one cannot read. A record that is not valid is replaced. True when
        this call wrote it."""
        disables_key = self._keys(key).disables
        text = encode_datastore_record({"kind": "disables", "generation": record.generation, "manifest": record.manifest, "recordedAt": record.recorded_at, "reason": record.reason})
        for _ in range(_MAX_CAS_ATTEMPTS):
            current = self.kv.get(disables_key)
            if current is not None:
                try:
                    held: Optional[int] = decode_datastore_record(current.value, "disables")["generation"]
                except DatastoreRecordError as error:
                    if error.code == "datastore_record_newer":
                        return False
                    held = None
                if held is not None and held >= record.generation:
                    return False
            if self.kv.put(disables_key, text, **({"if_version": current.version} if current is not None else {"if_absent": True})):
                return True
        raise RuntimeError(f"disables.json kept moving under {_MAX_CAS_ATTEMPTS} attempts to advance it to {record.generation}")

    def prune(self, key: ReleaseKey, keep: int) -> int:
        keys = self._keys(key)
        generations = self.generations(key)
        protected = set(generations[:keep])
        control = self.control(key)
        if control is not None:
            protected.add(control.generation)
        pointer = self.kv.get(keys.latest)
        if pointer is not None:
            protected.add(decode_datastore_record(pointer.value, "latest")["generation"])
        removed = 0
        for generation in generations:
            if generation not in protected:
                self.kv.delete(keys.release(generation))
                removed += 1
        return removed


def kv_release_datastore(kv: KvStore, *, prefix: str = "airprompter/") -> KvReleaseDatastore:
    """``ReleaseDatastore`` over a ``KvStore`` in the shared format; ``prefix`` is the deployment's own."""
    return KvReleaseDatastore(kv, prefix)


class MemoryReleaseDatastore(KvReleaseDatastore):
    """A ``ReleaseDatastore`` in memory — the shared format over a ``MemoryKvStore``: tests and dev loops."""

    def __init__(self, prefix: str = "airprompter/") -> None:
        super().__init__(MemoryKvStore(), prefix)
