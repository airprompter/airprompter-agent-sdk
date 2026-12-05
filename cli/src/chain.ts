/**
 * The T5 verification chain as the CLI reports it: root of trust first,
 * then the manifest envelope, then every payload against its hash and
 * length. The report names the step that refused and why, and describes
 * the release in counts, hashes and ids — never in text.
 *
 * @example
 * ```ts
 * const opened = openBundleFile(bundle, scope, loadDistributionPrivateKey("prod.key.json"), now);
 * const report = verifyChain({ manifest: opened.contents.manifest, keySet: opened.contents.keySet, payloads: payloadsOf(opened.contents), root, scope, now, storedGeneration: 0 });
 * if (!report.ok) ctx.stderr(`refused at ${report.step}: ${report.reason}`);   // step is root | manifest | payloads; complete when ok
 * ```
 */

import { openBundle, bundlePayloadBytes, type DistributionKey } from "../../sdk-typescript/packages/sdk/src/core/bundle/apbundle.js";
import { carriedPayloads, heldGraceDaysLeft, instant, isPinnedKeyOnly, referencedPayloads, rootDaysLeft, verifyHeldRoot, verifyManifest, verifyRootMetadata, type RootExpiry } from "../../sdk-typescript/packages/sdk/src/core/protocol/trust.js";
import type { Bundle, BundleContents, Manifest, RootMetadata, Target } from "../../sdk-typescript/packages/sdk/src/core/protocol/types.js";
import { refused } from "./io.js";
import type { RootSource } from "./keys.js";

export interface Scope {
  organizationId: string;
  agentId: string;
  target: Target;
}

export interface ManifestSummary {
  generation: number;
  releaseDigest: string;
  issuedAt: string;
  leaseSeconds: number;
  applyPolicy: string;
  requireCountersign: boolean;
  slots: number;
  workflows: number;
  payloads: number;
  experiments: Array<{ experimentId: string; tag: string; arms: Array<{ arm: string; weightBps: number }> }>;
  directives: Array<{ kind: string; scope?: string; tag?: string }>;
  signatures: string[];
  countersignatures: number;
}

export interface ChainReport {
  ok: boolean;
  step: "root" | "manifest" | "payloads" | "complete";
  reason: string | null;
  /**
   * `held`: accepted past its own expiry, for a release issued before it (D39, `rootExpiry: "held"`). Past the
   * `HELD_ROOT_GRACE_DAYS` grace the release itself is refused `root_expired` (`heldRootText`).
   */
  root: { trusted: "pinned_key" | "document"; accepted: boolean; held: boolean; version: number | null; expires: string | null; keys: string[]; reason: string | null };
  manifest: ManifestSummary | null;
  signingKeyId: string | null;
  storedGeneration: number;
}

export function summarizeManifest(manifest: Manifest, options: { carrying?: boolean } = {}): ManifestSummary {
  const payload = manifest.payload;
  return {
    generation: payload.generation,
    releaseDigest: payload.releaseDigest,
    issuedAt: payload.issuedAt,
    leaseSeconds: payload.leaseSeconds,
    applyPolicy: payload.applyPolicy,
    requireCountersign: payload.requireCountersign,
    slots: payload.slots.length,
    workflows: payload.slots.filter((slot) => slot.kind === "workflow").length,
    payloads: (options.carrying ? carriedPayloads(payload) : referencedPayloads(payload)).size,
    experiments: (payload.experiments ?? []).map((experiment) => ({ experimentId: experiment.experimentId, tag: experiment.tag, arms: (Array.isArray(experiment.arms) ? experiment.arms : []).map((arm) => ({ arm: arm.arm, weightBps: arm.weightBps })) })),
    directives: payload.directives.map((directive) => (directive.kind === "disable" ? { kind: directive.kind, scope: directive.scope, ...(directive.tag ? { tag: directive.tag } : {}) } : { kind: directive.kind })),
    signatures: manifest.signatures.map((signature) => signature.keyId),
    countersignatures: manifest.countersignatures?.length ?? 0,
  };
}

/**
 * Root first: a candidate key-set document is accepted only against what `--root` already trusts, or against a store's
 * root that chains to it (`stored`, R1–R4, expired or not, as the runtime reads store.json at start).
 */
export function resolveRoot(source: RootSource, candidate: RootMetadata | null, now: string, rootExpiry: RootExpiry = "enforce", stored: RootMetadata | null = null): { trusted: RootMetadata; report: ChainReport["root"] } {
  const pinned = source.kind === "pinned" ? source.trusted : source.document;
  const base = stored && verifyHeldRoot({ candidate: stored, trusted: pinned, now }).ok ? stored : pinned;
  const describe = (document: RootMetadata, accepted: boolean, reason: string | null): ChainReport["root"] => ({
    trusted: source.kind === "pinned" ? "pinned_key" : "document",
    accepted,
    held: accepted && rootExpiry === "held" && (rootDaysLeft(document, now) ?? 0) < 0,
    version: document.signed.version,
    expires: document.signed.expires,
    keys: Object.keys(document.signed.keys),
    reason,
  });
  if (!candidate) {
    if (isPinnedKeyOnly(base)) throw refused("a pinned key alone names no signing keys; pass a root document (--root root.json) or --root-url", { reason: "root_document_required" });
    return { trusted: base, report: describe(base, true, null) };
  }
  const verdict = (rootExpiry === "held" ? verifyHeldRoot : verifyRootMetadata)({ candidate, trusted: base, now });
  if (verdict.ok) return { trusted: candidate, report: describe(candidate, true, null) };
  return { trusted: base, report: describe(candidate, false, verdict.reason) };
}

/**
 * D39: the grace a host would hold a release for (`heldGraceDaysLeft`: the least of its root's `expires` and its
 * signing key's `notAfter`, + 60 days, the last day reading 1), as `verify` says it; null once past it.
 */
export function heldGraceText(root: RootMetadata, now: string, manifest?: Manifest | null): string | null {
  const left = heldGraceDaysLeft(root, now, manifest);
  if (left === null) return "no grace bound";
  return left < 0 ? null : `${left} day${left === 1 ? "" : "s"} of grace left`;
}

/** D39: how `verify` names an expired root a store holds: held, with the days left in its grace, or past it. */
export function heldRootText(root: RootMetadata, now: string, manifest?: Manifest | null): string {
  const grace = heldGraceText(root, now, manifest);
  return grace === null ? "expired root, past grace" : `expired root, held (${grace})`;
}

export interface VerifyInput {
  manifest: Manifest;
  keySet: RootMetadata | null;
  payloads: ReadonlyMap<string, Uint8Array> | null;
  root: RootSource;
  scope: Scope;
  now: string;
  storedGeneration: number;
  countersignRoot?: RootMetadata | null;
  requireCountersign?: boolean;
  /** A pull path: carry what this CLI cannot read itself (`verifyManifest`). The runtime verifies it again at apply. */
  carrying?: boolean;
  /**
   * A store's own slots: M9 may go without `optionalPayloads`, exactly as `store.load` and the runtime at start read
   * them. A slot stored before this SDK gained its capability is absent, not corrupt; the next sync fetches it.
   */
  absentRequires?: boolean;
  /** M1 as the runtime reads it here (`rootExpiryFor`): "held" for a release a host keeps (a store's slot, a bundle on an empty host). */
  rootExpiry?: RootExpiry;
  /** The store's own root (store.json): trusted over `root` when it chains to it, as the runtime does at start. */
  storedRoot?: RootMetadata | null;
}

export function verifyChain(input: VerifyInput): ChainReport & { trustedRoot: RootMetadata } {
  const { trusted, report: rootReport } = resolveRoot(input.root, input.keySet, input.now, input.rootExpiry, input.storedRoot ?? null);
  const base: ChainReport & { trustedRoot: RootMetadata } = { ok: false, step: "root", reason: null, root: rootReport, manifest: summarizeManifest(input.manifest, { carrying: input.carrying === true }), signingKeyId: null, storedGeneration: input.storedGeneration, trustedRoot: trusted };
  if (!rootReport.accepted) return { ...base, reason: rootReport.reason };
  const envelope = verifyManifest({ manifest: input.manifest, root: trusted, now: input.now, scope: input.scope, storedGeneration: input.storedGeneration, rootExpiry: input.rootExpiry ?? "enforce", payloads: null, carrying: input.carrying === true, absentRequires: input.carrying === true || input.absentRequires === true, countersignRoot: input.countersignRoot ?? null, ...(input.requireCountersign !== undefined ? { requireCountersign: input.requireCountersign } : {}) });
  if (!envelope.ok) return { ...base, step: "manifest", reason: envelope.reason };
  if (!input.payloads) return { ...base, ok: true, step: "manifest", signingKeyId: envelope.signingKeyId };
  const full = verifyManifest({ manifest: input.manifest, root: trusted, now: input.now, scope: input.scope, storedGeneration: input.storedGeneration, rootExpiry: input.rootExpiry ?? "enforce", payloads: input.payloads, carrying: input.carrying === true, absentRequires: input.carrying === true || input.absentRequires === true, countersignRoot: input.countersignRoot ?? null, ...(input.requireCountersign !== undefined ? { requireCountersign: input.requireCountersign } : {}) });
  if (!full.ok) return { ...base, step: "payloads", reason: full.reason, signingKeyId: envelope.signingKeyId };
  return { ...base, ok: true, step: "complete", signingKeyId: full.signingKeyId };
}

export interface OpenedBundle {
  contents: BundleContents;
  encryption: "none" | "hpke";
  recipientKeyId: string | null;
  expired: boolean;
  /** Whole days until `notAfter` (negative once past it). */
  daysLeft: number;
}

/** The platform warns this many days before an update file's `notAfter`; `verify` / `apply` say the same thing. */
export { EXPIRY_WARNING_DAYS, HELD_ROOT_GRACE_DAYS } from "../../sdk-typescript/packages/sdk/src/core/protocol/trust.js";

export function openBundleFile(bundle: Bundle, scope: { agentId: string; target: string }, key: DistributionKey | undefined, now: string): OpenedBundle {
  const contents = openBundle(bundle, scope, key);
  return {
    contents,
    encryption: bundle.encryption.scheme === "none" ? "none" : "hpke",
    recipientKeyId: bundle.encryption.scheme === "none" ? null : bundle.encryption.recipientKeyId,
    expired: instant(contents.notAfter) <= instant(now),
    daysLeft: Math.floor((instant(contents.notAfter) - instant(now)) / 86_400_000),
  };
}

export function payloadsOf(contents: BundleContents): Map<string, Buffer> {
  return bundlePayloadBytes(contents);
}
