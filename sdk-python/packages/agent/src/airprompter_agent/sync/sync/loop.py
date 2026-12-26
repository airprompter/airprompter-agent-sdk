"""One sync pass, and the three ways of scheduling it.

::

    resident:   every poll_seconds (jittered) — the edge pointer first,
                the manifest only when the generation moved
    on_invoke:  the same pass at invocation start and end (serverless has
                no background timer)
    offline:    no pass at all — the store, the datastore or a vendored
                bundle is what this host serves

A pass never blocks a render and never raises past its caller: sync
failures degrade to the last verified release and are reported. Every
manifest goes through the trust chain before a byte is staged; payloads
already held for unchanged hashes are reused, so a pass fetches only what
moved.
"""

from __future__ import annotations

import inspect
import json
import random
from dataclasses import dataclass
from typing import Any, Callable, Mapping, Optional, Sequence

from airprompter_agent.core import HoldObservation, RolloutHold, instant, parse_rollout_holds, servable_pins
from airprompter_agent.core import Verdict, protocol_line_refusal, referenced_payloads, verify_manifest, verify_root_metadata
from ..store.slot_store import LoadedSlot, SlotStore
from airprompter_agent.core import SyncClient

#: ``activated_externally``: the customer's hook (or an operator) already made the staged release live during the decision.
ApplyPolicyDecision = str  # "activated" | "staged" | "activated_externally"


@dataclass
class SyncPassOutput:
    #: ``pointer_unchanged``: the unsigned edge pointer said nothing moved — silence, not contact (S3).
    #: ``unchanged``: the origin's authenticated 304, or a signed manifest at the generation already held — contact.
    outcome: str  # "pointer_unchanged" | "unchanged" | "activated" | "activated_externally" | "staged" | "refused" | "unavailable" | "nothing_promoted" | "held_back"
    etag: Optional[str]
    edge_etag: Optional[str]
    trusted_root: Mapping[str, Any]
    active: Optional[LoadedSlot]
    generation: Optional[int] = None
    reason: Optional[str] = None
    #: The generation this pass, or an earlier one, tried to complete. Hand it to the next pass: one try per generation.
    stranded_tried: Optional[int] = None
    #: 0.4.2: the holds of the pointer last fetched. Hand them to the next pass, like ``edge_etag``: a 304 re-reads them.
    edge_holds: Optional[list[RolloutHold]] = None
    #: Why a release's protocol line is not this SDK's (as TypeScript's ``detail``), for a release refused at M2.
    detail: Optional[str] = None
    #: The pointer last fetched, as text. Hand it to the next pass, like ``edge_etag``.
    edge_document: str = ""


def required_models_missing(payload: Mapping[str, Any], catalog: Optional[Sequence[str]]) -> list[str]:
    """The required models of a payload (its servable slots, their variant pins and arm overrides) the declared catalog lacks; empty when nothing was declared."""
    if catalog is None:
        return []
    declared = set(catalog)
    return sorted({slot["model"] for slot, _arm in servable_pins(payload) if slot.get("modelRequired") is True and slot["model"] not in declared})


def _takes_detail(callback: Callable[..., None]) -> bool:
    """Whether ``on_refusal`` takes ``detail`` by keyword: a parameter of that name, or ``**kwargs``."""
    try:
        parameters = inspect.signature(callback).parameters
    except (TypeError, ValueError):
        return False
    named = parameters.get("detail")
    return (named is not None and named.kind in (named.POSITIONAL_OR_KEYWORD, named.KEYWORD_ONLY)) or any(p.kind is p.VAR_KEYWORD for p in parameters.values())


def _is_stranded(active: Optional[LoadedSlot]) -> bool:
    """The release in hand names a payload the store never held: a slot it took before this SDK gained the capability."""
    return active is not None and any(content_hash not in active.payloads for content_hash in referenced_payloads(active.manifest["payload"]))


def must_reload(store: SlotStore, active: Optional[LoadedSlot], stranded_tried: Optional[int]) -> bool:
    """Whether the next pass fetches the generation already held again, whatever the pointer says."""
    # A stranded release is fetched again at its own generation, once: a staged copy is already the answer, and a payload
    # the origin cannot serve is not worth a manifest read on every poll. So is a stored release this runtime could not
    # load. A first release only staged is neither: the store's generation stays 0 until something activates.
    if store.state.get("staged"):
        return False
    if active is None:
        return store.state["generation"] > 0
    return _is_stranded(active) and stranded_tried != active.generation


def sync_once(
    *,
    store: SlotStore,
    client: SyncClient,
    now: Callable[[], str],
    scope: Mapping[str, str],
    trusted_root: Mapping[str, Any],
    active: Optional[LoadedSlot],
    etag: Optional[str],
    apply_policy: Callable[[Mapping[str, Any]], ApplyPolicyDecision],
    fetch_root: Optional[Callable[[], Optional[Mapping[str, Any]]]] = None,
    edge_pointer_url: Optional[str] = None,
    edge_etag: Optional[str] = None,
    skip_pointer: bool = False,
    require_countersign: Optional[bool] = None,
    countersign_root: Optional[Mapping[str, Any]] = None,
    on_refusal: Optional[Callable[..., None]] = None,
    on_root_refusal: Optional[Callable[[str], None]] = None,
    on_root_accepted: Optional[Callable[[], None]] = None,
    on_directives: Optional[Callable[..., None]] = None,
    catalog: Optional[Sequence[str]] = None,
    on_model_unavailable: Optional[Callable[[list[str], int], None]] = None,
    stranded_tried: Optional[int] = None,
    on_holds: Optional[Callable[[HoldObservation], None]] = None,
    edge_holds: Optional[list[RolloutHold]] = None,
    on_pointer_holds: Optional[Callable[[str, Optional[list[RolloutHold]], float], None]] = None,
    edge_document: str = "",
    on_pointer_url: Optional[Callable[[Optional[str]], None]] = None,
) -> SyncPassOutput:
    """``on_directives`` (T9) takes the directives of a manifest whose envelope verifies; never a manifest that failed the
    trust chain. Two steps (AIR-2610, owner ruling a1): with ``reduce_only=True`` as soon as the envelope verifies, BEFORE
    the pass decides whether to stage, hold back or ignore it, so a ``disable`` (Freeze) lands on a manifest the runtime
    would otherwise leave unstaged: its disables apply and nothing else, never a lift (``pending=True`` when it may still
    be staged in this pass, absent for a capability this SDK lacks; ``manifest`` is the signed manifest). Without
    options once the release is staged in this pass, or it is the generation the store already holds: every directive
    stands, a lift included. A pass that stops before the stage never makes that call; the next pass that stages does.
    ``stranded_tried``
    is the generation the last pass tried to complete, from its output: pass it back, one try per generation.
    ``on_holds`` (0.4.2) is called with every read of the rollout holds this pass made: the edge pointer's ``holds`` (a 304
    re-reads ``edge_holds``, the holds of the pointer last fetched) and the manifest answer's ``x-agent-holds``, each at its
    answer's time. The caller keeps the newest; this never decides a step. With ``on_pointer_holds`` the pointer's reads go
    there instead, as ``(document, holds, read_at_ms)``, for a caller that orders the two carriers (``HoldOrder``).
    ``on_pointer_url`` takes the pointer URL a manifest answer (200, 304) names in ``x-agent-edge-pointer-url``; None when it names none.
    ``on_refusal`` is called for a release refused (``generation`` set) and for a pass the origin did not answer
    (``unauthorized``, ``forbidden``, ``network:<message>``; ``generation`` None), never for a root document.
    ``on_root_refusal`` (0.4.3) is called when a candidate root document fails R1–R5: the pass keeps the root it trusted
    and goes on to the manifest, so it says nothing about the release (the heartbeat's ``rootRefusal``, never
    ``applyState: refused``). ``on_root_accepted`` is called when one is accepted, an identical copy of the trusted one
    included."""
    at = now()
    root = trusted_root
    current_edge_etag = edge_etag
    current_edge_holds = edge_holds
    current_edge_document = edge_document

    def done(outcome: str, *, active_slot: Optional[LoadedSlot] = active, next_etag: Optional[str] = etag, generation: Optional[int] = None, reason: Optional[str] = None, detail: Optional[str] = None) -> SyncPassOutput:
        return SyncPassOutput(outcome, next_etag, current_edge_etag, root, active_slot, generation, reason, stranded_tried, current_edge_holds, detail, current_edge_document)

    def heard(holds: Optional[list[RolloutHold]]) -> None:
        # A read counts at the moment its answer came back, not when the pass began.
        if holds is not None and on_holds:
            on_holds(HoldObservation(holds=tuple(holds), read_at_ms=instant(now())))

    def heard_pointer() -> None:
        if on_pointer_holds:
            on_pointer_holds(current_edge_document, current_edge_holds, instant(now()))
        else:
            heard(current_edge_holds)

    def refuse(reason: str, generation: Optional[int], detail: Optional[dict[str, Any]] = None) -> None:
        if on_refusal:
            # ``detail`` is additive: it goes by keyword, and only to a callback that names it or takes ``**kwargs``.
            if detail is not None and _takes_detail(on_refusal):
                on_refusal(reason, generation, detail=detail)
            else:
                on_refusal(reason, generation)

    reload = must_reload(store, active, stranded_tried)
    stranded = reload and active is not None
    tried_before = stranded_tried

    try:
        # A newer root document is accepted only against the one already trusted (R1–R5).
        if fetch_root:
            candidate = fetch_root()
            if candidate:
                # A body that is not a root document at all is refused like a bad signature, and the pass goes on to the manifest.
                try:
                    verdict = verify_root_metadata(candidate=candidate, trusted=root, now=at)
                except Exception:  # noqa: BLE001
                    verdict = Verdict(ok=False, reason="root_signature_invalid")
                if verdict.ok:
                    root = candidate
                    store.accept_root(candidate, at)
                    if on_root_accepted:
                        on_root_accepted()
                elif on_root_refusal:
                    on_root_refusal(verdict.reason or "root_signature_invalid")

        # Idle path: the edge pointer says whether anything moved, without a Lambda on the other end. It is unsigned and
        # cacheable, so its silence is never contact (S3): the lease does not move on ``pointer_unchanged``.
        if edge_pointer_url and not skip_pointer and not reload:
            edge = client.edge_pointer(edge_pointer_url, current_edge_etag)
            if edge.status == "not_modified":
                # The pointer is the one last fetched: its holds stand, read now.
                heard_pointer()
                return done("pointer_unchanged")
            if edge.status == "ok" and edge.pointer is not None:
                current_edge_etag = edge.etag
                current_edge_holds = parse_rollout_holds(edge.pointer["holds"]) if isinstance(edge.pointer, dict) and "holds" in edge.pointer else None
                current_edge_document = json.dumps(edge.pointer, sort_keys=True)
                heard_pointer()
                if active and edge.pointer.get("generation", 0) <= active.generation:
                    return done("pointer_unchanged")

        fetched = client.manifest(if_none_match=etag if not reload else None)
        if fetched.status in ("ok", "not_modified"):
            heard(fetched.holds)
            if on_pointer_url:
                on_pointer_url(fetched.edge_pointer_url)
        if fetched.status == "not_modified":
            return done("unchanged")
        if fetched.status == "not_found":
            return done("nothing_promoted")
        if fetched.status in ("unauthorized", "forbidden"):
            refuse(fetched.status, None)
            return done("unavailable", reason=fetched.status)
        if fetched.status == "error":
            return done("unavailable", reason=f"http_{fetched.http_status}")

        manifest = fetched.manifest or {}
        if stranded and active is not None:
            stranded_tried = active.generation
        generation = manifest["payload"]["generation"]
        stored = store.state["generation"]
        envelope = verify_manifest(manifest=manifest, root=root, now=at, scope=scope, stored_generation=stored, payloads=None, countersign_root=countersign_root, require_countersign=require_countersign)
        if not envelope.ok:
            if envelope.directives_stand and on_directives:
                on_directives(manifest["payload"], reduce_only=True, manifest=manifest)
            line = protocol_line_refusal(manifest["payload"]) if envelope.reason == "protocol_unsupported" else None
            refuse(envelope.reason or "signature_invalid", generation, line)
            return done("refused", reason=envelope.reason, generation=generation, detail=line["message"] if line else None)
        # The signature verified and the generation is not a rollback: its disables stand from here on. Its lifts wait for the
        # stage (AIR-2610): a release this host never staged does not loosen what it serves.
        # With nothing active the stored generation is one this runtime could not load: the same generation is the way back.
        if generation == stored and not reload:
            # The generation the store already holds: staged before, so every directive stands.
            if on_directives:
                on_directives(manifest["payload"])
            return done("unchanged", next_etag=fetched.etag)
        if on_directives:
            on_directives(manifest["payload"], reduce_only=True, pending=True, manifest=manifest)
        held_back_below = store.state.get("heldBackBelow")
        if held_back_below is not None and generation <= held_back_below:
            # A local rollback stepped down from this generation on purpose; only a newer one ends the hold.
            return done("held_back", next_etag=fetched.etag, generation=generation)
        # T15: a required model this runtime cannot call refuses the release here — verified, never fetched, never staged.
        missing_models = required_models_missing(manifest["payload"], catalog)
        if missing_models:
            if on_model_unavailable:
                on_model_unavailable(missing_models, generation)
            refuse("model_unavailable", generation)
            return done("refused", reason="model_unavailable", next_etag=fetched.etag, generation=generation)

        # Fetch only what moved; the bytes already verified in the active slot are reused for unchanged hashes.
        payloads: dict[str, bytes] = {}
        for content_hash in referenced_payloads(manifest["payload"]):
            held = active.payloads.get(content_hash) if active else None
            if held is not None:
                payloads[content_hash] = held
                continue
            data = client.payload(content_hash)
            if data is None:
                refuse("payload_missing", generation)
                return done("refused", reason="payload_missing", generation=generation)
            payloads[content_hash] = data
        full = verify_manifest(manifest=manifest, root=root, now=at, scope=scope, stored_generation=stored, payloads=payloads, countersign_root=countersign_root, require_countersign=require_countersign)
        if not full.ok:
            refuse(full.reason or "signature_invalid", generation)
            return done("refused", reason=full.reason, generation=generation)

        # All-or-nothing: the current slot stays whole until the new one is complete and fsynced.
        store.stage(manifest=manifest, payloads=payloads)
        # Staged: every directive of the release stands now, a lift included, before the apply decision.
        if on_directives:
            on_directives(manifest["payload"])
        decision = apply_policy(manifest)
        if decision == "staged":
            return done("staged", next_etag=fetched.etag, generation=generation)
        # The hook activated it itself: the caller's active slot already moved; nothing here to load.
        if decision == "activated_externally":
            return done("activated_externally", next_etag=fetched.etag, generation=generation)
        slot = store.activate()
        loaded = store.load(slot, now=at, root=root, countersign_root=countersign_root, require_countersign=require_countersign)
        return done("activated", active_slot=loaded, next_etag=fetched.etag, generation=generation)
    except Exception as error:  # noqa: BLE001 — a sync pass never raises past its caller
        # An outage is not an answer: the one try is for a miss the origin answered.
        stranded_tried = tried_before
        refuse(f"network:{error}", None)
        return done("unavailable", reason="network")


def jittered_delay_ms(base_seconds: float, rand: Callable[[], float] = random.random) -> int:
    """±20 %: a fleet restarted together must not poll together."""
    jitter = (rand() * 2 - 1) * 0.2
    return max(1000, int(round(base_seconds * 1000 * (1 + jitter))))
