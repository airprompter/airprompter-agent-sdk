"""Generate protocol/examples/*.json with digests computed by the independent
Python canonical encoder, so every example manifest carries a releaseDigest
that the vectors' rules would reproduce. Signatures are structurally valid
placeholders: real signing vectors arrive with the trust-chain ticket.
Writes every example (and refused/*.json) under the directory given; CI
regenerates them and diffs against the committed tree. Usage::

    python3 protocol/tools/gen_examples.py protocol/examples
"""
import base64
import hashlib
import json
import os
import sys

PROTOCOL = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "VERSION"), encoding="utf-8").read().strip()

def canonical(v) -> str:
    return json.dumps(v, sort_keys=True, separators=(",", ":"), ensure_ascii=False)

def sha256_prefixed(data: bytes) -> str:
    return "sha256:" + hashlib.sha256(data).hexdigest()

def b64url(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).decode().rstrip("=")

def inference_input(inference):
    return {k: inference[k] for k in ("maxOutputTokens", "reasoningEffort", "stopSequences", "temperatureMilli", "topPBps") if inference.get(k) is not None}

def digest_input(slots):
    out = []
    for s in sorted(slots, key=lambda s: s["tag"]):
        p = {k: s[k] for k in ("tag", "kind", "artifactId", "versionId", "versionOrdinal", "contentHash", "byteLength", "model")}
        # default and source are digest-bound when present.
        p["variables"] = [{"name": v["name"], "required": v["required"], "trust": v["trust"], **({"default": v["default"]} if v.get("default") is not None else {}), **({"source": v["source"]} if v.get("source") is not None else {}), **({"type": v["type"]} if v.get("type") is not None else {}), **({"choices": v["choices"]} if v.get("choices") is not None else {})} for v in s["variables"]]
        if "steps" in s:
            p["steps"] = [{**{k: st[k] for k in ("stepId", "ordinal", "promptArtifactId", "promptVersionId", "contentHash", "byteLength")}, **({"inference": inference_input(st["inference"])} if st.get("inference") is not None else {})} for st in s["steps"]]
        if s.get("inference") is not None:
            # The inference block is digest-bound when present: its known keys, each only when set.
            p["inference"] = inference_input(s["inference"])
        if s.get("variants") is not None:
            # 0.4.4: the rules as carried, each pin projected as a slot is; 0.4.8: a rule's segments only when present.
            # An independent witness that a rule's segments enter the digest as both SDKs and the reference put them.
            p["variants"] = [{"variantId": r["variantId"], **({"segments": r["segments"]} if "segments" in r else {}), "when": r["when"], "pin": digest_input([r["pin"]])[0]} for r in s["variants"]]
        out.append(p)
    return out

def release_digest(slots, segments=None):
    # 0.4.8: with a segments block the input is {segments, slots}, the block as carried; without one, the bare pins.
    pins = digest_input(slots)
    return sha256_prefixed(canonical(pins if segments is None else {"segments": segments, "slots": pins}).encode("utf-8"))

placeholder_sig = b64url(bytes(range(64)))          # 86 chars, structurally valid, NOT a real signature

def thumbprint(jwk) -> str:
    """RFC 7638: sha256 over the canonical JSON of {crv, kty, x, y}, hex."""
    return hashlib.sha256(canonical({k: jwk[k] for k in ("crv", "kty", "x", "y")}).encode("utf-8")).hexdigest()

# Structurally valid P-256 points are not needed for schema examples; these are fixed test coordinates.
jwk_root = {"kty": "EC", "crv": "P-256", "x": b64url(bytes([1] * 32)), "y": b64url(bytes([2] * 32))}
jwk_platform = {"kty": "EC", "crv": "P-256", "x": b64url(bytes([3] * 32)), "y": b64url(bytes([2] * 32))}
jwk_old = {"kty": "EC", "crv": "P-256", "x": b64url(bytes([4] * 32)), "y": b64url(bytes([2] * 32))}
jwk_customer = {"kty": "EC", "crv": "P-256", "x": b64url(bytes([6] * 32)), "y": b64url(bytes([2] * 32))}
key_platform = thumbprint(jwk_platform)
key_root = thumbprint(jwk_root)
key_old = thumbprint(jwk_old)
key_customer = thumbprint(jwk_customer)

triage_text = b"You are a support triage assistant.\nClassify the ticket below.\n<ticket>{{ticket_body}}</ticket>\n"
reply_text = b"Draft a reply for {{customer_name}} about {{topic}}.\n"
step1_text = b"Summarise: {{document}}\n"
step2_text = b"Translate the summary to {{language}}.\n"
workflow_text = b"summarise -> translate\n"

slots = [
    {
        "tag": "support.triage",
        "kind": "prompt",
        "artifactId": "prm_8b2f3c1d9e4a",
        "versionId": "ver_01j9x4k2m7q8",
        "versionOrdinal": 7,
        "contentHash": sha256_prefixed(triage_text),
        "byteLength": len(triage_text),
        "model": "claude-sonnet-5",
        "variables": [{"name": "ticket_body", "required": True, "trust": "end_user"}],
    },
    {
        "tag": "support.reply",
        "kind": "prompt",
        "artifactId": "prm_1c4d5e6f7a8b",
        "versionId": "ver_01j9x4k2n0aa",
        "versionOrdinal": 3,
        "contentHash": sha256_prefixed(reply_text),
        "byteLength": len(reply_text),
        "model": "gpt-5",
        "variables": [
            {"name": "customer_name", "required": True, "trust": "operator", "source": "runtime"},
            # An optional operator variable may carry a default, rendered when nothing else fills it.
            {"name": "topic", "required": False, "trust": "operator", "default": "your recent order"},
        ],
        # How the model is called, as the version declared it: sealed into the digest, applied by the wrappers.
        # A reasoning model takes an effort and a cap, not a temperature (the control plane refuses what the model cannot take).
        "inference": {"maxOutputTokens": 800, "reasoningEffort": "low"},
    },
    {
        "tag": "docs.summarise-translate",
        "kind": "workflow",
        "artifactId": "wfl_a1b2c3d4e5f6",
        "versionId": "ver_01j9x4k2p1bb",
        "versionOrdinal": 2,
        "contentHash": sha256_prefixed(workflow_text),
        "byteLength": len(workflow_text),
        "model": "claude-sonnet-5",
        "variables": [
            {"name": "document", "required": True, "trust": "end_user"},
            {"name": "language", "required": True, "trust": "operator"},
        ],
        "steps": [
            {"stepId": "docs.summarise-translate#1", "ordinal": 1, "promptArtifactId": "prm_step1", "promptVersionId": "ver_step1", "contentHash": sha256_prefixed(step1_text), "byteLength": len(step1_text)},
            {"stepId": "docs.summarise-translate#2", "ordinal": 2, "promptArtifactId": "prm_step2", "promptVersionId": "ver_step2", "contentHash": sha256_prefixed(step2_text), "byteLength": len(step2_text), "inference": {"temperatureMilli": 0, "maxOutputTokens": 1200}},
        ],
    },
]
slots.sort(key=lambda s: s["tag"])
digest = release_digest(slots)

candidate_triage = dict(slots[1] if slots[1]["tag"] == "support.triage" else next(s for s in slots if s["tag"] == "support.triage"))
candidate_triage = {**candidate_triage, "versionId": "ver_01j9x4k2m7q9", "versionOrdinal": 8, "contentHash": sha256_prefixed(triage_text + b"Be concise.\n"), "byteLength": len(triage_text) + 12}
candidate_slots = [candidate_triage if s["tag"] == "support.triage" else s for s in slots]
candidate_digest = release_digest(candidate_slots)

# One experiment per slot. The reply split tests another prompt under the reply key (the override names a different
# artifactId), and only inside the audience the service observes on that slot.
reply_slot = next(s for s in slots if s["tag"] == "support.reply")
reply_other = {**reply_slot, "artifactId": "prm_retention_script", "versionId": "ver_01j9x4k2m7q1", "versionOrdinal": 1, "contentHash": sha256_prefixed(b"You are a retention specialist.\n"), "byteLength": len(b"You are a retention specialist.\n")}
reply_candidate_digest = release_digest([reply_other if s["tag"] == "support.reply" else s for s in slots])
AUDIENCE_ID = "aud_AAAAAAAAAAAAAAAAAAAAAA"
audience_selector = {"mode": "when", "when": {"any": [{"key": "region", "in": ["eu-west-1", "eu-central-1"]}, {"not": {"key": "plan", "is": "free"}}]}}

manifest_payload = {
    "protocol": PROTOCOL,
    "organizationId": "org_7d3f9a2b",
    "agentId": "agt_4e8c1b6d",
    "target": "prod",
    "generation": 42,
    "releaseDigest": digest,
    "previousReleaseDigest": "sha256:" + "a" * 64,
    "issuedAt": "2026-09-12T10:00:00Z",
    "leaseSeconds": 3600,
    "applyPolicy": "unlock_required",
    "requireCountersign": True,
    "slots": slots,
    "experiments": [
        {
            "experimentId": "exp_2f9c0a1b",
            "tag": "support.triage",
            "salt": b64url(bytes(range(16))),
            "subjectKey": "request",
            "arms": [
                {"arm": "control", "weightBps": 9000, "releaseDigest": digest, "overrides": []},
                {"arm": "candidate", "weightBps": 1000, "releaseDigest": candidate_digest, "overrides": [candidate_triage]},
            ],
            # S9: the signed ramp plan: the fleet walks it on its own clock; the customer unlocked it once.
            "ramp": [
                {"notBefore": "2026-09-13T02:00:00Z", "weightBps": [7500, 2500]},
                {"notBefore": "2026-09-13T04:00:00Z", "weightBps": [5000, 5000]},
                {"notBefore": "2026-09-13T08:00:00Z", "weightBps": [0, 10000]},
            ],
        },
        {
            "experimentId": "exp_6a0d4e2c",
            "tag": "support.reply",
            "salt": b64url(bytes(range(16, 32))),
            "subjectKey": "request",
            "audience": {"audienceId": AUDIENCE_ID, "selector": audience_selector},
            "arms": [
                {"arm": "control", "weightBps": 5000, "releaseDigest": digest, "overrides": []},
                {"arm": "candidate", "weightBps": 5000, "releaseDigest": reply_candidate_digest, "overrides": [reply_other]},
            ],
        },
    ],
    "observations": [{"audienceId": AUDIENCE_ID, "selector": audience_selector, "tag": "support.reply", "observeFrom": "2026-09-12T09:00:00Z"}],
    "directives": [
        {"kind": "request_unlock", "releaseDigest": digest, "requestedBy": "usr_9b1c2d3e", "requestedAt": "2026-09-12T10:00:00Z", "expiresAt": "2026-09-13T10:00:00Z", "note": "Roll during tonight's window."},
        # An arm-scoped disable names its experiment: arm names repeat across experiments.
        {"kind": "disable", "scope": "arm", "experimentId": "exp_6a0d4e2c", "arm": "candidate", "issuedAt": "2026-09-12T10:30:00Z", "reason": "p95 latency doubled on the reply candidate"},
    ],
}

# 0.4.4: one variant rule on the reply slot, for the refused variant examples.
variant_rule = {"variantId": "enterprise", "when": {"key": "plan", "in": ["enterprise", "business"]}, "pin": reply_other}

# 0.4.8: the environment's segments sealed into the release (audiences.md › Segments): company size by range, plan by
# value. A writer emits attributes by key, buckets by id and values sorted. Every digest the manifest names covers the
# block: the release's, each arm's (the manifest's block unchanged) and so each countersignature's.
def segment_id(name):
    return "aud_" + (name + "_" * 22)[:22]
def canonical_segments(attributes):
    attributes = [{**a, "buckets": sorted(({**b, "values": sorted(b["values"])} if "values" in b else b for b in a["buckets"]), key=lambda b: b["id"])} for a in attributes]
    return {"attributes": sorted(attributes, key=lambda a: a["key"])}
segments_block = canonical_segments([
    {"key": "plan", "match": "values", "unknownId": segment_id("planUnknown"), "buckets": [
        {"id": segment_id("planEnterprise"), "values": ["enterprise", "business"]},
        {"id": segment_id("planSelfServe"), "values": ["team", "pro"]},
    ]},
    {"key": "company_size", "match": "range", "unknownId": segment_id("sizeUnknown"), "buckets": [
        {"id": segment_id("size1to10"), "range": {"gte": 1, "lt": 11}},
        {"id": segment_id("size11to1000"), "range": {"gte": 11, "lt": 1001}},
        {"id": segment_id("size1001up"), "range": {"gte": 1001}},
    ]},
])
segments_digest = release_digest(slots, segments_block)
segments_candidate_digest = release_digest(candidate_slots, segments_block)
segments_reply_digest = release_digest([reply_other if s["tag"] == "support.reply" else s for s in slots], segments_block)
segments_digests = {digest: segments_digest, candidate_digest: segments_candidate_digest, reply_candidate_digest: segments_reply_digest}
segments_payload = {
    **manifest_payload,
    "releaseDigest": segments_digest,
    "segments": segments_block,
    "experiments": [{**e, "arms": [{**arm, "releaseDigest": segments_digests[arm["releaseDigest"]]} for arm in e["arms"]]} for e in manifest_payload["experiments"]],
    "directives": [{**d, "releaseDigest": segments_digest} if d["kind"] == "request_unlock" else d for d in manifest_payload["directives"]],
}

manifest = {
    "payload": manifest_payload,
    "signatures": [{"keyId": key_platform, "alg": "ES256", "sig": placeholder_sig}],
    "countersignatures": [
        {"keyId": key_customer, "alg": "ES256", "releaseDigest": digest, "sig": placeholder_sig, "signedAt": "2026-09-12T09:30:00Z"},
        {"keyId": key_customer, "alg": "ES256", "releaseDigest": candidate_digest, "sig": placeholder_sig, "signedAt": "2026-09-12T09:31:00Z"},
        {"keyId": key_customer, "alg": "ES256", "releaseDigest": reply_candidate_digest, "sig": placeholder_sig, "signedAt": "2026-09-12T09:32:00Z"},
    ],
}

manifest_with_segments = {**manifest, "payload": segments_payload, "countersignatures": [{**c, "releaseDigest": segments_digests[c["releaseDigest"]]} for c in manifest["countersignatures"]]}

# 0.4.8: a valid release whose reply slot carries segment rules (audiences.md › Segments › Segment rules), each rule's
# segments sorted, its `when` the AND of those buckets' leaves in the order of segments, and the rules sorted by
# variantId. Its digest is this encoder's, the rules' segments in it, so the reference reproducing it in
# conformance/run.mjs witnesses the projection. AirPrompter refuses variants and a running experiment on one slot, so
# the reply experiment (and the disable naming it) is left out; the triage experiment's arms and countersignatures
# carry this release's digests.
def bucket_leaf(segment):
    for attribute in segments_block["attributes"]:
        for bucket in attribute["buckets"]:
            if bucket["id"] == segment:
                return {"key": attribute["key"], "in": bucket["values"]} if "values" in bucket else {"key": attribute["key"], "range": bucket["range"]}
    raise SystemExit(f"no bucket {segment}")
def segment_rule(variant_id, segments, pin):
    segments = sorted(segments)  # code-point order, the same as UTF-16 code units for these ASCII ids
    leaves = [bucket_leaf(s) for s in segments]
    return {"variantId": variant_id, "segments": segments, "when": leaves[0] if len(leaves) == 1 else {"all": leaves}, "pin": pin}
segment_rules = sorted([
    segment_rule("enterprise-small", [segment_id("size1to10"), segment_id("planEnterprise")], reply_other),
    segment_rule("self-serve", [segment_id("planSelfServe")], reply_other),
], key=lambda r: r["variantId"])
segment_rule_slots = [{**s, "variants": segment_rules} if s["tag"] == "support.reply" else s for s in slots]
segment_rules_digest = release_digest(segment_rule_slots, segments_block)
segment_rules_candidate_digest = release_digest([candidate_triage if s["tag"] == "support.triage" else s for s in segment_rule_slots], segments_block)
segment_rules_digests = {digest: segment_rules_digest, candidate_digest: segment_rules_candidate_digest}
triage_experiment = next(e for e in manifest_payload["experiments"] if e["tag"] == "support.triage")
segment_rules_payload = {
    **segments_payload,
    # A rule carrying segments asks for segment_rules (0.4.8), so a 0.4 reader without it refuses the release by name.
    "requiredCapabilities": ["segment_rules", "variant_rules"],
    "releaseDigest": segment_rules_digest,
    "slots": segment_rule_slots,
    "experiments": [{**triage_experiment, "arms": [{**arm, "releaseDigest": segment_rules_digests[arm["releaseDigest"]]} for arm in triage_experiment["arms"]]}],
    "directives": [{**d, "releaseDigest": segment_rules_digest} for d in manifest_payload["directives"] if d["kind"] == "request_unlock"],
}
manifest_with_segment_rules = {**manifest, "payload": segment_rules_payload, "countersignatures": [{**c, "releaseDigest": segment_rules_digests[c["releaseDigest"]]} for c in manifest["countersignatures"] if c["releaseDigest"] in segment_rules_digests]}

jwk = jwk_root
key_set = {
    "signed": {
        "type": "root",
        "protocol": PROTOCOL,
        "purpose": "platform",
        "environment": "prod",
        "version": 3,
        "expires": "2026-12-11T00:00:00Z",
        "keys": {
            key_root: {"keyType": "ecdsa-p256", "scheme": "ES256", "publicKey": jwk_root},
            key_platform: {"keyType": "ecdsa-p256", "scheme": "ES256", "publicKey": jwk_platform, "notBefore": "2026-09-01T00:00:00Z"},
            key_old: {"keyType": "ecdsa-p256", "scheme": "ES256", "publicKey": jwk_old, "notAfter": "2026-10-01T00:00:00Z"},
        },
        "roles": {
            "root": {"keyIds": [key_root], "threshold": 1},
            "targets": {"keyIds": [key_platform, key_old], "threshold": 1},
        },
    },
    "signatures": [{"keyId": key_root, "alg": "ES256", "sig": placeholder_sig}],
}

payload_bytes = {}
for s in slots:
    payload_bytes[s["contentHash"]] = {"support.triage": triage_text, "support.reply": reply_text, "docs.summarise-translate": workflow_text}[s["tag"]]
payload_bytes[sha256_prefixed(step1_text)] = step1_text
payload_bytes[sha256_prefixed(step2_text)] = step2_text
payload_bytes[candidate_triage["contentHash"]] = triage_text + b"Be concise.\n"
payload_bytes[reply_other["contentHash"]] = b"You are a retention specialist.\n"

bundle_plain = {
    "format": "apbundle",
    "version": 1,
    "protocol": PROTOCOL,
    "encryption": {
        "scheme": "none",
        "contents": {
            "createdAt": "2026-09-12T10:05:00Z",
            "notAfter": "2026-10-12T10:05:00Z",
            "manifest": manifest,
            "keySet": key_set,
            "payloads": [{"contentHash": h, "byteLength": len(b), "bytes": b64url(b)} for h, b in sorted(payload_bytes.items())],
        },
    },
}
bundle_encrypted = {
    "format": "apbundle",
    "version": 1,
    "protocol": PROTOCOL,
    "encryption": {
        "scheme": "hpke-x25519-hkdf-sha256-aes-256-gcm",
        "recipientKeyId": hashlib.sha256(canonical({"crv": "X25519", "kty": "OKP", "x": b64url(bytes([8] * 32))}).encode("utf-8")).hexdigest(),
        "enc": b64url(bytes([7] * 32)),
        "info": "airprompter-apbundle-v1",
        "ciphertext": b64url(bytes([9] * 96)),
    },
}

heartbeat_request = {
    "protocol": PROTOCOL,
    "capabilities": [],
    "registration": {"tagKeys": ["plan", "region"], "prompts": [{"tag": "support.reply", "displayName": "Support reply"}]},
    "runCounters": {"passthrough": {}},
    "instanceId": "inst_5f3c9a2b7e1d4c08",
    "instanceClass": "resident",
    "heartbeatIntervalSeconds": 300,
    "sdk": {"name": "airprompterd", "version": "1.0.0", "protocolRange": ">=0.4.0 <0.5.0"},
    "host": {"os": "linux", "arch": "arm64", "runtime": "node/22.11.0"},
    "syncMode": "resident",
    "generation": {"active": 41, "staged": 42},
    "activeReleaseDigest": "sha256:" + "a" * 64,
    "stagedReleaseDigest": digest,
    "applyState": "awaiting_unlock",
    "signingKeyId": key_platform,
    "storageProtection": "kms",
    # The variable names this instance can fill from the application's own sources (docs/variables.md): names only.
    "catalog": {"models": ["claude-sonnet-5", "gpt-5"], "variables": ["customer_name"], "tools": [{"name": "lookup_customer", "description": "Look up the signed-in customer and their recent orders.", "inputs": []}, {"name": "web_search"}], "reportedAt": "2026-09-12T10:04:00Z"},
    "lease": {"expiresAt": "2026-09-12T11:00:00Z", "expired": False},
    "localRollback": {"active": False, "forced": False},
    "spool": {"depthSegments": 3, "depthBytes": 41210, "droppedSegments": 0, "quarantinedSegments": 0, "lastUploadAt": "2026-09-12T10:03:30Z"},
    "unlockRequestsSeen": [],
    "disabled": {"agent": False, "slots": []},
    "applyPolicy": {"effective": "unlock_required", "source": "pinned"},
}
heartbeat_response = {
    "uploadGrant": {
        "grantId": "grt_0c1d2e3f4a5b6c7d",
        "url": "https://telemetry-ingest.s3.eu-central-1.amazonaws.com/",
        "fields": {
            "key": "org/org_7d3f9a2b/agent/agt_4e8c1b6d/prod/inst_5f3c9a2b7e1d4c08/${filename}",
            "policy": "eyJleHBpcmF0aW9uIjoi...",
            "x-amz-signature": "3f1e...",
            "x-amz-meta-grant-id": "grt_0c1d2e3f4a5b6c7d",
            "x-amz-server-side-encryption": "aws:kms",
        },
        "keyPrefix": "org/org_7d3f9a2b/agent/agt_4e8c1b6d/prod/inst_5f3c9a2b7e1d4c08/",
        "expiresAt": "2026-09-12T10:19:00Z",
        "maxObjectBytes": 1048576,
        "contentType": "application/x-ndjson",
    },
    "uploadIntervalSeconds": 60,
    "pollSeconds": 30,
    "edgePointerUrl": "https://edge.airprompter.com/g/" + b64url(bytes([5] * 32)) + "/generation.json",
    # S3: the origin's generation rides the authenticated answer; a pointer that says less is behind.
    "latestGeneration": 42,
}
heartbeat_throttled = {"pollSeconds": 120, "uploadIntervalSeconds": 600, "retryAfterSeconds": 300}
edge_pointer = {"generation": 42, "releaseDigest": digest, "leaseSeconds": 3600, "issuedAt": "2026-09-12T10:00:00Z"}

# Refused examples: structurally wrong documents the schema must reject.
refused = {
    "manifest.prompt-slot-with-steps.json": {"schema": "manifest", "reason": "workflow slots carry steps; prompt slots never do", "document": {**manifest, "payload": {**manifest_payload, "slots": [{**slots[0], "kind": "prompt", "steps": slots[0].get("steps", [{"stepId": "x#1", "ordinal": 1, "promptArtifactId": "a", "promptVersionId": "b", "contentHash": "sha256:" + "0" * 64, "byteLength": 1}])}]}}},
    "manifest.prompt-text-inside.json": {"schema": "manifest", "reason": "no prompt text is ever inside a manifest (additionalProperties: false)", "document": {**manifest, "payload": {**manifest_payload, "slots": [{**slots[0], "text": "You are..."}]}}},
    "manifest.unknown-directive.json": {"schema": "manifest", "reason": "directive kinds are a closed set", "document": {**manifest, "payload": {**manifest_payload, "directives": [{"kind": "reboot", "issuedAt": "2026-09-12T10:00:00Z"}]}}},
    "manifest.no-signature.json": {"schema": "manifest", "reason": "an unsigned envelope is not a manifest", "document": {**manifest, "signatures": []}},
    "manifest.generation-zero.json": {"schema": "manifest", "reason": "generation starts at 1", "document": {**manifest, "payload": {**manifest_payload, "generation": 0}}},
    "manifest.uppercase-tag.json": {"schema": "manifest", "reason": "slot tags follow the tag grammar", "document": {**manifest, "payload": {**manifest_payload, "slots": [{**slots[0], "tag": "Support.Triage"}]}}},
    # A default belongs to an optional operator variable only; a source is one of two words.
    "manifest.variable-default-on-required.json": {"schema": "manifest", "reason": "a default belongs to an optional variable ", "document": {**manifest, "payload": {**manifest_payload, "slots": [{**slots[1], "variables": [{"name": "customer_name", "required": True, "trust": "operator", "default": "there"}]}]}}},
    "manifest.variable-default-on-end-user.json": {"schema": "manifest", "reason": "an end-user variable never carries a default ", "document": {**manifest, "payload": {**manifest_payload, "slots": [{**slots[0], "variables": [{"name": "ticket_body", "required": False, "trust": "end_user", "default": "no ticket"}]}]}}},
    "manifest.variable-source-unknown.json": {"schema": "manifest", "reason": "a variable's source is caller or runtime ", "document": {**manifest, "payload": {**manifest_payload, "slots": [{**slots[1], "variables": [{"name": "customer_name", "required": True, "trust": "operator", "source": "seal"}]}]}}},
    # 0.4.5: a type is one of nine words; choices are distinct, non-empty strings.
    "manifest.variable-type-unknown.json": {"schema": "manifest", "reason": "a variable's type is one of the nine in variable-values.md ", "document": {**manifest, "payload": {**manifest_payload, "slots": [{**slots[1], "variables": [{"name": "customer_name", "required": True, "trust": "operator", "type": "file"}]}]}}},
    "manifest.variable-choices-repeated.json": {"schema": "manifest", "reason": "a variable's choices are distinct ", "document": {**manifest, "payload": {**manifest_payload, "slots": [{**slots[1], "variables": [{"name": "customer_name", "required": True, "trust": "operator", "choices": ["warm", "warm"]}]}]}}},
    "manifest.slot-disable-without-tag.json": {"schema": "manifest", "reason": "a slot-scoped disable names the slot", "document": {**manifest, "payload": {**manifest_payload, "directives": [{"kind": "disable", "scope": "slot", "issuedAt": "2026-09-12T10:00:00Z"}]}}},
    "manifest.arm-disable-without-arm.json": {"schema": "manifest", "reason": "an arm-scoped disable names the arm (S9)", "document": {**manifest, "payload": {**manifest_payload, "directives": [{"kind": "disable", "scope": "arm", "issuedAt": "2026-09-12T10:00:00Z"}]}}},
    "manifest.arm-disable-without-experiment.json": {"schema": "manifest", "reason": "an arm-scoped disable names its experiment: arm names repeat across experiments", "document": {**manifest, "payload": {**manifest_payload, "directives": [{"kind": "disable", "scope": "arm", "arm": "candidate", "issuedAt": "2026-09-12T10:00:00Z"}]}}},
    "manifest.ramp-step-one-weight.json": {"schema": "manifest", "reason": "a ramp step carries one weight per arm (S9)", "document": {**manifest, "payload": {**manifest_payload, "experiments": [{**manifest_payload["experiments"][0], "ramp": [{"notBefore": "2026-09-13T02:00:00Z", "weightBps": [10000]}]}, manifest_payload["experiments"][1]]}}},
    "manifest.experiments-entry-without-tag.json": {"schema": "manifest", "reason": "every experiments[] entry names the slot it splits (S16)", "document": {**manifest, "payload": {**manifest_payload, "experiments": [{k: v for k, v in manifest_payload["experiments"][0].items() if k != "tag"}, manifest_payload["experiments"][1]]}}},
    # One wire: another major is refused, and the older shapes are unknown members.
    "manifest.protocol2.json": {"schema": "manifest", "reason": "protocol 2.0.0 is not this wire: only the 0.4 line is", "document": {**manifest, "payload": {**manifest_payload, "protocol": "2.0.0"}}},
    "manifest.audience-empty-conditions.json": {"schema": "manifest", "reason": "an empty condition list cannot mean fleet-wide", "document": {**manifest, "payload": {**manifest_payload, "observations": [{**manifest_payload["observations"][0], "selector": {"mode": "when", "when": {"all": []}}}]}}},
    # 0.4.4: variant rules. A rule on the reply slot serves `reply_other` to enterprise plans.
    "manifest.variants-without-capability.json": {"schema": "manifest", "reason": "a manifest whose slot carries variants lists variant_rules in requiredCapabilities (0.4.4)", "document": {**manifest, "payload": {**manifest_payload, "slots": [{**s, "variants": [variant_rule]} if s["tag"] == "support.reply" else s for s in slots]}}},
    # 0.4.7 (AIR-2227): a golden set that repeats each case asks for scenario_repeats, so a reader that would run it once refuses.
    "manifest.golden-repeats-without-capability.json": {"schema": "manifest", "reason": "a manifest whose slot's golden set carries repeats lists scenario_repeats in requiredCapabilities (0.4.7)", "document": {**manifest, "payload": {**manifest_payload, "slots": [{**s, "goldenSet": {"setId": "gs_20260912", "cases": 2, "contentHash": "sha256:" + "3" * 64, "byteLength": 300, "minPassBps": 10000, "repeats": 3}} if s["tag"] == "support.reply" else s for s in slots]}}},
    "manifest.variant-id-default.json": {"schema": "manifest", "reason": "default names the slot's own pin and is never a variantId (0.4.4)", "document": {**manifest, "payload": {**manifest_payload, "requiredCapabilities": ["variant_rules"], "slots": [{**s, "variants": [{**variant_rule, "variantId": "default"}]} if s["tag"] == "support.reply" else s for s in slots]}}},
    "manifest.variant-pin-with-variants.json": {"schema": "manifest", "reason": "a variant's pin carries no variants of its own (0.4.4)", "document": {**manifest, "payload": {**manifest_payload, "requiredCapabilities": ["variant_rules"], "slots": [{**s, "variants": [{**variant_rule, "pin": {**reply_other, "variants": [variant_rule]}}]} if s["tag"] == "support.reply" else s for s in slots]}}},
    "manifest.override-with-variants.json": {"schema": "manifest", "reason": "an arm override carries no variants (0.4.4)", "document": {**manifest, "payload": {**manifest_payload, "requiredCapabilities": ["variant_rules"], "experiments": [manifest_payload["experiments"][0], {**manifest_payload["experiments"][1], "arms": [manifest_payload["experiments"][1]["arms"][0], {**manifest_payload["experiments"][1]["arms"][1], "overrides": [{**reply_other, "variants": [variant_rule]}]}]}]}}},
    # 0.4.8: with a segments block every variant rule names its segment combination; without one, none does.
    "manifest.segments-rule-without-segments.json": {"schema": "manifest", "reason": "with a segments block every variant rule names its segment combination in segments (0.4.8)", "document": {**manifest, "payload": {**segments_payload, "requiredCapabilities": ["variant_rules"], "slots": [{**s, "variants": [variant_rule]} if s["tag"] == "support.reply" else s for s in slots]}}},
    "manifest.rule-segments-without-block.json": {"schema": "manifest", "reason": "without a segments block no variant rule names segments (0.4.8)", "document": {**manifest, "payload": {**manifest_payload, "requiredCapabilities": ["segment_rules", "variant_rules"], "slots": [{**s, "variants": [{**variant_rule, "segments": [segment_id("planEnterprise")]}]} if s["tag"] == "support.reply" else s for s in slots]}}},
    # 0.4.8: a manifest whose rule carries segments lists segment_rules, so a 0.4 reader without it refuses it by name.
    "manifest.segment-rules-without-capability.json": {"schema": "manifest", "reason": "a manifest whose variant rule carries segments lists segment_rules in requiredCapabilities (0.4.8)", "document": {**manifest_with_segment_rules, "payload": {**segment_rules_payload, "requiredCapabilities": ["variant_rules"]}}},
    "manifest.slot-requires-empty.json": {"schema": "manifest", "reason": "a slot of another kind names at least one capability it requires", "document": {**manifest, "payload": {**manifest_payload, "slots": [{"tag": "support.triage", "kind": "later_kind", "requires": []}]}}},
    "key-set.wrong-curve.json": {"schema": "key-set", "reason": "only P-256 keys in this protocol line", "document": {**key_set, "signed": {**key_set["signed"], "keys": {key_root: {"keyType": "ecdsa-p256", "scheme": "ES256", "publicKey": {**jwk, "crv": "P-384"}}}}}},
    "key-set.non-thumbprint-key-id.json": {"schema": "key-set", "reason": "key ids are thumbprints, lowercase hex", "document": {**key_set, "signed": {**key_set["signed"], "keys": {**key_set["signed"]["keys"], "root-2026-09-prod": key_set["signed"]["keys"][key_root]}}}},
    "key-set.missing-targets-role.json": {"schema": "key-set", "reason": "root metadata always names the targets role", "document": {**key_set, "signed": {**key_set["signed"], "roles": {"root": key_set["signed"]["roles"]["root"]}}}},
    "bundle.unknown-scheme.json": {"schema": "bundle", "reason": "encryption schemes are a closed set", "document": {**bundle_encrypted, "encryption": {**bundle_encrypted["encryption"], "scheme": "aes-128-cbc"}}},
    "bundle.plaintext-without-contents.json": {"schema": "bundle", "reason": "a plaintext bundle carries its contents", "document": {**bundle_plain, "encryption": {"scheme": "none"}}},
    "heartbeat.request.with-prompt-text.json": {"schema": "heartbeat-request", "reason": "content-free by schema: no free-form members", "document": {**heartbeat_request, "lastPrompt": "You are..."}},
    "heartbeat.request.hostname-instance.json": {"schema": "heartbeat-request", "reason": "instanceId is random and opaque, never a hostname", "document": {**heartbeat_request, "instanceId": "web-01.acme.internal"}},
    "heartbeat.request.audience-values.json": {"schema": "heartbeat-request", "reason": "registration never carries observed tag values", "document": {**heartbeat_request, "registration": {**heartbeat_request["registration"], "tagValues": {"region": "eu-west-1"}}}},
    "heartbeat.request.tool-argument-values.json": {"schema": "heartbeat-request", "reason": "a reported tool has input names, never the values it received", "document": {**heartbeat_request, "catalog": {**heartbeat_request["catalog"], "tools": [{"name": "refund_order", "inputs": {"order_id": "A-1"}}]}}},
    "heartbeat.request.root-refusal-release-code.json": {"schema": "heartbeat-request", "reason": "rootRefusal names a root-document refusal (R1-R5), never a release's (0.4.3)", "document": {**heartbeat_request, "rootRefusal": {"reason": "signature_invalid", "at": "2026-09-12T10:02:00.000Z"}}},
    "heartbeat.request.policy-source-unknown.json": {"schema": "heartbeat-request", "reason": "the apply policy's source is a closed set (S4)", "document": {**heartbeat_request, "applyPolicy": {"effective": "auto", "source": "cloud"}}},
    "heartbeat.response.grant-too-large.json": {"schema": "heartbeat-response", "reason": "a grant never allows objects above 1 MiB", "document": {**heartbeat_response, "uploadGrant": {**heartbeat_response["uploadGrant"], "maxObjectBytes": 10485760}}},
    "heartbeat.response.http-grant.json": {"schema": "heartbeat-response", "reason": "grants are https only", "document": {**heartbeat_response, "uploadGrant": {**heartbeat_response["uploadGrant"], "url": "http://telemetry-ingest.example/"}}},
    "edge-pointer.generation-zero.json": {"schema": "edge-pointer", "reason": "the pointer exists only after the first promotion", "document": {**edge_pointer, "generation": 0}},
}

# S8: store.json, the host's record. Format 1, format 2 (the writer, the S4 pin) and format 3 (AIR-2610: the signed
# manifest of a verified, not-activated generation whose disables stand across a restart).
store_v1 = {
    "version": 1,
    "agentId": "agt_7Qx2mN9pLk3sRt4v",
    "target": "prod",
    "instanceId": "i-c3VwZXJzZWNyZXQ",
    "wrappedDek": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    "storageProtection": "os_keystore",
    "active": "A",
    "staged": None,
    "generation": 41,
    "root": key_set,
    "updatedAt": "2026-09-12T10:03:00Z",
}
store_v2 = {**store_v1, "version": 2, "writer": {"name": "airprompterd", "version": "0.1.0"}, "applyPolicyPin": {"value": "unlock_required", "source": "manifest", "generation": 41, "setAt": "2026-09-12T10:03:00Z"}}
store_v3 = {**store_v2, "version": 3, "writer": {"name": "agent-sdk-typescript", "version": "0.4.8"}, "refusedDisables": {"manifest": manifest, "recordedAt": "2026-09-12T10:31:00Z"}}
refused.update({
    "store.newer-format.json": {"schema": "store", "reason": "a reader at format 3 refuses format 4 with store_newer, naming the writer (S8)", "document": {**store_v3, "version": 4}},
    "store.v3-without-record.json": {"schema": "store", "reason": "format 3 is written only while the file holds refusedDisables; without it the file is format 2", "document": {k: v for k, v in store_v3.items() if k != "refusedDisables"}},
    "store.v3-unsigned-record.json": {"schema": "store", "reason": "the kept manifest is the signed one, so a restart can re-verify it", "document": {**store_v3, "refusedDisables": {**store_v3["refusedDisables"], "manifest": {**manifest, "signatures": []}}}},
    "store.v2-with-record.json": {"schema": "store", "reason": "a format-2 file carries no refusedDisables: a format-2 reader would drop it unseen", "document": {**store_v2, "refusedDisables": store_v3["refusedDisables"]}},
    "store.v2-without-writer.json": {"schema": "store", "reason": "format 2 names its writer", "document": {k: v for k, v in store_v2.items() if k != "writer"}},
    "store.unknown-field.json": {"schema": "store", "reason": "store.json carries no prompt text and no free-form members", "document": {**store_v2, "lastPrompt": "You are..."}},
})

# daemon.md (draft 3): the telemetry daemon's discovery file, and the manifest an SDK writes beside each closed segment.
# The manifest's report is the writer's own heartbeat request without `spool` — the daemon adds its view of the host.
daemon_discovery = {
    "format": 1,
    "kind": "daemon",
    "daemon": {"name": "airprompterd", "version": "0.3.0"},
    "pid": 4242,
    "organizationId": "org_7d3f9a2b",
    "agentId": "agt_4e8c1b6d",
    "target": "prod",
    "spoolDir": "/var/lib/airprompter/airprompter/agt_4e8c1b6d/prod/spool/telemetry",
    "startedAt": "2026-09-12T09:00:00Z",
    "heartbeatAt": "2026-09-12T10:04:00Z",
    "uploadIntervalSeconds": 300,
    "sink": "airprompter",
    "upload": {"lastUploadAt": "2026-09-12T10:03:30Z", "backoffUntil": None, "sentSegments": 41, "quarantinedSegments": 0, "droppedSegments": 0, "depthSegments": 3, "depthBytes": 41210},
}
segment_report = {k: v for k, v in heartbeat_request.items() if k != "spool"}
segment_report = {**segment_report, "sdk": {"name": "agent-sdk-typescript", "version": "1.0.0", "protocolRange": ">=0.4.0 <0.5.0"}, "syncMode": "offline"}
spool_manifest = {
    "format": 1,
    "kind": "segment",
    "segment": "seg-inst_5f3c9a2b7e1d4c08-29817484-0.ndjson",
    "bytes": 18234,
    "sha256": "sha256:" + "5" * 64,
    "rows": 12,
    "instanceId": "inst_5f3c9a2b7e1d4c08",
    "organizationId": "org_7d3f9a2b",
    "agentId": "agt_4e8c1b6d",
    "target": "prod",
    "closedAt": "2026-09-12T10:04:10Z",
    "report": segment_report,
}
refused.update({
    "daemon.newer-format.json": {"schema": "daemon", "reason": "a reader ignores a discovery file of a format it does not know", "document": {**daemon_discovery, "format": 2}},
    "daemon.with-key.json": {"schema": "daemon", "reason": "the discovery file names a folder and a status — never a key", "document": {**daemon_discovery, "apiKey": "apa_live_..."}},
    "daemon.no-spool-dir.json": {"schema": "daemon", "reason": "a discovery file without the folder it scans tells an SDK nothing", "document": {k: v for k, v in daemon_discovery.items() if k != "spoolDir"}},
    "spool-manifest.report-with-spool.json": {"schema": "spool-manifest", "reason": "the report leaves `spool` to the daemon, which reports the host's spool", "document": {**spool_manifest, "report": {**segment_report, "spool": heartbeat_request["spool"]}}},
    "spool-manifest.no-digest.json": {"schema": "spool-manifest", "reason": "a manifest names its segment's SHA-256, so a changed segment is caught before it is sent", "document": {k: v for k, v in spool_manifest.items() if k != "sha256"}},
    "spool-manifest.oversize.json": {"schema": "spool-manifest", "reason": "a segment is at most 1 MiB", "document": {**spool_manifest, "bytes": 2 * 1048576}},
    "spool-manifest.prompt-text-in-report.json": {"schema": "spool-manifest", "reason": "the report is the heartbeat's closed shape: no free-form member, no prompt text", "document": {**spool_manifest, "report": {**segment_report, "lastPrompt": "You are..."}}},
})

# Every refused document names where the schema refuses it (`at`, an instance path) and the code an SDK answers with
# (`code`: `schema_invalid` where only the schema can tell). run.mjs and both SDKs assert these, not just that it fails.
REFUSED_AT = {
    "manifest.prompt-slot-with-steps.json": ("/payload/slots/0", "schema_invalid"),
    "manifest.prompt-text-inside.json": ("/payload/slots/0", "schema_invalid"),
    "manifest.unknown-directive.json": ("/payload/directives/0", "directive_unknown"),
    "manifest.no-signature.json": ("/signatures", "schema_invalid"),
    "manifest.generation-zero.json": ("/payload/generation", "schema_invalid"),
    "manifest.uppercase-tag.json": ("/payload/slots/0", "schema_invalid"),
    "manifest.variable-default-on-required.json": ("/payload/slots/0", "schema_invalid"),
    "manifest.variable-default-on-end-user.json": ("/payload/slots/0", "schema_invalid"),
    "manifest.variable-source-unknown.json": ("/payload/slots/0", "schema_invalid"),
    "manifest.variable-type-unknown.json": ("/payload/slots/0", "schema_invalid"),
    "manifest.variable-choices-repeated.json": ("/payload/slots/0", "schema_invalid"),
    "manifest.slot-disable-without-tag.json": ("/payload/directives/0", "schema_invalid"),
    "manifest.arm-disable-without-arm.json": ("/payload/directives/0", "schema_invalid"),
    "manifest.arm-disable-without-experiment.json": {"schema": "manifest", "reason": "an arm-scoped disable names its experiment: arm names repeat across experiments", "document": {**manifest, "payload": {**manifest_payload, "directives": [{"kind": "disable", "scope": "arm", "arm": "candidate", "issuedAt": "2026-09-12T10:00:00Z"}]}}},
    "manifest.arm-disable-without-experiment.json": ("/payload/directives/0", "experiment_conflict"),
    "manifest.ramp-step-one-weight.json": ("/payload/experiments/0/ramp/0/weightBps", "ramp_invalid"),
    "manifest.experiments-entry-without-tag.json": ("/payload/experiments/0", "experiment_conflict"),
    "manifest.protocol2.json": ("/payload/protocol", "protocol_unsupported"),
    "manifest.audience-empty-conditions.json": ("/payload/observations/0/selector", "protocol_unsupported"),
    "manifest.slot-requires-empty.json": ("/payload/slots/0/requires", "schema_invalid"),
    "manifest.variants-without-capability.json": ("/payload", "schema_invalid"),
    "manifest.golden-repeats-without-capability.json": ("/payload", "schema_invalid"),
    "manifest.variant-id-default.json": ("/payload/slots/1", "protocol_unsupported"),
    "manifest.variant-pin-with-variants.json": ("/payload/slots/1", "protocol_unsupported"),
    "manifest.override-with-variants.json": ("/payload/experiments/1/arms/1/overrides/0", "protocol_unsupported"),
    "manifest.segments-rule-without-segments.json": ("/payload", "schema_invalid"),
    "manifest.rule-segments-without-block.json": ("/payload", "schema_invalid"),
    "manifest.segment-rules-without-capability.json": ("/payload", "protocol_unsupported"),
    "key-set.wrong-curve.json": ("/signed/keys", "schema_invalid"),
    "key-set.non-thumbprint-key-id.json": ("/signed/keys", "schema_invalid"),
    "key-set.missing-targets-role.json": ("/signed/roles", "schema_invalid"),
    "bundle.unknown-scheme.json": ("/encryption", "schema_invalid"),
    "bundle.plaintext-without-contents.json": ("/encryption", "schema_invalid"),
    "heartbeat.request.with-prompt-text.json": ("", "schema_invalid"),
    "heartbeat.request.hostname-instance.json": ("/instanceId", "schema_invalid"),
    "heartbeat.request.audience-values.json": ("/registration", "schema_invalid"),
    "heartbeat.request.tool-argument-values.json": ("/catalog/tools/0/inputs", "schema_invalid"),
    "heartbeat.request.policy-source-unknown.json": ("/applyPolicy/source", "schema_invalid"),
    "heartbeat.request.root-refusal-release-code.json": ("/rootRefusal/reason", "schema_invalid"),
    "heartbeat.response.grant-too-large.json": ("/uploadGrant/maxObjectBytes", "schema_invalid"),
    "heartbeat.response.http-grant.json": ("/uploadGrant/url", "schema_invalid"),
    "edge-pointer.generation-zero.json": ("/generation", "schema_invalid"),
    "store.newer-format.json": ("/version", "schema_invalid"),
    "store.v3-without-record.json": ("", "schema_invalid"),
    "store.v3-unsigned-record.json": ("/refusedDisables/manifest/signatures", "schema_invalid"),
    "store.v2-with-record.json": ("", "schema_invalid"),
    "store.v2-without-writer.json": ("", "schema_invalid"),
    "store.unknown-field.json": ("", "schema_invalid"),
    "daemon.newer-format.json": ("/format", "schema_invalid"),
    "daemon.with-key.json": ("", "schema_invalid"),
    "daemon.no-spool-dir.json": ("", "schema_invalid"),
    "spool-manifest.report-with-spool.json": ("/report", "schema_invalid"),
    "spool-manifest.no-digest.json": ("", "schema_invalid"),
    "spool-manifest.oversize.json": ("/bytes", "schema_invalid"),
    "spool-manifest.prompt-text-in-report.json": ("/report", "schema_invalid"),
}
if set(REFUSED_AT) != set(refused):
    raise SystemExit(f"refused fixtures and REFUSED_AT disagree: {sorted(set(REFUSED_AT) ^ set(refused))}")

root = sys.argv[1]
os.makedirs(os.path.join(root, "refused"), exist_ok=True)
def write(name, doc):
    with open(os.path.join(root, name), "w", encoding="utf-8") as f:
        json.dump(doc, f, indent=2, ensure_ascii=False)
        f.write("\n")
write("manifest.json", manifest)
write("manifest.with-segments.json", manifest_with_segments)
write("manifest.with-segment-rules.json", manifest_with_segment_rules)
write("key-set.json", key_set)
write("bundle.plaintext.json", bundle_plain)
write("bundle.encrypted.json", bundle_encrypted)
write("heartbeat.request.json", heartbeat_request)
write("heartbeat.response.json", heartbeat_response)
write("heartbeat.response.throttled.json", heartbeat_throttled)
write("edge-pointer.json", edge_pointer)
write("store.v1.json", store_v1)
write("store.v2.json", store_v2)
write("store.v3.json", store_v3)
write("daemon.json", daemon_discovery)
write("spool-manifest.json", spool_manifest)
for name, entry in refused.items():
    at, code = REFUSED_AT[name]
    write(os.path.join("refused", name), {**entry, "code": code, "at": at})
print("releaseDigest", digest)
print("candidateDigest", candidate_digest)
print("replyCandidateDigest", reply_candidate_digest)
print("segmentsReleaseDigest", segments_digest)
print("segmentRulesReleaseDigest", segment_rules_digest)
