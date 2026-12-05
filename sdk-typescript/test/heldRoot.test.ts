/**
 * AIR-2673: one rule for the root a host keeps (D39, "Expiry degrades, it never bricks"), whatever loaded the release:
 * store.json (AIR-2002), the customer's datastore or a vendored bundle. A root whose only failure is its own `expires`
 * is kept over the pinned key alone or another expired root, never over a live one, and lifts M1 alone, only for a
 * release issued before that expiry: a later release, a key its root does not list, a key past its `notAfter`, a
 * tampered payload, another scope or a missing countersignature is refused as before. The host says so: healthz
 * `root_expired`, `status().rootDaysLeft`, and `root_expiring_soon` / `root_past_expires` once per start. Parity with
 * `sdk-python/tests/test_held_root.py`; the restarts themselves are the no-stranding vector's.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AirPrompterAgent } from "../packages/sdk/src/agent.js";
import { createPlaintextBundle } from "../packages/sdk/src/core/bundle/apbundle.js";
import { canonicalBytes } from "../packages/sdk/src/core/protocol/canonicalJson.js";
import { keyThumbprint, publicJwkOf, rootDaysLeft, signBytes, trustedRootFromPinnedKey, verifyHeldRoot, verifyManifest, type VerifyManifestInput } from "../packages/sdk/src/core/protocol/trust.js";
import type { Bundle, Manifest, P256PrivateJwk, RootMetadata } from "../packages/sdk/src/core/protocol/types.js";
import { FakeControlPlane, newKey, rootDocument } from "../packages/sdk/src/core/testing/index.js";
import { MemoryReleaseDatastore } from "../packages/sdk/src/sync/index.js";

const scope = { organizationId: "org_1", agentId: "agt_held_root", target: "prod" as const };
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
/** On the wall's clock, which seals `issuedAt`: a root that expires in 60 days, and a host clock four hours past it. */
const T0 = Date.now();
const EXPIRES = iso(T0 + 60 * DAY);
const AFTER = T0 + 60 * DAY + 4 * 3_600_000;
const NOT_AFTER = iso(T0 + 2 * 365 * DAY);
type StartOptions = Parameters<typeof AirPrompterAgent.start>[0];

const dirs: string[] = [];
test.after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function setup(expires = EXPIRES) {
  const plane = new FakeControlPlane(scope);
  const root = rootDocument({ rootKey: plane.rootKey, signingKeys: [plane.signingKey], environment: "prod", expires });
  const manifest = plane.promote([plane.slot({ tag: "support.reply", text: "Reply from generation 1" })]);
  const pinned = trustedRootFromPinnedKey({ purpose: "platform", environment: "prod", pinnedRoot: publicJwkOf(plane.rootKey) });
  return { plane, root, manifest, pinned };
}

function bundleOf(plane: FakeControlPlane, keySet: RootMetadata, manifest: Manifest = plane.manifest!): Bundle {
  const payloads = [...plane.payloads].map(([contentHash, bytes]) => ({ contentHash: contentHash as `sha256:${string}`, byteLength: bytes.length, bytes: bytes.toString("base64url") }));
  return createPlaintextBundle({ createdAt: iso(T0), notAfter: NOT_AFTER, manifest, keySet, payloads });
}

const signed = (manifest: Manifest, payload: Manifest["payload"], key: P256PrivateJwk): Manifest => ({ ...manifest, payload, signatures: [{ keyId: keyThumbprint(key), alg: "ES256", sig: signBytes(canonicalBytes(payload), key) }] });
const resigned = (manifest: Manifest) => signed(manifest, manifest.payload, newKey());
const reissued = (manifest: Manifest, atMs: number, key: P256PrivateJwk) => signed(manifest, { ...manifest.payload, issuedAt: iso(atMs) }, key);
const reason = (verdict: { ok: boolean }) => (verdict as { reason?: string }).reason;

async function start(plane: FakeControlPlane, options: Partial<StartOptions> & { nowMs?: number } = {}, dir = mkdtempSync(join(tmpdir(), "ap-held-root-"))) {
  dirs.push(dir);
  const events: Record<string, unknown>[] = [];
  const { nowMs = AFTER, ...rest } = options;
  const ap = await AirPrompterAgent.start({ ...scope, stateDir: dir, root: { pinned: publicJwkOf(plane.rootKey) }, now: () => nowMs, logger: (e) => events.push(e), telemetry: { sink: "memory" }, ...rest } as StartOptions);
  const rootEvents = () => events.filter((e) => e.event === "root_expiring_soon" || e.event === "root_past_expires").map(({ event, rootVersion, expires, daysLeft }) => ({ event, rootVersion, expires, daysLeft }));
  return { ap, events, rootEvents, dir };
}

test("verifyHeldRoot keeps an expired root (expired: true) over the pinned key or another expired root, never over a live one; every other refusal stands", () => {
  const { plane, root, pinned } = setup("2027-02-25T20:19:21Z");
  const now = "2027-02-26T00:00:00.000Z";
  assert.deepEqual(verifyHeldRoot({ candidate: root, trusted: pinned, now }), { ok: true, expired: true });
  assert.deepEqual(verifyHeldRoot({ candidate: root, trusted: pinned, now: "2027-02-25T00:00:00.000Z" }), { ok: true }, "a live root is not marked");
  const v2 = rootDocument({ rootKey: plane.rootKey, signingKeys: [plane.signingKey], environment: "prod", version: 2, expires: "2027-02-25T23:00:00Z" });
  assert.deepEqual(verifyHeldRoot({ candidate: v2, trusted: root, now }), { ok: true, expired: true }, "a newer expired root over an expired one");
  const live = rootDocument({ rootKey: plane.rootKey, signingKeys: [plane.signingKey], environment: "prod", version: 2, expires: "2028-02-25T00:00:00Z" });
  const v3 = rootDocument({ rootKey: plane.rootKey, signingKeys: [plane.signingKey], environment: "prod", version: 3, expires: "2027-02-25T23:00:00Z" });
  assert.deepEqual(verifyHeldRoot({ candidate: v3, trusted: live, now }), { ok: false, reason: "root_expired" }, "never over a live root");
  const stranger = rootDocument({ rootKey: newKey(), signingKeys: [plane.signingKey], environment: "prod", expires: "2027-02-25T20:19:21Z" });
  assert.deepEqual(verifyHeldRoot({ candidate: stranger, trusted: pinned, now }), { ok: false, reason: "root_signature_invalid" });
  const staging = rootDocument({ rootKey: plane.rootKey, signingKeys: [plane.signingKey], environment: "staging", expires: "2027-02-25T20:19:21Z" });
  assert.deepEqual(verifyHeldRoot({ candidate: staging, trusted: pinned, now }), { ok: false, reason: "root_scope_mismatch" });
});

test('verifyManifest rootExpiry "held" lifts M1 only for a release issued before its root expired, and nothing else', () => {
  const { plane, root, manifest } = setup();
  const payloads = new Map([...plane.payloads].map(([hash, bytes]) => [hash, new Uint8Array(bytes)]));
  const input: VerifyManifestInput = { manifest, root, now: iso(AFTER), scope, storedGeneration: 0, payloads, countersignRoot: null };
  assert.equal(reason(verifyManifest(input)), "root_expired", '"enforce" is the default');
  const held: VerifyManifestInput = { ...input, rootExpiry: "held" };
  assert.equal(verifyManifest(held).ok, true);
  assert.equal(verifyManifest({ ...held, manifest: reissued(manifest, Date.parse(EXPIRES) - 1, plane.signingKey) }).ok, true, "issued the millisecond before");
  assert.equal(reason(verifyManifest({ ...held, manifest: reissued(manifest, Date.parse(EXPIRES), plane.signingKey) })), "root_expired", "issued as it expired: a new release");
  assert.equal(reason(verifyManifest({ ...held, manifest: reissued(manifest, AFTER, plane.signingKey) })), "root_expired");
  assert.equal(reason(verifyManifest({ ...held, manifest: { ...manifest, payload: { ...manifest.payload, issuedAt: "yesterday" } } })), "root_expired", "an unreadable issuedAt lifts nothing");
  assert.equal(verifyManifest({ ...input, manifest: reissued(manifest, AFTER, plane.signingKey), rootExpiry: "ignore" }).ok, true, "disables only");
  assert.equal(reason(verifyManifest({ ...held, manifest: resigned(manifest) })), "unknown_signing_key");
  const lapsed = structuredClone(root);
  lapsed.signed.keys[keyThumbprint(plane.signingKey)]!.notAfter = iso(T0 - DAY);
  lapsed.signatures = [{ keyId: keyThumbprint(plane.rootKey), alg: "ES256", sig: signBytes(canonicalBytes(lapsed.signed), plane.rootKey) }];
  assert.equal(reason(verifyManifest({ ...held, root: lapsed })), "signing_key_expired");
  const [hash] = [...payloads.keys()];
  assert.equal(reason(verifyManifest({ ...held, payloads: new Map([[hash!, new TextEncoder().encode("tampered")]]) })), "payload_hash_mismatch");
  assert.equal(reason(verifyManifest({ ...held, scope: { ...scope, agentId: "agt_other" } })), "scope_mismatch");
  const countersignKey = newKey();
  const countersignRoot = rootDocument({ rootKey: countersignKey, signingKeys: [countersignKey], environment: "prod", purpose: "countersign" });
  assert.equal(reason(verifyManifest({ ...held, countersignRoot, requireCountersign: true })), "countersign_missing");
});

test("rootDaysLeft: whole days to expires, negative once past, null for the pinned key alone; 30 and 29 either side of the window", () => {
  const { root, pinned } = setup("2027-02-25T20:19:21Z");
  assert.equal(rootDaysLeft(pinned, "2027-02-26T00:00:00Z"), null);
  assert.equal(rootDaysLeft(root, "2027-02-26T00:00:00Z"), -1);
  assert.equal(rootDaysLeft(root, "2027-01-26T20:19:21Z"), 30);
  assert.equal(rootDaysLeft(root, "2027-01-26T20:19:22Z"), 29);
});

test("a new host on a vendored bundle after its root expired serves it: healthz root_expired, the lease untouched, root_past_expires once; an update is refused and moves no root", async () => {
  const { plane, root } = setup();
  const { ap, rootEvents, dir } = await start(plane, { vendoredBundle: { bundle: bundleOf(plane, root) } });
  try {
    assert.equal(ap.generation, 1);
    assert.equal(ap.prompt("support.reply").render().text, "Reply from generation 1");
    const status = ap.status();
    assert.equal(status.leaseExpiresAt, NOT_AFTER, "the bundle's notAfter, whatever the root says");
    assert.equal(status.leaseExpired, false);
    assert.equal(status.rootDaysLeft, -1);
    assert.deepEqual(ap.healthz().reasons, ["root_expired"]);
    assert.deepEqual(rootEvents(), [{ event: "root_past_expires", rootVersion: 1, expires: EXPIRES, daysLeft: -1 }]);
    plane.promote([plane.slot({ tag: "support.reply", text: "Reply from generation 2" })]);
    const newer = await ap.applyBundle(bundleOf(plane, root));
    assert.deepEqual([newer.outcome, (newer as { reason?: string }).reason], ["refused", "root_expired"], "a new release waits for a newer root");
    // A newer root, itself expired, carried by an update that fails: the host keeps the root it had (strict R5).
    const key2 = newKey();
    const v2 = rootDocument({ rootKey: plane.rootKey, signingKeys: [key2], environment: "prod", version: 2, expires: iso(AFTER - 6 * DAY) });
    plane.promote([plane.slot({ tag: "support.reply", text: "Reply from generation 3" })], { signWith: key2 });
    const refused = await ap.applyBundle(bundleOf(plane, v2));
    assert.equal(refused.outcome, "refused");
    assert.equal(ap.generation, 1);
    assert.equal(ap.status().rootDaysLeft, -1, "still root v1");
    await ap.stop();
    const again = await start(plane, {}, dir);
    try {
      assert.equal(again.ap.generation, 1);
      assert.equal(again.ap.status().rootDaysLeft, -1, "store.json kept root v1");
    } finally {
      await again.ap.stop();
    }
  } finally {
    await ap.stop();
  }
});

test("a new host from the fleet's datastore after its root expired serves the release it holds, healthz root_expired", async () => {
  const { plane, root, manifest } = setup();
  const store = new MemoryReleaseDatastore();
  const bundle = bundleOf(plane, root);
  await store.putRelease({ ...scope, region: null }, { generation: 1, releaseDigest: manifest.payload.releaseDigest, bundle: JSON.stringify(bundle), createdAt: iso(T0), notAfter: NOT_AFTER, rollout: { applyPolicy: "auto", experiments: [], disabled: { agent: false, slots: [], arms: [] } } });
  const { ap, rootEvents } = await start(plane, { datastore: { store } });
  try {
    assert.equal(ap.generation, 1);
    assert.equal(ap.status().rootDaysLeft, -1);
    assert.ok(ap.healthz().reasons.includes("root_expired"), JSON.stringify(ap.healthz().reasons));
    assert.deepEqual(rootEvents().map((e) => e.event), ["root_past_expires"]);
  } finally {
    await ap.stop();
  }
});

test("an expired root lets no forged or later release through, and is kept only once a release verified under it", async () => {
  const { plane, root, manifest } = setup();
  const forged = await start(plane, { vendoredBundle: { bundle: bundleOf(plane, root, resigned(manifest)) } });
  try {
    assert.equal(forged.ap.generation, 0);
    assert.equal(forged.ap.status().lastRefusal, "unknown_signing_key");
    assert.deepEqual(forged.ap.healthz().reasons, ["no_verified_release"]);
  } finally {
    await forged.ap.stop();
  }
  const later = await start(plane, { vendoredBundle: { bundle: bundleOf(plane, root, reissued(manifest, AFTER - 3_600_000, plane.signingKey)) } });
  try {
    assert.equal(later.ap.generation, 0, "issued after its root expired, by a key that root lists");
    assert.equal(later.ap.status().lastRefusal, "root_expired");
    assert.equal(later.ap.status().rootDaysLeft, null, "the expired root is not kept for a release it did not verify");
    await later.ap.stop();
    const again = await start(plane, {}, later.dir);
    assert.equal(again.ap.status().rootDaysLeft, null, "nor written to store.json");
    await again.ap.stop();
  } finally {
    await later.ap.stop();
  }
  const strangerRoot = rootDocument({ rootKey: newKey(), signingKeys: [plane.signingKey], environment: "prod", expires: EXPIRES });
  const stranger = await start(plane, { vendoredBundle: { bundle: bundleOf(plane, strangerRoot) } });
  try {
    assert.equal(stranger.ap.generation, 0, "the stranger's root is not kept, so its signing key is unknown");
    assert.equal(stranger.ap.status().lastRefusal, "unknown_signing_key");
    assert.equal(stranger.ap.status().rootDaysLeft, null);
  } finally {
    await stranger.ap.stop();
  }
});

test("an expired root never displaces a live one: the host keeps its live root and serves under it", async () => {
  const { plane } = setup();
  const live = rootDocument({ rootKey: plane.rootKey, signingKeys: [plane.signingKey], environment: "prod", version: 2, expires: iso(AFTER + 365 * DAY) });
  const expired = rootDocument({ rootKey: plane.rootKey, signingKeys: [plane.signingKey], environment: "prod", version: 3, expires: EXPIRES });
  const { ap } = await start(plane, { root: live, vendoredBundle: { bundle: bundleOf(plane, expired) } });
  try {
    assert.equal(ap.generation, 1);
    assert.equal(ap.status().rootDaysLeft, 365, "root v2, not the newer expired v3");
    assert.deepEqual(ap.healthz().reasons, []);
  } finally {
    await ap.stop();
  }
});

test("store.json under an expired root checks the countersignature in full: a countersigned release loads (rc.8 stranded it), a missing one is refused", async () => {
  const countersignKey = newKey();
  const countersignRoot = rootDocument({ rootKey: countersignKey, signingKeys: [countersignKey], environment: "prod", purpose: "countersign" });
  const plane = new FakeControlPlane(scope);
  plane.requireCountersign = true;
  const root = rootDocument({ rootKey: plane.rootKey, signingKeys: [plane.signingKey], environment: "prod", expires: EXPIRES });
  const sealed = plane.promote([plane.slot({ tag: "support.reply", text: "Reply from generation 1" })]);
  const digest = sealed.payload.releaseDigest;
  const countersigned: Manifest = { ...sealed, countersignatures: [{ releaseDigest: digest, keyId: keyThumbprint(countersignKey), alg: "ES256", sig: signBytes(Buffer.from(digest, "utf8"), countersignKey), signedAt: iso(T0) }] };
  const first = await start(plane, { nowMs: T0, countersignRoot, vendoredBundle: { bundle: bundleOf(plane, root, countersigned) } });
  assert.equal(first.ap.generation, 1);
  await first.ap.stop();
  const restarted = await start(plane, { countersignRoot }, first.dir);
  try {
    assert.equal(restarted.ap.generation, 1);
    assert.deepEqual(restarted.ap.healthz().reasons, ["lease_expired", "root_expired"]);
  } finally {
    await restarted.ap.stop();
  }

  const { plane: plain, root: plainRoot } = setup();
  const unsigned = await start(plain, { nowMs: T0, vendoredBundle: { bundle: bundleOf(plain, plainRoot) } });
  assert.equal(unsigned.ap.generation, 1);
  await unsigned.ap.stop();
  const stricter = await start(plain, { countersignRoot, requireCountersign: true }, unsigned.dir);
  try {
    assert.equal(stricter.ap.generation, 0, "the local requirement holds under an expired root too");
    assert.ok(stricter.events.some((e) => e.event === "slot_unusable" && String(e.reason).includes("countersign_missing")), JSON.stringify(stricter.events.map((e) => e.event)));
  } finally {
    await stricter.ap.stop();
  }
});

test("root_expiring_soon: once at start inside the 30-day window (29 days), not at 30; healthz stays ok until expiry", async () => {
  const near = setup(iso(AFTER + 30 * DAY - 1));
  const inside = await start(near.plane, { vendoredBundle: { bundle: bundleOf(near.plane, near.root) } });
  try {
    assert.equal(inside.ap.status().rootDaysLeft, 29);
    assert.deepEqual(inside.rootEvents().map((e) => [e.event, e.daysLeft]), [["root_expiring_soon", 29]]);
    assert.deepEqual(inside.ap.healthz().reasons, [], "a root that has not expired degrades nothing");
  } finally {
    await inside.ap.stop();
  }
  const edge = setup(iso(AFTER + 30 * DAY));
  const outside = await start(edge.plane, { vendoredBundle: { bundle: bundleOf(edge.plane, edge.root) } });
  try {
    assert.equal(outside.ap.status().rootDaysLeft, 30);
    assert.deepEqual(outside.rootEvents(), []);
  } finally {
    await outside.ap.stop();
  }
});
