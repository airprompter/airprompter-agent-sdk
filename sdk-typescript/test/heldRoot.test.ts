/**
 * AIR-2673: one rule for the root a host keeps (D39, "Expiry degrades, it never bricks"), whatever loaded the release:
 * store.json (AIR-2002), the customer's datastore or a vendored bundle. A root whose only failure is its own `expires`
 * is kept over the pinned key or another expired root, never over a live one, and lifts M1 alone for the release in
 * hand: a key its root does not list, a key past its `notAfter`, a tampered payload, another scope or a missing
 * countersignature is refused as before. The host says so: `lease_expired`, `status().rootDaysLeft` and
 * `root_expiring_soon` once per start. Parity with `sdk-python/tests/test_held_root.py`; the restarts themselves are
 * the no-stranding vector's (`protocol/vectors/no-stranding.json`).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AirPrompterAgent } from "../packages/sdk/src/agent.js";
import { createPlaintextBundle } from "../packages/sdk/src/core/bundle/apbundle.js";
import { canonicalBytes } from "../packages/sdk/src/core/protocol/canonicalJson.js";
import { keyThumbprint, publicJwkOf, rootDaysLeft, signBytes, trustedRootFromPinnedKey, verifyHeldManifest, verifyHeldRoot } from "../packages/sdk/src/core/protocol/trust.js";
import type { Bundle, Manifest, RootMetadata } from "../packages/sdk/src/core/protocol/types.js";
import { FakeControlPlane, newKey, rootDocument } from "../packages/sdk/src/core/testing/index.js";

const scope = { organizationId: "org_1", agentId: "agt_held_root", target: "prod" as const };
/** The production root's own expiry (root v1), and a host clock four hours past it. */
const EXPIRES = "2027-02-25T20:19:21Z";
const AFTER = Date.parse("2027-02-26T00:00:00Z");
const DAY = 86_400_000;

function setup(expires = EXPIRES) {
  const plane = new FakeControlPlane(scope);
  const root = rootDocument({ rootKey: plane.rootKey, signingKeys: [plane.signingKey], environment: "prod", expires });
  const manifest = plane.promote([plane.slot({ tag: "support.reply", text: "Reply from generation 1" })]);
  const pinned = trustedRootFromPinnedKey({ purpose: "platform", environment: "prod", pinnedRoot: publicJwkOf(plane.rootKey) });
  return { plane, root, manifest, pinned };
}

function bundleOf(plane: FakeControlPlane, keySet: RootMetadata, manifest: Manifest = plane.manifest!): Bundle {
  const payloads = [...plane.payloads].map(([contentHash, bytes]) => ({ contentHash: contentHash as `sha256:${string}`, byteLength: bytes.length, bytes: bytes.toString("base64url") }));
  return createPlaintextBundle({ createdAt: new Date(AFTER - 30 * DAY).toISOString(), notAfter: "2028-06-01T00:00:00Z", manifest, keySet, payloads });
}

const resigned = (manifest: Manifest, key = newKey()): Manifest => ({ ...manifest, signatures: [{ keyId: keyThumbprint(key), alg: "ES256", sig: signBytes(canonicalBytes(manifest.payload), key) }] });

async function offline(bundle: Bundle, nowMs = AFTER) {
  const dir = mkdtempSync(join(tmpdir(), "ap-held-root-"));
  const events: Record<string, unknown>[] = [];
  const plane = bundle.encryption.scheme === "none" ? bundle.encryption.contents : null;
  const pinnedRoot = plane!.keySet.signed.keys[plane!.keySet.signed.roles.root.keyIds[0]!]!.publicKey;
  const ap = await AirPrompterAgent.start({ ...scope, stateDir: dir, root: { pinned: pinnedRoot }, vendoredBundle: { bundle }, now: () => nowMs, logger: (e) => events.push(e), telemetry: { sink: "memory" } });
  return { ap, events, done: async () => (await ap.stop(), rmSync(dir, { recursive: true, force: true })) };
}

test("verifyHeldRoot keeps an expired root over the pinned key or another expired root, never over a live one; every other refusal stands", () => {
  const { plane, root, pinned } = setup();
  const now = new Date(AFTER).toISOString();
  assert.deepEqual(verifyHeldRoot({ candidate: root, trusted: pinned, now }), { ok: true });
  const v2 = rootDocument({ rootKey: plane.rootKey, signingKeys: [plane.signingKey], environment: "prod", version: 2, expires: "2027-02-25T23:00:00Z" });
  assert.deepEqual(verifyHeldRoot({ candidate: v2, trusted: root, now }), { ok: true }, "a newer expired root over an expired one");
  const live = rootDocument({ rootKey: plane.rootKey, signingKeys: [plane.signingKey], environment: "prod", version: 2, expires: "2028-02-25T00:00:00Z" });
  const v3 = rootDocument({ rootKey: plane.rootKey, signingKeys: [plane.signingKey], environment: "prod", version: 3, expires: "2027-02-25T23:00:00Z" });
  assert.deepEqual(verifyHeldRoot({ candidate: v3, trusted: live, now }), { ok: false, reason: "root_expired" }, "never over a live root");
  const stranger = rootDocument({ rootKey: newKey(), signingKeys: [plane.signingKey], environment: "prod", expires: EXPIRES });
  assert.deepEqual(verifyHeldRoot({ candidate: stranger, trusted: pinned, now }), { ok: false, reason: "root_signature_invalid" });
  const staging = rootDocument({ rootKey: plane.rootKey, signingKeys: [plane.signingKey], environment: "staging", expires: EXPIRES });
  assert.deepEqual(verifyHeldRoot({ candidate: staging, trusted: pinned, now }), { ok: false, reason: "root_scope_mismatch" });
});

test("verifyHeldManifest lifts M1 alone: an unlisted key, a key past its notAfter, a tampered payload, another scope and a missing countersignature stay refused", () => {
  const { plane, root, manifest } = setup();
  const now = new Date(AFTER).toISOString();
  const payloads = new Map([...plane.payloads].map(([hash, bytes]) => [hash, new Uint8Array(bytes)]));
  const input = { manifest, root, now, scope, storedGeneration: 0, payloads, countersignRoot: null };
  assert.equal(verifyHeldManifest(input).ok, true);
  assert.equal((verifyHeldManifest({ ...input, manifest: resigned(manifest) }) as { reason?: string }).reason, "unknown_signing_key");
  const lapsed = structuredClone(root);
  lapsed.signed.keys[keyThumbprint(plane.signingKey)]!.notAfter = "2027-01-01T00:00:00Z";
  lapsed.signatures = [{ keyId: keyThumbprint(plane.rootKey), alg: "ES256", sig: signBytes(canonicalBytes(lapsed.signed), plane.rootKey) }];
  assert.equal((verifyHeldManifest({ ...input, root: lapsed }) as { reason?: string }).reason, "signing_key_expired");
  const [hash] = [...payloads.keys()];
  assert.equal((verifyHeldManifest({ ...input, payloads: new Map([[hash!, new TextEncoder().encode("tampered")]]) }) as { reason?: string }).reason, "payload_hash_mismatch");
  assert.equal((verifyHeldManifest({ ...input, scope: { ...scope, agentId: "agt_other" } }) as { reason?: string }).reason, "scope_mismatch");
  const countersignKey = newKey();
  const countersignRoot = rootDocument({ rootKey: countersignKey, signingKeys: [countersignKey], environment: "prod", purpose: "countersign" });
  assert.equal((verifyHeldManifest({ ...input, countersignRoot, requireCountersign: true }) as { reason?: string }).reason, "countersign_missing");
});

test("rootDaysLeft: whole days to expires, negative once past, null for the pinned key's root", () => {
  const { root, pinned } = setup();
  assert.equal(rootDaysLeft(pinned, new Date(AFTER).toISOString()), null);
  assert.equal(rootDaysLeft(root, new Date(AFTER).toISOString()), -1);
  assert.equal(rootDaysLeft(root, "2027-01-26T20:19:21Z"), 30);
  assert.equal(rootDaysLeft(root, "2027-01-26T20:19:22Z"), 29);
});

test("a new host on a vendored bundle after its root expired serves the release, lease_expired at the root's expiry, rootDaysLeft negative, root_expiring_soon once; a newer bundle is refused root_expired", async () => {
  const { plane, root } = setup();
  const { ap, events, done } = await offline(bundleOf(plane, root));
  try {
    assert.equal(ap.generation, 1);
    assert.equal(ap.prompt("support.reply").render().text, "Reply from generation 1");
    const status = ap.status();
    assert.equal(status.leaseExpiresAt, "2027-02-25T20:19:21.000Z", "the bundle's notAfter is later: the root's expiry caps the lease");
    assert.equal(status.leaseExpired, true);
    assert.equal(status.rootDaysLeft, -1);
    assert.deepEqual(ap.healthz().reasons, ["lease_expired"]);
    assert.deepEqual(events.filter((e) => e.event === "root_expiring_soon").map(({ rootVersion, expires, daysLeft }) => ({ rootVersion, expires, daysLeft })), [{ rootVersion: 1, expires: EXPIRES, daysLeft: -1 }]);
    plane.promote([plane.slot({ tag: "support.reply", text: "Reply from generation 2" })]);
    const outcome = await ap.applyBundle(bundleOf(plane, root));
    assert.equal(outcome.outcome, "refused");
    assert.equal((outcome as { reason?: string }).reason, "root_expired", "a new release waits for a newer root");
    assert.equal(ap.generation, 1);
  } finally {
    await done();
  }
});

test("an expired root lets no forged release through: a bundle re-signed by a key its root does not list, or a root that does not chain to the pinned key, serves nothing", async () => {
  const { plane, root, manifest } = setup();
  const forged = await offline(bundleOf(plane, root, resigned(manifest)));
  try {
    assert.equal(forged.ap.generation, 0);
    assert.equal(forged.ap.status().lastRefusal, "unknown_signing_key");
    assert.deepEqual(forged.ap.healthz().reasons, ["no_verified_release"]);
  } finally {
    await forged.done();
  }
  const strangerKey = newKey();
  const strangerRoot = rootDocument({ rootKey: strangerKey, signingKeys: [plane.signingKey], environment: "prod", expires: EXPIRES });
  const bundle = bundleOf(plane, strangerRoot);
  const dir = mkdtempSync(join(tmpdir(), "ap-held-root-"));
  const ap = await AirPrompterAgent.start({ ...scope, stateDir: dir, root: { pinned: publicJwkOf(plane.rootKey) }, vendoredBundle: { bundle }, now: () => AFTER, logger: () => {}, telemetry: { sink: "memory" } });
  try {
    assert.equal(ap.generation, 0, "the stranger's root is not kept, so its signing key is unknown");
    assert.equal(ap.status().lastRefusal, "unknown_signing_key");
    assert.equal(ap.status().rootDaysLeft, null, "only the pinned key is trusted");
  } finally {
    await ap.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("root_expiring_soon: logged once at start inside the platform's 30-day window, not outside it", async () => {
  const soon = setup("2027-03-08T00:00:00Z");
  const near = await offline(bundleOf(soon.plane, soon.root));
  try {
    assert.equal(near.ap.status().rootDaysLeft, 10);
    assert.deepEqual(near.events.filter((e) => e.event === "root_expiring_soon").map((e) => e.daysLeft), [10]);
    assert.deepEqual(near.ap.healthz().reasons, [], "a root that has not expired degrades nothing");
  } finally {
    await near.done();
  }
  const later = setup("2027-04-07T00:00:00Z");
  const far = await offline(bundleOf(later.plane, later.root));
  try {
    assert.equal(far.ap.status().rootDaysLeft, 40);
    assert.equal(far.events.some((e) => e.event === "root_expiring_soon"), false);
  } finally {
    await far.done();
  }
});
