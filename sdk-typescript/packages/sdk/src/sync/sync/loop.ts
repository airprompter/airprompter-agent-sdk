/**
 * One sync pass, and the three ways of scheduling it.
 *
 *   resident:   every pollSeconds (jittered) — the edge pointer first,
 *               the manifest only when the generation moved
 *   on_invoke:  the same pass at invocation start and end (serverless has
 *               no background timer)
 *   offline:    no pass at all — the store, the datastore or a vendored
 *               bundle is what this host serves
 *
 * A pass never blocks a render and never throws past its caller: sync
 * failures degrade to the last verified release and are reported. Every
 * manifest goes through the trust chain before a byte is staged; payloads
 * already held for unchanged hashes are reused, so a pass fetches only what
 * moved.
 *
 * @example
 * ```ts
 * let state = { active: null as LoadedSlot | null, etag: null as string | null, edgeEtag: null as string | null, trustedRoot };
 * const pass = await syncOnce({
 *   store, client, now: () => new Date().toISOString(), scope, ...state,
 *   edgePointerUrl, // the CDN pointer read first; its silence never moves the lease
 *   applyPolicy: (manifest) => (manifest.payload.applyPolicy === "auto" ? "activated" : "staged"),
 *   onRefusal: (reason, generation) => log({ event: "sync_refused", reason, generation }),
 *   onRootRefusal: (reason) => log({ event: "root_refused", reason }), // the release in hand keeps serving
 * });
 * state = { active: pass.active, etag: pass.etag, edgeEtag: pass.edgeEtag, trustedRoot: pass.trustedRoot }; // hand back verbatim next time
 * setTimeout(tick, jitteredDelayMs(pollSeconds)); // ±20 %, so a fleet restarted together does not poll together
 * ```
 */

import { parseRolloutHolds, protocolLineRefusal, referencedPayloads, servablePins, verifyManifest, verifyRootMetadata } from "../../core/index.js";
import type { HoldObservation, Manifest, RefusalCode, RolloutHold, RootMetadata, Target, Verdict } from "../../core/index.js";
import type { LoadedSlot, SlotStore } from "../store/slotStore.js";
import type { SyncClient } from "../../core/index.js";

/** `activated_externally`: the customer's hook (or an operator) already made the staged release live during the decision. */
export type ApplyPolicyDecision = "activated" | "staged" | "activated_externally";

export interface SyncPassResult {
  /**
   * `pointer_unchanged`: the unsigned edge pointer said nothing moved — silence, not contact (S3).
   * `unchanged`: the origin's authenticated `304`, or a signed manifest at the generation already held — contact.
   */
  outcome: "pointer_unchanged" | "unchanged" | "activated" | "activated_externally" | "staged" | "refused" | "unavailable" | "nothing_promoted" | "held_back";
  generation?: number;
  reason?: RefusalCode | "unauthorized" | "forbidden" | "network" | string;
  /** The control plane's own word for a `forbidden` answer (its `details.code`), the transport error for `network`, or why a release's protocol line is not this SDK's. */
  detail?: string;
}

export interface SyncPassInput {
  store: SlotStore;
  client: SyncClient;
  now: () => string;
  scope: { organizationId: string; agentId: string; target: Target };
  /** The last accepted root, or the synthetic pinned document. */
  trustedRoot: RootMetadata;
  /** S3: the heartbeat said the origin is ahead of what the pointer showed — go to the signed manifest, skip the pointer. */
  skipPointer?: boolean;
  /** A candidate root document fetched beside the manifest, when the runtime polls one. */
  fetchRoot?: () => Promise<RootMetadata | null>;
  /** What the active slot holds (its payload bytes are reused for unchanged hashes). */
  active: LoadedSlot | null;
  etag: string | null;
  edgePointerUrl?: string | null;
  edgeEtag?: string | null;
  requireCountersign?: boolean;
  countersignRoot?: RootMetadata | null;
  /** Local policy: `auto` activates a verified release; `unlock_required` stages it and calls `onStaged`. */
  applyPolicy: (manifest: Manifest) => ApplyPolicyDecision | Promise<ApplyPolicyDecision>;
  /**
   * A release refused (`generation` set), or a pass the origin did not answer (`unauthorized`, `forbidden`,
   * `network:<message>`; `generation` null). Never a root document: that is `onRootRefusal`.
   */
  /** `detail`, for a release refused at the protocol-line check (M2): its `protocol`, the line this SDK `reads`, and a message. */
  onRefusal?: (reason: RefusalCode | string, generation: number | null, detail?: { protocol: string | null; reads: string; message: string }) => void;
  /**
   * 0.4.3: a candidate root document failed R1–R5. The pass keeps the root it trusted and goes on to the manifest, so
   * this says nothing about the release: the heartbeat reports it as `rootRefusal`, never as `applyState: refused`.
   */
  onRootRefusal?: (reason: RefusalCode) => void;
  /** 0.4.3: a candidate root document was accepted (an identical copy of the trusted one included). */
  onRootAccepted?: () => void;
  /**
   * T15: the models this application declared it can call (`models` at start). A manifest whose slot (or arm
   * override) requires a model outside it is refused locally — `model_unavailable`, the release stays unactivated,
   * nothing is fetched — and `onModelUnavailable` names the missing models for the heartbeat. Null when the
   * application declared nothing: then no slot can be refused over its model.
   */
  catalog?: readonly string[] | null;
  onModelUnavailable?: (models: readonly string[], generation: number) => void;
  /**
   * T9: the directives of a manifest whose envelope verifies (signature, scope, generation not below the stored one).
   * Never a manifest that failed the trust chain. Called in two steps (AIR-2610, owner ruling a1):
   *
   * - `reduceOnly`, as soon as the envelope verifies and BEFORE the pass decides whether to stage, hold back or ignore
   *   it, so a `disable` (Freeze) lands on a manifest the runtime would otherwise leave unstaged: its disables apply
   *   and nothing else does, never a lift. `pending: true` when the manifest may still be staged in this pass;
   *   absent when it was refused for a capability this SDK lacks. `manifest` is the signed manifest, for a runtime
   *   that keeps these disables across a restart.
   * - without options, once the release is staged in this pass (or it is the generation the store already holds):
   *   every directive stands, a lift included. A pass that stops before the stage (refused, held back, a payload
   *   missing, a required model, an outage) never makes this call, and the next pass that stages it does.
   */
  onDirectives?: (payload: Manifest["payload"], options?: { reduceOnly: true; pending?: true; manifest?: Manifest }) => void;
  /** The generation the last pass tried to complete (`strandedTried` of its output). Pass it back: one try per generation. */
  strandedTried?: number | null;
  /**
   * 0.4.2: every read of the rollout holds this pass made — the edge pointer's `holds` (a `304` re-reads the holds of
   * the pointer last fetched) and the manifest answer's `x-agent-holds` — each at its answer's time. The caller keeps
   * the newest (`newerHoldObservation`); this never decides a step.
   */
  onHolds?: (observation: HoldObservation) => void;
  /** The holds of the pointer last fetched (`edgeHolds` of the last output). Pass it back verbatim, like `edgeEtag`. */
  edgeHolds?: RolloutHold[] | null;
  /** The pointer's reads go here instead of `onHolds`, with the document they came from, for a caller that orders the two carriers (`HoldOrder`). */
  onPointerHolds?: (read: { document: string; holds: RolloutHold[] | null; readAtMs: number }) => void;
  /** The pointer URL a manifest answer (`200`, `304`) names in `x-agent-edge-pointer-url`; null when it names none. */
  onPointerUrl?: (url: string | null) => void;
  /** The pointer last fetched, as text (`edgeDocument` of the last output). Pass it back like `edgeEtag`. */
  edgeDocument?: string;
}

export interface SyncPassOutput extends SyncPassResult {
  etag: string | null;
  edgeEtag: string | null;
  edgeHolds: RolloutHold[] | null;
  edgeDocument: string;
  trustedRoot: RootMetadata;
  active: LoadedSlot | null;
  strandedTried: number | null;
}

/** The required models of a payload (its servable slots, their variant pins and arm overrides) that the declared catalog lacks; empty when nothing was declared. */
export function requiredModelsMissing(payload: Manifest["payload"], catalog: readonly string[] | null): string[] {
  if (catalog === null) return [];
  const declared = new Set(catalog);
  const missing = new Set<string>();
  for (const { pin: slot } of servablePins(payload)) if (slot.modelRequired === true && !declared.has(slot.model)) missing.add(slot.model);
  return [...missing].sort();
}

/** The release in hand names a payload the store never held: a slot it took before this SDK gained the capability. */
function isStranded(active: LoadedSlot | null): active is LoadedSlot {
  return active !== null && [...referencedPayloads(active.manifest.payload).keys()].some((hash) => !active.payloads.has(hash));
}

/** Whether the next pass fetches the generation already held again, whatever the pointer says. */
export function mustReload(store: SlotStore, active: LoadedSlot | null, strandedTried: number | null): boolean {
  // A stranded release is fetched again at its own generation, once: a staged copy is already the answer, and a payload
  // the origin cannot serve is not worth a manifest read on every poll. So is a stored release this runtime could not
  // load. A first release only staged is neither: the store's generation stays 0 until something activates.
  if (store.state.staged) return false;
  if (!active) return store.state.generation > 0;
  return isStranded(active) && strandedTried !== active.generation;
}

function verifiedRoot(candidate: RootMetadata, trusted: RootMetadata, now: string): Verdict {
  try {
    return verifyRootMetadata({ candidate, trusted, now });
  } catch {
    return { ok: false, reason: "root_signature_invalid" };
  }
}

export async function syncOnce(input: SyncPassInput): Promise<SyncPassOutput> {
  const now = input.now();
  let trustedRoot = input.trustedRoot;
  let edgeEtag = input.edgeEtag ?? null;
  let strandedTried = input.strandedTried ?? null;
  let edgeHolds = input.edgeHolds ?? null;
  let edgeDocument = input.edgeDocument ?? "";
  const done = (result: SyncPassResult, active = input.active, etag = input.etag): SyncPassOutput => ({ ...result, etag, edgeEtag, edgeHolds, edgeDocument, trustedRoot, active, strandedTried });
  // A read counts at the moment its answer came back, not when the pass began.
  const heard = (holds: RolloutHold[] | null) => {
    if (holds) input.onHolds?.({ holds, readAtMs: Date.parse(input.now()) });
  };
  const heardPointer = () => (input.onPointerHolds ? input.onPointerHolds({ document: edgeDocument, holds: edgeHolds, readAtMs: Date.parse(input.now()) }) : heard(edgeHolds));

  const reload = mustReload(input.store, input.active, strandedTried);
  const stranded = reload && input.active !== null;

  try {
    // A newer root document is accepted only against the one already trusted (R1–R5).
    if (input.fetchRoot) {
      const candidate = await input.fetchRoot();
      if (candidate) {
        // A body that is not a root document at all is refused like a bad signature, and the pass goes on to the manifest.
        const verdict = verifiedRoot(candidate, trustedRoot, now);
        if (verdict.ok) {
          trustedRoot = candidate;
          input.store.acceptRoot(candidate, now);
          input.onRootAccepted?.();
        } else {
          input.onRootRefusal?.(verdict.reason);
        }
      }
    }

    // Idle path: the edge pointer says whether anything moved, without a Lambda on the other end. It is unsigned and
    // cacheable, so its silence is never contact (S3): the lease does not move on `pointer_unchanged`.
    if (input.edgePointerUrl && !input.skipPointer && !reload) {
      const edge = await input.client.edgePointer(input.edgePointerUrl, edgeEtag);
      if (edge.status === "not_modified") {
        // The pointer is the one last fetched: its holds stand, read now.
        heardPointer();
        return done({ outcome: "pointer_unchanged" });
      }
      if (edge.status === "ok") {
        edgeEtag = edge.etag;
        edgeHolds = edge.pointer?.holds === undefined ? null : parseRolloutHolds(edge.pointer.holds);
        edgeDocument = JSON.stringify(edge.pointer);
        heardPointer();
        if (input.active && edge.pointer.generation <= input.active.generation) return done({ outcome: "pointer_unchanged" });
      }
    }

    const fetched = await input.client.manifest({ ifNoneMatch: !reload ? input.etag : null });
    if (fetched.status === "ok" || fetched.status === "not_modified") {
      heard(fetched.holds);
      input.onPointerUrl?.(fetched.edgePointerUrl);
    }
    if (fetched.status === "not_modified") return done({ outcome: "unchanged" });
    if (fetched.status === "not_found") return done({ outcome: "nothing_promoted" });
    if (fetched.status === "unauthorized" || fetched.status === "forbidden") {
      input.onRefusal?.(fetched.status, null);
      return done({ outcome: "unavailable", reason: fetched.status, ...(fetched.status === "forbidden" && fetched.code ? { detail: fetched.code } : {}) });
    }
    if (fetched.status === "error") return done({ outcome: "unavailable", reason: `http_${fetched.httpStatus}` });

    const manifest = fetched.manifest;
    if (stranded) strandedTried = input.active?.generation ?? null;
    const stored = input.store.state.generation;
    const envelope = verifyManifest({ manifest, root: trustedRoot, now, scope: input.scope, storedGeneration: stored, payloads: null, countersignRoot: input.countersignRoot ?? null, ...(input.requireCountersign !== undefined ? { requireCountersign: input.requireCountersign } : {}) });
    if (!envelope.ok) {
      if (envelope.directivesStand) input.onDirectives?.(manifest.payload, { reduceOnly: true, manifest });
      const line = envelope.reason === "protocol_unsupported" ? protocolLineRefusal(manifest.payload) : null;
      input.onRefusal?.(envelope.reason, manifest.payload.generation, ...(line ? [line] : []));
      return done({ outcome: "refused", reason: envelope.reason, generation: manifest.payload.generation, ...(line ? { detail: line.message } : {}) });
    }
    // The signature verified and the generation is not a rollback: its disables stand from here on. Its lifts wait for
    // the stage (AIR-2610): a release this host never staged does not loosen what it serves.
    if (manifest.payload.generation === stored && !reload) {
      // The generation the store already holds: staged before, so every directive stands.
      input.onDirectives?.(manifest.payload);
      return done({ outcome: "unchanged" }, input.active, fetched.etag);
    }
    input.onDirectives?.(manifest.payload, { reduceOnly: true, pending: true, manifest });
    const heldBackBelow = input.store.state.heldBackBelow;
    if (heldBackBelow !== undefined && manifest.payload.generation <= heldBackBelow) {
      // A local rollback stepped down from this generation on purpose; only a newer one ends the hold.
      return done({ outcome: "held_back", generation: manifest.payload.generation }, input.active, fetched.etag);
    }
    // T15: a required model this runtime cannot call refuses the release here — verified, never fetched, never staged.
    const missingModels = requiredModelsMissing(manifest.payload, input.catalog ?? null);
    if (missingModels.length > 0) {
      input.onModelUnavailable?.(missingModels, manifest.payload.generation);
      input.onRefusal?.("model_unavailable", manifest.payload.generation);
      return done({ outcome: "refused", reason: "model_unavailable", generation: manifest.payload.generation }, input.active, fetched.etag);
    }

    // Fetch only what moved; the bytes already verified in the active slot are reused for unchanged hashes.
    const payloads = new Map<string, Uint8Array>();
    for (const hash of referencedPayloads(manifest.payload).keys()) {
      const held = input.active?.payloads.get(hash);
      if (held) {
        payloads.set(hash, held);
        continue;
      }
      const bytes = await input.client.payload(hash);
      if (!bytes) {
        input.onRefusal?.("payload_missing", manifest.payload.generation);
        return done({ outcome: "refused", reason: "payload_missing", generation: manifest.payload.generation });
      }
      payloads.set(hash, bytes);
    }
    const full = verifyManifest({ manifest, root: trustedRoot, now, scope: input.scope, storedGeneration: stored, payloads, countersignRoot: input.countersignRoot ?? null, ...(input.requireCountersign !== undefined ? { requireCountersign: input.requireCountersign } : {}) });
    if (!full.ok) {
      input.onRefusal?.(full.reason, manifest.payload.generation);
      return done({ outcome: "refused", reason: full.reason, generation: manifest.payload.generation });
    }

    // All-or-nothing: the current slot stays whole until the new one is complete and fsynced.
    input.store.stage({ manifest, payloads });
    // Staged: every directive of the release stands now, a lift included, before the apply decision.
    input.onDirectives?.(manifest.payload);
    const decision = await input.applyPolicy(manifest);
    if (decision === "staged") return done({ outcome: "staged", generation: manifest.payload.generation }, input.active, fetched.etag);
    // The hook activated it itself: the caller's active slot already moved; nothing here to load.
    if (decision === "activated_externally") return done({ outcome: "activated_externally", generation: manifest.payload.generation }, input.active, fetched.etag);
    const slot = input.store.activate();
    const active = input.store.load(slot, { now, root: trustedRoot, countersignRoot: input.countersignRoot ?? null, ...(input.requireCountersign !== undefined ? { requireCountersign: input.requireCountersign } : {}) });
    return done({ outcome: "activated", generation: manifest.payload.generation }, active, fetched.etag);
  } catch (error) {
    // An outage is not an answer: the one try is for a miss the origin answered.
    strandedTried = input.strandedTried ?? null;
    input.onRefusal?.(`network:${(error as Error).message}`, null);
    return done({ outcome: "unavailable", reason: "network", detail: String((error as Error).message ?? error).slice(0, 240) });
  }
}

export function jitteredDelayMs(baseSeconds: number, random: () => number = Math.random): number {
  // ±20 %: a fleet restarted together must not poll together.
  const jitter = (random() * 2 - 1) * 0.2;
  return Math.max(1000, Math.round(baseSeconds * 1000 * (1 + jitter)));
}
