"""The protocol's pure functions: canonical JSON, sticky assignment, step ordering, the trust chain.

Example::

    from airprompter_agent.core.protocol import assign_arm, canonical_bytes, sha256_prefixed, verify_manifest

    sha256_prefixed(canonical_bytes({"b": 1, "a": 2}))   # "sha256:…" over the one byte form both SDKs write
    assignment = assign_arm(salt=experiment["salt"], subject="user-42", arms=experiment["arms"])   # sticky: the same arm on every host
    verdict = verify_manifest(manifest=manifest, root=root, now=now_iso, scope=scope, stored_generation=held_generation)   # verdict.ok, or verdict.reason
"""

from ._version import PROTOCOL_VERSION
from .assignment import ASSIGNMENT_MODULUS, AUDIENCE_LIMITS, RAMP_MAX_STEPS, RAMP_MIN_STEP_MS, Assignment, AssignmentError, StepError, arm_for_bucket, assign_arm, bucket_from_hash, capabilities_implemented, effective_arms, ordered_steps, ramp_weights_at, servable_experiments, frozen_experiment, servable_overrides, servable_slots, subject_hash, validate_arms, validate_ramp
from .capabilities import SUPPORTED_CAPABILITIES
from .live_ramp_step import AutoAdvance, HeldRampStep, datastore_hold_observation, held_ramp_step, live_ramp_step, newer_hold_observation, parse_rollout_holds
from .types import HoldObservation, RolloutHold
from .hosted_roots import HOSTED_ROOTS, hosted_environment_of_root
from .canonical_json import UNDEFINED, CanonicalJsonError, canonical_bytes, canonical_json, sha256_prefixed
from .trust import (
    AGENT_ID,
    EXPIRY_WARNING_DAYS,
    HELD_ROOT_GRACE_DAYS,
    SUPPORTED_PROTOCOL_LINES,
    protocol_line_refusal,
    TARGET_SLUG,
    RootExpiry,
    Verdict,
    carried_payloads,
    generate_p256_jwk,
    key_thumbprint,
    public_jwk_of,
    referenced_payloads,
    release_digest,
    root_days_left,
    held_grace_days_left,
    is_expiry_refusal,
    root_expiry_for,
    release_digest_input,
    optional_payloads,
    slot_hashes,
    sign_bytes,
    trusted_root_from_pinned_key,
    verify_bytes,
    verify_held_root,
    verify_disables_manifest,
    verify_manifest,
    verify_root_metadata,
)

__all__ = [
    "HOSTED_ROOTS",
    "hosted_environment_of_root",
    "AGENT_ID",
    "ASSIGNMENT_MODULUS",
    "AUDIENCE_LIMITS",
    "PROTOCOL_VERSION",
    "SUPPORTED_CAPABILITIES",
    "TARGET_SLUG",
    "capabilities_implemented",
    "carried_payloads",
    "optional_payloads",
    "slot_hashes",
    "servable_experiments",
    "servable_overrides",
    "frozen_experiment",
    "servable_slots",
    "Assignment",
    "AssignmentError",
    "StepError",
    "arm_for_bucket",
    "assign_arm",
    "effective_arms",
    "AutoAdvance",
    "HeldRampStep",
    "HoldObservation",
    "RolloutHold",
    "datastore_hold_observation",
    "held_ramp_step",
    "live_ramp_step",
    "newer_hold_observation",
    "parse_rollout_holds",
    "ramp_weights_at",
    "validate_ramp",
    "RAMP_MAX_STEPS",
    "RAMP_MIN_STEP_MS",
    "bucket_from_hash",
    "ordered_steps",
    "subject_hash",
    "validate_arms",
    "UNDEFINED",
    "CanonicalJsonError",
    "canonical_bytes",
    "canonical_json",
    "sha256_prefixed",
    "SUPPORTED_PROTOCOL_LINES",
    "protocol_line_refusal",
    "EXPIRY_WARNING_DAYS",
    "HELD_ROOT_GRACE_DAYS",
    "RootExpiry",
    "root_days_left",
    "held_grace_days_left",
    "is_expiry_refusal",
    "root_expiry_for",
    "verify_held_root",
    "verify_disables_manifest",
    "Verdict",
    "generate_p256_jwk",
    "key_thumbprint",
    "public_jwk_of",
    "referenced_payloads",
    "release_digest",
    "release_digest_input",
    "sign_bytes",
    "trusted_root_from_pinned_key",
    "verify_bytes",
    "verify_manifest",
    "verify_root_metadata",
    # Root expiry and held-root checks (AIR-2673), re-exported through core.
    "EXPIRY_WARNING_DAYS",
    "HELD_ROOT_GRACE_DAYS",
    "root_days_left",
    "held_grace_days_left",
    "is_expiry_refusal",
    "root_expiry_for",
    "verify_held_root",
    "verify_disables_manifest",
]

from .assignment import matches_audience, captured_audience_ids, valid_audience_selector, valid_audience_manifest, copy_audience_tags
__all__ += ["matches_audience", "captured_audience_ids", "valid_audience_selector", "valid_audience_manifest", "copy_audience_tags"]
# 0.4.8: sealed segments (audiences.md › Segments).
from .assignment import SegmentMembership
__all__ += ["SegmentMembership"]
# 0.4.4: variant rules (audiences.md › Variant rules).
from .assignment import DEFAULT_VARIANT, VARIANT_ID, VARIANT_LIMITS, ResolvedVariant, resolve_variant, servable_pins, servable_variant_pins
from .trust import slot_digest_input
__all__ += ["DEFAULT_VARIANT", "VARIANT_ID", "VARIANT_LIMITS", "ResolvedVariant", "resolve_variant", "servable_pins", "servable_variant_pins", "slot_digest_input"]
