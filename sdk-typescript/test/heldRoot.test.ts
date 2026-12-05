/**
 * AIR-2673: one rule for the root a host keeps (D39, "Expiry degrades, it never bricks"), whatever loaded the release:
 * store.json (AIR-2002), the customer's datastore or a vendored bundle. A root whose only failure is its own `expires`
 * is kept over the pinned key alone or another expired root, never over a live one. "held" reads M1 and the signing
 * key's `notAfter` when the release was issued (a strict RFC 3339 `issuedAt`), and a key's `notBefore` now, for the
 * release in hand and for disables: a later release, a key its root does not list, a key past its `notAfter` at
 * issuance, a tampered payload, another scope or a missing countersignature is refused as before, and an update is
 * strict. The hold lasts `HELD_ROOT_GRACE_DAYS` (60) past the root's `expires` or the key's `notAfter`; a running host
 * stops serving on its next tick past it. Disables waive only the root's grace. The host says so: healthz
 * `root_expired` within the grace and `grace_expired` past it, `status().rootDaysLeft` and `graceDaysLeft`, and the
 * expiry warnings each time a threshold is crossed. Parity with `sdk-python/tests/test_held_root.py`; the restarts
 * themselves are the no-stranding vector's.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AirPrompterAgent } from "../packages/sdk/src/agent.js";
import { createPlaintextBundle } from "../packages/sdk/src/core/bundle/apbundle.js";
import { canonicalBytes } from "../packages/sdk/src/core/protocol/canonicalJson.js";
import { HELD_ROOT_GRACE_DAYS, heldGraceDaysLeft, keyThumbprint, publicJwkOf, rootDaysLeft, rootExpiryFor, signBytes, trustedRootFromPinnedKey, verifyDisablesManifest, verifyHeldRoot, verifyManifest, type VerifyManifestInput } from "../packages/sdk/src/core/protocol/trust.js";
import type { Bundle, Manifest, P256PrivateJwk, RootMetadata } from "../packages/sdk/src/core/protocol/types.js";
import { FakeControlPlane, newKey, rootDocument } from "../packages/sdk/src/core/testing/index.js";
import { MemoryReleaseDatastore, rollbackDatastore } from "../packages/sdk/src/sync/index.js";
import { fileKey } from "../packages/sdk/src/sync/store/keyProvider.js";
import { SlotStore } from "../packages/sdk/src/sync/store/slotStore.js";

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
  // M3: issuedAt is read as strict RFC 3339, as the Python SDK reads it; anything looser lifts nothing.
  const issued = manifest.payload.issuedAt;
  for (const loose of [issued.slice(0, 10), issued.replace("T", " "), `+00${issued}`, issued.replace(/Z$/, "")]) {
    assert.equal(reason(verifyManifest({ ...held, manifest: signed(manifest, { ...manifest.payload, issuedAt: loose }, plane.signingKey) })), "root_expired", loose);
  }
  const offset = new Date(Date.parse(issued) + 3_600_000).toISOString().replace(/\.\d{3}Z$/, "+01:00");
  assert.equal(verifyManifest({ ...held, manifest: signed(manifest, { ...manifest.payload, issuedAt: offset }, plane.signingKey) }).ok, true, offset);
  assert.equal(reason(verifyManifest({ ...held, manifest: resigned(manifest) })), "unknown_signing_key");
  const lapsed = structuredClone(root);
  lapsed.signed.keys[keyThumbprint(plane.signingKey)]!.notAfter = iso(T0 - DAY);
  lapsed.signatures = [{ keyId: keyThumbprint(plane.rootKey), alg: "ES256", sig: signBytes(canonicalBytes(lapsed.signed), plane.rootKey) }];
  assert.equal(reason(verifyManifest({ ...held, root: lapsed })), "signing_key_expired", "past its notAfter when it signed");
  // L2: a key whose notAfter fell after the release was issued still holds it; an update reads the window now.
  const rotated = structuredClone(root);
  rotated.signed.keys[keyThumbprint(plane.signingKey)]!.notAfter = iso(T0 + DAY);
  rotated.signatures = [{ keyId: keyThumbprint(plane.rootKey), alg: "ES256", sig: signBytes(canonicalBytes(rotated.signed), plane.rootKey) }];
  assert.equal(verifyManifest({ ...held, root: rotated }).ok, true);
  assert.equal(reason(verifyManifest({ ...input, root: rotated, now: iso(T0 + 2 * DAY) })), "signing_key_expired");
  assert.equal(reason(verifyManifest({ ...held, root: rotated, manifest: reissued(manifest, T0 + DAY, plane.signingKey) })), "signing_key_expired", "issued as the key lapsed");
  const [hash] = [...payloads.keys()];
  assert.equal(reason(verifyManifest({ ...held, payloads: new Map([[hash!, new TextEncoder().encode("tampered")]]) })), "payload_hash_mismatch");
  assert.equal(reason(verifyManifest({ ...held, scope: { ...scope, agentId: "agt_other" } })), "scope_mismatch");
  const countersignKey = newKey();
  const countersignRoot = rootDocument({ rootKey: countersignKey, signingKeys: [countersignKey], environment: "prod", purpose: "countersign" });
  assert.equal(reason(verifyManifest({ ...held, countersignRoot, requireCountersign: true })), "countersign_missing");
});

test("the held grace: 60 days past the root's expires or the key's notAfter, then refused; disables keep the key's cut-off", () => {
  assert.equal(HELD_ROOT_GRACE_DAYS, 60);
  const { plane, root, manifest } = setup();
  const payloads = new Map([...plane.payloads].map(([hash, bytes]) => [hash, new Uint8Array(bytes)]));
  const held: VerifyManifestInput = { manifest, root, now: iso(AFTER), scope, storedGeneration: 0, payloads, countersignRoot: null, rootExpiry: "held" };
  const edge = Date.parse(EXPIRES) + 60 * DAY;
  assert.equal(verifyManifest({ ...held, now: iso(edge) }).ok, true, "exactly 60 days: still held");
  assert.equal(reason(verifyManifest({ ...held, now: iso(edge + 1000) })), "root_expired", "60 days and a second: refused");
  // The root's grace is waived for disables (availability only: a disable only takes away).
  assert.equal(verifyDisablesManifest({ ...held, now: iso(edge + 365 * DAY) }).ok, true, "disables: no root cut-off");
  assert.equal(reason(verifyDisablesManifest({ ...held, now: iso(edge + DAY), manifest: reissued(manifest, Date.parse(EXPIRES), plane.signingKey) })), "root_expired", "disables: issued at expiry still refused");
  const rotated = structuredClone(root);
  const notAfter = T0 + DAY;
  rotated.signed.keys[keyThumbprint(plane.signingKey)]!.notAfter = iso(notAfter);
  rotated.signatures = [{ keyId: keyThumbprint(plane.rootKey), alg: "ES256", sig: signBytes(canonicalBytes(rotated.signed), plane.rootKey) }];
  assert.equal(verifyManifest({ ...held, root: rotated, now: iso(notAfter + 60 * DAY) }).ok, true, "key: exactly 60 days past notAfter");
  assert.equal(reason(verifyManifest({ ...held, root: rotated, now: iso(notAfter + 60 * DAY + 1000) })), "signing_key_expired", "key: 60 days and a second");
  // A retired key cannot backdate disables forever: its notAfter + 60 days bounds them too.
  assert.equal(verifyDisablesManifest({ ...held, root: rotated, now: iso(notAfter + 60 * DAY) }).ok, true, "disables: key exactly 60 days past notAfter");
  assert.equal(reason(verifyDisablesManifest({ ...held, root: rotated, now: iso(notAfter + 60 * DAY + 1000) })), "signing_key_expired", "disables: key 60 days and a second");
});

test("heldGraceDaysLeft: the least of the root's and the key's bound + 60 days, counted up so the last day reads 1; null with no bound", () => {
  const { plane, root, manifest, pinned } = setup();
  const edge = Date.parse(EXPIRES) + 60 * DAY;
  assert.equal(heldGraceDaysLeft(root, iso(Date.parse(EXPIRES))), 60);
  assert.equal(heldGraceDaysLeft(root, iso(Date.parse(EXPIRES) + DAY)), 59);
  assert.equal(heldGraceDaysLeft(root, iso(Date.parse(EXPIRES) + DAY + 1000)), 59);
  assert.equal(heldGraceDaysLeft(root, iso(edge - 1000)), 1, "the last day reads 1");
  assert.equal(heldGraceDaysLeft(root, iso(edge)), 0);
  assert.equal(heldGraceDaysLeft(root, iso(edge + 1000)), -1);
  assert.equal(heldGraceDaysLeft(pinned, iso(edge)), null, "the pinned key alone: no bound");
  const rotated = structuredClone(root);
  rotated.signed.keys[keyThumbprint(plane.signingKey)]!.notAfter = iso(T0 + DAY);
  assert.equal(heldGraceDaysLeft(rotated, iso(T0 + 2 * DAY), manifest), 59, "the key's notAfter is the nearer bound");
  assert.equal(heldGraceDaysLeft(rotated, iso(T0 + 2 * DAY)), heldGraceDaysLeft(root, iso(T0 + 2 * DAY)), "no release: the root's bound alone");
});

test('"held" reads a key\'s notBefore now: a key valid from after the release was issued does not strand it', () => {
  const { plane, root, manifest } = setup();
  const payloads = new Map([...plane.payloads].map(([hash, bytes]) => [hash, new Uint8Array(bytes)]));
  const held: VerifyManifestInput = { manifest, root, now: iso(AFTER), scope, storedGeneration: 0, payloads, countersignRoot: null, rootExpiry: "held" };
  const later = structuredClone(root);
  later.signed.keys[keyThumbprint(plane.signingKey)]!.notBefore = iso(Date.parse(manifest.payload.issuedAt) + DAY);
  later.signatures = [{ keyId: keyThumbprint(plane.rootKey), alg: "ES256", sig: signBytes(canonicalBytes(later.signed), plane.rootKey) }];
  assert.equal(verifyManifest({ ...held, root: later }).ok, true, "notBefore after issuedAt, before now: held");
  assert.equal(verifyDisablesManifest({ ...held, root: later }).ok, true);
  const future = structuredClone(root);
  future.signed.keys[keyThumbprint(plane.signingKey)]!.notBefore = iso(AFTER + DAY);
  future.signatures = [{ keyId: keyThumbprint(plane.rootKey), alg: "ES256", sig: signBytes(canonicalBytes(future.signed), plane.rootKey) }];
  assert.equal(reason(verifyManifest({ ...held, root: future })), "signing_key_expired", "notBefore after now: not yet valid");
});

test("a strict issuedAt: surrounding whitespace (a BOM, U+0085, a leading space) lifts nothing", () => {
  const { plane, root, manifest } = setup();
  const payloads = new Map([...plane.payloads].map(([hash, bytes]) => [hash, new Uint8Array(bytes)]));
  const held: VerifyManifestInput = { manifest, root, now: iso(AFTER), scope, storedGeneration: 0, payloads, countersignRoot: null, rootExpiry: "held" };
  const issued = manifest.payload.issuedAt;
  for (const loose of [`\ufeff${issued}`, `${issued}\u0085`, ` ${issued}`]) {
    assert.equal(reason(verifyManifest({ ...held, manifest: signed(manifest, { ...manifest.payload, issuedAt: loose }, plane.signingKey) })), "root_expired", JSON.stringify(loose));
  }
});

test("a host restarting on store.json under an expired root: served within the grace (graceDaysLeft), refused past it with healthz grace_expired", async () => {
  const { plane, root } = setup();
  const first = await start(plane, { nowMs: T0, vendoredBundle: { bundle: bundleOf(plane, root) } });
  assert.equal(first.ap.generation, 1);
  await first.ap.stop();
  const edge = Date.parse(EXPIRES) + 60 * DAY;
  const within = await start(plane, { nowMs: edge - 1000 }, first.dir);
  try {
    assert.equal(within.ap.generation, 1, "the last second of the grace: still served");
    assert.equal(within.ap.status().graceDaysLeft, 1, "the last day reads 1");
    assert.deepEqual(within.ap.healthz().reasons.filter((r) => r !== "lease_expired"), ["root_expired"]);
    assert.deepEqual(within.events.filter((e) => e.event === "grace_ending_soon").map((e) => [e.daysLeft, e.graceDaysLeft]), [[-60, 1]]);
  } finally {
    await within.ap.stop();
  }
  const past = await start(plane, { nowMs: edge + 1000 }, first.dir);
  try {
    assert.equal(past.ap.generation, 0, "60 days and a second: no verified release");
    assert.deepEqual(past.ap.healthz().reasons.filter((r) => r !== "lease_expired"), ["no_verified_release", "grace_expired"]);
    assert.equal(past.ap.status().graceDaysLeft, -1);
    assert.equal(past.ap.status().lastRefusal, "root_expired");
    assert.deepEqual(past.events.filter((e) => e.event === "grace_expired").map((e) => e.graceDaysLeft), [-1]);
  } finally {
    await past.ap.stop();
  }
});

test("a running host past the grace stops serving on its next tick (passes through, logged once), its disables stand; a renewed root serves it again", async () => {
  const { plane, root } = setup();
  const clock = { ms: T0 };
  const { ap, events } = await start(plane, { now: () => clock.ms, vendoredBundle: { bundle: bundleOf(plane, root) } });
  try {
    clock.ms = Date.parse(EXPIRES) + DAY;
    await ap.syncNow();
    assert.equal(ap.generation, 1, "within the grace: served");
    assert.deepEqual(ap.healthz().reasons, ["root_expired"], "day 1");
    assert.deepEqual(events.filter((e) => e.event === "root_past_expires").map((e) => e.graceDaysLeft), [59], "crossing a threshold on a tick logs it");
    plane.promote([plane.slot({ tag: "support.reply", text: "Reply from generation 2" })], { directives: [{ kind: "disable", scope: "slot", tag: "support.reply", issuedAt: iso(T0) }] });
    const refused = await ap.applyBundle(bundleOf(plane, root, reissued(plane.manifest!, T0 + DAY, plane.signingKey)));
    assert.deepEqual([refused.outcome, (refused as { reason?: string }).reason], ["refused", "root_expired"]);
    assert.deepEqual(ap.status().disabled.slots, ["support.reply"]);
    clock.ms = Date.parse(EXPIRES) + 60 * DAY + 1000;
    await ap.syncNow();
    await ap.syncNow();
    assert.equal(ap.generation, 0, "past the grace: no longer served");
    assert.equal(ap.status().graceDaysLeft, -1);
    assert.deepEqual(ap.healthz().reasons, ["no_verified_release", "grace_expired"], "day 61");
    assert.deepEqual(events.filter((e) => e.event === "release_past_grace").map((e) => [e.generation, e.reason]), [[1, "root_expired"]], "logged once");
    assert.deepEqual(ap.status().disabled.slots, ["support.reply"], "issued before expiry: stands past the grace");
    // A renewed root (a later version, live) arrives in a bundle whose release is refused; the next tick serves the release in hand again.
    const renewed = rootDocument({ rootKey: plane.rootKey, signingKeys: [plane.signingKey], environment: "prod", version: 2, expires: iso(clock.ms + 365 * DAY) });
    plane.promote([plane.slot({ tag: "support.reply", text: "Reply from generation 3" })]);
    const forged = await ap.applyBundle(bundleOf(plane, renewed, resigned(plane.manifest!)));
    assert.deepEqual([forged.outcome, (forged as { reason?: string }).reason], ["refused", "unknown_signing_key"]);
    assert.equal(ap.status().rootDaysLeft, 365, "the renewed root is kept");
    await ap.syncNow();
    assert.equal(ap.generation, 1, "served again");
    assert.deepEqual(events.filter((e) => e.event === "release_served_again").map((e) => e.generation), [1]);
    assert.deepEqual(ap.healthz().reasons, []);
  } finally {
    await ap.stop();
  }
});

test("a release kept dark keeps its own directives: a disable taken while dark joins them, and both stand once it serves again", async () => {
  const plane = new FakeControlPlane(scope);
  const root = rootDocument({ rootKey: plane.rootKey, signingKeys: [plane.signingKey], environment: "prod", expires: EXPIRES });
  plane.promote([plane.slot({ tag: "support.reply", text: "r1" }), plane.slot({ tag: "support.other", text: "o1" })], { directives: [{ kind: "disable", scope: "slot", tag: "support.other", issuedAt: iso(T0) }] });
  const clock = { ms: T0 };
  const { ap } = await start(plane, { now: () => clock.ms, vendoredBundle: { bundle: bundleOf(plane, root) } });
  try {
    clock.ms = Date.parse(EXPIRES) + 60 * DAY + 1000;
    await ap.syncNow();
    assert.equal(ap.generation, 0);
    plane.promote([plane.slot({ tag: "support.reply", text: "r2" }), plane.slot({ tag: "support.other", text: "o2" })], { directives: [{ kind: "disable", scope: "slot", tag: "support.reply", issuedAt: iso(T0) }] });
    const refused = await ap.applyBundle(bundleOf(plane, root, reissued(plane.manifest!, T0 + DAY, plane.signingKey)));
    assert.deepEqual([refused.outcome, (refused as { reason?: string }).reason], ["refused", "root_expired"]);
    assert.deepEqual(ap.status().disabled.slots, ["support.other", "support.reply"], "dark: the held release's own disable and the new one");
    const renewed = rootDocument({ rootKey: plane.rootKey, signingKeys: [plane.signingKey], environment: "prod", version: 2, expires: iso(clock.ms + 365 * DAY) });
    plane.promote([plane.slot({ tag: "support.reply", text: "r3" })]);
    await ap.applyBundle(bundleOf(plane, renewed, resigned(plane.manifest!)));
    await ap.syncNow();
    assert.equal(ap.generation, 1, "served again");
    assert.deepEqual(ap.status().disabled.slots, ["support.other", "support.reply"], "served again: neither is lifted");
  } finally {
    await ap.stop();
  }
});

test("a renewed root that no longer lists the dark release's key: it stays dark, graceDaysLeft negative, the refusal logged once and tried again only when the root or the slot changes", async () => {
  const { plane, root } = setup();
  const clock = { ms: T0 };
  const { ap, events } = await start(plane, { now: () => clock.ms, vendoredBundle: { bundle: bundleOf(plane, root) } });
  try {
    clock.ms = Date.parse(EXPIRES) + 60 * DAY + 1000;
    await ap.syncNow();
    assert.equal(ap.generation, 0);
    const renewed = rootDocument({ rootKey: plane.rootKey, signingKeys: [newKey()], environment: "prod", version: 2, expires: iso(clock.ms + 365 * DAY) });
    plane.promote([plane.slot({ tag: "support.reply", text: "r2" })]);
    await ap.applyBundle(bundleOf(plane, renewed, resigned(plane.manifest!)));
    assert.equal(ap.status().rootDaysLeft, 365, "the renewed root is kept");
    for (let i = 0; i < 3; i++) await ap.syncNow();
    clock.ms += 60_000;
    await ap.syncNow();
    assert.equal(ap.generation, 0, "still dark");
    assert.equal(ap.status().graceDaysLeft, -1, "never positive while nothing is served");
    assert.deepEqual(ap.healthz().reasons, ["no_verified_release", "grace_expired"]);
    assert.equal(ap.status().lastRefusal, "unknown_signing_key");
    assert.deepEqual(events.filter((e) => e.event === "release_reload_refused").map((e) => e.reason), ["unknown_signing_key"], "once, under the renewed root: going dark already tried the old one");
    assert.equal(events.filter((e) => e.event === "grace_check_failed").length, 0);
  } finally {
    await ap.stop();
  }
});

test("a same-generation bundle carrying a renewed root is taken before the generation decides: a dark host serves again, an active one renews; an older bundle is still refused", async () => {
  const { plane, root } = setup();
  const clock = { ms: T0 };
  const { ap } = await start(plane, { now: () => clock.ms, vendoredBundle: { bundle: bundleOf(plane, root) } });
  try {
    const gen1 = plane.manifest!;
    plane.promote([plane.slot({ tag: "support.reply", text: "Reply from generation 2" })]);
    assert.equal((await ap.applyBundle(bundleOf(plane, root))).outcome, "activated");
    clock.ms = Date.parse(EXPIRES) + 60 * DAY + 1000;
    await ap.syncNow();
    assert.equal(ap.generation, 0);
    const stranger = rootDocument({ rootKey: newKey(), signingKeys: [plane.signingKey], environment: "prod", version: 2, expires: iso(clock.ms + 365 * DAY) });
    assert.equal((await ap.applyBundle(bundleOf(plane, stranger))).outcome, "unchanged");
    assert.ok((ap.status().rootDaysLeft ?? 0) < 0, "a root that does not chain is not taken");
    const renewed = rootDocument({ rootKey: plane.rootKey, signingKeys: [plane.signingKey], environment: "prod", version: 2, expires: iso(clock.ms + 365 * DAY) });
    assert.deepEqual(await ap.applyBundle(bundleOf(plane, renewed)), { outcome: "unchanged", generation: 2 });
    assert.equal(ap.status().rootDaysLeft, 365);
    await ap.syncNow();
    assert.equal(ap.generation, 2, "served again");
    const older = await ap.applyBundle(bundleOf(plane, renewed, gen1));
    assert.deepEqual([older.outcome, (older as { reason?: string }).reason], ["refused", "generation_rollback"], "the manifest's own rules are unchanged");
    const v3 = rootDocument({ rootKey: plane.rootKey, signingKeys: [plane.signingKey], environment: "prod", version: 3, expires: iso(clock.ms + 400 * DAY) });
    assert.equal((await ap.applyBundle(bundleOf(plane, v3))).outcome, "unchanged");
    assert.equal(ap.status().rootDaysLeft, 400, "an active host renews from the same generation too");
  } finally {
    await ap.stop();
  }
});

test("rollback() while dark: the rollback's target is the release kept in hand, and a renewed root serves it", async () => {
  const { plane, root } = setup();
  const clock = { ms: T0 };
  const { ap, events } = await start(plane, { now: () => clock.ms, vendoredBundle: { bundle: bundleOf(plane, root) } });
  try {
    plane.promote([plane.slot({ tag: "support.reply", text: "Reply from generation 2" })]);
    assert.equal((await ap.applyBundle(bundleOf(plane, root))).outcome, "activated");
    clock.ms = Date.parse(EXPIRES) + 60 * DAY + 1000;
    await ap.syncNow();
    assert.equal(ap.generation, 0);
    await assert.rejects(ap.rollback(), (error: Error & { code?: string }) => error.code === "root_expired");
    assert.equal(ap.generation, 0);
    assert.ok(ap.healthz().reasons.includes("grace_expired"));
    const renewed = rootDocument({ rootKey: plane.rootKey, signingKeys: [plane.signingKey], environment: "prod", version: 2, expires: iso(clock.ms + 365 * DAY) });
    await ap.applyBundle(bundleOf(plane, renewed));
    await ap.syncNow();
    assert.equal(ap.generation, 1, "the rollback's target serves");
    assert.deepEqual(events.filter((e) => e.event === "release_served_again").map((e) => e.generation), [1]);
  } finally {
    await ap.stop();
  }
});

test("rootDaysLeft: whole days to expires, negative once past, null for the pinned key alone; 30 and 29 either side of the window", () => {
  const { root, pinned } = setup("2027-02-25T20:19:21Z");
  assert.equal(rootDaysLeft(pinned, "2027-02-26T00:00:00Z"), null);
  assert.equal(rootDaysLeft(root, "2027-02-26T00:00:00Z"), -1);
  assert.equal(rootDaysLeft(root, "2027-02-25T20:19:21Z"), -1, "at expires the root counts as expired");
  assert.equal(rootDaysLeft(root, "2027-02-25T20:19:20Z"), 0, "the root's last second");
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

test("rootExpiryFor: held while the host holds nothing, active or staged", () => {
  assert.equal(rootExpiryFor({ active: null, staged: null }), "held");
  assert.equal(rootExpiryFor({ active: "A", staged: null }), "enforce");
  assert.equal(rootExpiryFor({ active: null, staged: "B" }), "enforce");
});

test("past the grace, a store's slot is refused with its expiry code (not slot_corrupt) and a staged one is kept for a renewed root", async () => {
  const { plane, root } = setup();
  const first = await start(plane, { nowMs: T0, vendoredBundle: { bundle: bundleOf(plane, root) } });
  plane.promote([plane.slot({ tag: "support.reply", text: "Reply from generation 2" })], { applyPolicy: "unlock_required" });
  const staged = await first.ap.applyBundle(bundleOf(plane, root));
  assert.equal(staged.outcome, "staged");
  await first.ap.stop();
  const past = Date.parse(EXPIRES) + 60 * DAY + 1000;
  const again = await start(plane, { nowMs: past }, first.dir);
  await again.ap.stop();
  assert.ok(again.events.some((e) => e.event === "staged_slot_unusable"));
  const store = await SlotStore.open({ stateDir: first.dir, agentId: scope.agentId, target: scope.target, keyProvider: fileKey(join(SlotStore.path({ stateDir: first.dir, ...scope }), "store.key")) });
  assert.ok(store.state.staged, "the staged slot is kept");
  for (const slot of [store.state.active!, store.state.staged!]) {
    assert.throws(() => store.load(slot, { now: iso(past), root, countersignRoot: null }), (error: { code?: string; detail?: string }) => error.code === "root_expired" && error.detail === undefined, slot);
  }
  assert.doesNotThrow(() => store.load(store.state.active!, { now: iso(past - 2000), root, countersignRoot: null }), "within the grace it loads");
});

test("store.acceptRoot never writes a lower version, nor an expired root over a live one", async () => {
  const { plane } = setup();
  const dir = mkdtempSync(join(tmpdir(), "ap-held-root-"));
  dirs.push(dir);
  const store = await SlotStore.open({ stateDir: dir, agentId: scope.agentId, target: scope.target, keyProvider: fileKey(join(dir, "store.key")) });
  const now = iso(AFTER);
  const v3 = rootDocument({ rootKey: plane.rootKey, signingKeys: [plane.signingKey], environment: "prod", version: 3, expires: EXPIRES });
  const v5 = rootDocument({ rootKey: plane.rootKey, signingKeys: [plane.signingKey], environment: "prod", version: 5, expires: iso(AFTER + DAY) });
  const v6 = rootDocument({ rootKey: plane.rootKey, signingKeys: [plane.signingKey], environment: "prod", version: 6, expires: EXPIRES });
  const v7 = rootDocument({ rootKey: plane.rootKey, signingKeys: [plane.signingKey], environment: "prod", version: 7, expires: iso(AFTER + 2 * DAY) });
  assert.equal(store.acceptRoot(v3, now), true, "an expired root over none");
  assert.equal(store.acceptRoot(v5, now), true);
  assert.equal(store.acceptRoot(v3, now), false, "a lower version");
  assert.equal(store.acceptRoot(v6, now), false, "an expired root over a live one");
  assert.equal(store.state.root!.signed.version, 5);
  assert.equal(store.acceptRoot(v7, now), true);
  assert.equal(store.acceptRoot(v6, iso(AFTER + 3 * DAY)), false, "a lower version, both expired");
  assert.equal(store.state.root!.signed.version, 7);
});

test("disables under an expired root: a newer expired key set's disables stand when issued before it expired (never persisted); one issued after is refused", async () => {
  const { plane, root } = setup();
  const clock = { ms: T0 };
  const { ap, dir } = await start(plane, { now: () => clock.ms, vendoredBundle: { bundle: bundleOf(plane, root) } });
  try {
    assert.equal(ap.generation, 1);
    clock.ms = AFTER;
    const key6 = newKey();
    const v6 = rootDocument({ rootKey: plane.rootKey, signingKeys: [key6], environment: "prod", version: 6, expires: iso(Date.parse(EXPIRES) + 3_600_000) });
    plane.promote([plane.slot({ tag: "support.reply", text: "Reply from generation 2" })], { signWith: key6, directives: [{ kind: "disable", scope: "slot", tag: "support.reply", issuedAt: iso(T0) }] });
    const refused = await ap.applyBundle(bundleOf(plane, v6));
    assert.deepEqual([refused.outcome, (refused as { reason?: string }).reason], ["refused", "root_expired"], "an update reads R5 now");
    assert.equal(ap.generation, 1);
    assert.deepEqual(ap.status().disabled.slots, ["support.reply"], "signed by v6's key, issued before v6 expired");
    assert.equal(ap.status().rootDaysLeft, -1, "root v1 kept; v6 verified the disables only");
    const later = plane.promote([plane.slot({ tag: "support.reply", text: "Reply from generation 3" })], { signWith: key6, directives: [{ kind: "disable", scope: "agent", issuedAt: iso(AFTER) }] });
    assert.equal((await ap.applyBundle(bundleOf(plane, v6, reissued(later, AFTER - 60_000, key6)))).outcome, "refused");
    assert.equal(ap.status().disabled.agent, false, "issued after its root expired: refused");
    await ap.stop();
    const again = await start(plane, { now: () => clock.ms }, dir);
    assert.equal(again.ap.status().rootDaysLeft, -1, "store.json kept root v1");
    await again.ap.stop();
  } finally {
    await ap.stop();
  }
});

test("a datastore rollback under an expired root is an update: refused root_expired, the root it carries not taken", async () => {
  const { plane, root, manifest } = setup();
  const store = new MemoryReleaseDatastore();
  const key = { ...scope, region: null };
  const rollout = { applyPolicy: "auto" as const, experiments: [], disabled: { agent: false, slots: [], arms: [] } };
  const v2 = rootDocument({ rootKey: plane.rootKey, signingKeys: [plane.signingKey], environment: "prod", version: 2, expires: iso(Date.parse(EXPIRES) - DAY) });
  await store.putRelease(key, { generation: 1, releaseDigest: manifest.payload.releaseDigest, bundle: JSON.stringify(bundleOf(plane, v2)), createdAt: iso(T0), notAfter: NOT_AFTER, rollout });
  const second = plane.promote([plane.slot({ tag: "support.reply", text: "Reply from generation 2" })]);
  await store.putRelease(key, { generation: 2, releaseDigest: second.payload.releaseDigest, bundle: JSON.stringify(bundleOf(plane, root)), createdAt: iso(T0), notAfter: NOT_AFTER, rollout });
  const clock = { ms: T0 };
  const { ap } = await start(plane, { now: () => clock.ms, datastore: { store } });
  try {
    assert.equal(ap.generation, 2);
    clock.ms = AFTER;
    assert.equal((await rollbackDatastore({ datastore: store, key, toGeneration: 1 })).ok, true);
    assert.deepEqual(await ap.hydrate(), { outcome: "refused", generation: 1, reason: "root_expired" });
    assert.equal(ap.generation, 2);
    assert.equal(ap.status().rootDaysLeft, -1, "root v1, not the rollback's expired v2");
  } finally {
    await ap.stop();
  }
});
