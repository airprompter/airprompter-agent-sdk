/** The no-stranding vectors (AIR-2002): a host that verified a release keeps serving it whatever AirPrompter does —
 * its API key revoked, the service refusing or gone, a payload it no longer stores, a release at a protocol or
 * capability this SDK does not speak, a later or earlier patch, a root rotation, the lease lapsing, a restart through
 * any of these, a new host from the fleet's copy of that release (a datastore row or a vendored bundle) — and a host
 * with nothing verified starts and passes through. Every expected answer is written here by
 * hand, never computed by an implementation under test. Each case is a release the host verified (or `null`: a cold
 * start), the events that happen to it in order, and what the host does afterwards: whether a run's `place` is
 * approved and with which release's text, the generation it serves, its healthz status and reasons in the SDK's own
 * words, and the refusals it reports (`lastRefusal` for a release, `rootRefusal` for a root document). A case with `open` is one the SDKs do not meet yet:
 * its `expected` is the answer they should give, and a runner counts it as passed only while the SDK still misses it. A
 * case with `sdkSince` is met from that SDK release on.
 *
 * Usage:
 *   $ node protocol/tools/gen_no_stranding_vectors.mjs [out.json]   # default: protocol/vectors/no-stranding.json
 */
import { readFileSync, writeFileSync } from "node:fs";

import { lineVectorCases } from "../../conformance/trust.mjs";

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
/**
 * A host with nothing verified: it started, the framework's own prompt and model run, healthz degraded (never a 503).
 * A host that holds a release past its grace passes through `release_past_grace` (`refusals.reason`).
 */
const passingThrough = (healthzReasons = ["no_verified_release"], refusals = {}) => ({ started: true, renders: false, placement: "passthrough", reason: refusals.reason ?? "no_verified_release", generation: 0, healthz: "degraded", healthzReasons, refusal: refusals.refusal ?? null, rootRefusal: refusals.rootRefusal ?? null });

const c = (name, events, expected, from = verified, extra = {}) => ({ name, verified: from, events, expected, ...extra });
/**
 * A case the SDKs do not meet yet: `expected` is what they should answer, and `open` names why it is open. The harness
 * and both SDKs' tests count an open case as passed while the SDK still misses it, and fail it once the SDK answers
 * `expected` ("remove open"): fixing the SDK is then deleting the field.
 */
const LINE = lineVectorCases(readFileSync(new URL("../VERSION", import.meta.url), "utf8").trim());
const open = (name, events, expected, why) => c(name, events, expected, verified, { open: why });
/**
 * Fixed in SDK 0.4.8 (the first release of the 0.4 line; the 1.0.0-rc.* builds it supersedes missed them): an earlier
 * build (the cross-version test's) is held to the bug, not to this.
 * AIR-2673: a new host from the fleet's copy after the root expired, healthz `root_expired` (the AIR-2002 restart case
 * gained it too), a strict RFC 3339 `issuedAt` (nothing trimmed), a key's `notAfter` read when the release
 * was issued and its `notBefore` read now, and the 60-day grace at its edge, at a restart or on a running host's tick.
 */
const SINCE_0_4_8 = { sdkSince: "0.4.8" };
const TWO_ROTATIONS = "AIR-2002 owner question: the store keeps only the latest root, so a root two root-key moves on no longer chains to the pinned key; the fix persists the accepted root chain and re-walks it from the pinned key at start (store-format.md change)";
const LOAD_REVERIFY = "AIR-2002 owner question: the store re-verifies its release against today's root at start, so a signing key retired from that root strands the release it signed; the fix keeps what the release verified under (store-format.md and trust-chain.md change)";
/** D39's grace (AIR-2673, owner decision): a held release is served 60 days past its root's `expires` or its key's `notAfter`. */
const GRACE_SECONDS = 60 * 86_400;
/**
 * A case past that grace: the host stops serving the release it verified, by design, so the guarantee (a host that
 * verified a release renders it) does not apply; `expected` still says exactly what it answers.
 */
const PAST_GRACE = { pastGrace: "AIR-2673 owner decision: a host keeps an expired root, or a key past its notAfter, 60 days (HELD_ROOT_GRACE_DAYS), then stops serving what it holds" };

const down = { kind: "control_plane", status: 503, failures: 1 };
const fromDatastore = { kind: "restart", from: "datastore", failures: 1 };
const fromBundle = { kind: "restart", from: "vendored_bundle", failures: 1 };
/** After `root_expired` (a day past `expires`): to exactly the grace's end, or a second past it. */
const toGraceEnd = { kind: "lease_lapsed", seconds: GRACE_SECONDS - 86_400 };
const pastGrace = { kind: "lease_lapsed", seconds: GRACE_SECONDS - 86_400 + 1 };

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
  // Other lines, derived from VERSION and the owner's pinned literals (lineVectorCases): the next, the previous and the retired 4.x numbering.
  ...LINE.refused.map((protocol) => c(`the next release is sealed at protocol ${protocol}, another line: refused protocol_unsupported, still serving`, [{ kind: "next_manifest_protocol", protocol, text: text(2) }], serving(1, [], { refusal: "protocol_unsupported" }))),
  c("the next release requires a capability this SDK does not implement: refused protocol_unsupported, still serving", [{ kind: "next_manifest_capability", capability: "teleport_v9", text: text(2) }], serving(1, [], { refusal: "protocol_unsupported" })),

  // Patches within a line are never compared (trust-chain.md M2): a release sealed by a later service, or an earlier one, activates.
  ...LINE.accepted.map((protocol) => c(`the next release is sealed at ${protocol}, another patch of this line: it activates`, [{ kind: "next_manifest_protocol", protocol, text: text(2) }], serving(2))),

  // The lease: an agent out of touch reports it is stale and never stops.
  c("lease lapsed with no contact: still serving, degraded lease_expired", [{ kind: "lease_lapsed", seconds: 7200 }], serving(1, ["lease_expired"])),

  // AirPrompter's keys move.
  c("root rotated, the old signing key kept beside the new: the next release, signed by the new key, activates", [{ kind: "root_rotated" }, { kind: "next_manifest", text: text(2) }], serving(2)),
  c("root key itself rotated (the old root key signs the new root): the next release activates", [{ kind: "root_rotated", newRootKey: true }, { kind: "next_manifest", text: text(2) }], serving(2)),
  // In-process: the pass after the rotation gets 304 for the manifest it already holds (ETag), so nothing is refused. An
  // SDK that re-fetches the whole manifest would refuse it `unknown_signing_key` and keep serving: also within the guarantee.
  c("root rotated and the old signing key retired, in this process: still serving the release it verified", [{ kind: "root_rotated", retireOldKey: true }], serving(1)),
  c("root rotated with the old signing key's notAfter an hour away, and the hour passes, in this process: still serving", [{ kind: "root_rotated", notAfterSeconds: 3600 }, { kind: "lease_lapsed", seconds: 7200 }], serving(1, ["lease_expired"])),
  // A held release reads its key's window when it was issued (D39, AIR-2673): the restart keeps it.
  c("restart while the service is down after the release's signing key passed its notAfter: the store serves the release it verified", [{ kind: "root_rotated", notAfterSeconds: 3600 }, { kind: "control_plane", status: 503, failures: 1 }, { kind: "lease_lapsed", seconds: 7200 }, { kind: "restart", failures: 1 }], serving(1, ["lease_expired"]), verified, SINCE_0_4_8),

  // The root document's own expiry degrades, it never bricks (trust-chain.md, D39).
  c("the root expires while the service is down, in this process: still serving, degraded lease_expired and root_expired", [{ kind: "control_plane", status: 503, failures: 1 }, { kind: "root_expired" }], serving(1, ["lease_expired", "root_expired"]), verified, SINCE_0_4_8),
  c("an offline host restarted after its root expired: the store serves the release it verified (D39), degraded lease_expired and root_expired", [{ kind: "control_plane", status: 503, failures: 1 }, { kind: "root_expired" }, { kind: "restart", failures: 1 }], serving(1, ["lease_expired", "root_expired"]), verified, SINCE_0_4_8),
  c("the root expires, then the service renews it and promotes the next release: it activates", [{ kind: "root_expired" }, { kind: "root_rotated" }, { kind: "next_manifest", text: text(2) }], serving(2)),
  c("a root document this host cannot follow, and a release signed under it: both refused, still serving", [{ kind: "root_untrusted" }, { kind: "next_manifest", text: text(2) }], serving(1, [], { refusal: "unknown_signing_key", rootRefusal: "root_signature_invalid" })),

  // A restart through any of it: the store serves what this host verified.
  c("restart while the service is down: the store serves the release it verified", [{ kind: "control_plane", status: 503, failures: 1 }, { kind: "restart", failures: 1 }], serving(1)),
  c("restart while the key is revoked and the lease has lapsed: still serving, degraded lease_expired", [{ kind: "key_revoked", failures: 1 }, { kind: "lease_lapsed", seconds: 7200 }, { kind: "restart", failures: 1 }], serving(1, ["lease_expired"])),
  c("root rotated, the next release taken, then a restart while the service is down: the new release serves", [{ kind: "root_rotated" }, { kind: "next_manifest", text: text(2) }, { kind: "control_plane", status: 503, failures: 1 }, { kind: "restart", failures: 1 }], serving(2)),

  // A new host on an empty disk, from the fleet's copy of the release this host verified (AIR-2673): a row a puller wrote
  // to the customer's datastore, or a bundle committed beside the code (notAfter two years on). Its root's expiry degrades
  // it as the store's does (D39), for a release issued before that expiry, and lifts nothing else: a copy signed by a key
  // its root does not list, or issued after the root expired, stays refused.
  c("a new host from the fleet's datastore while the service is down: it serves the release", [down, fromDatastore], serving(1)),
  c("a new host from a vendored bundle while the service is down: it serves the release", [down, fromBundle], serving(1)),
  c("the root expires while the service is down, then a new host starts from the fleet's datastore: it serves the release, degraded lease_expired and root_expired (D39)", [down, { kind: "root_expired" }, fromDatastore], serving(1, ["lease_expired", "root_expired"]), verified, SINCE_0_4_8),
  c("the root expires while the service is down, then a new host starts from a vendored bundle: it serves the release, degraded root_expired (D39); the bundle's notAfter still holds the lease", [down, { kind: "root_expired" }, fromBundle], serving(1, ["root_expired"]), verified, SINCE_0_4_8),
  c("a new host from the fleet's datastore after the root expired, then the service renews the root and promotes the next release: it activates", [down, { kind: "root_expired" }, fromDatastore, { kind: "recovered" }, { kind: "root_rotated" }, { kind: "next_manifest", text: text(2) }], serving(2)),
  c("the root expires, and the fleet's datastore holds a copy re-signed by a key its root does not list: a new host takes no release", [down, { kind: "root_expired" }, { kind: "fleet_copy_resigned" }, fromDatastore], passingThrough(undefined, { refusal: "unknown_signing_key" })),
  c("the root expires, and the vendored bundle is re-signed by a key its root does not list: a new host takes no release", [down, { kind: "root_expired" }, { kind: "fleet_copy_resigned" }, fromBundle], passingThrough(undefined, { refusal: "unknown_signing_key" })),
  c("a release issued after its root expired, on a fresh host from a vendored bundle, signed by a key that root lists: refused root_expired", [down, { kind: "root_expired" }, { kind: "fleet_copy_reissued" }, fromBundle], passingThrough(undefined, { refusal: "root_expired" }), verified, SINCE_0_4_8),
  c("a release issued after its root expired, on a fresh host from the fleet's datastore, signed by a key that root lists: refused root_expired", [down, { kind: "root_expired" }, { kind: "fleet_copy_reissued" }, fromDatastore], passingThrough(undefined, { refusal: "root_expired" }), verified, SINCE_0_4_8),
  // The grace (D39, AIR-2673): a held release is served exactly 60 days past its root's expires or its key's notAfter,
  // and refused a second later, whatever loaded it: store.json, the fleet's datastore or a vendored bundle.
  c("an offline host restarted exactly 60 days past its root's expiry: the store still serves the release it verified", [down, { kind: "root_expired" }, toGraceEnd, { kind: "restart", failures: 1 }], serving(1, ["lease_expired", "root_expired"]), verified, SINCE_0_4_8),
  c("an offline host restarted 60 days and a second past its root's expiry: no verified release, healthz grace_expired, refused root_expired", [down, { kind: "root_expired" }, pastGrace, { kind: "restart", failures: 1 }], passingThrough(["no_verified_release", "grace_expired"], { refusal: "root_expired", reason: "release_past_grace" }), verified, { ...SINCE_0_4_8, ...PAST_GRACE }),
  // A running host is held to the same grace: its next tick past it stops serving what it holds.
  c("the root expires while the service is down, in this process, and the next pass is 60 days and a second past it: the host stops serving, healthz grace_expired, refused root_expired", [down, { kind: "root_expired" }, pastGrace, down], passingThrough(["no_verified_release", "grace_expired"], { refusal: "root_expired", reason: "release_past_grace" }), verified, { ...SINCE_0_4_8, ...PAST_GRACE }),
  c("a new host from the fleet's datastore exactly 60 days past its root's expiry: it serves the release", [down, { kind: "root_expired" }, toGraceEnd, fromDatastore], serving(1, ["lease_expired", "root_expired"]), verified, SINCE_0_4_8),
  c("a new host from the fleet's datastore 60 days and a second past its root's expiry: refused root_expired", [down, { kind: "root_expired" }, pastGrace, fromDatastore], passingThrough(undefined, { refusal: "root_expired" }), verified, { ...SINCE_0_4_8, ...PAST_GRACE }),
  c("a new host from a vendored bundle exactly 60 days past its root's expiry: it serves the release", [down, { kind: "root_expired" }, toGraceEnd, fromBundle], serving(1, ["root_expired"]), verified, SINCE_0_4_8),
  c("a new host from a vendored bundle 60 days and a second past its root's expiry: refused root_expired", [down, { kind: "root_expired" }, pastGrace, fromBundle], passingThrough(undefined, { refusal: "root_expired" }), verified, { ...SINCE_0_4_8, ...PAST_GRACE }),
  c("restart while the service is down exactly 60 days past the release's signing key's notAfter: the store still serves it", [{ kind: "root_rotated", notAfterSeconds: 3600 }, down, { kind: "lease_lapsed", seconds: 3600 + GRACE_SECONDS }, { kind: "restart", failures: 1 }], serving(1, ["lease_expired"]), verified, SINCE_0_4_8),
  c("restart while the service is down 60 days and a second past the release's signing key's notAfter: no verified release, healthz grace_expired, refused signing_key_expired", [{ kind: "root_rotated", notAfterSeconds: 3600 }, down, { kind: "lease_lapsed", seconds: 3600 + GRACE_SECONDS + 1 }, { kind: "restart", failures: 1 }], passingThrough(["no_verified_release", "grace_expired"], { refusal: "signing_key_expired", reason: "release_past_grace" }), verified, { ...SINCE_0_4_8, ...PAST_GRACE }),
  c("the service down in this process, and the next pass 60 days and a second past the release's signing key's notAfter: the host stops serving, healthz grace_expired, refused signing_key_expired", [{ kind: "root_rotated", notAfterSeconds: 3600 }, down, { kind: "lease_lapsed", seconds: 3600 + GRACE_SECONDS + 1 }, down], passingThrough(["no_verified_release", "grace_expired"], { refusal: "signing_key_expired", reason: "release_past_grace" }), verified, { ...SINCE_0_4_8, ...PAST_GRACE }),
  // "held" relaxes only the upper bounds: a key's notBefore is read now, so one set after the release was issued strands nothing.
  c("a rotation gives the release's signing key a notBefore after the release was issued, then the root expires and the host restarts offline: the store serves the release it verified", [{ kind: "lease_lapsed", seconds: 7200 }, { kind: "root_rotated", notBeforeSeconds: -3600 }, down, { kind: "root_expired" }, { kind: "restart", failures: 1 }], serving(1, ["lease_expired", "root_expired"]), verified, SINCE_0_4_8),
  // H1, the residual exposure the grace accepts: a retired key, stolen, backdates the fleet's copy to before its root
  // expired. A new host takes it within the grace, and refuses it past the grace.
  c("a rotation retired the copy's signing key, both roots expired, and that key, stolen, re-signs the fleet's copy an hour before its own root's expiry: within the 60-day grace a new host serves it", [{ kind: "root_rotated", retireOldKey: true }, down, { kind: "root_expired" }, toGraceEnd, { kind: "fleet_copy_backdated" }, fromDatastore], serving(1, ["lease_expired", "root_expired"]), verified, SINCE_0_4_8),
  c("a rotation retired the copy's signing key, both roots expired, and that key, stolen, re-signs the fleet's copy an hour before its own root's expiry: past the 60-day grace a new host refuses it root_expired", [{ kind: "root_rotated", retireOldKey: true }, down, { kind: "root_expired" }, pastGrace, { kind: "fleet_copy_backdated" }, fromDatastore], passingThrough(undefined, { refusal: "root_expired" }), verified, { ...SINCE_0_4_8, ...PAST_GRACE }),
  // `issuedAt` is read as strict RFC 3339 (both SDKs alike): written any looser, it lifts nothing.
  ...["date_only", "space_separator", "extended_year", "no_offset", "bom", "next_line", "leading_space"].map((form) =>
    c(`the fleet's copy after its root expired, its own issuedAt written loosely (${form}): a new host refuses it root_expired`, [down, { kind: "root_expired" }, { kind: "fleet_copy_issued_at", form }, fromDatastore], passingThrough(undefined, { refusal: "root_expired" }), verified, SINCE_0_4_8),
  ),

  // Combined sequences.
  // A refused release is not contact (the loop counts it as a failed pass), so the lease does not renew on it.
  c("key revoked, lease lapsed, then an unsupported major once the key works again: still serving, degraded lease_expired and sync_failing", [{ kind: "key_revoked", failures: 3 }, { kind: "lease_lapsed", seconds: 7200 }, { kind: "recovered" }, { kind: "next_manifest_protocol", protocol: "5.0.0", text: text(2) }], serving(1, ["lease_expired", "sync_failing"], { refusal: "protocol_unsupported" })),
  c("outage, lease lapsed, restart still down: still serving, degraded lease_expired", [{ kind: "control_plane", status: "timeout", failures: 3 }, { kind: "lease_lapsed", seconds: 7200 }, { kind: "restart", failures: 1 }], serving(1, ["lease_expired"])),
  c("a missing payload, then a capability it lacks, then the service recovers: the next release it can read activates", [{ kind: "payload_missing", text: text(2) }, { kind: "next_manifest_capability", capability: "teleport_v9", text: text(3) }, { kind: "recovered" }, { kind: "next_manifest", text: text(4) }], serving(4)),

  // Open: restarts the SDKs do not survive yet (both PRs and docs/threat-model.md name them).
  open("open: restart after a rotation retired the release's signing key, the service up: should keep serving and refuse the old manifest", [{ kind: "root_rotated", retireOldKey: true }, { kind: "restart", failures: 1 }], serving(1, [], { refusal: "unknown_signing_key" }), LOAD_REVERIFY),
  open("open: restart while the service is down after a rotation retired the release's signing key: should keep serving", [{ kind: "root_rotated", retireOldKey: true }, { kind: "control_plane", status: 503, failures: 1 }, { kind: "restart", failures: 1 }], serving(1), LOAD_REVERIFY),
  open("open: two root-key rotations, a restart, then a new release: should serve it (today the host never recovers until re-pinned)", [{ kind: "root_rotated", newRootKey: true }, { kind: "next_manifest", text: text(2) }, { kind: "root_rotated", newRootKey: true }, { kind: "next_manifest", text: text(3) }, { kind: "restart", failures: 1 }, { kind: "next_manifest", text: text(4) }], serving(4), TWO_ROTATIONS),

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
