#!/usr/bin/env python3
"""The Python SDK through the conformance harness's adapter contract (S14).

JSON lines on stdin / stdout: ``{"id", "fn", "args"}`` in, ``{"id", "result"}``
or ``{"id", "error": {"reason", "message"}}`` out. Any language writes one of
these; this one is the proof that the vectors the harness owns are runnable
against an SDK the harness never imports. See ``conformance/ADAPTER.md`` for
the operations. Usage::

    node conformance/harness.mjs --adapter-command "python3 examples/conformance-adapter/python/adapter.py"

Needs the SDK importable (``pip install airprompter-agent airprompter-agent-otel``,
or ``PYTHONPATH`` over the source trees as this repository's CI sets it).
"""
from __future__ import annotations

import base64
import dataclasses
import json
import os
import sys
from typing import Any, Callable

from airprompter_agent.core.checks import checks_refusals, evaluate_checks, pattern_refusal, project_checks
from airprompter_agent.core.protocol.assignment import assign_arm, effective_arms, frozen_experiment, matches_audience, ordered_steps, resolve_variant, ramp_weights_at, measure_segments, read_segments, run_audience_ids, servable_experiments, servable_slots, valid_audience_instant, valid_audience_key, valid_audience_label, valid_audience_selector, validate_ramp
from airprompter_agent.core.protocol.segments import SEGMENT_KEY_INVALID, by_segment, segment_attribute_index, segment_key_ids
from airprompter_agent.core.protocol.canonical_json import canonical_json, sha256_prefixed
from airprompter_agent.core.protocol.live_ramp_step import held_ramp_step, live_ramp_step, parse_rollout_holds
from airprompter_agent.core.protocol.types import HoldObservation
from airprompter_agent.core.protocol.trust import carried_payloads, experiment_conflict, optional_payloads, trusted_root_from_pinned_key, verify_manifest, verify_root_metadata
from airprompter_agent.core.render.run_ref import RunRefFacts, mint_run_ref, parse_run_ref, run_ref_key_from
from airprompter_agent.core.telemetry.feedback import normalize_feedback
from airprompter_agent.core.telemetry.rows import RunTotals, StepTotals, epoch_minute, latency_bucket_index, minute_of
from airprompter_agent.runtime.release.resolver import disabled_from
from airprompter_agent_otel.exporter import spool_rows_to_otlp
from airprompter_agent.telemetry.spool.writer import MemorySink, Observation, SegmentPlanner, SpoolWriter, WriterIdentity, segment_name
from airprompter_agent.telemetry.uploader import inspect_segment
from run_ops import RUN_OPS

# AIR-2002: ``serveAfter`` runs a real agent against the Python SDK's fake control plane, which lives beside the SDK's
# tests (``sdk-python/tests/no_stranding.py``). In this repository it is importable; an adapter copied elsewhere answers
# without the operation, and the harness reports the no-stranding section as skipped.
_SDK_PYTHON = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "..", "sdk-python")
try:
    sys.path.insert(0, _SDK_PYTHON)
    from tests.no_stranding import serve_after as _serve_after
except ImportError:
    _serve_after = None
finally:
    sys.path.remove(_SDK_PYTHON)


class _Refused(Exception):
    """A refusal the protocol names, as the harness reads it."""

    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


def _plain(value: Any) -> Any:
    """Dataclasses and tuples as JSON; the wire names are the protocol's camelCase."""
    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        return {_camel(k): _plain(v) for k, v in dataclasses.asdict(value).items()}
    if isinstance(value, dict):
        return {k: _plain(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_plain(v) for v in value]
    return value


def _camel(name: str) -> str:
    head, *rest = name.split("_")
    return head + "".join(part.capitalize() for part in rest)


def _verdict(v: Any) -> dict[str, Any]:
    out: dict[str, Any] = {"ok": v.ok}
    if v.reason is not None:
        out["reason"] = v.reason
    if getattr(v, "signing_key_id", None) is not None:
        out["signingKeyId"] = v.signing_key_id
    if getattr(v, "generation", None) is not None:
        out["generation"] = v.generation
    if getattr(v, "directives_stand", False):
        out["directivesStand"] = True
    return out


def op_audience_predicate(a: dict) -> dict:
    return {"valid": valid_audience_selector(a["selector"]), "matches": matches_audience(a["selector"], a["tags"])}


def op_audience_validator(a: dict) -> dict:
    validators = {"key": valid_audience_key, "label": valid_audience_label, "instant": valid_audience_instant}
    validator = validators.get(a["kind"])
    if validator is None:
        return {"valid": False}
    return {"valid": validator(a["value"])}


def op_canonical_json(a: dict) -> dict:
    text = canonical_json(json.loads(a["json"]))
    return {"text": text, "sha256": sha256_prefixed(text.encode("utf-8"))}


def op_ordered_steps(a: dict) -> dict:
    return {"order": [s["stepId"] for s in ordered_steps(a["slotTag"], a["steps"])]}


def op_assign_arm(a: dict) -> dict:
    r = assign_arm(salt=a["salt"], subject=a["subject"], arms=a["arms"])
    arm = r.arm["arm"] if isinstance(r.arm, dict) else r.arm
    return {"subjectHash": r.subject_hash, "bucket": r.bucket, "arm": arm}


def op_servable_slots(a: dict) -> dict:
    overrides = {experiment["experimentId"]: {arm["arm"]: [override["tag"] for override in arm["overrides"]] for arm in experiment["arms"]} for experiment in servable_experiments(a["payload"])}
    payload = a["payload"]
    arms_off = disabled_from(payload.get("directives", [])).arms_for
    frozen = sorted(experiment["tag"] for experiment in payload.get("experiments", []) if frozen_experiment(payload, arms_off, experiment["tag"], a.get("tags") or {}))
    return {"frozen": frozen, "tags": [slot.get("tag") for slot in servable_slots(payload)], "overrides": overrides}


def op_inspect_segment(a: dict) -> dict:
    data = "".join(f"{line}\n" for line in a["lines"]).encode("utf-8")
    inspection = inspect_segment(data, a["instanceId"], a["nowMs"])
    return {"rows": inspection.rows, "invalid": inspection.invalid, "skipped": inspection.skipped, "stripped": inspection.stripped}


def op_run_ref_key_from(a: dict) -> dict:
    return {"keyHex": run_ref_key_from(a["secret"], a["agentId"], a["target"]).hex()}


def op_mint_run_ref(a: dict) -> dict:
    try:
        return {"token": mint_run_ref(RunRefFacts.from_wire(a["facts"]), bytes.fromhex(a["keyHex"]))}
    except ValueError as error:
        raise _Refused(str(error)) from None


def op_parse_run_ref(a: dict) -> dict:
    facts = parse_run_ref(a["token"], [bytes.fromhex(key) for key in a["keysHex"]])
    return {"facts": facts.to_wire() if facts else None}


def op_experiment_conflict(a: dict) -> dict:
    return {"reason": experiment_conflict(a["payload"])}


def op_validate_ramp(a: dict) -> dict:
    validate_ramp(a["ramp"], a["armCount"])
    return {"ok": True}


def op_ramp_weights_at(a: dict) -> dict:
    return {"weightBps": ramp_weights_at(a["arms"], a["ramp"], a["nowMs"])}


def op_effective_arms(a: dict) -> dict:
    return {"arms": effective_arms(arms=a["arms"], ramp=a.get("ramp"), disabled_arms=set(a.get("disabledArms") or []), now_ms=a["nowMs"])}


def op_live_ramp_step(a: dict) -> dict:
    return live_ramp_step(a["plan"], at=a["at"], at_step_index=a["atStepIndex"])


def op_held_ramp_step(a: dict) -> dict:
    read = a.get("observation")
    observation = HoldObservation(holds=tuple(parse_rollout_holds(read["holds"]) or ()), read_at_ms=read["readAtMs"]) if read else None
    held = held_ramp_step(experiment=a["experiment"], now_ms=a["nowMs"], observation=observation, auto_advance=a["autoAdvance"], last_index=a.get("lastIndex"))
    return {"step": held.step, "weightBps": held.weight_bps}


def op_resolve_variant(a: dict) -> dict:
    chosen = resolve_variant(a["slot"], a["tags"], a.get("capabilities") or [])
    return {"variantId": chosen.variant_id, "versionId": chosen.pin.get("versionId"), "segments": list(chosen.served_segments) if chosen.served_segments is not None else None, "overlap": chosen.overlap}


def op_segment_ids(a: dict) -> dict:
    sealed = read_segments(a.get("segments"))
    memberships = measure_segments(sealed, a["tags"])
    return {
        "readable": sealed is None or sealed.whole,
        "segments": {key: {"id": m.id, "unknown": m.unknown} for key, m in memberships.items()},
        "audienceIds": list(run_audience_ids([m.id for m in memberships.values()], a.get("observationIds") or [])),
    }


def op_by_segment(a: dict) -> dict:
    # AIR-2683: the key form only, split as the prompt handle splits it; the block is read as a release reads it.
    branches = a.get("branches")
    if not isinstance(branches, list) or not all(isinstance(branch, dict) and isinstance(branch.get("key"), str) for branch in branches):
        raise _Refused(SEGMENT_KEY_INVALID)
    try:
        value, reasons = by_segment(a.get("segments"), segment_attribute_index(read_segments(a.get("block"))), [{"ids": segment_key_ids(branch["key"]), "value": branch.get("value")} for branch in branches], a.get("default"))
    except TypeError as error:
        # Only the SDK's own refusal is one; any other TypeError is a bug in the adapter or the SDK, and is raised as is.
        if getattr(error, "code", None) != SEGMENT_KEY_INVALID:
            raise
        raise _Refused(SEGMENT_KEY_INVALID) from None
    return {"value": value, "reasons": reasons}


def op_verify_root_metadata(a: dict) -> dict:
    trusted = a.get("trusted") or trusted_root_from_pinned_key(purpose=a["pinned"]["purpose"], environment=a["pinned"]["environment"], pinned_root=a["pinned"]["pinnedRoot"])
    return _verdict(verify_root_metadata(candidate=a["candidate"], trusted=trusted, now=a["now"]))


def op_carried_payloads(a: dict) -> dict:
    return {"carried": sorted([content_hash, byte_length] for content_hash, byte_length in carried_payloads(a["payload"]).items()), "optional": sorted(optional_payloads(a["payload"]))}


def op_verify_manifest(a: dict) -> dict:
    payloads = {p["contentHash"]: base64.urlsafe_b64decode(p["bytes"] + "=" * (-len(p["bytes"]) % 4)) for p in a["payloads"]} if a.get("payloads") is not None else None
    return _verdict(verify_manifest(manifest=a["manifest"], root=a["root"], now=a["now"], scope=a["scope"], stored_generation=a["storedGeneration"], payloads=payloads, countersign_root=a.get("countersignRoot"), require_countersign=bool(a.get("requireCountersign")), carrying=a.get("carrying") is True, absent_requires=a.get("absentRequires") is True))


def op_latency_bucket_index(a: dict) -> dict:
    return {"bucket": latency_bucket_index(a["latencyMs"])}


def op_minute_of(a: dict) -> dict:
    return {"minute": minute_of(a["epochMs"]), "epochMinute": epoch_minute(a["epochMs"])}


def op_segment_name(a: dict) -> dict:
    return {"name": segment_name(a["instanceId"], epoch_minute(a["epochMs"]), a["n"])}


def op_plan_segments(a: dict) -> dict:
    planner = SegmentPlanner(a["instanceId"])
    plan = []
    for step in a["appends"]:
        segment, rotated = planner.append(step["epochMs"], step["lineBytes"])
        plan.append({"segment": segment, "rotated": rotated})
    return {"plan": plan}


def op_aggregate_windows(a: dict) -> dict:
    sink = MemorySink()
    writer = SpoolWriter(sink, WriterIdentity(a["instanceId"], a["instanceClass"], a["sdk"]))
    for event in a["events"]:
        if event["kind"] == "observe":
            writer.observe(Observation.from_wire(event["observation"]), event["at"])
        elif event["kind"] == "recordRun":
            writer.record_run(RunTotals.from_wire(event["run"]), event["at"])
        elif event["kind"] == "recordStep":
            writer.record_step(StepTotals.from_wire(event["step"]), event["at"])
        elif event["kind"] == "feedback":
            fb = event["feedback"]
            writer.outcomes(tag=fb["tag"], artifact_id=fb.get("artifactId"), version_id=fb["versionId"], arm=fb["arm"], model=fb["model"], outcomes=fb["outcomes"], at_ms=event["at"], audience_ids=tuple(fb["audienceIds"]) if "audienceIds" in fb else None, outcome_run_minute=fb.get("outcomeRunMinute"))
        elif event["kind"] == "close":
            writer.close_windows(event["at"])
    rows = sink.drain()
    return {"windows": [row for row in rows if row["type"] == "window"], "steps": [row for row in rows if row["type"] == "step"]}


def op_normalize_feedback(a: dict) -> dict:
    return {"normalized": _plain(normalize_feedback(a["signals"]))}


def op_evaluate_checks(a: dict) -> dict:
    return {"evaluation": evaluate_checks(a["checks"], a["input"]["text"], a["input"].get("outputTokens"))}


def op_pattern_refusal(a: dict) -> dict:
    return {"refusal": pattern_refusal(a["pattern"])}


def op_checks_refusals(a: dict) -> dict:
    return {"refusals": checks_refusals(a["checks"])}


def op_project_checks(a: dict) -> dict:
    return {"projected": project_checks(a["checks"])}


def op_spool_rows_to_otlp(a: dict) -> dict:
    return {"request": spool_rows_to_otlp(a["rows"], resource=a.get("resource"), sdk_version=a.get("sdkVersion") or "0.1.0")}


OPS: dict[str, Callable[[dict], dict]] = {
    "audiencePredicate": op_audience_predicate,
    "audienceValidator": op_audience_validator,
    "canonicalJson": op_canonical_json,
    "orderedSteps": op_ordered_steps,
    "assignArm": op_assign_arm,
    "servableSlots": op_servable_slots,
    "inspectSegment": op_inspect_segment,
    "carriedPayloads": op_carried_payloads,
    "runRefKeyFrom": op_run_ref_key_from,
    "mintRunRef": op_mint_run_ref,
    "parseRunRef": op_parse_run_ref,
    "experimentConflict": op_experiment_conflict,
    "validateRamp": op_validate_ramp,
    "rampWeightsAt": op_ramp_weights_at,
    "effectiveArms": op_effective_arms,
    "liveRampStep": op_live_ramp_step,
    "heldRampStep": op_held_ramp_step,
    "resolveVariant": op_resolve_variant,
    "segmentIds": op_segment_ids,
    "bySegment": op_by_segment,
    "verifyRootMetadata": op_verify_root_metadata,
    "verifyManifest": op_verify_manifest,
    "latencyBucketIndex": op_latency_bucket_index,
    "minuteOf": op_minute_of,
    "segmentName": op_segment_name,
    "planSegments": op_plan_segments,
    "aggregateWindows": op_aggregate_windows,
    "normalizeFeedback": op_normalize_feedback,
    "evaluateChecks": op_evaluate_checks,
    "patternRefusal": op_pattern_refusal,
    "checksRefusals": op_checks_refusals,
    "projectChecks": op_project_checks,
    "spoolRowsToOtlp": op_spool_rows_to_otlp,
    # AIR-2233: the run-session and framework sections (run_ops.py).
    **RUN_OPS,
    # AIR-2002: the no-stranding section.
    **({"serveAfter": _serve_after} if _serve_after is not None else {}),
}


def answer(message: dict) -> dict:
    fn = message.get("fn")
    if fn == "capabilities":
        # ``language``: the framework sections run this adapter's Python fixtures.
        return {"id": message.get("id"), "result": {"ops": sorted(OPS), "language": "py"}}
    op = OPS.get(fn or "")
    if op is None:
        return {"id": message.get("id"), "error": {"reason": "unsupported", "message": f"{fn} is not implemented"}}
    try:
        return {"id": message.get("id"), "result": _plain(op(message.get("args") or {}))}
    except Exception as error:  # noqa: BLE001 — a refusal the protocol names travels as its reason
        reason = getattr(error, "reason", None)
        return {"id": message.get("id"), "error": {"reason": reason if isinstance(reason, str) else "error", "message": str(error)}}


def main() -> int:
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            message = json.loads(line)
        except json.JSONDecodeError:
            continue
        reply = answer(message)
        try:
            line = json.dumps(reply, separators=(",", ":"))
        except (TypeError, ValueError) as error:  # an answer JSON cannot carry is the SDK's fault, reported as such
            line = json.dumps({"id": message.get("id"), "error": {"reason": "not_json", "message": str(error)}})
        sys.stdout.write(line + "\n")
        sys.stdout.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
