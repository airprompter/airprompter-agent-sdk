/**
 * The trust chain (`protocol/trust-chain.md`): thumbprints, ES256 over
 * canonical bytes, root-metadata acceptance R1–R5 and manifest verification
 * M1–M12. Pure over its inputs; `now` is always passed in. This is what
 * decides whether bytes go live, so it never reads the network or the disk.
 *
 * @example
 * ```ts
 * const root = trustedRootFromPinnedKey({ purpose: "platform", environment: "prod", pinnedRoot: PINNED_ROOT_JWK });
 * const rootVerdict = verifyRootMetadata({ candidate: fetchedRoot, trusted: root, now }); // R1–R5; a newer root replaces the pinned one
 * const verdict = verifyManifest({ manifest, root: rootVerdict.ok ? fetchedRoot : root, now, scope, storedGeneration: 3, payloads });
 * if (!verdict.ok) refuse(verdict.reason); // "signature_invalid" | "scope_mismatch" | "generation_rollback" | "payload_hash_mismatch" | …
 * ```
 */

import { createHash, createPrivateKey, createPublicKey, sign as cryptoSign, verify as cryptoVerify, type JsonWebKeyInput } from "node:crypto";

import { capabilitiesImplemented, isAssignmentError, servableExperiments, servablePins, validateRamp, validAudienceManifest, type ManifestSegments } from "./assignment.js";
import { canonicalBytes, canonicalJson, sha256Prefixed } from "./canonicalJson.js";
import { PROTOCOL_VERSION } from "./version.js";
import { DIRECTIVE_KINDS, experimentConflict, type HostedEnvironment, type Manifest, type ManifestPayload, type ManifestSlot, type P256PrivateJwk, type P256PublicJwk, type RefusalCode, type RootMetadata, type RootMetadataSigned, type Signature, type SlotInference, type Target } from "./types.js";

const PROTOCOL_SHAPE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;

/** The line of a well-formed protocol version (`0.4` for 0.4.8, `1` for 1.2.3), else null. */
export function protocolLine(protocol: unknown): string | null {
  const v = typeof protocol === "string" ? PROTOCOL_SHAPE.exec(protocol) : null;
  return v ? (v[1] === "0" ? `0.${v[2]}` : v[1]!) : null;
}

/** The protocol lines this SDK reads: the line of `PROTOCOL_VERSION` (`major.minor` while the major is 0, else the major). */
export const SUPPORTED_PROTOCOL_LINES: ReadonlySet<string> = new Set([protocolLine(PROTOCOL_VERSION)!]);

/**
 * What a log line or an error says of a release refused at the line check (M2); null when this SDK reads its line.
 * `protocol` echoes the release's version only when it is one (at most 32 characters), else null. The direction rule:
 * on a 0.x SDK, another 0.x line is older (ask for a new promote) or newer (ask for a newer SDK); a major of 1 to 4 may be
 * the retired numbering or a future 1.x, so both remedies are named; a major of 5 or more is newer. From 1.0 on, a lower
 * major is older and a higher one newer. A malformed or missing protocol is a writer's bug: contact support.
 */
export function protocolLineRefusal(payload: { protocol?: unknown } | null | undefined): { protocol: string | null; reads: string; message: string } | null {
  if (!payload) return null;
  const raw = payload.protocol;
  const line = typeof raw === "string" && raw.length <= 32 ? protocolLine(raw) : null;
  if (line !== null && SUPPORTED_PROTOCOL_LINES.has(line)) return null;
  const reads = protocolLine(PROTOCOL_VERSION)!;
  if (line === null) return { protocol: null, reads, message: `This release has ${raw === undefined || raw === null ? "no protocol" : "a malformed protocol"}. Contact AirPrompter support.` };
  const [major, minor] = (raw as string).split(".").map(Number) as [number, number];
  const [ownMajor, ownMinor] = reads.split(".").map(Number) as [number, number];
  const direction = ownMajor === 0 ? (major === 0 ? (minor < ownMinor ? "older" : "newer") : major <= 4 ? "either" : "newer") : major < ownMajor ? "older" : "newer";
  const message =
    direction === "older" ? `This release was made for an older protocol (${raw}). Promote it again in AirPrompter so this SDK (${reads}.x) can read it.`
    : direction === "newer" ? `This release needs protocol ${raw}; this SDK reads ${reads}.x. Upgrade the SDK.`
    : `This release's protocol (${raw}) is not one this SDK reads (${reads}.x). Promote it again in AirPrompter, or upgrade the SDK.`;
  return { protocol: raw as string, reads, message };
}

/** RFC 7638: sha256 over canonical {crv, kty, x, y}, lowercase hex. */
export function keyThumbprint(jwk: P256PublicJwk): string {
  return createHash("sha256").update(canonicalJson({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }), "utf8").digest("hex");
}

export function publicJwkOf(jwk: P256PublicJwk | P256PrivateJwk): P256PublicJwk {
  return { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y };
}

/** ES256, P1363 r‖s, base64url without padding. Local keys only (the platform signs in KMS). */
export function signBytes(bytes: Uint8Array, privateJwk: P256PrivateJwk): string {
  const key = createPrivateKey({ key: privateJwk as unknown as JsonWebKeyInput["key"], format: "jwk" });
  return cryptoSign("sha256", bytes, { key, dsaEncoding: "ieee-p1363" }).toString("base64url");
}

export function verifyBytes(bytes: Uint8Array, signature: string, publicJwk: P256PublicJwk): boolean {
  // P1363 r‖s is 64 bytes, exactly 86 base64url characters unpadded; any other length is not an ES256 signature and never reaches the verifier.
  if (!/^[A-Za-z0-9_-]{86}$/.test(signature)) return false;
  try {
    const key = createPublicKey({ key: publicJwk as unknown as JsonWebKeyInput["key"], format: "jwk" });
    return cryptoVerify("sha256", bytes, { key, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"));
  } catch {
    return false;
  }
}

/** Timestamps compare as instants (RFC 3339), never as strings. */
export function instant(text: string): number {
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) throw new Error(`not an RFC 3339 timestamp: ${text}`);
  return ms;
}

/** A host warns this many days before a root or an update file expires (trust-chain.md, "Expiry degrades"). */
export const EXPIRY_WARNING_DAYS = 30;

/**
 * D39 (AIR-2673, owner decision): a host keeps a release it holds this many days past its root's `expires` or its
 * signing key's `notAfter`, then stops serving it (trust-chain.md, "Expiry degrades").
 */
export const HELD_ROOT_GRACE_DAYS = 60;
const HELD_ROOT_GRACE_MS = HELD_ROOT_GRACE_DAYS * 86_400_000;

/** The synthetic root `trustedRootFromPinnedKey` builds (version 0): no root document trusted yet. */
export function isPinnedKeyOnly(root: RootMetadata): boolean {
  return root.signed.version === 0;
}

/**
 * Whole days to a root's `expires`, negative once past; null for the pinned key alone. At `expires` itself the root
 * has expired (R5, M1), so it reads -1, never 0.
 */
export function rootDaysLeft(root: RootMetadata, now: string): number | null {
  if (isPinnedKeyOnly(root)) return null;
  const days = Math.floor((instant(root.signed.expires) - instant(now)) / 86_400_000);
  return instant(root.signed.expires) > instant(now) ? days : Math.min(-1, days);
}

/**
 * D39: the days left in the grace of the release in hand, the one place its day math lives: the least over its root's
 * `expires` and, given the release, the `notAfter` its signatures stop meeting the threshold at, each + 60 days. Counted
 * up (the last day reads 1, the last instant 0) and negative once past. Null with no bound: the pinned key alone and no
 * key `notAfter`.
 */
export function heldGraceDaysLeft(root: RootMetadata, now: string, manifest?: Manifest | null): number | null {
  const bounds = isPinnedKeyOnly(root) ? [] : [instant(root.signed.expires)];
  if (manifest) {
    const targets = root.signed.roles.targets;
    const ends = [...new Set(manifest.signatures.map((signature) => signature.keyId))]
      .filter((keyId) => targets.keyIds.includes(keyId) && root.signed.keys[keyId])
      .map((keyId) => root.signed.keys[keyId]!.notAfter)
      .map((notAfter) => (notAfter ? instant(notAfter) : Infinity))
      .sort((a, b) => b - a);
    const end = ends[Math.max(1, targets.threshold) - 1];
    if (end !== undefined && end !== Infinity) bounds.push(end);
  }
  if (bounds.length === 0) return null;
  const left = Math.min(...bounds) + HELD_ROOT_GRACE_MS - instant(now);
  return left < 0 ? Math.floor(left / 86_400_000) : Math.ceil(left / 86_400_000);
}

/** D39: the two refusals that mean "past its grace" (the store's `load` and the agent's tick say the same). */
export function isExpiryRefusal(reason: string | null | undefined): reason is "root_expired" | "signing_key_expired" {
  return reason === "root_expired" || reason === "signing_key_expired";
}

/**
 * The synthetic trusted document a runtime starts from: the pinned root key alone, in the root role. It says the
 * protocol this SDK speaks (AIR-2607; it said "0.0.0"): no rule reads it, but a document that names a version names a
 * real one.
 */
export function trustedRootFromPinnedKey(input: ({ purpose: "platform"; environment: HostedEnvironment } | { purpose: "countersign"; environment: Target }) & { pinnedRoot: P256PublicJwk }): RootMetadata {
  const keyId = keyThumbprint(input.pinnedRoot);
  return {
    signed: {
      type: "root",
      protocol: PROTOCOL_VERSION,
      ...(input.purpose === "platform" ? { purpose: input.purpose, environment: input.environment } : { purpose: input.purpose, environment: input.environment }),
      version: 0,
      expires: "9999-12-31T23:59:59Z",
      keys: { [keyId]: { keyType: "ecdsa-p256", scheme: "ES256", publicKey: publicJwkOf(input.pinnedRoot) } },
      roles: { root: { keyIds: [keyId], threshold: 1 }, targets: { keyIds: [], threshold: 1 } },
    },
    signatures: [],
  };
}

function countValidSignatures(bytes: Uint8Array, signatures: readonly Signature[], keyIds: readonly string[], keys: RootMetadataSigned["keys"]): number {
  const seen = new Set<string>();
  let valid = 0;
  for (const signature of signatures) {
    if (!keyIds.includes(signature.keyId) || seen.has(signature.keyId)) continue;
    const key = keys[signature.keyId];
    if (!key) continue;
    if (verifyBytes(bytes, signature.sig, key.publicKey)) {
      seen.add(signature.keyId);
      valid += 1;
    }
  }
  return valid;
}

/** `directivesStand`: refused, but its signature, scope and generation verified, so its disables reach this host (`capabilities.md`). */
export type Verdict<T = object> = ({ ok: true } & T) | { ok: false; reason: RefusalCode; directivesStand?: true };

/** R1–R5. */
export function verifyRootMetadata(input: { candidate: RootMetadata; trusted: RootMetadata; now: string }): Verdict {
  const signed = input.candidate.signed;
  const trusted = input.trusted.signed;
  if (signed.purpose !== trusted.purpose || signed.environment !== trusted.environment) return { ok: false, reason: "root_scope_mismatch" };
  for (const [keyId, key] of Object.entries(signed.keys)) {
    if (keyThumbprint(key.publicKey) !== keyId) return { ok: false, reason: "key_id_mismatch" };
  }
  if (signed.version < trusted.version) return { ok: false, reason: "root_rollback" };
  if (signed.version === trusted.version && canonicalJson(signed) !== canonicalJson(trusted)) return { ok: false, reason: "root_rollback" };
  const role = trusted.roles.root;
  if (countValidSignatures(canonicalBytes(signed), input.candidate.signatures, role.keyIds, trusted.keys) < role.threshold) {
    return { ok: false, reason: "root_signature_invalid" };
  }
  if (!(instant(signed.expires) > instant(input.now))) return { ok: false, reason: "root_expired" };
  return { ok: true };
}

/**
 * D39: R1–R5 for the root a host keeps (store.json, a datastore, a bundle). One whose only failure is `expires` (R5,
 * checked last) is kept, `expired: true`, over the pinned key alone or an expired root, never over a live one.
 */
export function verifyHeldRoot(input: { candidate: RootMetadata; trusted: RootMetadata; now: string }): Verdict<{ expired?: true }> {
  const verdict = verifyRootMetadata(input);
  if (verdict.ok || verdict.reason !== "root_expired") return verdict;
  return isPinnedKeyOnly(input.trusted) || !(instant(input.trusted.signed.expires) > instant(input.now)) ? { ok: true, expired: true } : verdict;
}

/** Every hash one slot or override names, with its declared length: main, steps and golden set. */
export function slotHashes(entry: ManifestSlot): Map<string, number> {
  const hashes = new Map<string, number>();
  const add = (pin: { contentHash?: unknown; byteLength?: unknown } | undefined) => {
    if (pin && typeof pin.contentHash === "string") hashes.set(pin.contentHash, pin.byteLength as number);
  };
  add(entry);
  for (const step of Array.isArray(entry.steps) ? entry.steps : []) add(step);
  add(entry.goldenSet);
  return hashes;
}

/** Every content hash a manifest references, with the declared length: servable slots, their variant pins (0.4.4), their steps, arm overrides. */
export function referencedPayloads(payload: ManifestPayload): Map<string, number> {
  const hashes = new Map<string, number>();
  for (const { pin } of servablePins(payload)) for (const [hash, byteLength] of slotHashes(pin)) hashes.set(hash, byteLength);
  return hashes;
}

const CONTENT_HASH = /^sha256:[0-9a-f]{64}$/;

/** A well-formed `{contentHash, byteLength}` pair, or null. */
function pairOf(value: object): [string, number] | null {
  const { contentHash, byteLength } = value as { contentHash?: unknown; byteLength?: unknown };
  return typeof contentHash === "string" && CONTENT_HASH.test(contentHash) && typeof byteLength === "number" && Number.isSafeInteger(byteLength) && byteLength >= 0 ? [contentHash, byteLength] : null;
}

/**
 * Every `{contentHash, byteLength}` pair anywhere under a manifest payload, whatever holds it. Pull paths only: a
 * puller carries a release for runtimes that may know more than it does, so it fetches what a newer runtime needs
 * (a `slot.variants[*].pin`, an open slot) without being able to read it. A runtime reads `referencedPayloads`.
 */
export function carriedPayloads(payload: ManifestPayload): Map<string, number> {
  const hashes = new Map<string, number>();
  const pending: unknown[] = [payload];
  while (pending.length > 0) {
    const value = pending.pop();
    if (!value || typeof value !== "object") continue;
    const pair = pairOf(value);
    if (pair) hashes.set(pair[0], pair[1]);
    for (const member of Object.values(value)) pending.push(member);
  }
  return hashes;
}

/**
 * The hashes named only under a slot, a slot's variant pin (0.4.4) or an arm override carrying `requires`, by the same
 * walk: the only payloads a store or a carrier may go without (M9). A hash named anywhere else is required, so a
 * `requires` slot sharing it cannot excuse it, and a `requires` anywhere but those positions excuses nothing.
 */
export function optionalPayloads(payload: ManifestPayload): Set<string> {
  const positions = new Set<unknown>(Array.isArray(payload.slots) ? payload.slots : []);
  for (const slot of Array.isArray(payload.slots) ? payload.slots : []) {
    for (const rule of slot && typeof slot === "object" && Array.isArray(slot.variants) ? slot.variants : []) if (rule && typeof rule === "object") positions.add(rule.pin);
  }
  for (const experiment of Array.isArray(payload.experiments) ? payload.experiments : []) {
    for (const arm of Array.isArray(experiment?.arms) ? experiment.arms : []) {
      for (const override of Array.isArray(arm?.overrides) ? arm.overrides : []) positions.add(override);
    }
  }
  const plain = new Set<string>();
  const underRequires = new Set<string>();
  const pending: Array<[unknown, boolean]> = [[payload, false]];
  while (pending.length > 0) {
    const [value, under] = pending.pop()!;
    if (!value || typeof value !== "object") continue;
    const inside = under || (positions.has(value) && (value as { requires?: unknown }).requires !== undefined);
    const pair = pairOf(value);
    if (pair) (inside ? underRequires : plain).add(pair[0]);
    for (const member of Object.values(value)) pending.push([member, inside]);
  }
  return new Set([...underRequires].filter((hash) => !plain.has(hash)));
}

/** M4: `notBefore` is read at now, always; `notAfter` at `at` (`checkedAt`: issuedAt for a held release). */
function keyUsableAt(key: RootMetadataSigned["keys"][string], at: number, now: number): boolean {
  if (key.notBefore && !(instant(key.notBefore) <= now)) return false;
  if (key.notAfter && !(at < instant(key.notAfter))) return false;
  return true;
}

export interface VerifyManifestInput {
  manifest: Manifest;
  root: RootMetadata;
  now: string;
  scope: { organizationId: string; agentId: string; target: Target };
  storedGeneration: number;
  /** contentHash → bytes for whatever was fetched; null skips M9/M10 (verify the envelope before fetching). */
  payloads?: ReadonlyMap<string, Uint8Array> | null;
  countersignRoot?: RootMetadata | null;
  /** The local side may be stricter than the manifest. */
  requireCountersign?: boolean;
  /**
   * A pull path's check: no capability refusal and no servable filter, so a puller carries a release it cannot read
   * itself. M9 and M10 run over `carriedPayloads`. The runtime that opens the bundle verifies it again, in full.
   */
  carrying?: boolean;
  /** M9 may go without `optionalPayloads`. A store and a carrier pass it; every other caller keeps strict M9. */
  absentRequires?: boolean;
  /** M1 and the signing key's window for the release a host keeps (D39, `rootExpiryFor`). Default "enforce". */
  rootExpiry?: RootExpiry;
}

/**
 * D39: "enforce" reads M1 and the signing key's window at `now`; "held" reads them when the release was issued, so a
 * host keeps the release in hand past its root's `expires` and its key's `notAfter`, for `HELD_ROOT_GRACE_DAYS` past
 * either, and a release issued at or after either is still refused.
 */
export type RootExpiry = "enforce" | "held";

/**
 * D39, the one definition of "holds nothing" (AIR-2673): "held" while a host holds no release, active or staged, so
 * what it loads is the release in hand; "enforce" once it holds one, so what arrives is an update. A store's own slot
 * and a bundle loaded on its own (`BundleRelease`) pass "held" directly.
 */
export function rootExpiryFor(holding: { active?: unknown; staged?: unknown }): RootExpiry {
  return holding.active == null && holding.staged == null ? "held" : "enforce";
}

const RFC_3339 = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;

/** A strict RFC 3339 instant as the Python SDK's `strict_instant` reads one, else null: no date alone, space, extended year, missing offset or surrounding whitespace. */
function strictInstant(text: unknown): number | null {
  // Exactly as signed: surrounding whitespace of any kind makes it invalid, in both SDKs alike.
  const match = typeof text === "string" ? RFC_3339.exec(text) : null;
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, Number(`${match[7] ?? ""}000`.slice(0, 3)));
  if (year < 1 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day || date.getUTCHours() !== hour || date.getUTCMinutes() !== minute || date.getUTCSeconds() !== second) return null;
  return date.getTime() - (match[8] ? (match[8] === "+" ? 1 : -1) * (Number(match[9]) * 3600 + Number(match[10]) * 60) * 1000 : 0);
}

/**
 * D39: the instant one bound (the root's `expires`, a signing key's `notAfter`) is read at. The one seam for a held
 * release (AIR-2673, owner decisions): under "held" it is read when the release was issued, `min(issuedAt, now)`, until
 * `HELD_ROOT_GRACE_DAYS` past the bound, then at now, so the release is refused. `issuedAt` is signed by the same key,
 * so a key stolen before the bound can backdate it; the grace caps how long that works. A malformed or future
 * `issuedAt` reads at now. Only these upper bounds are relaxed: a key's `notBefore` is read at now (`keyUsableAt`).
 * `graceless`: the root's `expires` for disables only, which stand as long as the host holds the release; a key's
 * `notAfter` keeps its grace for disables too, so a retired key cannot backdate them past it.
 */
function checkedAt(input: VerifyManifestInput, bound: number | null, graceless: boolean): number {
  const now = instant(input.now);
  if (input.rootExpiry !== "held" || (!graceless && bound !== null && now > bound + HELD_ROOT_GRACE_MS)) return now;
  const issuedAt = strictInstant(input.manifest.payload.issuedAt);
  return issuedAt === null ? now : Math.min(issuedAt, now);
}

/** M1–M14. */
export function verifyManifest(input: VerifyManifestInput): Verdict<{ signingKeyId: string; generation: number }> {
  return verifyManifestWith(input, false);
}

/**
 * The envelope check a disable stands on (internal, not on `/core`): "held", with no cut-off at the root's `expires` +
 * 60 days, so a root running out never lifts a disable (availability only). A key's `notAfter` + 60 days still holds.
 */
export function verifyDisablesManifest(input: VerifyManifestInput): Verdict<{ signingKeyId: string; generation: number }> {
  return verifyManifestWith(input, true);
}

function verifyManifestWith(input: VerifyManifestInput, graceless: boolean): Verdict<{ signingKeyId: string; generation: number }> {
  const { manifest, root } = input;
  const payload = manifest.payload;
  const expires = instant(root.signed.expires);
  if (!(expires > checkedAt(input, expires, graceless))) return { ok: false, reason: "root_expired" };
  const line = protocolLine(payload.protocol);
  if (line === null || !SUPPORTED_PROTOCOL_LINES.has(line)) return { ok: false, reason: "protocol_unsupported" };
  if (payload.requiredCapabilities !== undefined && !Array.isArray(payload.requiredCapabilities)) return { ok: false, reason: "protocol_unsupported" };
  // A manifest asking for a capability this SDK lacks may use shapes it cannot read, so only the envelope is checked.
  const capable = capabilitiesImplemented(payload);
  if (capable && !validAudienceManifest(payload)) return { ok: false, reason: "protocol_unsupported" };

  const targets = root.signed.roles.targets;
  const named = manifest.signatures.filter((signature) => targets.keyIds.includes(signature.keyId) && root.signed.keys[signature.keyId]);
  if (named.length === 0) return { ok: false, reason: "unknown_signing_key" };
  const usable = named.filter((signature) => {
    const key = root.signed.keys[signature.keyId]!;
    return keyUsableAt(key, checkedAt(input, key.notAfter ? instant(key.notAfter) : null, false), instant(input.now));
  });
  if (usable.length === 0) return { ok: false, reason: "signing_key_expired" };
  const valid = countValidSignatures(canonicalBytes(payload), usable, targets.keyIds, root.signed.keys);
  if (valid === 0) return { ok: false, reason: "signature_invalid" };
  if (valid < targets.threshold) return { ok: false, reason: "signature_threshold" };

  if (payload.organizationId !== input.scope.organizationId || payload.agentId !== input.scope.agentId || payload.target !== input.scope.target) {
    return { ok: false, reason: "scope_mismatch" };
  }
  if (payload.generation < input.storedGeneration) return { ok: false, reason: "generation_rollback" };
  if (!capable && !input.carrying) return { ok: false, reason: "protocol_unsupported", directivesStand: true };
  // What this SDK cannot read, it cannot judge: a carrier leaves M13 to M15 of such a manifest to the runtime.
  if (capable) {
    // M13 (S4): the kinds a runtime honours are a closed set; one it does not know refuses the whole manifest before a byte is fetched.
    if (!Array.isArray(payload.directives) || payload.directives.some((directive) => !directive || typeof directive !== "object" || !DIRECTIVE_KINDS.has((directive as { kind?: unknown }).kind as string))) {
      return { ok: false, reason: "directive_unknown" };
    }
    // M15 (S16): the per-prompt shape is consistent, or the manifest is refused whole before any payload.
    const conflict = experimentConflict(payload);
    if (conflict) return { ok: false, reason: conflict };
    // M14 (S9): every experiment's ramp plan, when present, is well-formed — a malformed one is refused whole rather than walked wrongly.
    for (const experiment of servableExperiments(payload)) {
      if (experiment.ramp === undefined) continue;
      try {
        validateRamp(experiment.ramp, experiment.arms.length);
      } catch (error) {
        if (isAssignmentError(error) && error.reason === "ramp_invalid") return { ok: false, reason: "ramp_invalid" };
        throw error;
      }
    }
  }

  if (input.payloads) {
    const optional = input.absentRequires ? optionalPayloads(payload) : new Set<string>();
    for (const [hash, byteLength] of input.carrying ? carriedPayloads(payload) : referencedPayloads(payload)) {
      const bytes = input.payloads.get(hash);
      if (bytes === undefined) {
        if (optional.has(hash)) continue;
        return { ok: false, reason: "payload_missing" };
      }
      if (bytes.length !== byteLength || sha256Prefixed(bytes) !== hash) return { ok: false, reason: "payload_hash_mismatch" };
    }
  }

  if (payload.requireCountersign || input.requireCountersign) {
    const digests = new Set<string>([payload.releaseDigest, ...servableExperiments(payload).flatMap((experiment) => (Array.isArray(experiment.arms) ? experiment.arms.map((arm) => arm.releaseDigest) : []))]);
    const role = input.countersignRoot?.signed.roles.targets ?? { keyIds: [], threshold: 1 };
    const keys = input.countersignRoot?.signed.keys ?? {};
    for (const digest of digests) {
      const candidates = (manifest.countersignatures ?? []).filter((c) => c.releaseDigest === digest && role.keyIds.includes(c.keyId) && keys[c.keyId]);
      if (candidates.length === 0) return { ok: false, reason: "countersign_missing" };
      if (countValidSignatures(Buffer.from(digest, "utf8"), candidates, role.keyIds, keys) < role.threshold) return { ok: false, reason: "countersign_invalid" };
    }
  }
  return { ok: true, signingKeyId: usable[0]!.keyId, generation: payload.generation };
}

export const INFERENCE_DIGEST_KEYS = ["maxOutputTokens", "reasoningEffort", "stopSequences", "temperatureMilli", "topPBps"] as const satisfies readonly (keyof SlotInference)[];

/** The inference block as the digest covers it: the known keys, each only when set (a JSON null is unset; canonical JSON sorts them). */
export function inferenceDigestInput(inference: SlotInference): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of INFERENCE_DIGEST_KEYS) {
    const value = inference[key];
    if (value === undefined || value === null) continue;
    out[key] = key === "stopSequences" ? [...(value as readonly string[])] : value;
  }
  return out;
}

/**
 * The digest input (canonical-json.md): pins sorted by tag, projected to exactly the covered members. 0.4.8: with a
 * `segments` block, `{ segments, slots }`, the block exactly as the manifest carries it; without one, the bare pins
 * array, so every release sealed without segments keeps its digest.
 */
export function releaseDigestInput(slots: readonly ManifestSlot[], segments?: ManifestSegments | null): unknown[] | { segments: ManifestSegments; slots: unknown[] } {
  const pins = [...slots].sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0)).map(slotDigestInput);
  return segments === undefined || segments === null ? pins : { segments, slots: pins };
}

/**
 * One pin as the digest covers it. 0.4.4: `variants` only when present, as carried, each `{ variantId, when, pin }`
 * with the pin projected exactly as a slot is; 0.4.8: a rule's `segments` too, only when present.
 */
export function slotDigestInput(slot: ManifestSlot): Record<string, unknown> {
  const pin = {
    tag: slot.tag,
    kind: slot.kind,
    artifactId: slot.artifactId,
    versionId: slot.versionId,
    versionOrdinal: slot.versionOrdinal,
    contentHash: slot.contentHash,
    byteLength: slot.byteLength,
    model: slot.model,
    ...(slot.modelRequired === true ? { modelRequired: true } : {}),
    ...(Array.isArray(slot.outputChecks) && slot.outputChecks.length > 0 ? { outputChecks: slot.outputChecks } : {}),
    ...(slot.goldenSet ? { goldenSet: { setId: slot.goldenSet.setId, cases: slot.goldenSet.cases, contentHash: slot.goldenSet.contentHash, byteLength: slot.goldenSet.byteLength, minPassBps: slot.goldenSet.minPassBps, ...(slot.goldenSet.repeats !== undefined && slot.goldenSet.repeats !== null ? { repeats: slot.goldenSet.repeats } : {}) } } : {}),
    ...(slot.inference ? { inference: inferenceDigestInput(slot.inference) } : {}),
    // `default`, `source` (0.3.4), `type` and `choices` (0.4.5) ride the digest only when the pin carries them, so a slot without them keeps its digest.
    variables: slot.variables?.map((v) => ({ name: v.name, required: v.required, trust: v.trust, ...(v.default !== undefined && v.default !== null ? { default: v.default } : {}), ...(v.source !== undefined && v.source !== null ? { source: v.source } : {}), ...(v.type !== undefined && v.type !== null ? { type: v.type } : {}), ...(v.choices !== undefined && v.choices !== null ? { choices: [...v.choices] } : {}) })),
    ...(slot.requires !== undefined && slot.requires !== null ? { requires: slot.requires } : {}),
    ...(slot.steps
      ? { steps: slot.steps.map((s) => ({ stepId: s.stepId, ordinal: s.ordinal, promptArtifactId: s.promptArtifactId, promptVersionId: s.promptVersionId, contentHash: s.contentHash, byteLength: s.byteLength, ...(s.inference ? { inference: inferenceDigestInput(s.inference) } : {}) })) }
      : {}),
    ...(slot.variants !== undefined && slot.variants !== null ? { variants: slot.variants.map((rule) => ({ variantId: rule.variantId, ...(rule.segments !== undefined ? { segments: rule.segments } : {}), when: rule.when, pin: slotDigestInput(rule.pin) })) } : {}),
  };
  // An open slot projects the members it has: `canonical-json.md`.
  return Object.fromEntries(Object.entries(pin).filter(([, value]) => value !== undefined));
}

/** The release digest of these pins and, 0.4.8, the manifest's `segments` block when it carries one. An arm's digest uses the manifest's block unchanged. */
export function releaseDigest(slots: readonly ManifestSlot[], segments?: ManifestSegments | null): `sha256:${string}` {
  return sha256Prefixed(canonicalBytes(releaseDigestInput(slots, segments)));
}
