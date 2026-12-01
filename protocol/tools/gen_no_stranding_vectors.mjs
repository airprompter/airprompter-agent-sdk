/** The no-stranding vectors (AIR-2002): a host that verified a release keeps serving it whatever AirPrompter does —
 * its API key revoked, the service refusing or gone, a payload it no longer stores, a release at a protocol or
 * capability this SDK does not speak, a later or earlier minor, a root rotation, the lease lapsing, a restart through
 * any of these — and a host with nothing verified starts and passes through. Every expected answer is written here by
 * hand, never computed by an implementation under test. Each case is a release the host verified (or `null`: a cold
 * start), the events that happen to it in order, and what the host does afterwards: whether a run's `place` is
 * approved and with which release's text, the generation it serves, its healthz status and reasons in the SDK's own
 * words, and the refusals it reports (`lastRefusal` for a release, `rootRefusal` for a root document).
 *
 * Usage:
 *   $ node protocol/tools/gen_no_stranding_vectors.mjs [out.json]   # default: protocol/vectors/no-stranding.json
 */
import { writeFileSync } from "node:fs";

const SLOT = "support.reply";
const text = (generation) => `Reply from generation ${generation}`;
const verified = { text: text(1), leaseSeconds: 3600 };

/** A host serving a release: approved, that generation's text, healthz as given. */
const serving = (generation, healthzReasons = [], refusals = {}) => ({
  started: true,
  renders: true,
  placement: "approved",
  text: text(generation),
  generation,
  healthz: healthzReasons.length === 0 ? "ok" : "degraded",
  healthzReasons,
  refusal: refusals.refusal ?? null,
  rootRefusal: refusals.rootRefusal ?? null,
});
/** A host with nothing verified: it started, the framework's own prompt and model run, healthz degraded (never a 503). */
const passingThrough = (healthzReasons = ["no_verified_release"]) => ({ started: true, renders: false, placement: "passthrough", reason: "no_verified_release", generation: 0, healthz: "degraded", healthzReasons, refusal: null, rootRefusal: null });

const c = (name, events, expected, from = verified) => ({ name, verified: from, events, expected });

const cases = [
  // The API key: revoked between two passes. Fewer than three failed passes is a bad minute; three is `sync_failing`.
  c("key revoked: one failed pass, still serving, healthz ok", [{ kind: "key_revoked", failures: 1 }], serving(1)),
  c("key revoked: three failed passes, still serving, degraded sync_failing", [{ kind: "key_revoked", failures: 3 }], serving(1, ["sync_failing"])),

  // The service refusing or gone. An answer that is not a release is the sync outcome, never a release refusal.
  c("control plane 403 three times: still serving, degraded sync_failing", [{ kind: "control_plane", status: 403, failures: 3 }], serving(1, ["sync_failing"])),
  c("control plane 500 once: still serving, healthz ok", [{ kind: "control_plane", status: 500, failures: 1 }], serving(1)),
  c("control plane 503 three times: still serving, degraded sync_failing", [{ kind: "control_plane", status: 503, failures: 3 }], serving(1, ["sync_failing"])),
  c("control plane times out three times: still serving, degraded sync_failing", [{ kind: "control_plane", status: "timeout", failures: 3 }], serving(1, ["sync_failing"])),

  // A release the host cannot take: refused, and the release in hand keeps serving.
  c("the next release names a payload the service no longer stores: refused payload_missing, still serving", [{ kind: "payload_missing", text: text(2) }], serving(1, [], { refusal: "payload_missing" })),
  c("the next release is sealed at protocol 5.0.0: refused protocol_unsupported, still serving", [{ kind: "next_manifest_protocol", protocol: "5.0.0", text: text(2) }], serving(1, [], { refusal: "protocol_unsupported" })),
  c("the next release is sealed at protocol 3.0.0, an older major: refused protocol_unsupported, still serving", [{ kind: "next_manifest_protocol", protocol: "3.0.0", text: text(2) }], serving(1, [], { refusal: "protocol_unsupported" })),
  c("the next release requires a capability this SDK does not implement: refused protocol_unsupported, still serving", [{ kind: "next_manifest_capability", capability: "teleport_v9", text: text(2) }], serving(1, [], { refusal: "protocol_unsupported" })),

  // Minors are never compared (trust-chain.md M2): a release sealed by a later service, or an earlier one, activates.
  c("the next release is sealed at a later minor (4.99.0): it activates, as a 4.5.0 SDK takes a 4.6.0 release", [{ kind: "next_manifest_protocol", protocol: "4.99.0", text: text(2) }], serving(2)),
  c("the next release is sealed at an earlier minor (4.0.0): it activates, as this SDK takes a release from an older service", [{ kind: "next_manifest_protocol", protocol: "4.0.0", text: text(2) }], serving(2)),

  // The lease: an agent out of touch reports it is stale and never stops.
  c("lease lapsed with no contact: still serving, degraded lease_expired", [{ kind: "lease_lapsed", seconds: 7200 }], serving(1, ["lease_expired"])),

  // AirPrompter's keys move.
  c("root rotated, the old signing key kept beside the new: the next release, signed by the new key, activates", [{ kind: "root_rotated" }, { kind: "next_manifest", text: text(2) }], serving(2)),
  c("root key itself rotated (the old root key signs the new root): the next release activates", [{ kind: "root_rotated", newRootKey: true }, { kind: "next_manifest", text: text(2) }], serving(2)),
  c("root rotated and the old signing key retired, in this process: still serving the release it verified", [{ kind: "root_rotated", retireOldKey: true }], serving(1)),
  c("a root document this host cannot follow, and a release signed under it: both refused, still serving", [{ kind: "root_untrusted" }, { kind: "next_manifest", text: text(2) }], serving(1, [], { refusal: "unknown_signing_key", rootRefusal: "root_signature_invalid" })),

  // A restart through any of it: the store serves what this host verified.
  c("restart while the service is down: the store serves the release it verified", [{ kind: "control_plane", status: 503, failures: 1 }, { kind: "restart", failures: 1 }], serving(1)),
  c("restart while the key is revoked and the lease has lapsed: still serving, degraded lease_expired", [{ kind: "key_revoked", failures: 1 }, { kind: "lease_lapsed", seconds: 7200 }, { kind: "restart", failures: 1 }], serving(1, ["lease_expired"])),
  c("root rotated, the next release taken, then a restart while the service is down: the new release serves", [{ kind: "root_rotated" }, { kind: "next_manifest", text: text(2) }, { kind: "control_plane", status: 503, failures: 1 }, { kind: "restart", failures: 1 }], serving(2)),

  // Combined sequences.
  c("key revoked, lease lapsed, then an unsupported major once the key works again: still serving, degraded lease_expired", [{ kind: "key_revoked", failures: 3 }, { kind: "lease_lapsed", seconds: 7200 }, { kind: "recovered" }, { kind: "next_manifest_protocol", protocol: "5.0.0", text: text(2) }], serving(1, ["lease_expired", "sync_failing"], { refusal: "protocol_unsupported" })),
  c("outage, lease lapsed, restart still down: still serving, degraded lease_expired", [{ kind: "control_plane", status: "timeout", failures: 3 }, { kind: "lease_lapsed", seconds: 7200 }, { kind: "restart", failures: 1 }], serving(1, ["lease_expired"])),
  c("a missing payload, then a capability it lacks, then the service recovers: the next release it can read activates", [{ kind: "payload_missing", text: text(2) }, { kind: "next_manifest_capability", capability: "teleport_v9", text: text(3) }, { kind: "recovered" }, { kind: "next_manifest", text: text(4) }], serving(4)),

  // A new host with nothing verified: it starts and passes through, degraded, never refused.
  c("cold start, the service down: started, passes through, degraded no_verified_release", [{ kind: "control_plane", status: 503, failures: 1 }], passingThrough(), null),
  c("cold start, the key revoked: started, passes through, degraded no_verified_release", [{ kind: "key_revoked", failures: 1 }], passingThrough(), null),
  c("cold start, the service gone for three passes: started, passes through, degraded no_verified_release and sync_failing", [{ kind: "control_plane", status: "timeout", failures: 2 }], passingThrough(["no_verified_release", "sync_failing"]), null),
];

const out = process.argv[2] ?? new URL("../vectors/no-stranding.json", import.meta.url).pathname;
const document = {
  description: "A host keeps serving the last release it verified whatever AirPrompter does (AIR-2002). Each case: the release the host verified (null: a cold start, nothing verified), the events in order, and what the host does afterwards. Run by the conformance harness's no-stranding section through the adapter operation serveAfter (conformance/ADAPTER.md). Generated by protocol/tools/gen_no_stranding_vectors.mjs; every expected answer is written there by hand.",
  slot: SLOT,
  cases,
};
writeFileSync(out, `${JSON.stringify(document, null, 2)}\n`);
console.log(`${cases.length} cases → ${out}`);
