"""Sticky assignment (``protocol/assignment-hash.md``): SHA-256(salt ‖ subject), first 8 bytes big-endian mod 10000, cumulative weights.

Example::

    arms = [{"arm": "a", "weightBps": 9000}, {"arm": "b", "weightBps": 1000}]   # weights sum to 10000
    assignment = assign_arm(salt=experiment["salt"], subject="user-42", arms=arms)
    assignment.arm["arm"], assignment.bucket   # ("a", 3729) — the same subject lands here on every host
    effective_arms(arms=arms, ramp=experiment.get("ramp"), disabled_arms=["b"], now_ms=now_ms)   # b's share goes to the control
    ordered_steps("onboarding.flow", slot["steps"])   # the steps sorted by ordinal (ids onboarding.flow#1, #2, …), or StepError
    matches_audience({"mode": "when", "when": {"key": "plan", "in": ["team", "business"]}}, {"plan": "team"})   # True, evaluated locally
    servable_slots(payload)   # the slots this SDK can serve: a slot with an unmet ``requires`` is absent
    servable_overrides(arm)   # the same for one arm: only the unmet override goes
"""

from __future__ import annotations

import hashlib
import json
import math
import re
from dataclasses import dataclass
from types import MappingProxyType
from typing import Callable, Any, Iterable, Mapping, Optional, Sequence, TypeVar

from .._util import b64url_decode, instant, js_numbers
from .canonical_json import MAX_SAFE_INTEGER
from .capabilities import SUPPORTED_CAPABILITIES

ASSIGNMENT_MODULUS = 10000
#: S9: ramp steps are at least this far apart, and at most this many.
RAMP_MIN_STEP_MS = 60 * 60 * 1000
RAMP_MAX_STEPS = 8
_MIN_SALT_BYTES = 16
_SALT = re.compile(r"^[A-Za-z0-9_-]+$")
_SLOT_TAG = re.compile(r"^[a-z0-9]+(?:[._-][a-z0-9]+)*$")

A = TypeVar("A", bound=Mapping[str, Any])


class AssignmentError(ValueError):
    def __init__(self, reason: str):  # "salt_invalid" | "too_few_arms" | "weight_invalid" | "weights_not_10000" | "ramp_invalid"
        super().__init__(reason)
        self.reason = reason


def validate_arms(arms: Sequence[Mapping[str, Any]]) -> None:
    if len(arms) < 2:
        raise AssignmentError("too_few_arms")
    total = 0
    for arm in arms:
        weight = arm.get("weightBps")
        if isinstance(weight, bool) or not isinstance(weight, int) or weight < 0:
            raise AssignmentError("weight_invalid")
        total += weight
    if total != ASSIGNMENT_MODULUS:
        raise AssignmentError("weights_not_10000")


def subject_hash(salt: str, subject: str) -> str:
    if not _SALT.match(salt):
        raise AssignmentError("salt_invalid")
    salt_bytes = b64url_decode(salt)
    if len(salt_bytes) < _MIN_SALT_BYTES:
        raise AssignmentError("salt_invalid")
    return hashlib.sha256(salt_bytes + subject.encode("utf-8")).hexdigest()


def bucket_from_hash(hex_digest: str) -> int:
    return int(hex_digest[:16], 16) % ASSIGNMENT_MODULUS


def arm_for_bucket(bucket: int, arms: Sequence[A]) -> A:
    cumulative = 0
    for arm in arms:
        cumulative += arm["weightBps"]
        if bucket < cumulative:
            return arm
    return arms[-1]


@dataclass(frozen=True)
class Assignment:
    subject_hash: str
    bucket: int
    arm: Mapping[str, Any]


def assign_arm(*, salt: str, subject: str, arms: Sequence[A]) -> Assignment:
    validate_arms(arms)
    digest = subject_hash(salt, subject)
    bucket = bucket_from_hash(digest)
    return Assignment(subject_hash=digest, bucket=bucket, arm=arm_for_bucket(bucket, arms))


# ---------------------------------------------------------------------------
# S9: the signed ramp plan (assignment-hash.md › The ramp plan)
# ---------------------------------------------------------------------------


def _instant(text: Any) -> int:
    if not isinstance(text, str):
        raise AssignmentError("ramp_invalid")
    try:
        return instant(text)
    except Exception as error:  # noqa: BLE001
        raise AssignmentError("ramp_invalid") from error


def validate_ramp(ramp: Any, arm_count: int) -> None:
    """The plan's shape: 1–8 steps, strictly increasing, ≥ 1 h apart, one integer weight per arm each summing to 10000."""
    if ramp is None:
        return
    if not isinstance(ramp, list) or len(ramp) < 1 or len(ramp) > RAMP_MAX_STEPS:
        raise AssignmentError("ramp_invalid")
    previous = None
    for step in ramp:
        if not isinstance(step, Mapping) or not isinstance(step.get("weightBps"), list):
            raise AssignmentError("ramp_invalid")
        at = _instant(step.get("notBefore"))
        if previous is not None and at - previous < RAMP_MIN_STEP_MS:
            raise AssignmentError("ramp_invalid")
        previous = at
        weights = step["weightBps"]
        if len(weights) != arm_count:
            raise AssignmentError("ramp_invalid")
        total = 0
        for weight in weights:
            if not isinstance(weight, int) or isinstance(weight, bool) or weight < 0:
                raise AssignmentError("ramp_invalid")
            total += weight
        if total != ASSIGNMENT_MODULUS:
            raise AssignmentError("ramp_invalid")


def ramp_weights_at(arms: Sequence[Mapping[str, Any]], ramp: Any, now_ms: float) -> list[int]:
    """The weights in force at ``now_ms``: the last step whose ``notBefore`` has passed (inclusive), else the arms' own."""
    weights = [int(arm["weightBps"]) for arm in arms]
    for step in ramp or []:
        if _instant(step.get("notBefore")) <= now_ms:
            weights = [int(w) for w in step["weightBps"]]
    return weights


def effective_arms(*, arms: Sequence[A], ramp: Any = None, disabled_arms: Any = None, now_ms: float, weight_bps: Optional[Sequence[int]] = None) -> list[dict[str, Any]] | None:
    """The arms as they stand at ``now_ms``: the plan's weights, then any disabled arm's share handed to the first arm in manifest
    order that is not disabled (the control). Every arm disabled is the caller's agent-level refusal (None). ``weight_bps``
    (0.4.2): the step's weights already chosen (``held_ramp_step``), instead of the clock's walk."""
    weights = [int(w) for w in weight_bps] if weight_bps is not None else ramp_weights_at(arms, ramp, now_ms)
    disabled = set(disabled_arms or ())
    first_live = next((i for i, arm in enumerate(arms) if arm["arm"] not in disabled), -1)
    if first_live == -1:
        return None
    reassigned = 0
    effective: list[dict[str, Any]] = []
    for index, arm in enumerate(arms):
        if arm["arm"] in disabled:
            reassigned += weights[index]
            effective.append({**arm, "weightBps": 0})
        else:
            effective.append({**arm, "weightBps": weights[index]})
    effective[first_live] = {**effective[first_live], "weightBps": effective[first_live]["weightBps"] + reassigned}
    return effective


class StepError(ValueError):
    def __init__(self, reason: str):  # "slot_tag_grammar" | "step_ordinal_gap" | "step_tag_mismatch"
        super().__init__(reason)
        self.reason = reason


def ordered_steps(slot_tag: str, steps: Sequence[A]) -> list[A]:
    """Workflow steps: 1-based, contiguous, tagged ``<tag>#<ordinal>``; yielded in ordinal order."""
    if not _SLOT_TAG.match(slot_tag):
        raise StepError("slot_tag_grammar")
    ordered = sorted(steps, key=lambda step: step["ordinal"])
    for index, step in enumerate(ordered):
        if step["ordinal"] != index + 1:
            raise StepError("step_ordinal_gap")
        if step["stepId"] != f"{slot_tag}#{step['ordinal']}":
            raise StepError("step_tag_mismatch")
    return ordered

# Audience targeting (``protocol/audiences.md``): a condition tree evaluated locally. Values never leave this process.
#: A leaf alone is depth 1; each ``all``, ``any`` or ``not`` adds one.
AUDIENCE_LIMITS = {"maxDepth": 4, "maxLeaves": 32, "maxGroupItems": 16, "maxInValues": 64}
ECMASCRIPT_TRIM = "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
_AUDIENCE_DECIMAL = re.compile(r"-?[0-9]+(?:\.[0-9]+)?")
_ARM_NAME = re.compile(r"[a-z0-9]+(?:[._-][a-z0-9]+)*")
_AUDIENCE_MINUTE = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00(?:\.000)?Z", re.ASCII)


def _audience_string(value: Any, limit: int) -> bool:
    """Length counts code points. A lone surrogate (JSON can spell one, UTF-8 cannot carry it) is refused."""
    return isinstance(value, str) and len(value) <= limit and not re.search(r"[\x00-\x1f\x7f]", value) and not any(0xD800 <= ord(char) <= 0xDFFF for char in value)

def valid_audience_key(value: Any) -> bool:
    return _audience_string(value, 64) and bool(value.strip(ECMASCRIPT_TRIM))

def valid_audience_label(value: Any) -> bool:
    return _audience_string(value, 128) and bool(value.strip(ECMASCRIPT_TRIM))

def valid_audience_instant(value: Any) -> bool:
    """Strict RFC 3339 instant parity with JavaScript Date parsing."""
    if not isinstance(value, str): return False
    match = re.fullmatch(r"(\d{4})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))", value, re.ASCII)
    if not match or int(match.group(1)) == 0: return False
    if match.group(3) is not None and (int(match.group(3)) > 23 or int(match.group(4)) > 59): return False
    try:
        instant(value)
        return True
    except (ValueError, TypeError, OverflowError):
        return False

def valid_audience_minute(value: Any) -> bool:
    return isinstance(value, str) and _AUDIENCE_MINUTE.fullmatch(value) is not None and valid_audience_instant(value)

def valid_audience_ids(value: Any) -> bool:
    return isinstance(value, (list, tuple)) and len(value) <= 8 and all(isinstance(v, str) and re.fullmatch(r"aud_[A-Za-z0-9_-]{22}", v) and (i == 0 or value[i-1] < v) for i, v in enumerate(value))

def _finite_number(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)): return False
    try:
        return math.isfinite(value)
    except OverflowError:  # an integer past every double: JavaScript reads it as Infinity
        return False

def _safe_integer(value: Any) -> bool:
    return _finite_number(value) and value == int(value) and abs(value) <= MAX_SAFE_INTEGER

def _valid_condition(condition: Any, depth: int, leaves: list[int]) -> bool:
    if not isinstance(condition, Mapping) or depth > AUDIENCE_LIMITS["maxDepth"]: return False
    names = list(condition)
    if len(names) == 1 and names[0] in ("all", "any"):
        items = condition[names[0]]
        return isinstance(items, list) and 1 <= len(items) <= AUDIENCE_LIMITS["maxGroupItems"] and all(_valid_condition(item, depth + 1, leaves) for item in items)
    if names == ["not"]: return _valid_condition(condition["not"], depth + 1, leaves)
    if len(names) != 2 or not valid_audience_key(condition.get("key")): return False
    leaves[0] += 1
    if "is" in condition: return _audience_string(condition["is"], 256)
    if "contains" in condition: return _audience_string(condition["contains"], 256) and len(condition["contains"]) > 0
    if "in" in condition:
        values = condition["in"]
        return isinstance(values, list) and 1 <= len(values) <= AUDIENCE_LIMITS["maxInValues"] and all(_audience_string(value, 256) for value in values) and len(set(values)) == len(values)
    bounds = condition.get("range")
    if not isinstance(bounds, Mapping) or not 1 <= len(bounds) <= 2 or not set(bounds) <= {"gte", "lt"}: return False
    return all(_safe_integer(bound) for bound in bounds.values())

def valid_audience_selector(value: Any) -> bool:
    if not isinstance(value, Mapping): return False
    if value.get("mode") == "all": return set(value) == {"mode"}
    if value.get("mode") != "when" or not set(value) <= {"mode", "when"}: return False
    leaves = [0]
    return _valid_condition(value.get("when"), 1, leaves) and leaves[0] <= AUDIENCE_LIMITS["maxLeaves"]

def _condition_matches(condition: Mapping[str, Any], tags: Mapping[str, str]) -> bool:
    if "all" in condition: return all(_condition_matches(item, tags) for item in condition["all"])
    if "any" in condition: return any(_condition_matches(item, tags) for item in condition["any"])
    if "not" in condition: return not _condition_matches(condition["not"], tags)
    # A missing key is false for every leaf.
    key = condition["key"]
    if key not in tags or not _audience_string(tags[key], 256): return False
    value = tags[key]
    if "is" in condition: return value == condition["is"]
    if "contains" in condition: return condition["contains"] in value
    if "in" in condition: return value in condition["in"]
    if not _AUDIENCE_DECIMAL.fullmatch(value): return False
    number = float(value)
    bounds = condition["range"]
    return math.isfinite(number) and ("gte" not in bounds or number >= float(bounds["gte"])) and ("lt" not in bounds or number < float(bounds["lt"]))

def matches_audience(selector: Mapping[str, Any], tags: Mapping[str, str]) -> bool:
    """Invalid/missing values never broaden targeting. Exact means no Unicode normalization or trimming."""
    if not valid_audience_selector(selector): return False
    return selector["mode"] == "all" or _condition_matches(selector["when"], tags)

def copy_audience_tags(tags: Mapping[str, str]) -> Mapping[str, str]:
    if not isinstance(tags, Mapping) or len(tags) > 64 or any(not valid_audience_key(k) or not _audience_string(v, 256) for k,v in tags.items()): raise ValueError("audience_tags_invalid")
    return MappingProxyType(dict(tags))

def _capabilities_met(entry: Mapping[str, Any]) -> bool:
    if "requires" not in entry: return True
    names = entry["requires"]
    return isinstance(names, list) and all(isinstance(name, str) and name in SUPPORTED_CAPABILITIES for name in names)

def servable_slots(payload: Mapping[str, Any]) -> list[Any]:
    """A slot whose ``requires`` this SDK does not fully implement is absent: skipped, not validated, its payload not
    fetched (``protocol/trust-chain.md`` › Slots a reader cannot serve). Every read of ``slots`` for serving goes through this."""
    slots = payload.get("slots")
    return [slot for slot in slots if isinstance(slot, Mapping) and _capabilities_met(slot)] if isinstance(slots, list) else []

def servable_overrides(arm: Any) -> list[Any]:
    """An arm's overrides this SDK can serve. An unmet override of another tag goes alone; one of the experiment's own tag takes the experiment with it (``servable_experiments``)."""
    overrides = arm.get("overrides") if isinstance(arm, Mapping) else None
    return [override for override in overrides if isinstance(override, Mapping) and _capabilities_met(override)] if isinstance(overrides, list) else []

def _sits_out(experiment: Mapping[str, Any]) -> bool:
    """An arm that loses the override of the experiment's own tag has nothing to serve. Relabelling its share as control,
    or keeping the candidate label over base text, would skew gate and SRM evidence on a mixed fleet, so the host sits
    the experiment out: base text, arm none, bucket null, never evidence. A subject key it does not know does the same:
    it must not guess which value to hash. ``"run"`` is known only with the ``run_split`` capability
    (``protocol/capabilities.md``)."""
    key = experiment.get("subjectKey")
    if not (key in ("request", "instance") or (key == "run" and "run_split" in SUPPORTED_CAPABILITIES)):
        return True
    arms = experiment.get("arms")
    return isinstance(arms, list) and any(isinstance(override, Mapping) and override.get("tag") == experiment["tag"] and not _capabilities_met(override) for arm in arms if isinstance(arm, Mapping) and isinstance(arm.get("overrides"), list) for override in arm["overrides"])

def frozen_experiment(payload: Mapping[str, Any], arms_off: Callable[[Any], "set[str]"], tag: str, tags: Mapping[str, str]) -> bool:
    """Every arm of the experiment naming this tag is disabled and this run is in its audience. Read from the raw list, so
    a freeze stops a host that sits the experiment out too. An audience this reader cannot read matches nothing."""
    listed = payload.get("experiments")
    raw = next((experiment for experiment in (listed if isinstance(listed, list) else []) if isinstance(experiment, Mapping) and experiment.get("tag") == tag), None)
    if raw is None or not isinstance(raw.get("arms"), list) or len(raw["arms"]) == 0:
        return False
    off = arms_off(raw.get("experimentId"))
    if not all(isinstance(arm, Mapping) and arm.get("arm") in off for arm in raw["arms"]):
        return False
    if "audience" not in raw:
        return True
    audience = raw["audience"]
    return matches_audience(audience.get("selector") if isinstance(audience, Mapping) else None, tags)


def servable_experiments(payload: Mapping[str, Any]) -> list[Any]:
    """The experiments this SDK acts on: those naming a servable slot it does not sit out, each arm holding its servable overrides."""
    tags = {slot.get("tag") for slot in servable_slots(payload) if isinstance(slot.get("tag"), str)}
    experiments = payload.get("experiments")
    kept = [experiment for experiment in experiments if isinstance(experiment, Mapping) and isinstance(experiment.get("tag"), str) and experiment["tag"] in tags and not _sits_out(experiment)] if isinstance(experiments, list) else []
    return [{**experiment, "arms": [{**arm, "overrides": servable_overrides(arm)} if isinstance(arm, Mapping) else arm for arm in experiment["arms"]]} if isinstance(experiment.get("arms"), list) else experiment for experiment in kept]

# 0.4.4: signed per-slot variant rules (``audiences.md`` › Variant rules).
#: A slot's variants: at most this many rules, each ``variantId`` this shape. ``"default"`` names "no variant" and is never an id.
VARIANT_LIMITS = {"maxVariants": 16}
VARIANT_ID = re.compile(r"^[a-z0-9-]{1,32}$")
DEFAULT_VARIANT = "default"


@dataclass(frozen=True)
class ResolvedVariant:
    """The variant a slot serves for some tags: a rule's id and pin (and ``served_segments``, the rule's ``segments`` as a
    tuple, when it names them), or ``"default"`` and the slot itself. ``overlap``: more than one rule matched, a writer's
    bug the host logs."""
    variant_id: str
    pin: Mapping[str, Any]
    served_segments: Optional[tuple[str, ...]] = None
    overlap: bool = False


def _rule_matches(rule: Any, tags: Mapping[str, str]) -> bool:
    """A rule's ``when`` matches the tags. One this reader cannot read (a later operator, past the limits) matches nothing:
    ``matches_audience`` checks the selector before it matches, once."""
    return matches_audience({"mode": "when", "when": rule.get("when") if isinstance(rule, Mapping) else None}, tags)


def resolve_variant(slot: Mapping[str, Any], tags: Mapping[str, str], supported: Optional[Iterable[str]] = None) -> ResolvedVariant:
    """The one rule whose ``when`` matches the tags serves its pin (``audiences.md`` › Variant rules). Order carries no
    meaning: a writer never seals two rules a run could both match, so every rule is evaluated, and two or more matches
    are a writer's bug answered with the slot's own pin and ``overlap`` (never a winner). A match whose pin ``requires``
    a capability this reader lacks serves the slot's own pin too. Tags never leave this call."""
    names = SUPPORTED_CAPABILITIES if supported is None else frozenset(supported)
    rules = slot.get("variants")
    matched = [rule for rule in (rules if isinstance(rules, list) else []) if _rule_matches(rule, tags)]
    own_pin = ResolvedVariant(DEFAULT_VARIANT, slot, overlap=len(matched) > 1)
    if len(matched) != 1:
        return own_pin
    rule = matched[0]
    pin = rule.get("pin")
    if not isinstance(pin, Mapping):
        return own_pin
    requires = pin.get("requires")
    if "requires" in pin and not (isinstance(requires, list) and all(isinstance(name, str) and name in names for name in requires)):
        return own_pin
    segments = rule.get("segments")
    return ResolvedVariant(rule["variantId"], pin, tuple(segments) if isinstance(segments, list) else None)


def servable_variant_pins(slot: Mapping[str, Any]) -> list[Any]:
    """A slot's variant pins this SDK can serve (their ``requires`` met), as carried."""
    rules = slot.get("variants") if isinstance(slot, Mapping) else None
    return [rule["pin"] for rule in rules if isinstance(rule, Mapping) and isinstance(rule.get("pin"), Mapping) and _capabilities_met(rule["pin"])] if isinstance(rules, list) else []


def servable_pins(payload: Mapping[str, Any]) -> list[tuple[Mapping[str, Any], str]]:
    """Every pin this SDK may serve, with the arm it serves under: each servable slot and its servable variant pins (arm
    ``none``), and each servable arm override. The one walk for every reader that visits pins (payloads, models, golden
    sets, variables), so a variant pin is never missed."""
    pins: list[tuple[Mapping[str, Any], str]] = []
    for slot in servable_slots(payload):
        pins.append((slot, "none"))
        pins.extend((pin, "none") for pin in servable_variant_pins(slot))
    for experiment in servable_experiments(payload):
        for arm in experiment["arms"] if isinstance(experiment.get("arms"), list) else []:
            if isinstance(arm, Mapping):
                pins.extend((override, str(arm.get("arm"))) for override in arm.get("overrides", []))
    return pins


def _valid_variants(slot: Mapping[str, Any], segment_rules: bool) -> bool:
    """A slot's rules as this SDK reads them: 1–16, unique ids that are not ``default``, ``segments`` (0.4.8) when present
    1–8 sorted unique ``aud_`` ids, and only in a manifest that lists ``segment_rules``, pins of the slot's own tag and
    kind with no rules of their own. A ``when`` it cannot read is not malformed: it matches nothing. Whether
    ``segments`` name the release's block is the writer's to keep."""
    if "variants" not in slot:
        return True
    rules = slot["variants"]
    if not isinstance(rules, list) or not 1 <= len(rules) <= VARIANT_LIMITS["maxVariants"]:
        return False
    ids: set[str] = set()
    for rule in rules:
        if not isinstance(rule, Mapping) or not {"variantId", "when", "pin"} <= set(rule) <= {"variantId", "segments", "when", "pin"}:
            return False
        if "segments" in rule and not (segment_rules and valid_audience_ids(rule["segments"]) and len(rule["segments"]) > 0):
            return False
        variant_id = rule["variantId"]
        if not isinstance(variant_id, str) or not VARIANT_ID.fullmatch(variant_id) or variant_id == DEFAULT_VARIANT or variant_id in ids:
            return False
        ids.add(variant_id)
        pin = rule["pin"]
        if not isinstance(pin, Mapping) or pin.get("tag") != slot.get("tag") or pin.get("kind") != slot.get("kind") or "variants" in pin:
            return False
    return True


def capabilities_implemented(payload: Mapping[str, Any]) -> bool:
    """Every capability a manifest asks for is one this SDK implements (``capabilities.md``)."""
    return all(isinstance(name, str) and name in SUPPORTED_CAPABILITIES for name in payload.get("requiredCapabilities") or [])

def _tag_of(slot: Any) -> Any:
    return slot.get("tag") if isinstance(slot, Mapping) else None

def _selector_fingerprint(selector: Any) -> str:
    return json.dumps(selector, separators=(",", ":"), ensure_ascii=False)

def _valid_arms(e: Mapping[str, Any], p: Mapping[str, Any]) -> bool:
    """The arms as this SDK will assign over them: well-formed weights, one control first, one override at most."""
    arms = e.get("arms")
    if not isinstance(arms, list) or any(not isinstance(arm, Mapping) or type(arm.get("weightBps")) is not int or not 0 <= arm["weightBps"] <= 10000 or not isinstance(arm.get("arm"), str) or not _ARM_NAME.fullmatch(arm["arm"]) or len(arm["arm"]) > 32 or not isinstance(arm.get("overrides"), list) for arm in arms): return False
    if not 2 <= len(arms) <= 8 or sum(arm["weightBps"] for arm in arms) != 10000 or len({arm["arm"] for arm in arms}) != len(arms): return False
    return arms[0].get("releaseDigest") == p.get("releaseDigest") and len(arms[0]["overrides"]) == 0 and all(len(arm["overrides"]) <= 1 for arm in arms)

def _valid_audience(e: Mapping[str, Any], observations: list[Any]) -> bool:
    a = e["audience"]
    if not isinstance(a, Mapping): return False
    o = next((o for o in observations if o["audienceId"] == a.get("audienceId") and o["tag"] == e.get("tag")), None)
    return o is not None and _selector_fingerprint(o.get("selector")) == _selector_fingerprint(a.get("selector"))

def valid_audience_manifest(p: Mapping[str, Any]) -> bool:
    """The envelope: well-formed audiences and arms on the slots this SDK can serve. A manifest asking for a capability it
    lacks is refused after the signature instead. Sealed segments (0.4.8) are not part of it: what a reader cannot read
    there, it does not measure (``read_segments``)."""
    if not isinstance(p, Mapping): return False
    # 5000.0 is the weight 5000, and a selector bound 1.0 is the bound 1, as in JavaScript (AIR-2611).
    p = js_numbers(p)
    if "experiments" in p:
        listed = p["experiments"]
        if not isinstance(listed, list) or len(listed) > 32 or any(not isinstance(e, Mapping) for e in listed): return False
    slots = p.get("slots")
    if not isinstance(slots, list): return False
    if "observations" in p:
        listed = p["observations"]
        if not isinstance(listed, list) or not 1 <= len(listed) <= 8: return False
    # 0.4.4: variant rules on a slot this SDK serves; never on an arm override (until per-variant experiments).
    # 0.4.8: a rule's ``segments`` only in a manifest that asks for ``segment_rules``.
    segment_rules = isinstance(p.get("requiredCapabilities"), list) and "segment_rules" in p["requiredCapabilities"]
    if not all(_valid_variants(slot, segment_rules) for slot in servable_slots(p)):
        return False
    if any(isinstance(arm, Mapping) and isinstance(override, Mapping) and "variants" in override for e in servable_experiments(p) for arm in (e["arms"] if isinstance(e.get("arms"), list) else []) for override in (arm.get("overrides") if isinstance(arm, Mapping) and isinstance(arm.get("overrides"), list) else [])):
        return False
    served = [_tag_of(slot) for slot in servable_slots(p)]
    # An observation on a skipped slot is skipped with it; one naming no slot at all is refused below.
    named = [_tag_of(slot) for slot in slots]
    observations = [o for o in p.get("observations", []) if not isinstance(o, Mapping) or o.get("tag") in served or o.get("tag") not in named]
    ids: set[str] = set()
    for o in observations:
        if not isinstance(o, Mapping) or not valid_audience_ids([o.get("audienceId")]) or o["audienceId"] in ids or o.get("tag") is None or o.get("tag") not in served or not valid_audience_instant(o.get("observeFrom")): return False
        ids.add(o["audienceId"])
    # A selector this reader cannot read loads and matches nothing (``matches_audience``): unknown is not malformed. The id and the fingerprint stay integrity checks.
    return all(_valid_arms(e, p) and ("audience" not in e or _valid_audience(e, observations)) for e in servable_experiments(p))

def captured_audience_ids(observations: Sequence[Mapping[str, Any]], tag: str, tags: Mapping[str,str], now_ms: float) -> tuple[str, ...]:
    return tuple(sorted(o["audienceId"] for o in observations if o["tag"] == tag and instant(o["observeFrom"]) <= now_ms and matches_audience(o["selector"], tags)))


# 0.4.8: sealed segments (``audiences.md`` › Segments).
_SEGMENT_LIMITS = {"maxAttributes": 8, "maxBuckets": 16, "maxValues": 64}
_AUDIENCE_ID = re.compile(r"aud_[A-Za-z0-9_-]{22}")


@dataclass(frozen=True)
class SegmentMembership:
    """A run's bucket for one sealed attribute: its ``aud_`` id, and whether that is the attribute's Unknown."""
    id: str
    unknown: bool


@dataclass(frozen=True)
class _SealedAttribute:
    """One attribute this reader measures, compiled once: a value → bucket id map, or half-open spans sorted by their low end."""
    key: str
    unknown_id: str
    values: Optional[Mapping[str, str]]
    spans: tuple[tuple[float, float, str], ...]


@dataclass(frozen=True)
class SealedSegments:
    """A ``segments`` block as read once per release (``read_segments`` gives None when there is none): the attributes
    this reader measures, compiled, and whether it read the whole block (False: log ``segments_unreadable``). A block
    unreadable as a whole is ``SealedSegments((), False)``."""
    attributes: tuple[_SealedAttribute, ...]
    whole: bool


def _sealed_attribute(attribute: Any) -> Optional[_SealedAttribute]:
    """One attribute compiled, or None when this reader cannot read it: an unknown ``match`` or member, or any shape or bound it does not take."""
    if not isinstance(attribute, Mapping) or not valid_audience_key(attribute.get("key")) or attribute.get("match") not in ("values", "range") or not set(attribute) <= {"key", "match", "unknownId", "buckets"}:
        return None
    member = attribute["match"]
    unknown_id, buckets = attribute.get("unknownId"), attribute.get("buckets")
    if not isinstance(unknown_id, str) or not _AUDIENCE_ID.fullmatch(unknown_id) or not isinstance(buckets, list) or not 1 <= len(buckets) <= _SEGMENT_LIMITS["maxBuckets"]:
        return None
    # Exactly ``{id, <the match's member>}``: a bucket carrying both members, or the other match's, is unread.
    if not all(isinstance(bucket, Mapping) and isinstance(bucket.get("id"), str) and _AUDIENCE_ID.fullmatch(bucket["id"]) and member in bucket and set(bucket) <= {"id", member} for bucket in buckets):
        return None
    if member == "values":
        by_value: dict[str, str] = {}
        for bucket in buckets:
            listed = bucket["values"]
            if not isinstance(listed, list) or not 1 <= len(listed) <= _SEGMENT_LIMITS["maxValues"] or not all(_audience_string(value, 256) for value in listed):
                return None
            # A value in two buckets (or twice in one) is an overlap.
            for value in listed:
                if value in by_value:
                    return None
                by_value[value] = bucket["id"]
        return _SealedAttribute(attribute["key"], unknown_id, MappingProxyType(by_value), ())
    spans: list[tuple[float, float, str]] = []
    for bucket in buckets:
        bounds = bucket["range"]
        if not isinstance(bounds, Mapping) or not 1 <= len(bounds) or not set(bounds) <= {"gte", "lt"} or not all(_safe_integer(bound) for bound in bounds.values()):
            return None
        low = float(bounds["gte"]) if "gte" in bounds else -math.inf
        high = float(bounds["lt"]) if "lt" in bounds else math.inf
        if not low < high:
            return None
        spans.append((low, high, bucket["id"]))
    spans.sort(key=lambda span: span[0])
    if any(spans[i][0] < spans[i - 1][1] for i in range(1, len(spans))):
        return None
    return _SealedAttribute(attribute["key"], unknown_id, None, tuple(spans))


#: A block this reader can read none of.
_UNREADABLE_SEGMENTS = SealedSegments((), False)


def _repeats_a_key_or_id(attributes: Sequence[Any]) -> bool:
    """A key or an id seen twice anywhere in the block: then no part of it can be trusted to name one bucket."""
    keys: set[str] = set()
    ids: set[str] = set()

    def seen_before(seen: set[str], value: Any) -> bool:
        # A value that is not a string is the attribute's own fault (it is unread below), not a repeat.
        if not isinstance(value, str):
            return False
        if value in seen:
            return True
        seen.add(value)
        return False

    for attribute in attributes:
        if not isinstance(attribute, Mapping):
            continue
        if seen_before(keys, attribute.get("key")) or seen_before(ids, attribute.get("unknownId")):
            return True
        buckets = attribute.get("buckets")
        if isinstance(buckets, list) and any(seen_before(ids, bucket.get("id")) for bucket in buckets if isinstance(bucket, Mapping)):
            return True
    return False


def read_segments(segments: Any = None) -> Optional[SealedSegments]:
    """Reads a block once, checking and compiling it in one pass (``audiences.md`` › Segments › What a reader cannot
    read). Numbers are read as JavaScript reads them (1.0 is 1), without copying the block."""
    # Absent, None and an empty list are all "no block".
    if segments is None:
        return None
    attributes = segments.get("attributes") if isinstance(segments, Mapping) else None
    if not isinstance(attributes, list):
        return _UNREADABLE_SEGMENTS
    if not attributes:
        return None
    # Faults of the whole block: nothing in it is measured.
    if len(attributes) > _SEGMENT_LIMITS["maxAttributes"] or _repeats_a_key_or_id(attributes):
        return _UNREADABLE_SEGMENTS
    # Otherwise each attribute stands alone: one this reader cannot read is skipped, the rest are measured.
    sealed = tuple(compiled for compiled in (_sealed_attribute(attribute) for attribute in attributes) if compiled is not None)
    return SealedSegments(sealed, len(sealed) == len(attributes))


def _sealed_bucket(attribute: _SealedAttribute, value: str) -> Optional[str]:
    """The bucket id a tag value falls in, by exact value or by the audience decimal test against the sorted spans."""
    if attribute.values is not None:
        return attribute.values.get(value)
    if not _AUDIENCE_DECIMAL.fullmatch(value):
        return None
    number = float(value)
    if not math.isfinite(number):
        return None
    for low, high, bucket_id in attribute.spans:
        if number < low:
            return None
        if number < high:
            return bucket_id
    return None


def measure_segments(sealed: Optional[SealedSegments], tags: Mapping[str, str]) -> Mapping[str, SegmentMembership]:
    """A run's bucket per measured attribute of a block read once (``read_segments``), keyed by the attribute's ``key``:
    the matching bucket's id, else the attribute's ``unknownId`` (``unknown=True``). It matches as the leaf
    ``{key, in: values}`` or ``{key, range}`` would under ``matches_audience``, so a missing tag, a word against a range
    or an exponent is Unknown. Ids only: tags and labels never leave this call."""
    out: dict[str, SegmentMembership] = {}
    for attribute in sealed.attributes if sealed is not None else ():
        value = tags.get(attribute.key)
        # A missing tag, or one no leaf could read, is in no bucket: the attribute's Unknown.
        bucket_id = _sealed_bucket(attribute, value) if value is not None and _audience_string(value, 256) else None
        out[attribute.key] = SegmentMembership(attribute.unknown_id, True) if bucket_id is None else SegmentMembership(bucket_id, False)
    return MappingProxyType(out)


def run_audience_ids(segment_ids: Sequence[str], observation_ids: Sequence[str]) -> tuple[str, ...]:
    """The run's ``audienceIds``: the sealed segment ids and the matching observation ids, unique and sorted, at most 8.
    When the two together pass 8, every segment id stays and the lowest observation ids fill what is left."""
    # A block holds at most 8 attributes, so the segment ids alone never pass 8.
    kept = sorted(set(segment_ids))
    room = max(0, 8 - len(kept))
    observed = sorted(set(observation_ids) - set(kept))[:room]
    return tuple(sorted(kept + observed))
