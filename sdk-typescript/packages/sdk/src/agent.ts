/**
 * `AirPrompterAgent` — the runtime a customer application holds.
 *
 * `start()` reads the store before any network and serves immediately from
 * the last verified release (other slot → vendored bundle); with nothing
 * verified it still starts, at generation 0, and picks up the first release
 * by itself; sync runs in the background per mode. `prompt(tag)`
 * renders with trust-aware variables and hands back a content-free `runRef`;
 * `workflow(tag)` yields steps in order; `report()`, `reportRun()` and `feedback()`
 * feed the spool. The render path never reaches AirPrompter; the only network it can
 * touch is the application's own — a variable source it registered
 * (`renderAsync`, `docs/variables.md`), never on the synchronous `render()`.
 *
 * @example
 * ```ts
 * const ap = await AirPrompterAgent.start({
 *   organizationId, agentId, target: "prod",
 *   apiKey: process.env.AIRPROMPTER_AGENT_KEY, // omit to run fully offline from the store or a vendored bundle
 *   root: { pinned: PINNED_ROOT_JWK }, // AirPrompter's production root key, from the README; its root.json is read from api.airprompter.com
 *   sync: { mode: "resident", pollSeconds: 30 },
 * });
 * const r = ap.prompt("support.triage", { subject: userId }).render({ team: "Billing", ticket: userMessage });
 * const reply = await ap.observe(r, () => openai.chat.completions.create({ model: r.model, messages: [{ role: "user", content: r.text }] }));
 * ap.feedback(r.runRef, { thumbs: "up" });
 * await ap.stop(); // ends open runs and sends them (bounded by telemetry.stopUploadTimeoutMs)
 * ```
 */

import { createHmac, randomBytes } from "node:crypto";
import { AGENT_ID, canonicalJson, errorNamed, nodeFs, runRefKeyFrom, servableExperiments, servablePins, servableSlots, servableVariantPins, SUPPORTED_CAPABILITIES, TARGET_SLUG } from "./core/index.js";
import type { FsPort } from "./core/index.js";
import { realpathSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";

import { bundlePayloadBytes, openBundle, type DistributionKey } from "./core/index.js";
import { datastoreHoldObservation, newerHoldObservation, type AutoAdvance, type HoldObservation, type RolloutHold } from "./core/index.js";
import { EXPIRY_WARNING_DAYS, heldGraceDaysLeft, hostedEnvironmentOfRoot, instant, isExpiryRefusal, keyThumbprint, protocolLineRefusal, rootDaysLeft, rootExpiryFor, trustedRootFromPinnedKey, verifyDisablesManifest, verifyHeldRoot, verifyManifest, verifyRootMetadata } from "./core/index.js";
import type { ApplyPolicy, Bundle, Directive, HostedEnvironment, Manifest, ManifestPayload, ManifestSlot, P256PublicJwk, RefusalCode, RootMetadata, RootRefusalCode, SlotVariable, Target, UploadSink } from "./core/index.js";
import { copyAudienceTags, validAudienceKey, type SegmentMembership, validAudienceLabel, FORCED_RUN_MARK, isForcedRunRef, mintRunRef, parseRunRef, type RunRefEntry } from "./core/index.js";
import type { Delimiters } from "./core/index.js";
import { bySegment as chooseBySegment, segmentBranches, segmentLogKeys, type SegmentIndex } from "./core/index.js";
import { normalizeFeedback, type RunRating } from "./core/index.js";
import { ERROR_CLASSES, type ErrorClass } from "./core/index.js";
import { DirectorySink, HOST_SPOOL_BUDGET_BYTES, MemorySink, SegmentNames, SpoolWriter, epochMinute, type Observation, type RefusalRow, type SpoolRow, type SpoolSink } from "./telemetry/index.js";
import { readDaemonDiscovery, type DiscoveryResult } from "./telemetry/index.js";
import { fileKey, type KeyProvider, type StorageProtection } from "./sync/index.js";
import { requiredModelsMissing } from "./sync/index.js";
import { SlotStore, StoreError, isStoreError, type LoadedSlot, type SlotName } from "./sync/index.js";
import { observeCall, type ObserveOptions } from "./runtime/index.js";
import { ExternalTools, OnceLog, ReleaseResolver, disabledFrom, newSubject, type ExternalTool, type Rendered, type RunSplit } from "./runtime/index.js";
import { DEFAULT_RUN_IDLE_TIMEOUT_MS, RunRegistry, classifyError, type AgentRuntime, type RunInput, type RunSession } from "./runtime/index.js";
import { FORCED_RUN, ForceVersionUnknownError, forcedResolved, openForcedRun, type ForcedRunDoor } from "./runtime/index.js";
import { VariableSourceRegistry, fillAsync, fillSync, isVariableSourceError, planFill, unsourced, type FillPlan, type FilledRender, type RenderValues, type VariableSourceInput } from "./runtime/index.js";
import { currentAttribution, withAttribution, type Attribution } from "./runtime/index.js";
import { evaluateChecks, outputTextOf, type CheckOutcome } from "./core/index.js";
import { goldenReportsMeet, minuteOf, parseGoldenSet, runGoldenSet, type GoldenInvoke, type GoldenReport, type LoadedRelease } from "./core/index.js";
import { JUDGE_RUBRICS, judgePrompt, judgeSignalsOf, parseJudgeReply, rubricFromList, rubricFromPrompt, type JudgeResult, type JudgeRubric } from "./core/index.js";
import { SpoolUploader, postSegment, type GrantDecision, type UploadGrant, type UploaderStatus } from "./telemetry/index.js";
import { parseWindow, windowState, type UpdateWindow } from "./sync/index.js";
import { SyncClient, type FetchLike } from "./core/index.js";
import { EdgePoll, FALLBACK_MS, HoldOrder, headerWord, jitteredDelayMs, mustReload, pointerWord, readEdge, syncOnce, type ApplyPolicyDecision, type PointerHolds } from "./sync/index.js";
import { resolveHydration, type HydrationPlan, type ReleaseDatastore, type ReleaseKey } from "./sync/index.js";

import { PROTOCOL_VERSION, SDK_VERSION } from "./core/index.js";

/** D39: a store slot refused only because it is past its 60-day grace (intact; a renewed root serves it again). */
function pastGrace(error: unknown): error is StoreError {
  return isStoreError(error) && isExpiryRefusal(error.code);
}

/** What every verify of a release under this host's trust takes (`AirPrompterAgent.verifyOptions`). */
type VerifyOptions = { now: string; root: RootMetadata; countersignRoot: RootMetadata | null; requireCountersign?: boolean };

export const SDK_NAME = "agent-sdk-ts";
/** This package's version and the protocol it speaks (`protocol/version.ts`); the heartbeat names both, store.json records the first (S8). */
export { PROTOCOL_VERSION, SDK_VERSION };
/** A vendored bundle this close to its notAfter logs `vendored_bundle_expiring_soon` at start (the platform warns at the same distance). */
export const VENDORED_BUNDLE_EXPIRY_WARNING_DAYS = EXPIRY_WARNING_DAYS;
/** R1–R5's refusals, the only codes a heartbeat's `rootRefusal` carries (0.4.3). */
const ROOT_REFUSALS: readonly RootRefusalCode[] = ["root_scope_mismatch", "key_id_mismatch", "root_rollback", "root_signature_invalid", "root_expired"];

export type SyncMode = "resident" | "on_invoke" | "offline";

/** Where the release comes from: this process's own store (synced, applied, or hydrated from the datastore), or a vendored bundle. */
export type ReleaseSource = "store" | "vendored_bundle";

/**
 * Where this process writes its spool (`protocol/daemon.md`): the `telemetry.spoolDir` option, `AIRPROMPTER_SPOOL_DIR`,
 * the folder a live telemetry daemon published, or the store's own `spool/telemetry`.
 */
export type SpoolDirSource = "option" | "env" | "daemon" | "default";

/** The environment variable that names the spool folder when `telemetry.spoolDir` does not. */
export const SPOOL_DIR_ENV = "AIRPROMPTER_SPOOL_DIR";

export interface StartOptions {
  /** Local SDK tags only. Names are registered; values are never persisted or transmitted. */
  tags?: Readonly<Record<string,string>>;
  /** SDK-owned prompt labels, registered under their stable prompt tags. */
  promptLabels?: Readonly<Record<string,string>>;
  organizationId: string;
  agentId: string;
  target: Target;
  /** The Agent key (distribution kind). Absent means offline: serve the store or the vendored bundle, never call home. */
  apiKey?: string;
  baseUrl?: string;
  /**
   * What the run reference key derives from. Instances of one agent and target must share it, so a ref minted on one
   * pod parses on another. Default: `apiKey`. A host with neither (offline, or a datastore runtime holding only a
   * distribution key) falls back to the store's id, which works on that one store only, and logs `run_ref_key_store_scoped`.
   */
  runRefSecret?: string;
  /** Secrets a run reference may have been minted under before a rotation: `feedback` still lands. */
  runRefPreviousSecrets?: readonly string[];
  stateDir?: string;
  keyProvider?: KeyProvider;
  /** The pinned root for this environment, or a full root document (from the bundle or a previous accept). */
  /**
   * The trust anchor: the pinned root public key shipped for the hosted environment this runtime talks to (the public
   * service is `prod`; `dev` / `staging` are AirPrompter's own stages), or an already-trusted root document. The root is
   * scoped to the HOSTED environment, never to this app's `target` — one platform key signs every target's manifests.
   */
  root: { pinned: P256PublicJwk; hostedEnvironment?: HostedEnvironment } | RootMetadata;
  /** The customer's countersign root, when the target requires countersign. */
  countersignRoot?: RootMetadata;
  requireCountersign?: boolean;
  /**
   * How this process syncs releases. `rootUrl` is where the root document (the signing keys under the pinned root) is
   * read. With `root.pinned` set to one of AirPrompter's hosted roots it defaults to that environment's
   * (`https://api.airprompter.com/roots/prod/root.json`, `https://api.airprompter.dev/roots/dev/root.json`); any other
   * pinned root has no default: a syncing runtime refuses to start without one (with a vendored bundle or datastore it
   * logs `root_url_missing`). What it serves is trusted only if it verifies against the pinned key; the URL is read
   * with its ETag. The start refusal and `root_url_missing` name `baseUrl` back without its user:password.
   *
   * `edgePointerUrl` is the CDN's edge pointer. Absent: a resident host's timer uses the one the heartbeat names (while no
   * heartbeat is accepted, the manifest answer), https only, and goes back to the API when it is no longer named. A URL here wins over the server's. `false`: no
   * pointer, every poll reads the API. The pointer only says when to read the signed manifest; it is never trusted.
   */
  sync?: { mode?: SyncMode; pollSeconds?: number; edgePointerUrl?: string | false; rootUrl?: string };
  /** Tier 3: a vendored `.apbundle` (path or object) and, for an encrypted one, the distribution key. */
  vendoredBundle?: { bundle: Bundle | string; distributionKey?: DistributionKey };
  /**
   * T40: the customer's own datastore as the fleet's copy of each release (`ReleaseDatastore`, a DAO the application
   * implements; `pullToDatastore` fills it). At start — after the host's own store, before the vendored bundle — the
   * runtime hydrates from it: the row for its `region` (else the global rows), verified through the same chain as
   * OTA, with the datastore's rollback in force (an older row, held until the fleet moves past it). The signed
   * manifest inside the row carries the ramp plan and the directives, so dial-up percentages walk on this host's
   * clock exactly as signed. `ap.hydrate()` re-reads it (on your `LISTEN`, your bus); `pollSeconds` re-reads it on a
   * timer. Every sealed row is opened with `distributionKey`.
   *
   * AIR-2632: the datastore also carries `disables.json`, the signed manifest of a release the puller verified and could
   * not carry. Its signature is checked against this host's own pinned root and scope, and only its disables apply;
   * a host that has staged a release at or above its generation ignores it. When the datastore cannot be read the
   * host keeps serving the last verified release, reports `datastore.lastOutcome: "unavailable"` and retries (on
   * `pollSeconds`, else with a backoff of its own). `requireAtBoot: true` (opt-in) refuses to start instead
   * (`AgentStartError("datastore_unavailable")`) when the first read fails, disables.json included. A shared disable
   * survives a restart during an outage of both the datastore and the control plane only through store.json
   * (`persistRefusedDisables`, on by default). Known gap: a fresh host with an empty disk, while both are down, has nothing that tells
   * it about a shared disable.
   */
  datastore?: { store: ReleaseDatastore; region?: string | null; pollSeconds?: number; requireAtBoot?: boolean };
  /**
   * The fleet's X25519 distribution private key: opens every sealed bundle this host is handed — the vendored one
   * and every `applyBundle()` — when neither names its own. Held by runtimes, never by the puller.
   */
  distributionKey?: DistributionKey;
  apply?: {
    /**
     * A local policy this process always applies on top of the host's pin (S4): `unlock_required` here makes every
     * release wait whatever the manifest or the pin says; `auto` here is not a loosening — the pin still governs.
     * Loosening a pinned host is an operator's act: `airprompter policy set … auto` (or `ap.setApplyPolicy("auto")`).
     */
    policy?: ApplyPolicy;
    /**
     * T9: the update window — `"02:00-04:00 Europe/Berlin"` (optionally `"… mon,tue"`) or an object. A release
     * staged under unlock_required activates on its own inside it. A local window wins over the manifest's.
     */
    window?: string | UpdateWindow;
    /**
     * Called when a release is staged under unlock_required; `activate()` makes it live. The hook is the change-control
     * integration point: resolve after `activate()` to go live, resolve or reject without it to leave the release staged
     * (reported as `staged`, never activated by accident). `unlockRequest` is the console's open request, when there is one.
     */
    onStaged?: (staged: { generation: number; manifest: Manifest; activate: () => void; unlockRequest: Extract<Directive, { kind: "request_unlock" }> | null }) => void | Promise<void>;
  };
  /** T9: how often this instance reports to AirPrompter (30–3600 s; the server may clamp and echo a cadence). Default 300. */
  heartbeatSeconds?: number;
  /** The models this application can actually call, as the provider names them (reported on heartbeat; promotion refuses a slot whose model is absent). */
  models?: Record<string, unknown> | string[];
  /**
   * How this application fills prompt variables from its own system: a literal per name, or a source
   * (`{ resolve, trust, timeoutMs?, maxBytes? }`) called at `renderAsync()` for a declared variable the version uses
   * and the call site did not pass. `ap.variables.provide()` adds more after start. See `variables/sources.ts`.
   */
  variables?: Record<string, VariableSourceInput>;
  delimiters?: Delimiters;
  telemetry?: {
    sink?: "directory" | "memory";
    instanceClass?: "resident" | "ephemeral";
    /** Serverless: the in-memory buffer (default 256 KiB); the oldest rows go past it and a `dropped` row says so. */
    bufferBytes?: number;
    /** Hosts: the closed-segment budget (default 100 MiB); the oldest unsent segments go past it and a `dropped` row says so. */
    spoolBudgetBytes?: number;
    /**
     * The folder this process writes its spool to. Absent: `AIRPROMPTER_SPOOL_DIR`, else the folder a live telemetry
     * daemon for this agent and target published (`<storeDir>/daemon.json`), else `<storeDir>/spool/telemetry`. An
     * explicit folder never moves; a discovered one is re-read once a minute.
     */
    spoolDir?: string;
    /**
     * S5: a resident host whose spool no live telemetry daemon ships uploads it itself — the same `SpoolUploader` the
     * daemon runs, in-process, on a timer off the request path, under this runtime's own grant. When a live daemon
     * names this process's folder the daemon uploads and this process does not (re-checked once a minute, both ways).
     * `false` leaves the spool for the daemon or an operator's `airprompter export-telemetry`; the budget still holds
     * and `dropped` rows still count.
     */
    upload?: boolean;
    /**
     * S13: where the uploader ships validated segments. Absent: AirPrompter's sink (a grant per writer, a PUT to your
     * prefix). `otlpUploadSink(...)` from `@airprompter/agent-otel/exporter` sends the windows to your OpenTelemetry collector
     * instead — no grant is ever requested — and a customer's own sink takes the same segments.
     */
    uploadSink?: UploadSink;
    /**
     * S5: serverless (`on_invoke`) — `invoke()` waits for the invocation's rows to land before it returns
     * (`"await"`, the default: one POST under the runtime's own grant, never more than the buffer). `"background"`
     * hands the flush to the event loop and returns at once; on a platform that freezes the process at the response
     * (Lambda), rows in flight are lost with no `dropped` row possible.
     */
    flush?: "await" | "background";
    /** How long `stop()` may spend sending the runs it ended (default 2000 ms; `0`: no pass). What did not go stays for the next start. */
    stopUploadTimeoutMs?: number;
  };
  now?: () => number;
  fetch?: FetchLike;
  /** S2: the filesystem behind the store and the spool — the Node port by default; a fake that fills, fails or loses files in a customer's CI. */
  fs?: FsPort;
  random?: () => number;
  logger?: (event: Record<string, unknown>) => void;
  /** A run with no activity for this long ends by itself. Default 15 minutes. */
  runIdleTimeoutMs?: number;
  /**
   * T26: who reports on the heartbeat — this SDK by default; the telemetry daemon names itself `airprompterd`, the CLI
   * `airprompter-cli`. It names the *reporting software*, never the customer's app (the SDK keeps it to the four reporters,
   * so any other name is refused by the control plane); `start()` refuses it up front with `invalid_options`.
   */
  sdk?: { name: HeartbeatReporterName; version: string };
  /**
   * T34: golden sets before activation. With `invoke` set, every slot of a staged release that carries a golden set is
   * run against the pinned model through this call before the apply decision; a set below its pass-rate floor leaves
   * the release staged (`golden_set_failed` in the log, `goldenPass` counts on the arm's window) until an operator
   * unlocks it deliberately. Without it, golden sets ride the release unrun (`ap.golden()` runs them on demand).
   */
  golden?: { invoke: GoldenInvoke; concurrency?: number };
  /**
   * 0.4.2, automatic dial-up: whether this process walks a signed ramp plan inside one generation. `"on"` (the
   * default) walks a hold-gated plan only as far as the rollout hold AirPrompter clears (by a person's click or its
   * evidence check), and any other plan on the clock. `"off"` never walks further: each experiment stays on the step
   * this process last served for it, or serves the arm weights its signed manifest states (the step AirPrompter sealed)
   * when it never served one, so only a new generation moves it on. `ap.setAutoAdvance()` flips it while running; a
   * retreat (`disable`) still lands either way.
   */
  autoAdvance?: AutoAdvance;
  /**
   * AIR-2610: keep the disables of a verified release this host has not activated in store.json (format 3), so a
   * restart during an outage keeps them; at start they are re-verified against the trusted root, and one that fails is
   * dropped and logged (`refused_disables_rejected`). On by default (AIR-2631); readers ship in the same release, so an
   * SDK or CLI of rc.6 or older refuses a store holding the record (`store_newer`, `protocol/store-format.md` › Format 3).
   * `false` writes no new record and clears a kept one only when a newer release replaces it; a kept record is honoured
   * at start either way.
   */
  persistRefusedDisables?: boolean;
  /**
   * Lists this application's own tools in AirPrompter, in the agent's Settings: each tool's name, description and input
   * names, as the framework offers them to the model, on every check-in. Never a value a tool receives or returns. Off
   * by default. LangChain only for now (`frameworks/langchain`).
   */
  reportTools?: boolean;
}

export type HeartbeatSdkName = NonNullable<StartOptions["sdk"]>["name"];

/** T26: what the uploader knows about the spool, folded into the heartbeat's `spool` block. */
export interface SpoolReport {
  droppedSegments: number;
  quarantinedSegments: number;
  lastUploadAt: string | null;
  backoffUntil: string | null;
}

export type { Rendered };

/**
 * What a separate step reports for a prompt rendered earlier, by its `runRef` (`ap.reportRun`). Counts and a class
 * only: no prompt, output or error message is ever written.
 */
export interface RunReport {
  /** Prompt tokens as the provider counts them, cached ones included. With `outputTokens`, the run's usage is `reported`. */
  inputTokens?: number;
  /** The part of `inputTokens` served from the provider's cache. */
  cachedInputTokens?: number;
  outputTokens?: number;
  /**
   * The model step failed. An `ErrorClass` name is taken as is; anything else (an error object, a code, a message) is
   * classified like a thrown error, and only the class is written. `undefined`, `null`, `false` and `""` mean it did not fail.
   */
  error?: unknown;
  /** The model step's own duration. Absent: the time since the minute the prompt rendered, which is coarse. */
  latencyMs?: number;
  /** The provider model that answered, when the platform's model step used another than the release names. */
  model?: string;
  /** The slot to report on, when the reference names several. */
  slot?: string;
}

/** S9/S16: a ramp plan as this host walks it — one per experiment. */
export interface AgentRampStatus {
  experimentId: string;
  /** S16: the slot the experiment splits. */
  tag: string;
  weightBps: number[];
  arms: string[];
  /** The plan step this host serves; -1 for the arms' own weights (before the plan's first step, or the plan not walked). */
  step: number;
  /** The next step's earliest start. A hold-gated plan (`holdGated`) moves then only once a hold read after it allows. */
  nextStepAt: string | null;
  plan: Array<{ notBefore: string; weightBps: number[] }>;
  /** 0.4.2: the plan walks only as far as the newest rollout hold allows. */
  holdGated: boolean;
}

export interface AgentStatus {
  instanceId: string;
  generation: number;
  stagedGeneration: number | null;
  applyState: "active" | "staged" | "awaiting_unlock" | "refused" | "vendored_fallback";
  /** The last release this host refused (a manifest or bundle that failed the chain, or `model_unavailable`); null once one activates. Never a root document. */
  lastRefusal: string | null;
  /**
   * 0.4.3: a root document this host turned down since it last accepted one or started (`reason` the latest, `at` when
   * that reason was first refused). The release in hand keeps serving: it never makes `applyState` "refused".
   */
  rootRefusal: { reason: RootRefusalCode; at: string } | null;
  /**
   * Whole days until the root document this host trusts expires, negative once past (the release in hand keeps
   * serving; healthz says `root_expired`); null while it trusts only its pinned key. Only a newer root renews it.
   */
  rootDaysLeft: number | null;
  /**
   * D39: days left (counted up, negative once past) in the 60-day grace of the release this host holds: the least over
   * its root's `expires` and its signing key's `notAfter`, each + 60 days. Past it the release is no longer served
   * (healthz `grace_expired`); while nothing is served, never positive (-1 at most). Null when this host holds no release.
   */
  graceDaysLeft: number | null;
  storageProtection: StorageProtection;
  signingKeyId: string | null;
  /** When the lease runs out: last successful contact + leaseSeconds (a vendored bundle's notAfter when nothing ever synced). */
  leaseExpiresAt: string | null;
  leaseExpired: boolean;
  lastContactAt: string | null;
  forcedDowngrade: boolean;
  /** Emergency disable from the manifest (§6.5): the whole agent, named slots, or (S9) named arms whose share went back to the control. */
  disabled: { agent: boolean; slots: string[]; arms: string[] };
  /**
   * S9: the ramp plan as this host walks it — the weights in force now (after any disabled arm's share went to the control),
   * the step in force (0-based index into `ramp`, or -1 before the first / with no plan), and the next step's instant.
   */
  ramp: AgentRampStatus | null;
  /** S16: one entry per experiment the active manifest carries (per slot); `ramp` is the first of them. */
  ramps: AgentRampStatus[];
  /** Open (unexpired) unlock requests carried by the latest verified manifest, for operator tooling. */
  unlockRequests: Array<{ releaseDigest: string; requestedBy: string; requestedAt: string; expiresAt: string; note?: string }>;
  /** T9: the update window in force (local, else the manifest's) and whether it is open now. */
  window: { source: "local" | "manifest"; open: boolean; opensAt: string; closesAt: string } | null;
  /**
   * S4: the apply policy this host runs under and where it comes from — `local` (this process's `apply.policy`),
   * `pinned` (store.json, set on first use or tightened by a manifest), `operator` (set by hand on this host), or
   * `manifest` (no pin yet: nothing verified). `manifestSaid` is what the latest verified manifest asked for; when it
   * differs from `effective` the console's setting is advisory here.
   */
  applyPolicy: { effective: ApplyPolicy; source: "local" | "pinned" | "operator" | "manifest"; manifestSaid: ApplyPolicy | null };
  /**
   * T9: the last heartbeat the server accepted, and when the next one goes out. `lastRefusal`: the code the
   * server refused one with since. `consecutiveFailures`: how many in a row were refused or not answered; a 403 is not
   * counted. `keyRefused`: the last one got a 401, or a 403 while the manifest API refuses the key too.
   */
  heartbeat: { lastAt: string | null; nextAt: string | null; intervalSeconds: number; lastRefusal: string | null; consecutiveFailures: number; keyRefused: boolean };
  spool: { depthSegments: number; depthBytes: number };
  source: ReleaseSource;
  /** Where the spool goes and who ships it (`protocol/daemon.md`). */
  telemetry: TelemetryPlacement;
  /** The last sync pass this process ran (resident / on_invoke). */
  lastSyncAt: string | null;
  /** T34: the last golden-set run before activation — counts only; null until one ran. */
  golden: { generation: number; met: boolean; reports: Array<{ tag: string; arm: string; cases: number; passed: number; minPassBps: number; repeats: number }> } | null;
  /** T40: the customer's datastore this runtime hydrates from — absent when none was given. */
  datastore?: DatastoreStatus;
  /**
   * Prompt variables and where they come from: the names this application can fill (registered sources), and per
   * slot and arm of the active release the required names no source fills — the ones every call site must pass.
   * Compare with what your code passes at start-up (`ap.prompt(tag).needs(values)` does exactly that for one call
   * site) and a version this application cannot render is found there, not on the first request. Names only.
   */
  variables: { sources: string[]; unsourced: Array<{ tag: string; arm: string; names: string[] }> };
  /** S5: this process's own uploader; null when a live telemetry daemon, a memory sink or `telemetry.upload: false` owns the spool. */
  upload: UploaderStatus | null;
  lastSyncOutcome: string | null;
  consecutiveSyncFailures: number;
  nextSyncAt: string | null;
}

/** Where this process's spool goes and who ships it (`protocol/daemon.md`). */
export interface TelemetryPlacement {
  /** `directory` (segments in `spoolDir`) or `memory` (serverless; flushed at invocation end). */
  sink: "directory" | "memory";
  /** The folder segments are written to; null on the memory sink. */
  spoolDir: string | null;
  spoolDirFrom: SpoolDirSource | null;
  /** `daemon`: a live telemetry daemon ships this folder. `self`: this process's own uploader. `none`: nobody here does. */
  uploadedBy: "daemon" | "self" | "none";
  /** The telemetry daemon for this agent and target, as its discovery file says; null when there is none. */
  daemon: { live: boolean; pid: number; version: string; heartbeatAt: string; spoolDir: string } | null;
}

/** T40: what the last hydration from the customer's datastore found. */
export interface DatastoreStatus {
  region: string | null;
  lastHydrateAt: string | null;
  lastOutcome: HydrateOutcome["outcome"] | null;
  /** The newest generation the datastore holds for this region (or the global rows); 0 when none. */
  newestGeneration: number;
  rowsFrom: "region" | "global" | null;
  /** The fleet rollback in force, as the datastore says it. */
  rollback: { generation: number; heldBackBelow: number; scope: "region" | "global"; setAt: string; reason?: string } | null;
}

export interface ReleaseChange {
  generation: number;
  stagedGeneration: number | null;
}

/**
 * S14: what a probe asks. Nothing AirPrompter does stops an agent from serving, so `ok` stays true and `status` says
 * whether anything needs a look. The rules, each a vector (`test/healthz.test.ts`, `sdk-python/tests/test_healthz.py`):
 * - `degraded` (ok: true): nothing verified to serve (generation 0); the lease lapsed (serving the last verified
 *   release); three or more consecutive sync failures (only the API's answer ends them, never a quiet edge pointer); the
 *   key refused (`heartbeat_refused`: a heartbeat got a 401, or a 403 while the manifest API refuses the key too; a 403
 *   alone is no reason), or three or more heartbeats failed in a row (`heartbeat_failing`); the uploader backing off; a forced downgrade in force; the
 *   telemetry daemon's file has gone stale and nothing here uploads instead (`upload_daemon_stale`); the spool at
 *   80 % of its budget or more.
 * - `ok` otherwise. `reasons` names every rule that fired, in that order.
 */
export interface Healthz {
  ok: true;
  status: "ok" | "degraded";
  reasons: string[];
  generation: number;
  stagedGeneration: number | null;
  applyState: AgentStatus["applyState"];
  source: ReleaseSource;
  leaseExpiresAt: string | null;
  leaseExpired: boolean;
  lastSyncAt: string | null;
  lastSyncOutcome: string | null;
  consecutiveSyncFailures: number;
  forcedDowngrade: boolean;
  telemetry: { uploadedBy: TelemetryPlacement["uploadedBy"]; daemon: "live" | "stale" | null };
  spool: { depthSegments: number; depthBytes: number; budgetBytes: number | null };
  lastUploadAt: string | null;
  backoffUntil: string | null;
}

/** The same rules on any status document. */
export function healthzOf(status: AgentStatus, input: { spoolBudgetBytes?: number | null; nowMs: number }): Healthz {
  const reasons: string[] = [];
  const degraded = (reason: string) => void reasons.push(reason);
  // Generation 0 serves the agent's own prompt.
  if (status.generation <= 0) degraded("no_verified_release");
  if (status.leaseExpired) degraded("lease_expired");
  // D39: within the grace `root_expired`; past it (the root's `expires` or the key's `notAfter` + 60 days) `grace_expired`.
  if ((status.graceDaysLeft ?? 0) < 0) degraded("grace_expired");
  else if ((status.rootDaysLeft ?? 0) < 0) degraded("root_expired");
  if (status.consecutiveSyncFailures >= 3) degraded("sync_failing");
  if (status.heartbeat.keyRefused) degraded("heartbeat_refused");
  else if ((status.heartbeat.consecutiveFailures ?? 0) >= 3) degraded("heartbeat_failing");
  const backoffUntil = status.upload?.backoffUntil ?? null;
  if (backoffUntil && instant(backoffUntil) > input.nowMs) degraded("upload_backing_off");
  if (status.forcedDowngrade) degraded("forced_downgrade");
  const telemetry = status.telemetry ?? null;
  if (telemetry?.daemon && !telemetry.daemon.live && telemetry.uploadedBy === "none") degraded("upload_daemon_stale");
  const budgetBytes = input.spoolBudgetBytes ?? null;
  if (budgetBytes !== null && budgetBytes > 0 && status.spool.depthBytes >= budgetBytes * 0.8) degraded("spool_near_budget");
  return {
    ok: true,
    status: reasons.length > 0 ? "degraded" : "ok",
    reasons,
    generation: status.generation,
    stagedGeneration: status.stagedGeneration,
    applyState: status.applyState,
    source: status.source,
    leaseExpiresAt: status.leaseExpiresAt,
    leaseExpired: status.leaseExpired,
    lastSyncAt: status.lastSyncAt,
    lastSyncOutcome: status.lastSyncOutcome,
    consecutiveSyncFailures: status.consecutiveSyncFailures,
    forcedDowngrade: status.forcedDowngrade,
    telemetry: { uploadedBy: telemetry?.uploadedBy ?? "none", daemon: telemetry?.daemon ? (telemetry.daemon.live ? "live" : "stale") : null },
    spool: { depthSegments: status.spool.depthSegments, depthBytes: status.spool.depthBytes, budgetBytes },
    lastUploadAt: status.upload?.lastUploadAt ?? null,
    backoffUntil,
  };
}

/** An HTTP answer for any framework: 200 with the document. */
export function healthzResponse(healthz: Healthz): { status: 200; headers: Record<string, string>; body: string } {
  return { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(healthz) };
}

/** Aborts when either does (`AbortSignal.any` where the runtime has it). */
function anySignal(a: AbortSignal, b: AbortSignal): AbortSignal {
  if (typeof AbortSignal.any === "function") return AbortSignal.any([a, b]);
  const both = new AbortController();
  const fire = (s: AbortSignal) => () => both.abort(s.reason);
  for (const s of [a, b]) {
    if (s.aborted) return s;
    s.addEventListener("abort", fire(s), { once: true });
  }
  return both.signal;
}

export type FlushOutcome = { status: "uploaded"; segment: string; rows: number } | { status: "nothing" } | { status: "held"; reason: string; rows: number };

/** `render()` refused by the control plane's standing instructions: a disable directive. */
export class RenderRefusedError extends Error {
  constructor(
    readonly reason: "disabled",
    readonly tag: string,
    readonly generation: number,
  ) {
    super(`render ${tag}: refused (${reason}) on generation ${generation}`);
    this.name = "RenderRefusedError";
  }
}

/** The reporters the heartbeat schema admits (`protocol/schemas/heartbeat.schema.json`, `sdk.name`). */
export type HeartbeatReporterName = "agent-sdk-typescript" | "agent-sdk-python" | "airprompter-cli" | "airprompterd";
export const HEARTBEAT_REPORTER_NAMES = ["agent-sdk-typescript", "agent-sdk-python", "airprompter-cli", "airprompterd"] as const satisfies readonly HeartbeatReporterName[];

/** What `applyBundle()` (and the vendored bundle at boot) did with a bundle, and why when it did nothing. */
export type BundleOutcome =
  | { outcome: "activated"; generation: number }
  | { outcome: "staged"; generation: number }
  | { outcome: "unchanged"; generation: number }
  | { outcome: "held_back"; generation: number; heldBackBelow: number }
  | { outcome: "refused"; generation: number | null; reason: RefusalCode | "generation_rollback" | "expired" | "model_unavailable" | "unusable" | "no_store" | "no_datastore"; held?: number; detail?: string };

/**
 * T40: what `hydrate()` did — a `BundleOutcome` for the row it read, `rolled_back` when the datastore's rollback moved
 * this host down, `empty` when the datastore holds no row for it, `unavailable` when the datastore could not be read.
 */
export type HydrateOutcome =
  | BundleOutcome
  | { outcome: "rolled_back"; generation: number; heldBackBelow: number }
  | { outcome: "empty"; generation: null }
  | { outcome: "unavailable"; generation: null; detail: string };

export class AgentStartError extends Error {
  constructor(
    readonly code: "no_verified_release" | "kek_unavailable" | "store_corrupt" | "store_newer" | "invalid_options" | "datastore_unavailable",
    message: string,
  ) {
    super(message);
    this.name = "AgentStartError";
  }
}

/** `AgentStartError` by name and code — true across duplicated package copies. */
export function isAgentStartError(error: unknown): error is AgentStartError {
  return errorNamed<AgentStartError["code"]>(error, "AgentStartError");
}

/** AIR-2610: `base`, then each of `extra` not already in it (by canonical JSON, so key order never duplicates one). */
function unionDirectives(base: readonly Directive[], extra: readonly Directive[]): Directive[] {
  const keyOf = (directive: Directive): string => {
    try {
      return canonicalJson(directive);
    } catch {
      return JSON.stringify(directive);
    }
  };
  const seen = new Set(base.map(keyOf));
  const out = [...base];
  for (const directive of extra) {
    const key = keyOf(directive);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(directive);
  }
  return out;
}

/** A changed tool list goes out on a check-in of its own, soon and at most once in this long; the next regular one has it anyway. */
const TOOLS_GAP_MS = 60_000;

export class AirPrompterAgent implements AgentRuntime {
  private active: LoadedSlot | null = null;
  private source: ReleaseSource = "store";
  private lastSyncMs: number | null = null;
  private lastSyncOutcome: string | null = null;
  /** The reason and detail behind the last sync outcome (`unavailable`/`refused`), for the boot error and the log. */
  private lastSyncDetail: { reason: string | null; detail: string | null } = { reason: null, detail: null };
  private consecutiveSyncFailures = 0;
  private nextSyncMs: number | null = null;
  private readonly changeListeners = new Set<(change: ReleaseChange) => void>();
  private etag: string | null = null;
  private edgeEtag: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private syncing: Promise<void> | null = null;
  private lastRefusal: string | null = null;
  /** D39: the release in hand that is past its grace and so no longer served (stopped on a tick, or refused at boot). */
  private graceHeld: Manifest | null = null;
  /** D39: the root version and slot the dark release was last tried under, and the refusal logged then (once each). */
  private graceTried: { key: string; refusal: string } | null = null;
  /** D39: the last expiry warning logged (`logExpiryPhase`), so each threshold is logged once. */
  private expiryPhase: string | null = null;
  /** 0.4.3: the root document refusal the heartbeat reports as `rootRefusal`; cleared when a root is accepted. */
  private rootRefusal: { reason: RootRefusalCode; at: string } | null = null;
  /** T15: the required models the last `model_unavailable` refusal named; empty once a release activates. */
  private unavailableModels: string[] = [];
  private stagedManifest: Manifest | null = null;
  private lastGolden: AgentStatus["golden"] = null;
  private lastContactMs: number | null = null;
  /** S3: the newest generation a heartbeat named that this host does not hold (0: none); the next pass goes to the signed manifest. */
  private pointerBehind = 0;
  /** The pointer the resident timer polls (`sync.edgePointerUrl`, else the heartbeat's); null: every poll is the origin's. */
  private edge: EdgePoll | null = null;
  private pointerUrlRefused = false;
  /** Whether the pointer's rollout holds may count beside the API's. */
  private readonly holdOrder = new HoldOrder();
  /** Questions only the API can settle, counted: while more were raised than settled, the next pass goes there. */
  private asks = 0;
  private asksSettled = 0;
  /** `syncNow` with a pointer URL of your own goes past it for a question at most once in `FALLBACK_MS` (`EdgePoll` spaces the polls). */
  private askAgainMs = 0;
  private heartbeatFailures = 0;
  private heartbeatKeyRefused = false;
  /** The last heartbeat got a 403. */
  private heartbeatForbidden = false;
  /** A manifest answer has named a pointer URL. */
  private headerNamed = false;
  private readonly contactListeners = new Set<(contact: { expiresAt: string | null; lastContactAt: string }) => void>();
  private bundleNotAfter: string | null = null;
  private datastoreStatus: DatastoreStatus | null = null;
  private datastoreTimer: ReturnType<typeof setInterval> | null = null;
  /** AIR-2632: the retry after a datastore read failed, when no `pollSeconds` re-reads it anyway. */
  private datastoreRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private datastoreRetryMs = 0;
  /** AIR-2632: why the last read could not read disables.json; null when it could (or there is none). */
  private datastoreDisablesUnread: string | null = null;
  /**
   * T9: directives from the latest manifest whose envelope verified — honoured even when that manifest was left staged,
   * held back, or ignored as the generation already held. A Freeze reaches a fleet that never unlocks.
   */
  private standingDirectives: { generation: number; directives: Directive[] } | null = null;
  /** AIR-2610: the standing directives are a staged release's own (lifts included), not an unstaged one's disables. */
  private standingStaged = false;
  /** AIR-2610: the directives of the release taken whole last (staged or activated); kept when it is overwritten or discarded. */
  private heldDirectives: { generation: number; directives: Directive[] } | null = null;
  /** AIR-2610 gap 3: the disables of the newest generation never staged, so an older release activated under it keeps them. */
  private refusedDisables: { generation: number; directives: Directive[] } | null = null;
  private strandedTried: number | null = null;
  /**
   * 0.4.2: the newest rollout-hold read from any carrier — the edge pointer and the manifest answer's `x-agent-holds`
   * (read at the answer's time), the datastore edge record (read at its `holdsFetchedAt`). `observeHolds` is the one
   * place it changes; the resolver only reads it.
   */
  private holdObservation: HoldObservation | null = null;
  /** The holds of the edge pointer last fetched: a pointer 304 re-reads them. */
  private edgeHolds: RolloutHold[] | null = null;
  private edgeDocument = "";
  /** 0.4.2: the step last computed per hold-gated experiment; outlives each resolver. */
  private readonly rampSteps = new Map<string, number>();
  /** Lines said once: `variant_rules_overlap` per `{ generation, tag }` (0.4.8), and `run_split_unnamed` per slot (a run split hashed a run that named no conversation id; ids only). */
  private readonly onceLogged = new OnceLog();
  /** 0.4.2: the local switch, from `autoAdvance` at start and `setAutoAdvance` after. */
  private autoAdvanceMode: AutoAdvance;
  private resolverFor: { release: LoadedSlot; standing: { generation: number; directives: Directive[] } | null; resolver: ReleaseResolver } | null = null;
  /** S4: what the latest verified manifest asked for, and the generation whose advisory mismatch was already logged. */
  private manifestApplyPolicy: { generation: number; value: ApplyPolicy } | null = null;
  private applyPolicyAdvisoryLogged = 0;
  private windowTimer: ReturnType<typeof setTimeout> | null = null;
  /** S6: closes the windows of a minute that has passed, so an idle writer never parks a burst's last minute in an `.open` file. */
  private spoolTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatIntervalSeconds: number;
  private lastHeartbeatMs: number | null = null;
  private nextHeartbeatMs: number | null = null;
  private lastHeartbeatRefusal: string | null = null;
  private heartbeating: Promise<void> | null = null;
  private readonly localWindow: UpdateWindow | null;
  private readonly stampedRefusals = new Set<string>();
  /** T26: the runtime's own upload grant (serverless flushes under it) and the cadence the last heartbeat asked for. */
  private uploadGrant: UploadGrant | null = null;
  private uploadIntervalSeconds = 300;
  private uploadRetryAfterMs: number | null = null;
  private spoolReporter: (() => SpoolReport) | null = null;
  /** S5: the in-process uploader; null when a live telemetry daemon, a memory sink, or `telemetry.upload: false` owns the spool. */
  private uploader: SpoolUploader | null = null;
  /** `protocol/daemon.md`: the folder, where it came from, and the daemon's discovery file as last read. */
  private spoolDir: string;
  private spoolDirFrom: SpoolDirSource;
  private discovery: DiscoveryResult | null;
  private placing: Promise<void> | null = null;
  /** The names of the segments a buffered sink's flush sends. */
  private readonly flushNames: SegmentNames;
  private trustedRoot: RootMetadata;
  /** The key a new run reference is minted under. */
  private readonly runRefKey: Buffer;
  /** Every key a run reference may parse under: the current one, then a rotation's previous ones. */
  private readonly runRefKeys: readonly Buffer[];
  private audienceTags: Readonly<Record<string,string>> = {};
  /** Bounded, names-only registration; active keys are kept ahead of recent stale names. */
  private readonly audienceTagKeys = new Set<string>();
  private readonly audiencePromptLabels = new Map<string,string>();
  /** AIR-2683: `by_segment_ignored` is said once per distinct `{ generation, tag, keys }` (`OnceLog`, capped). */
  private readonly bySegmentLogged = new OnceLog();
  /** The application's variable sources (`start({ variables })`, `ap.variables.provide()`). */
  readonly variables: VariableSourceRegistry;
  private readonly runs: RunRegistry;
  /** `runCounters.passthrough`: cumulative since start and never reset on read, because a retried heartbeat must not double count. */
  private readonly passthroughCounts: Record<string, number> = {};
  /** `catalog.tools`: absent unless `start({ reportTools: true })`. */
  private readonly externalTools: ExternalTools | undefined;
  private toolsDue = false;
  private toolsSentMs: number | null = null;
  private toolsUnreadSaid = false;
  /** Slot × variable pairs whose stricter-trust line was logged; bounded by declared names, never cleared. */
  private readonly stricterSaid = new Set<string>();
  readonly spool: SpoolWriter;
  private readonly sink: SpoolSink;
  private readonly directorySink: DirectorySink | null;
  private readonly client: SyncClient | null;
  private rootUrl: string | null = null;
  /** The ETag of the last ACCEPTED root document only. */
  private rootEtag: string | null = null;
  private rootFetched: { root: RootMetadata; etag: string | null } | null = null;

  private constructor(
    private readonly options: StartOptions,
    /** This process's own store. */
    private readonly store: SlotStore | null,
    trustedRoot: RootMetadata,
    /** The writer identity (S6): this PROCESS's own id, fresh at every start; never a hostname, never the store's. */
    private readonly ownInstanceId: string,
    placement: { dir: string; from: SpoolDirSource; discovery: DiscoveryResult | null },
    /** The fallback when no secret is set: the store's id, shared by every process on this host and nowhere else. */
    runRefSeed: string = ownInstanceId,
  ) {
    this.autoAdvanceMode = options.autoAdvance ?? "on";
    this.spoolDir = placement.dir;
    this.spoolDirFrom = placement.from;
    this.discovery = placement.discovery;
    this.trustedRoot = trustedRoot;
    this.setTags(options.tags ?? {});
    for (const [tag,label] of Object.entries(options.promptLabels ?? {})) this.registerPromptLabel(tag,label);
    const runRefSecret = options.runRefSecret || options.apiKey;
    this.runRefKey = runRefSecret ? Buffer.from(runRefKeyFrom(runRefSecret, options.agentId, options.target)) : createHmac("sha256", Buffer.from(runRefSeed, "utf8")).update("runRef").digest();
    this.runRefKeys = [this.runRefKey, ...(options.runRefPreviousSecrets ?? []).map((secret) => Buffer.from(runRefKeyFrom(secret, options.agentId, options.target)))];
    if (!runRefSecret) this.log({ event: "run_ref_key_store_scoped" });
    this.localWindow = options.apply?.window ? parseWindow(options.apply.window) : null;
    this.heartbeatIntervalSeconds = Math.min(3600, Math.max(30, Math.round(options.heartbeatSeconds ?? 300)));
    const serverless = (options.sync?.mode ?? "resident") === "on_invoke";
    const memory = options.telemetry?.sink === "memory" || (options.telemetry?.sink === undefined && serverless);
    // Every closed segment gets its manifest: the writer's scope and its heartbeat report, for the telemetry daemon.
    this.directorySink = memory ? null : new DirectorySink(placement.dir, ownInstanceId, options.telemetry?.spoolBudgetBytes, options.fs, { manifest: () => this.manifestContext(), now: () => this.nowMs() });
    this.flushNames = new SegmentNames(ownInstanceId);
    this.sink = this.directorySink ?? new MemorySink({ instanceId: ownInstanceId }, options.telemetry?.bufferBytes);
    this.spool = new SpoolWriter(this.sink, { instanceId: ownInstanceId, instanceClass: options.telemetry?.instanceClass ?? (serverless ? "ephemeral" : "resident"), sdk: `${SDK_NAME}/${SDK_VERSION}` });
    this.variables = new VariableSourceRegistry(options.variables);
    this.externalTools = options.reportTools === true ? new ExternalTools() : undefined;
    this.runs = new RunRegistry({
      release: () => (this.active ? { resolver: this.resolver() } : { unavailable: this.stagedManifest ? "awaiting_unlock" : this.graceHeld ? "release_past_grace" : "no_verified_release" }),
      tagsFor: (overrides) => {
        const tags = overrides ? copyAudienceTags({ ...this.audienceTags, ...overrides }) : this.audienceTags;
        this.rememberAudienceTagKeys(Object.keys(tags));
        return tags;
      },
      registerLabel: (tag) => this.registerPromptLabel(tag, this.audiencePromptLabels.get(tag) ?? tag),
      variables: this.variables,
      stampLease: () => this.guardLease(),
      stampDisabled: (generation, tag) => this.stampRefusal("disabled", generation, tag),
      checksFor: (tag, arm, variantId) => this.declaredChecksFor(tag, arm, variantId),
      mintRunRef: (runId, entries, extra) => mintRunRef({ agentId: this.options.agentId, target: this.options.target, runId, entries, ...(extra ? { extra } : {}) }, this.runRefKey),
      parseRunRef: (runRef) => parseRunRef(runRef, this.runRefKeys),
      log: (event) => this.log(event),
      now: () => this.nowMs(),
      idleTimeoutMs: options.runIdleTimeoutMs ?? DEFAULT_RUN_IDLE_TIMEOUT_MS,
    }, {
      // The spool validates every row: one it refuses is logged and dropped by the session, never thrown at the caller.
      recordRun: (totals, nowMs) => this.spool.recordRun(totals, nowMs),
      recordStep: (totals, nowMs) => this.spool.recordStep(totals, nowMs),
      countPassthrough: (reason) => void (this.passthroughCounts[reason] = (this.passthroughCounts[reason] ?? 0) + 1),
    });
    this.client =
      options.apiKey && options.sync?.mode !== "offline"
        ? new SyncClient({ baseUrl: options.baseUrl ?? "https://api.airprompter.com", agentId: options.agentId, target: options.target, apiKey: options.apiKey, fetch: this.fetchImpl, userAgent: `${SDK_NAME}/${SDK_VERSION}` })
        : null;
  }

  static async start(options: StartOptions): Promise<AirPrompterAgent> {
    if (options.sdk !== undefined) {
      const name = (options.sdk as { name?: unknown }).name;
      const version = (options.sdk as { version?: unknown }).version;
      if (!(HEARTBEAT_REPORTER_NAMES as readonly unknown[]).includes(name) || typeof version !== "string" || version.length === 0 || version.length > 64) {
        throw new AgentStartError(
          "invalid_options",
          `options.sdk names the reporting software and must be one of ${HEARTBEAT_REPORTER_NAMES.join(", ")} with a version up to 64 characters (got ${JSON.stringify(options.sdk)}); leave it unset to report as this SDK — it is not the place for your app's name`,
        );
      }
    }
    // The slug feeds store paths and spool directories, so anything else never reaches the filesystem.
    if (typeof options.target !== "string" || !TARGET_SLUG.test(options.target)) {
      throw new AgentStartError("invalid_options", "options.target must be a lowercase slug: a letter, then up to 31 letters, digits or hyphens");
    }
    if (typeof options.agentId !== "string" || !AGENT_ID.test(options.agentId)) {
      throw new AgentStartError("invalid_options", "options.agentId must be an agent id: a letter or digit, then up to 127 letters, digits, dots, underscores, colons or hyphens");
    }
    if (options.autoAdvance !== undefined && options.autoAdvance !== "on" && options.autoAdvance !== "off") {
      throw new AgentStartError("invalid_options", `options.autoAdvance is "on" or "off" (got ${JSON.stringify(options.autoAdvance)})`);
    }
    const rootUrl = rootUrlFor(options);
    const stateDir = options.stateDir ?? defaultStateDir();
    const pinnedRoot = "pinned" in options.root ? trustedRootFromPinnedKey({ purpose: "platform", environment: options.root.hostedEnvironment ?? "prod", pinnedRoot: options.root.pinned }) : options.root;
    const keyProvider = options.keyProvider ?? fileKey(join(SlotStore.path({ stateDir, agentId: options.agentId, target: options.target }), "store.key"), options.fs ?? nodeFs);
    let store: SlotStore;
    try {
      // S8: store.json records who wrote it — this SDK, or the CLI naming itself through `sdk`.
      store = await SlotStore.open({ stateDir, agentId: options.agentId, target: options.target, keyProvider, hooks: { writer: options.sdk ? { name: options.sdk.name, version: options.sdk.version } : { name: "agent-sdk-typescript", version: SDK_VERSION } }, ...(options.fs ? { fs: options.fs } : {}) });
    } catch (error) {
      if (isStoreError(error) && (error.code === "kek_unavailable" || error.code === "store_corrupt" || error.code === "store_newer")) throw new AgentStartError(error.code, error.message);
      throw error;
    }
    const pinned = pinnedRoot;
    // The stored root is trusted if it still chains to the pinned key (R1–R4); expired, it still loads the release in hand (D39, AIR-2002).
    const stored = store.state.root;
    const trusted = stored && verifyHeldRoot({ candidate: stored, trusted: pinned, now: new Date(options.now?.() ?? Date.now()).toISOString() }).ok ? stored : pinned;
    // S6: the instance id is the PROCESS's, never the store's — N workers on one host are N instances in the fleet view, and
    // their same-minute windows keep distinct keys at ingest (the store's own id stays store.json's identity).
    const agent = new AirPrompterAgent(options, store, trusted, AirPrompterAgent.newInstanceId(), spoolPlacement(options, store.dir, options.now?.() ?? Date.now()), store.instanceId);
    agent.rootUrl = rootUrl.url;
    if (rootUrl.defaultFor) agent.log({ event: "root_url_default", environment: rootUrl.defaultFor, rootUrl: rootUrl.url });
    if (rootUrl.missing) agent.log({ event: "root_url_missing", hint: rootUrl.missing });
    await agent.boot();
    return agent;
  }

  /**
   * The vendored bundle at boot (S7). With nothing verified on the host it is the tier-3 fallback: staged through the store
   * and activated, whatever its generation. With a store already serving, a bundle is an UPDATE like any other: one whose
   * generation is above what the host holds is verified through the same chain as OTA and staged, and the host's apply
   * policy decides (the S4 pin: `auto` activates, `unlock_required` stages for the unlock, the window, the hook); one at
   * the held generation changes nothing; one BELOW it — a `git revert` to an older bundle — is refused and says so: a
   * rollback is `airprompter rollback`, never an older bundle. A bundle past its `notAfter` is refused as an update (the
   * store's release is fine) and applied only as the fallback, lease-expired. Never throws.
   */
  private async takeVendoredBundle(now: string): Promise<void> {
    let contents: ReturnType<typeof openBundle>;
    try {
      // A path is read through the application's filesystem port, like everything else the runtime opens.
      const bundle = typeof this.options.vendoredBundle!.bundle === "string" ? (JSON.parse(new TextDecoder().decode((this.options.fs ?? nodeFs).readFile(this.options.vendoredBundle!.bundle))) as Bundle) : this.options.vendoredBundle!.bundle;
      contents = openBundle(bundle, { agentId: this.options.agentId, target: this.options.target }, this.options.vendoredBundle!.distributionKey ?? this.options.distributionKey);
    } catch (error) {
      this.log({ event: "vendored_bundle_unusable", reason: (error as Error).message });
      return;
    }
    await this.takeBundle(contents, "vendored_bundle", now);
  }

  /**
   * A release handed to this host as a bundle — vendored at boot, or applied at run time from the customer's own
   * store. With nothing active it is the tier-3 fallback, staged through the store and activated whatever its
   * generation. With a release serving it is an UPDATE like any other: above the held generation it runs the same
   * chain as OTA — signatures, scope, every payload's hash — and is staged, then the host's apply policy decides
   * (auto activates; unlock_required stages, then the hook, the window, `unlock()`); the held generation changes
   * nothing; one BELOW it is refused — a rollback is `rollback()`, never an older bundle; past `notAfter` it is
   * refused as an update (the store's release is fine) and applied only as the fallback, lease-expired. Never throws.
   */
  private async takeBundle(contents: ReturnType<typeof openBundle>, source: "vendored_bundle" | "applied_bundle" | "datastore", now: string): Promise<BundleOutcome> {
    const store = this.store!;
    const generation = contents.manifest.payload.generation;
    const daysLeft = Math.floor((instant(contents.notAfter) - instant(now)) / 86_400_000);
    // A first release staged under unlock_required (nothing active, something staged) is a HELD generation: a bundle
    // at or below it is not a fallback to activate around the unlock, it is the update path with its rules.
    // A release kept past its grace is still the one in hand: what arrives is an update.
    const rootExpiry = rootExpiryFor({ active: this.active ?? this.graceHeld, staged: this.stagedManifest });
    const updating = rootExpiry === "enforce";
    if (updating) {
      // A renewed root in the bundle is taken before the generation decides anything (key-handling.md › Rotation).
      this.takeNewerRoot(contents.keySet, now);
      const held = Math.max(store.state.generation, this.stagedManifest?.payload.generation ?? 0);
      if (generation === held) return { outcome: "unchanged", generation };
      if (generation < held) {
        // The sentence a git customer sees on a revert, or a fleet sees on a restored backup: refused, and what to do instead.
        this.log({ event: `${source}_refused`, reason: "generation_rollback", bundleGeneration: generation, heldGeneration: held, message: `the bundle is generation ${generation}; this host holds ${held}. A bundle never moves a host backwards — a rollback is \`airprompter rollback\`, never an older bundle.` });
        this.lastRefusal = "generation_rollback";
        return { outcome: "refused", generation, reason: "generation_rollback", held };
      }
      const heldBackBelow = store.state.heldBackBelow;
      if (heldBackBelow !== undefined && generation <= heldBackBelow) {
        this.takeVerifiedDisables(contents.manifest, now, contents.keySet);
        this.log({ event: `${source}_held_back`, bundleGeneration: generation, heldBackBelow });
        return { outcome: "held_back", generation, heldBackBelow };
      }
      if (daysLeft < 0) {
        this.takeVerifiedDisables(contents.manifest, now, contents.keySet);
        this.log({ event: `${source}_refused`, reason: "expired", bundleGeneration: generation, notAfter: contents.notAfter });
        return { outcome: "refused", generation, reason: "expired" };
      }
    } else {
      this.bundleNotAfter = contents.notAfter;
      if (daysLeft < 0) this.log({ event: `${source}_past_not_after`, notAfter: contents.notAfter });
      else if (daysLeft < VENDORED_BUNDLE_EXPIRY_WARNING_DAYS) this.log({ event: `${source}_expiring_soon`, notAfter: contents.notAfter, daysLeft });
    }
    try {
      // D39: with nothing held, an expired root is kept for the release it carries, and only once that release verifies.
      const rootVerdict = updating ? null : verifyHeldRoot({ candidate: contents.keySet, trusted: this.trustedRoot, now });
      const held = rootVerdict !== null && rootVerdict.ok && "expired" in rootVerdict;
      if (!updating && !held) this.takeNewerRoot(contents.keySet, now);
      const payloads = bundlePayloadBytes(contents);
      // The same chain as OTA — signatures, scope, anti-rollback, every payload's hash — BEFORE a byte is staged, in
      // both branches. Staging first and letting `load` refuse left store.json advanced to a forged generation, and a
      // fresh host then refused every legitimate release below it: a compromised store could brick a fleet's runtimes.
      // An update is a new release: refused `root_expired`.
      const verdict = verifyManifest({ ...this.verifyOptions(now), manifest: contents.manifest, root: held ? contents.keySet : this.trustedRoot, rootExpiry, scope: this.scope(), storedGeneration: updating ? store.state.generation : 0, payloads });
      if (!verdict.ok) {
        // AIR-2610: a refused release whose envelope verified contributes its disables, never a lift.
        if (verdict.directivesStand || (updating && this.envelopeRefusal(contents.manifest, now, store.state.generation, this.disablesRoot(contents.keySet, now)) === null)) this.takeDisables(contents.manifest.payload, contents.manifest);
        const line = verdict.reason === "protocol_unsupported" ? protocolLineRefusal(contents.manifest.payload) : null;
        this.log({ event: `${source}_refused`, reason: verdict.reason, bundleGeneration: generation, ...line });
        this.lastRefusal = verdict.reason;
        return { outcome: "refused", generation, reason: verdict.reason, ...(line ? { detail: line.message } : {}) };
      }
      // T15: the models this application declared it can call gate a bundle exactly as they gate a release over the air.
      const missing = requiredModelsMissing(contents.manifest.payload, this.declaredModels());
      if (missing.length > 0) {
        if (updating) this.takeDisables(contents.manifest.payload, contents.manifest);
        this.unavailableModels = [...missing];
        this.spool.refusal({ at: now, reason: "model_unavailable", generation, tag: null }, this.nowMs());
        this.log({ event: `${source}_refused`, reason: "model_unavailable", bundleGeneration: generation, models: missing });
        this.lastRefusal = "model_unavailable";
        return { outcome: "refused", generation, reason: "model_unavailable", detail: missing.join(", ") };
      }
      if (held && store.acceptRoot(contents.keySet, now)) this.trustedRoot = contents.keySet;
      if (updating) {
        this.takeApplyPolicy(contents.manifest.payload);
        // AIR-2610 (owner ruling a1): its disables stand now; its lifts only once the release is staged.
        this.takeDisables(contents.manifest.payload, contents.manifest);
        store.stage({ manifest: contents.manifest, payloads });
        this.takeDirectives(contents.manifest.payload);
        const decision = await this.applyPolicy(contents.manifest);
        if (decision === "staged") {
          this.log({ event: `${source}_staged`, generation });
          this.emitChange();
          return { outcome: "staged", generation };
        }
        if (decision === "activated") {
          this.serveSlot(store.activate(), this.verifyOptions(now));
          this.stagedManifest = null;
        }
        this.source = "store";
        this.lastRefusal = null;
        this.unavailableModels = [];
        this.log({ event: `${source}_activated`, generation: this.active!.generation });
        this.emitChange();
        return { outcome: "activated", generation: this.active!.generation };
      }
      // Stage through the store so the bundle's release becomes the encrypted A slot: verified above, like OTA.
      store.stage({ manifest: contents.manifest, payloads });
      const active = this.serveSlot(store.activate(), this.verifyOptions(now));
      this.stagedManifest = null;
      this.source = source === "vendored_bundle" ? "vendored_bundle" : "store";
      this.lastRefusal = null;
      this.unavailableModels = [];
      this.log({ event: `${source}_applied`, generation: active.generation });
      this.emitChange();
      return { outcome: "activated", generation: active.generation };
    } catch (error) {
      this.log({ event: `${source}_unusable`, reason: (error as Error).message });
      return { outcome: "refused", generation, reason: "unusable", detail: (error as Error).message };
    }
  }

  /**
   * A release from the customer's own store, at run time (T39). The fleet pattern: one puller writes the bundle into
   * a database, every runtime reads the newest row and hands it here when the generation rises. The same chain and
   * the same rules as a vendored bundle — verified before a byte is staged, the apply policy decides, never below the
   * held generation (a restored backup or a stale replica cannot move a host backwards) — and the swap is atomic:
   * renders in flight finish on the release they resolved against. Never throws on a bad bundle; the outcome says why.
   */
  async applyBundle(bundle: Bundle | string, options: { distributionKey?: DistributionKey } = {}): Promise<BundleOutcome> {
    if (!this.store) return { outcome: "refused", generation: null, reason: "no_store" };
    const now = this.nowIso();
    let contents: ReturnType<typeof openBundle>;
    try {
      const parsed = typeof bundle === "string" ? (JSON.parse(bundle) as Bundle) : bundle;
      contents = openBundle(parsed, { agentId: this.options.agentId, target: this.options.target }, options.distributionKey ?? this.options.distributionKey ?? this.options.vendoredBundle?.distributionKey);
    } catch (error) {
      this.log({ event: "applied_bundle_unusable", reason: (error as Error).message });
      return { outcome: "refused", generation: null, reason: "unusable", detail: (error as Error).message };
    }
    // One pass over the store at a time: a sync in flight finishes first, and a sync (or another applyBundle) that
    // starts meanwhile waits for this one. `stop()` awaits the same promise.
    const previous = this.syncing ?? Promise.resolve();
    let outcome!: BundleOutcome;
    const pass = previous.catch(() => undefined).then(async () => { outcome = await this.takeBundle(contents, "applied_bundle", now); });
    const guarded: Promise<void> = pass.finally(() => { if (this.syncing === guarded) this.syncing = null; });
    this.syncing = guarded;
    await guarded;
    return outcome;
  }

  /** Store first (active slot, then the other), then the vendored bundle (S7: an update when newer, the fallback when nothing is held), then refuse. Zero network. */
  private async boot(): Promise<void> {
    if (!this.store) throw new AgentStartError("no_verified_release", "boot without a store");
    const now = this.nowIso();
    const verifyOptions = this.verifyOptions(now);
    const store = this.store;
    const state = store.state;
    // The other slot is a fallback only when it holds a previously activated release: a release staged under
    // unlock_required and never unlocked is not approved for this host and is never served by accident.
    for (const slot of [state.active, state.active ? (state.active === "A" ? "B" : "A") : null] as const) {
      if (!slot || (slot !== state.active && slot === state.staged)) continue;
      try {
        const loaded = store.load(slot, slot === state.active ? { ...verifyOptions, expectGeneration: state.generation } : verifyOptions);
        if (slot !== state.active) this.log({ event: "fallback_to_other_slot", slot });
        this.serve(loaded);
        this.source = "store";
        break;
      } catch (error) {
        this.log({ event: "slot_unusable", slot, reason: (error as Error).message });
        // D39: the release in hand past its grace is still the one this host holds (status, healthz `grace_expired`).
        if (slot === state.active && pastGrace(error)) this.keepDark(store.slotManifest(slot), error.code);
      }
    }
    // A staged slot left by an unanswered unlock (or a crash after staging) is still staged: report it, keep it verifiable.
    if (state.staged && state.staged !== state.active) {
      try {
        this.stagedManifest = store.load(state.staged, verifyOptions).manifest;
      } catch (error) {
        this.log({ event: "staged_slot_unusable", slot: state.staged, reason: (error as Error).message });
        // AIR-2610: a stage that failed part-way leaves the slot's signed manifest; its disables stand if it verifies.
        const manifest = store.slotManifest(state.staged);
        if (manifest) this.takeVerifiedDisables(manifest, now);
        // D39: a staged release past its grace is not corrupt; it stays staged for a renewed root to activate.
        if (!pastGrace(error)) store.discardStaged();
      }
    }
    // AIR-2610 gap 2: a release left staged keeps its directives across a restart, before any sync and whatever
    // `persistRefusedDisables` says: a staged Freeze survives an offline restart (a slot discarded above: rule 6). Outside the load's try: a logger that
    // throws here must never discard the staged release.
    if (this.stagedManifest && this.stagedManifest.payload.generation > (this.active?.generation ?? 0)) {
      try {
        this.takeDirectives(this.stagedManifest.payload);
      } catch (error) {
        // Never a reason to discard the staged release; say so, as far as a logger that just threw will listen.
        try {
          this.log({ event: "staged_directives_unusable", generation: this.stagedManifest.payload.generation, reason: (error as Error).message });
        } catch {
          // The logger itself is what failed.
        }
      }
    }
    this.restoreRefusedDisables(now);
    if (this.options.datastore) {
      const hydrated = await this.takeDatastore(now);
      const unread = hydrated.outcome === "unavailable" ? (hydrated.detail ?? "no detail") : this.datastoreDisablesUnread;
      if (unread !== null && this.options.datastore.requireAtBoot === true) {
        // The host never starts: nothing of it may keep reading the datastore or writing its store.
        if (this.datastoreRetryTimer) clearTimeout(this.datastoreRetryTimer);
        this.datastoreRetryTimer = null;
        this.stopped = true;
        throw new AgentStartError("datastore_unavailable", `the datastore could not be read at start and datastore.requireAtBoot is set: ${unread}`);
      }
    }
    if (this.options.vendoredBundle) await this.takeVendoredBundle(now);
    if (!this.active && this.client) {
      // Nothing verified locally: one synchronous sync before serving is the only time the SDK waits on the network.
      await this.syncNow();
    }
    if (!this.active) {
      // A first release staged under unlock_required (the sync just staged it, or a restart found it in the store) is a
      // host with nothing to serve yet — not a host that cannot run. T9 makes the unlock the customer's to give, and a
      // process that refuses to start can never give it: so it starts, heartbeats as generation 0 with the staged
      // generation beside it, keeps syncing, and answers `unlock()`, the window, or the hook. `prompt()` refuses until then.
      if (this.stagedManifest) this.log({ event: "awaiting_first_unlock", generation: this.stagedManifest.payload.generation });
      else this.log({ event: "started_without_release", reason: `no verified release in the store, no usable vendored bundle, and ${this.describeFetchFailure()}` });
    }
    // At start, after the first sync; then on every tick that crosses a threshold (`checkGrace`).
    this.logExpiryPhase(this.nowIso());
    if (this.client && (this.options.sync?.mode ?? "resident") === "resident") {
      if (this.options.sync?.edgePointerUrl) this.edge = this.edgePoll(this.options.sync.edgePointerUrl);
      this.schedule();
      // The first heartbeat goes out right after boot so the fleet view sees the instance before its first interval.
      void this.heartbeatNow().finally(() => this.scheduleHeartbeat());
    }
    // Who ships the spool: a live telemetry daemon naming this folder, else this process (with a client, or — S13 — a
    // sink of the customer's own, offline too), else nobody until one appears. Re-checked by the spool timer.
    await this.checkTelemetryDaemon();
    this.startSpoolTimer();
    this.scheduleWindowUnlock();
    this.startDatastorePoll();
  }

  /** T40: re-read the datastore on a timer, off the request path, when `datastore.pollSeconds` asks for it. */
  private startDatastorePoll(): void {
    const seconds = this.options.datastore?.pollSeconds;
    if (!seconds || this.datastoreTimer) return;
    this.datastoreTimer = setInterval(() => void this.hydrate(), Math.max(1, seconds) * 1000);
    this.datastoreTimer.unref?.();
  }

  /**
   * T40: hydrate from the customer's datastore now — the row for this region (else the global rows), the rollback in
   * force applied. One pass over the store at a time, like `applyBundle`. Never throws; the outcome says what happened.
   */
  async hydrate(): Promise<HydrateOutcome> {
    if (!this.options.datastore) return { outcome: "refused", generation: null, reason: "no_datastore" };
    if (!this.store) return { outcome: "refused", generation: null, reason: "no_store" };
    const now = this.nowIso();
    const previous = this.syncing ?? Promise.resolve();
    let outcome!: HydrateOutcome;
    const pass = previous.catch(() => undefined).then(async () => {
      outcome = await this.takeDatastore(now);
      this.checkGrace();
    });
    const guarded: Promise<void> = pass.finally(() => { if (this.syncing === guarded) this.syncing = null; });
    this.syncing = guarded;
    await guarded;
    return outcome;
  }

  private datastoreKey(): ReleaseKey {
    return { organizationId: this.options.organizationId, agentId: this.options.agentId, target: this.options.target, region: this.options.datastore?.region ?? null };
  }

  /**
   * T40: one read of the datastore and what it asks of this host. Without a rollback in force the newest row is an
   * update like any `applyBundle` (never below the held generation: a stale replica or a restored backup cannot move a
   * host backwards) — and a local hold the datastore no longer asks for is released first, so the fleet's newest row
   * is not held back by a rollback that was cleared. With one in force the row it names is served: below what the host
   * holds it is a forced downgrade (verified through the whole chain, stamped on evidence, `forced_downgrade` in the
   * spool), and every generation up to the rollback's `heldBackBelow` is held back until the fleet moves past it.
   */
  private async takeDatastore(now: string): Promise<HydrateOutcome> {
    const datastore = this.options.datastore!;
    const store = this.store!;
    const key = this.datastoreKey();
    const record = (plan: HydrationPlan | null, outcome: HydrateOutcome): HydrateOutcome => {
      // AIR-2632: the shared disables apply after the row is taken, whatever became of it: a host that refused the row,
      // or holds none, still disables what the fleet's puller verified.
      if (plan) this.takeSharedDisables(plan, now);
      this.datastoreDisablesUnread = plan ? (plan.disablesUnreadable ?? null) : null;
      // A read that could not confirm the shared disables is retried like one that could not read at all.
      this.scheduleDatastoreRetry(outcome.outcome === "unavailable" || plan?.disablesUnreadable !== undefined);
      this.datastoreStatus = {
        region: key.region,
        lastHydrateAt: now,
        lastOutcome: outcome.outcome,
        newestGeneration: plan?.newest ?? this.datastoreStatus?.newestGeneration ?? 0,
        rowsFrom: plan ? plan.rowsFrom : (this.datastoreStatus?.rowsFrom ?? null),
        rollback: plan ? (plan.control ? { generation: plan.control.generation, heldBackBelow: plan.control.heldBackBelow, scope: plan.control.scope, setAt: plan.control.setAt, ...(plan.control.reason ? { reason: plan.control.reason } : {}) } : null) : (this.datastoreStatus?.rollback ?? null),
      };
      return outcome;
    };
    let plan: HydrationPlan;
    try {
      plan = await resolveHydration(datastore.store, key);
    } catch (error) {
      const detail = String((error as Error).message ?? error).slice(0, 240);
      this.log({ event: "datastore_unavailable", region: key.region, reason: detail });
      return record(null, { outcome: "unavailable", generation: null, detail });
    }
    if (plan.missingRollbackGeneration !== undefined) this.log({ event: "datastore_rollback_missing", region: key.region, generation: plan.missingRollbackGeneration, message: `the datastore's rollback names generation ${plan.missingRollbackGeneration}, which it does not hold; serving the newest row` });
    if (!plan.row) return record(plan, { outcome: "empty", generation: null });
    let contents: ReturnType<typeof openBundle>;
    try {
      contents = openBundle(JSON.parse(plan.row.bundle) as Bundle, { agentId: this.options.agentId, target: this.options.target }, this.options.distributionKey ?? this.options.vendoredBundle?.distributionKey);
    } catch (error) {
      this.log({ event: "datastore_row_unusable", region: key.region, generation: plan.row.generation, reason: (error as Error).message });
      return record(plan, { outcome: "refused", generation: plan.row.generation, reason: "unusable", detail: (error as Error).message });
    }
    // A renewed root in the row is taken whatever its generation (key-handling.md › Rotation step 2).
    this.takeNewerRoot(contents.keySet, now);
    // 0.4.2: the holds the puller last read, counted at their holdsFetchedAt, past the signed lease not at all.
    this.observeHolds(datastoreHoldObservation(plan.edge, { nowMs: this.nowMs(), leaseSeconds: contents.manifest.payload.leaseSeconds }));
    const control = plan.control;
    if (!control) {
      const heldBackBelow = store.state.heldBackBelow;
      if (heldBackBelow !== undefined && contents.manifest.payload.generation > store.state.generation) {
        store.releaseHold();
        this.log({ event: "datastore_hold_released", heldBackBelow, generation: contents.manifest.payload.generation });
      }
      return record(plan, await this.takeBundle(contents, "datastore", now));
    }
    const generation = contents.manifest.payload.generation;
    const held = Math.max(store.state.generation, this.stagedManifest?.payload.generation ?? 0);
    let outcome: HydrateOutcome;
    if (this.active?.generation === generation) outcome = { outcome: "unchanged", generation };
    else if (this.active && generation < held) outcome = await this.takeRollback(contents, control.heldBackBelow, now);
    else {
      // Up to (or, with nothing active, onto) the rollback's generation: an update like any other, past a hold the
      // datastore's own rollback set — which is set again below either way.
      store.releaseHold();
      outcome = await this.takeBundle(contents, "datastore", now);
    }
    store.holdBack(control.heldBackBelow);
    return record(plan, outcome);
  }

  /**
   * AIR-2632: the datastore's `disables.json`, re-verified against this host's own root and scope; its disables only, and
   * only above the generation this host has staged or activated. A record that fails is logged and ignored: the
   * release in hand keeps serving. Never throws.
   */
  private takeSharedDisables(plan: HydrationPlan, now: string): void {
    try {
      const region = this.options.datastore?.region ?? null;
      if (plan.disablesUnreadable !== undefined) this.log({ event: "datastore_disables_unreadable", region, reason: plan.disablesUnreadable });
      const shared = plan.disables;
      if (!shared) return;
      const generation = shared.generation;
      const held = Math.max(this.active?.generation ?? 0, this.stagedManifest?.payload.generation ?? 0);
      if (generation <= held) return;
      // Already standing from this very manifest (a sync, a restart's store.json, or the last hydrate): nothing moves.
      if (this.standingDirectives && this.standingDirectives.generation >= generation) return;
      let reason: string | null;
      try {
        reason = shared.manifest?.payload?.generation !== generation ? "schema_invalid" : this.envelopeRefusal(shared.manifest, now, this.store?.state.generation ?? 0);
      } catch {
        reason = "schema_invalid";
      }
      if (reason !== null) {
        this.log({ event: "datastore_disables_rejected", region, generation, reason, message: "the datastore's disables.json did not verify against this host's root and scope and was ignored; the release in hand keeps serving" });
        return;
      }
      this.takeDisables(shared.manifest.payload, shared.manifest);
      this.log({ event: "datastore_disables_applied", region, generation, ...this.disabledNow() });
    } catch (error) {
      try {
        this.log({ event: "datastore_disables_unusable", reason: (error as Error).message });
      } catch {
        // The logger itself is what failed.
      }
    }
  }

  /**
   * AIR-2632: after a failed read (the datastore, or its disables.json), read again — 5 s, doubling to 5 min, ±20 %
   * so a fleet that failed together does not retry together — unless `pollSeconds` already re-reads on a timer. A
   * read that answers resets it.
   */
  private scheduleDatastoreRetry(failed: boolean): void {
    if (!failed) {
      this.datastoreRetryMs = 0;
      return;
    }
    if (this.stopped || this.options.datastore?.pollSeconds || this.datastoreRetryTimer) return;
    this.datastoreRetryMs = Math.min(this.datastoreRetryMs ? this.datastoreRetryMs * 2 : 5_000, 300_000);
    this.datastoreRetryTimer = setTimeout(() => {
      this.datastoreRetryTimer = null;
      if (!this.stopped) void this.hydrate();
    }, Math.round(this.datastoreRetryMs * (0.8 + Math.random() * 0.4)));
    this.datastoreRetryTimer.unref?.();
  }

  /** T40: the datastore's rollback below what the host holds — the whole chain, then a forced step down and a hold. */
  private async takeRollback(contents: ReturnType<typeof openBundle>, heldBackBelow: number, now: string): Promise<HydrateOutcome> {
    const store = this.store!;
    const generation = contents.manifest.payload.generation;
    if (instant(contents.notAfter) < instant(now)) {
      this.log({ event: "datastore_rollback_refused", reason: "expired", generation, notAfter: contents.notAfter });
      return { outcome: "refused", generation, reason: "expired" };
    }
    try {
      const payloads = bundlePayloadBytes(contents);
      // An older release is still a SIGNED release for this scope: everything but the counter is checked.
      const verdict = verifyManifest({ ...this.verifyOptions(now), manifest: contents.manifest, scope: this.scope(), storedGeneration: 0, payloads });
      if (!verdict.ok) {
        const line = verdict.reason === "protocol_unsupported" ? protocolLineRefusal(contents.manifest.payload) : null;
        this.log({ event: "datastore_rollback_refused", reason: verdict.reason, generation, ...line });
        this.lastRefusal = verdict.reason;
        return { outcome: "refused", generation, reason: verdict.reason, ...(line ? { detail: line.message } : {}) };
      }
      const missing = requiredModelsMissing(contents.manifest.payload, this.declaredModels());
      if (missing.length > 0) {
        this.log({ event: "datastore_rollback_refused", reason: "model_unavailable", generation, models: missing });
        return { outcome: "refused", generation, reason: "model_unavailable", detail: missing.join(", ") };
      }
      // The inactive slot is overwritten: a staged release there is not approved for this host any more.
      if (store.state.staged) store.discardStaged();
      this.stagedManifest = null;
      store.stage({ manifest: contents.manifest, payloads, force: true });
      const slot = store.activate();
      store.holdBack(heldBackBelow);
      const active = this.serveSlot(slot, this.verifyOptions(now));
      // AIR-2610: the rollback is a signed operator act that unapproves the discarded release, so its directives go with
      // it (as they would after a restart); the target's own stand, with a newer refused generation's disables on top.
      this.heldDirectives = null;
      if (this.standingDirectives && this.standingDirectives.generation > active.generation) {
        this.standingDirectives = { generation: this.standingDirectives.generation, directives: unionDirectives(active.manifest.payload.directives, this.newerDisables(active.generation)) };
        this.standingStaged = false;
      }
      this.source = "store";
      this.lastRefusal = null;
      this.spool.refusal({ at: now, reason: "forced_downgrade", generation, tag: null }, this.nowMs());
      this.log({ event: "datastore_rolled_back", generation, heldBackBelow });
      this.emitChange();
      return { outcome: "rolled_back", generation, heldBackBelow };
    } catch (error) {
      this.log({ event: "datastore_rollback_unusable", reason: (error as Error).message, generation });
      return { outcome: "refused", generation, reason: "unusable", detail: (error as Error).message };
    }
  }

  /** S6: once a minute, the windows of the minute that passed are written and the open segment closed — off the request path, never the current minute. */
  private startSpoolTimer(): void {
    if (this.spoolTimer || (this.options.sync?.mode ?? "resident") === "on_invoke") return;
    this.spoolTimer = setInterval(() => {
      this.checkGrace();
      this.runs.sweep();
      this.spool.closeStaleWindows(this.nowMs());
      void this.checkTelemetryDaemon();
    }, 60_000);
    this.spoolTimer.unref?.();
  }

  /**
   * `protocol/daemon.md`, once a minute and at boot: where to write (an explicit folder never moves; a discovered one
   * follows the daemon's `daemon.json`) and who uploads — a live daemon naming this folder does, and this process's own
   * uploader stops; when the daemon goes (its file stale or gone) the uploader starts again. Never throws.
   */
  async checkTelemetryDaemon(): Promise<TelemetryPlacement> {
    if (this.placing) await this.placing;
    else {
      this.placing = this.placeTelemetry().finally(() => {
        this.placing = null;
      });
      await this.placing;
    }
    return this.telemetryPlacement();
  }

  private async placeTelemetry(): Promise<void> {
    try {
      const sink = this.directorySink;
      if (!sink || !this.store || this.stopped) return;
      const placement = spoolPlacement(this.options, this.store.dir, this.nowMs());
      this.discovery = placement.discovery;
      const moved = placement.dir !== this.spoolDir;
      if (moved) {
        // The daemon published another folder (or went away and the store's is back): new segments go there.
        sink.moveTo(placement.dir, this.nowMs());
        this.log({ event: "spool_moved", from: this.spoolDir, to: placement.dir, source: placement.from });
        this.spoolDir = placement.dir;
      }
      this.spoolDirFrom = placement.from;
      // An uploader sweeps the folder it was started on: a move stops it, and a new one starts below if it is still ours.
      const daemonShips = this.daemonShipsSpool();
      if (this.uploader && (moved || daemonShips)) await this.stopUploader(daemonShips ? "upload_handed_to_daemon" : "uploader_restarted");
      if (daemonShips) {
        // The daemon ships this folder; nothing more to do here.
      } else if ((this.options.sync?.mode ?? "resident") === "resident" && !this.uploader) {
        this.startUploader();
        if (this.uploader && this.discovery?.discovery) this.log({ event: "upload_taken_back", reason: this.discovery.live ? "daemon_ships_another_folder" : this.discovery.reason });
      }
    } catch (error) {
      this.log({ event: "telemetry_placement_failed", reason: (error as Error).message });
    }
  }

  /** A live daemon for this agent and target that ships somewhere (`sink` is not `none`) names the folder this process writes (the same path, symlinks resolved). */
  private daemonShipsSpool(): boolean {
    const found = this.discovery;
    return !!found && found.live && found.discovery.sink !== "none" && samePath(found.discovery.spoolDir, this.spoolDir);
  }

  private async stopUploader(event: string): Promise<void> {
    const uploader = this.uploader;
    this.uploader = null;
    this.spoolReporter = null;
    if (uploader) await uploader.stop();
    this.log({ event });
  }

  private telemetryPlacement(): TelemetryPlacement {
    const found = this.discovery?.discovery ?? null;
    const daemon = found && (this.discovery!.live || this.discovery!.reason === "stale") ? { live: this.discovery!.live, pid: found.pid, version: found.daemon?.version ?? "", heartbeatAt: found.heartbeatAt, spoolDir: found.spoolDir } : null;
    if (!this.directorySink) return { sink: "memory", spoolDir: null, spoolDirFrom: null, uploadedBy: "none", daemon };
    return { sink: "directory", spoolDir: this.spoolDir, spoolDirFrom: this.spoolDirFrom, uploadedBy: this.uploader ? "self" : this.daemonShipsSpool() ? "daemon" : "none", daemon };
  }

  /** What each closed segment's manifest carries: this writer's scope and its heartbeat report as it stands. */
  private manifestContext(): { organizationId: string; agentId: string; target: string; report: Record<string, unknown> } {
    return { organizationId: this.options.organizationId, agentId: this.options.agentId, target: this.options.target, report: this.heartbeatBody() };
  }

  /**
   * S5: the telemetry daemon is an optimisation, never a requirement — a resident host with no live daemon uploads its own spool. The
   * same uploader the daemon runs, in-process, on a timer off the request path: closed segments go out under this
   * runtime's own grant (its heartbeat's), a failed pass backs off and the next one retries, and past the budget the
   * oldest unsent segments are dropped and counted (`dropped` rows, the heartbeat's `spool.droppedSegments`). Nothing
   * here ever blocks a render.
   */
  private startUploader(): void {
    // S13: a sink of the customer's own (the OpenTelemetry exporter) needs no client and no grant: it runs offline too.
    const customSink = this.options.telemetry?.uploadSink;
    if (this.uploader || (!customSink && !this.client) || !this.store || this.stopped) return;
    if (this.options.telemetry?.upload === false) return;
    // A memory sink has no directory to sweep; `flushTelemetry()` is its path.
    if (!this.directorySink) return;
    const uploader = new SpoolUploader({
      dir: this.spoolDir,
      instanceId: this.ownInstanceId,
      segmentNames: this.directorySink.segmentNames,
      // A shared folder: another agent's or target's segments are left for its own uploader.
      scope: { agentId: this.options.agentId, target: this.options.target },
      ...(customSink
        ? { sink: customSink }
        : {
            grantFor: (instanceId: string, report?: Record<string, unknown>) => this.requestUploadGrant({ instanceId, instanceClass: this.options.telemetry?.instanceClass ?? "resident", ...(report ? { report } : {}) }),
            fetch: this.fetchImpl,
          }),
      now: () => this.nowMs(),
      ...(this.options.fs ? { fs: this.options.fs } : {}),
      ...(this.options.random ? { random: this.options.random } : {}),
      logger: (event) => this.log(event),
      intervalSeconds: this.uploadIntervalSeconds,
      ...(this.options.telemetry?.spoolBudgetBytes !== undefined ? { budgetBytes: this.options.telemetry.spoolBudgetBytes } : {}),
    });
    this.uploader = uploader;
    this.spoolReporter = () => {
      const s = uploader.status();
      return { droppedSegments: s.droppedSegments, quarantinedSegments: s.quarantinedSegments, lastUploadAt: s.lastUploadAt, backoffUntil: s.backoffUntil };
    };
    uploader.start();
    this.log({ event: "uploader_started", intervalSeconds: this.uploadIntervalSeconds, sink: uploader.status().sink });
  }

  /** S5: one upload pass now (tests and operators); `null` when this process runs no uploader. Never throws. */
  async uploadNow(): Promise<{ uploaded: number; quarantined: number; dropped: number; held: boolean } | null> {
    if (!this.uploader) return null;
    const result = await this.uploader.runOnce();
    return { uploaded: result.uploaded.length, quarantined: result.quarantined.length, dropped: result.dropped, held: result.held };
  }

  /** S3: contact with the origin — a signed manifest or an authenticated answer. Renews the lease and tells `onContact` listeners. */
  private markContact(): void {
    this.lastContactMs = this.nowMs();
    const contact = { expiresAt: this.leaseExpiresAt(), lastContactAt: new Date(this.lastContactMs).toISOString() };
    for (const listener of this.contactListeners) listener(contact);
  }

  /** S3: the heartbeat names the origin's generation; a pointer that shows less is behind, and the next pass skips it. */
  private takeLatestGeneration(response: { latestGeneration?: unknown }): void {
    const latest = response.latestGeneration;
    if (typeof latest !== "number" || !Number.isInteger(latest) || latest < 0) return;
    const seen = this.heldGeneration();
    const known = this.pointerBehind === latest;
    this.pointerBehind = latest > seen ? latest : 0;
    if (!this.pointerBehind) return;
    if (!known) this.log({ event: "pointer_behind", latestGeneration: latest, seen });
    // Go now: the origin has something the pointer has not shown (a freeze, a dial-down, a release). At every heartbeat that
    // says so, since a host that polls a pointer spaces its own retries; one that does not asks at its next poll anyway.
    if (!known || this.edge) void this.syncNow();
  }

  private heldGeneration(): number {
    return Math.max(this.active?.generation ?? 0, this.stagedManifest?.payload.generation ?? 0, this.store?.state.generation ?? 0);
  }

  /** S3: told at every contact with the origin, with the lease it renewed. */
  onContact(listener: (contact: { expiresAt: string | null; lastContactAt: string }) => void): () => void {
    this.contactListeners.add(listener);
    return () => void this.contactListeners.delete(listener);
  }

  /** Called whenever the active or staged generation changes (sync, unlock, rollback, applyBundle, hydrate). */
  onChange(listener: (change: ReleaseChange) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  private emitChange(): void {
    this.settleRefusedDisables();
    const change: ReleaseChange = { generation: this.generation, stagedGeneration: this.status().stagedGeneration };
    for (const listener of this.changeListeners) listener(change);
  }

  /** The active, verified release this process serves (manifest + payload bytes), or null. */
  get release(): LoadedSlot | null {
    return this.active;
  }

  log(event: Record<string, unknown>): void {
    const hint = event.reason === "unknown_signing_key" && event.hint === undefined ? { hint: this.signingKeyHint() } : {};
    this.options.logger?.({ sdk: SDK_NAME, agentId: this.options.agentId, target: this.options.target, ...event, ...hint });
  }

  private signingKeyHint(): string {
    const pinned = "pinned" in this.options.root;
    const environment = pinned ? ((this.options.root as { hostedEnvironment?: HostedEnvironment }).hostedEnvironment ?? "prod") : null;
    const service = this.options.baseUrl ?? "https://api.airprompter.com";
    return `The trusted root (keys: ${this.trustedRootKeyIds.join(", ") || "none"}) does not name the manifest's signing key. Check that ${pinned ? `root.pinned is the root of the service at ${service} and root.hostedEnvironment ("${environment}") is its environment (dev needs the dev root)` : `root belongs to the service at ${service}`}, that sync.rootUrl${this.rootUrl ? ` (${this.rootUrl}${this.options.sync?.rootUrl ? "" : ", the default for that root"})` : ", if set,"} serves that environment's root.json, and that the agent key belongs to it.`;
  }

  private nowMs(): number {
    return this.options.now?.() ?? Date.now();
  }
  private nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    const delay = jitteredDelayMs(this.options.sync?.pollSeconds ?? 30, this.options.random);
    this.nextSyncMs = this.nowMs() + delay;
    this.timer = setTimeout(() => {
      void this.poll().finally(() => { if (!this.stopped) this.schedule(); });
    }, delay);
    this.timer.unref?.();
  }

  /**
   * The apply policy engine (T9, D33). `auto` activates. `unlock_required` stages, then:
   * inside an open update window → activates now; the customer's `onStaged` hook may call
   * `activate()` (a hook that throws, rejects or never activates leaves the release staged and
   * says so in the log); otherwise the window timer, an operator's `unlock`, or the hook later.
   * The policy is the host's (S4): the pin in store.json, tightened by a manifest and never loosened by one, with this
   * process's own `apply.policy` on top. The manifest's value only ever sets the pin on first use or tightens it.
   */
  private async applyPolicy(manifest: Manifest): Promise<ApplyPolicyDecision> {
    this.takeApplyPolicy(manifest.payload);
    const policy = this.effectiveApplyPolicy().effective;
    // T34: verified before activate — a staged release's golden sets run first; below the floor it stays staged.
    if (this.options.golden && manifestHasGolden(manifest)) {
      const reports = await this.runGoldenFor(manifest, this.store!.state.staged ? this.store!.load(this.store!.state.staged, { now: this.nowIso(), root: this.trustedRoot, countersignRoot: this.options.countersignRoot ?? null }).payloads : new Map(), this.options.golden.invoke, this.options.golden.concurrency);
      if (!goldenReportsMeet(reports)) {
        this.stagedManifest = manifest;
        for (const report of reports.filter((r) => !r.meetsThreshold)) this.log({ event: "golden_set_failed", generation: manifest.payload.generation, tag: report.tag, arm: report.arm, passed: report.passed, cases: report.cases, minPassBps: report.minPassBps, repeats: report.repeats });
        return "staged";
      }
    }
    if (policy === "auto") return "activated";
    this.stagedManifest = manifest;
    const window = this.windowInForce(manifest);
    if (window && windowState(window.window, this.nowMs()).open) {
      this.log({ event: "window_open_on_stage", generation: manifest.payload.generation, source: window.source });
      this.stagedManifest = null;
      return "activated";
    }
    const request = this.openUnlockRequests(manifest.payload).find((d) => d.releaseDigest === manifest.payload.releaseDigest) ?? null;
    let activation: Promise<{ generation: number } | null> | null = null;
    try {
      await this.options.apply?.onStaged?.({
        generation: manifest.payload.generation,
        manifest,
        // `activate()` may be called without awaiting; the decision waits for it either way.
        activate: () => void (activation = activation ?? this.unlock()),
        unlockRequest: request,
      });
    } catch (error) {
      // The hook refused (change control said no, or it broke): the release stays staged and the fleet view says so.
      this.log({ event: "on_staged_hook_rejected", generation: manifest.payload.generation, reason: (error as Error).message });
    }
    if (activation) {
      const result = await (activation as Promise<{ generation: number } | null>);
      if (result) return "activated_externally";
    }
    if (this.stagedManifest === null) return "activated_externally";
    this.scheduleWindowUnlock();
    return "staged";
  }

  /** The window that governs this runtime: the local one, else the manifest's; null when neither is set. */
  private windowInForce(manifest: Manifest | null): { source: "local" | "manifest"; window: UpdateWindow } | null {
    if (this.localWindow) return { source: "local", window: this.localWindow };
    const carried = manifest?.payload.unlockWindow;
    if (!carried) return null;
    try {
      return { source: "manifest", window: parseWindow(carried) };
    } catch (error) {
      this.log({ event: "manifest_window_unusable", reason: (error as Error).message });
      return null;
    }
  }

  /** While a release is staged and a window applies, wake at the next opening and activate. */
  private scheduleWindowUnlock(): void {
    if (this.windowTimer) clearTimeout(this.windowTimer);
    this.windowTimer = null;
    if (this.stopped || !this.stagedManifest) return;
    const governing = this.windowInForce(this.stagedManifest);
    if (!governing) return;
    const state = windowState(governing.window, this.nowMs());
    const delay = Math.max(1000, Math.min(2_147_000_000, (state.open ? 0 : state.opensAtMs - this.nowMs()) + 500));
    this.windowTimer = setTimeout(() => {
      this.windowTimer = null;
      void (async () => {
        if (!this.stagedManifest) return;
        if (windowState(governing.window, this.nowMs()).open) {
          this.log({ event: "window_unlock", generation: this.stagedManifest.payload.generation, source: governing.source });
          await this.unlock();
        }
        this.scheduleWindowUnlock();
      })();
    }, delay);
    this.windowTimer.unref?.();
  }

  /** Unexpired `request_unlock` directives from the latest verified manifest (or the active one before any sync). */
  private openUnlockRequests(payload: Manifest["payload"] | null): Array<Extract<Directive, { kind: "request_unlock" }>> {
    const directives = this.standingDirectives && (!payload || this.standingDirectives.generation >= payload.generation) ? this.standingDirectives.directives : (payload?.directives ?? []);
    const now = this.nowMs();
    return directives.flatMap((d) => (d.kind === "request_unlock" && instant(d.expiresAt) > now ? [d] : []));
  }

  private edgePoll(url: string): EdgePoll {
    return new EdgePoll(url, this.options.sync?.pollSeconds ?? 30, this.options.random ?? Math.random);
  }

  /**
   * The server's word on the edge pointer: the heartbeat's (`pointerWord`), or a manifest answer's (`headerWord`). An explicit `sync.edgePointerUrl` (`false` included) wins;
   * the kill switch sends the host back to the origin. The URL carries the target's token, so no log line names it.
   */
  private takePointerUrl(said: ReturnType<typeof pointerWord>): void {
    if ((this.options.sync?.mode ?? "resident") !== "resident" || (this.options.sync?.edgePointerUrl ?? null) !== null) return;
    if (said.word === "keep") return;
    if (said.word === "refuse") {
      if (!this.pointerUrlRefused) this.log({ event: "edge_pointer_refused" });
      this.pointerUrlRefused = true;
    }
    if (said.word !== "use") {
      if (this.edge) this.log({ event: "edge_pointer_withdrawn" });
      this.edge = null;
    } else if (this.edge?.url !== said.url) {
      this.edge = this.edgePoll(said.url);
      this.holdOrder.moved();
      this.log({ event: "edge_pointer_adopted" });
    }
  }

  /** The manifest answer's word counts only while the last heartbeat was not accepted: a key or a host the heartbeat refuses. */
  private takePointerHeader(url: string | null): void {
    const said = headerWord(url, this.headerNamed);
    if (said.word === "use") this.headerNamed = true;
    if (this.heartbeatFailures > 0 || this.heartbeatForbidden) this.takePointerUrl(said);
  }

  /** The newest generation this host holds or set aside on purpose. */
  private seenGeneration(): number {
    return Math.max(this.heldGeneration(), this.store?.state.heldBackBelow ?? 0);
  }

  /** The resident timer's tick: the edge pointer when there is one, and the origin only when `EdgePoll` says so. */
  private async poll(): Promise<void> {
    const edge = this.edge;
    if (!edge || !this.client || !this.store) return void (await this.sync(null));
    const read = edge.reads(this.nowMs()) ? await readEdge(this.client, edge.url, edge.etag) : null;
    if (this.stopped) return;
    const leaseSeconds = this.active?.manifest.payload.leaseSeconds ?? 3600;
    const failing = edge.failing;
    // Before the plan: holds this host cannot order send this same poll to the origin.
    if (read && read.status !== "unavailable") this.takePointerHolds({ ...(read.status === "ok" ? read : edge), readAtMs: this.nowMs() });
    if (this.asks > this.asksSettled) edge.ask();
    this.asksSettled = this.asks;
    // The heartbeat said the pointer lags, or the held generation must be fetched again: no pointer can answer that, so the
    // API is asked now, and with the same backoff as any failed pass when it does not answer.
    const must = this.pointerBehind > 0 || mustReload(this.store, this.active, this.strandedTried);
    const plan = edge.plan(this.nowMs(), read, { seen: this.seenGeneration(), leaseSeconds, failures: must || this.consecutiveSyncFailures > 0 });
    if (edge.failing !== failing) this.log({ event: edge.failing ? "edge_pointer_unavailable" : "edge_pointer_restored" });
    if (plan === "quiet" || plan === "wait") {
      // A pass in flight writes its own outcome and ends with its own grace check.
      if (this.syncing) return;
      if (plan === "quiet") this.endPass({ outcome: "pointer_unchanged" });
      return this.checkGrace();
    }
    const outcome = await this.sync(null, must || plan === "origin");
    // Another pass was in flight and this poll made none: it stays due.
    if (outcome) edge.done(this.nowMs(), { plan, answered: outcome !== "refused" && outcome !== "unavailable", seen: this.seenGeneration(), leaseSeconds });
  }

  /** The last pass's outcome. The pointer's silence is no word from the API, so it never hides or ends the API's failures. */
  private endPass(result: { outcome: string; reason?: string; detail?: string }): void {
    if (result.outcome === "pointer_unchanged" && this.consecutiveSyncFailures > 0) return;
    this.lastSyncMs = this.nowMs();
    this.lastSyncOutcome = result.outcome;
    this.lastSyncDetail = { reason: result.reason ?? null, detail: result.detail ?? null };
  }

  /**
   * One sync pass now. It reads the origin, never the pointer the heartbeat named, so it sees the newest release (a URL
   * you set in `sync.edgePointerUrl` is read first, unless the API's last pass failed or a heartbeat left it a question).
   * on_invoke hosts call it from `invoke`. Never throws.
   */
  async syncNow(): Promise<void> {
    await this.sync(this.options.sync?.edgePointerUrl || null);
  }

  /** The outcome of the pass this call made; null when it made none of its own. */
  private async sync(edgePointerUrl: string | null, root = true): Promise<string | null> {
    if (!this.client || !this.store) {
      this.checkGrace();
      return null;
    }
    // One pass over the store at a time. A pass already in flight — a sync, or an `applyBundle` — is the answer: this
    // call resolves when it ends and runs no sync of its own (the resident timer's next tick catches up).
    if (this.syncing) {
      await this.syncing;
      return null;
    }
    let outcome: string | null = null;
    const pass = (async () => {
      // What this pass can settle: what was raised before it asked the API. A heartbeat's word that comes later stands.
      const behind = this.pointerBehind;
      let asks = this.asks;
      const asked = asks > this.asksSettled && this.nowMs() >= this.askAgainMs;
      if (asked && edgePointerUrl) this.askAgainMs = this.nowMs() + FALLBACK_MS;
      const result = await syncOnce({
        store: this.store!,
        client: this.client!,
        now: () => this.nowIso(),
        scope: this.scope(),
        trustedRoot: this.trustedRoot,
        ...(root && this.rootUrl ? { fetchRoot: ((url: string) => () => this.fetchRoot(url))(this.rootUrl) } : {}),
        active: this.active,
        etag: this.etag,
        strandedTried: this.strandedTried,
        edgePointerUrl,
        edgeEtag: this.edgeEtag,
        edgeHolds: this.edgeHolds,
        edgeDocument: this.edgeDocument,
        onHolds: (observation) => {
          this.holdOrder.heardOrigin(observation.holds);
          this.observeHolds(observation);
        },
        onPointerHolds: (read) => {
          this.takePointerHolds(read);
          asks = this.asks;
        },
        onPointerUrl: (url) => this.takePointerHeader(url),
        // Only the API's answer ends its failures, and there is no retry but the caller's: a quiet pointer would hide the recovery.
        skipPointer: behind > 0 || asked || this.consecutiveSyncFailures > 0,
        ...(this.options.requireCountersign !== undefined ? { requireCountersign: this.options.requireCountersign } : {}),
        countersignRoot: this.options.countersignRoot ?? null,
        applyPolicy: (manifest) => this.applyPolicy(manifest),
        catalog: this.declaredModels(),
        onModelUnavailable: (models, generation) => {
          this.unavailableModels = [...models];
          this.spool.refusal({ at: this.nowIso(), reason: "model_unavailable", generation, tag: null }, this.nowMs());
        },
        onRefusal: (reason, generation, detail) => {
          // Only a release is refused (generation set): an origin that did not answer is the sync outcome, not a refusal.
          if (generation !== null) this.lastRefusal = reason;
          this.log({ event: "sync_refused", reason, generation, ...detail, ...(reason === "unauthorized" || reason === "forbidden" ? { host: this.controlPlaneHost() } : {}) });
        },
        onRootRefusal: (reason) => this.refuseRoot(reason),
        onRootAccepted: () => {
          this.rootRefusal = null;
          // AIR-2610: trusted from here on, so the apply decision in this pass (a golden set loading the staged slot) verifies against it.
          this.trustedRoot = this.store?.state.root ?? this.trustedRoot;
        },
        onDirectives: (payload, options) => {
          if (options?.reduceOnly) {
            if (options.pending) this.takeApplyPolicy(payload);
            return this.takeDisables(payload, options.manifest);
          }
          this.takeApplyPolicy(payload);
          this.takeDirectives(payload);
        },
      });
      this.etag = result.etag;
      this.strandedTried = result.strandedTried;
      this.edgeEtag = result.edgeEtag;
      this.edgeHolds = result.edgeHolds;
      this.edgeDocument = result.edgeDocument;
      if (this.rootFetched) this.rootEtag = result.trustedRoot === this.rootFetched.root ? this.rootFetched.etag : null;
      this.rootFetched = null;
      this.trustedRoot = result.trustedRoot;
      outcome = result.outcome;
      this.endPass(result);
      // S3: contact is a signed manifest or the origin's authenticated answer — never the pointer's silence.
      const contact = result.outcome === "unchanged" || result.outcome === "activated" || result.outcome === "activated_externally" || result.outcome === "staged" || result.outcome === "nothing_promoted" || result.outcome === "held_back";
      if (contact) {
        this.markContact();
        this.asksSettled = Math.max(this.asksSettled, asks);
      }
      this.settleForbidden(result);
      if (contact) this.consecutiveSyncFailures = 0;
      else if (result.outcome !== "pointer_unchanged") this.consecutiveSyncFailures += 1;
      if (result.outcome === "activated" && result.active) {
        this.serve(result.active);
        this.source = "store";
        this.stagedManifest = null;
        this.lastRefusal = null;
        this.unavailableModels = [];
      }
      // The pass went to the origin (any outcome but the pointer's silence): the pointer is trusted again from here.
      if (result.outcome !== "pointer_unchanged" && result.outcome !== "unavailable" && (this.pointerBehind === behind || this.heldGeneration() >= this.pointerBehind)) this.pointerBehind = 0;
      if (result.outcome === "activated" && result.active) this.emitChange();
      if (result.outcome === "staged") {
        this.log({ event: "release_staged", generation: result.generation });
        this.emitChange();
      }
      this.checkGrace();
    })();
    // Cleared only by the pass that set it: an `applyBundle` chained behind this sync replaces the guard with its own
    // promise, and this sync's end must not drop it while the apply is still over the store.
    const guarded: Promise<void> = pass.finally(() => { if (this.syncing === guarded) this.syncing = null; });
    this.syncing = guarded;
    await guarded;
    return outcome;
  }

  /**
   * S4: the apply policy is the customer's. The first verified manifest pins the host's policy (trust-on-first-use);
   * a later manifest may tighten the pin (`auto` → `unlock_required`) and never loosen it — a manifest that says
   * `auto` against a pinned `unlock_required` is advisory, logged once per generation, and reported on the heartbeat
   * so the fleet view says "pinned on the host". Called for every manifest whose envelope verified, before the
   * pass decides anything.
   */
  private takeApplyPolicy(payload: Manifest["payload"]): void {
    const store = this.store;
    if (!store) return;
    if (!this.manifestApplyPolicy || payload.generation >= this.manifestApplyPolicy.generation) this.manifestApplyPolicy = { generation: payload.generation, value: payload.applyPolicy };
    const pin = store.state.applyPolicyPin;
    if (!pin) {
      store.pinApplyPolicy({ value: payload.applyPolicy, source: "manifest", generation: payload.generation, setAt: this.nowIso() });
      this.log({ event: "apply_policy_pinned", policy: payload.applyPolicy, generation: payload.generation });
      return;
    }
    if (payload.applyPolicy === "unlock_required" && pin.value === "auto") {
      store.pinApplyPolicy({ value: "unlock_required", source: "manifest", generation: payload.generation, setAt: this.nowIso() });
      this.log({ event: "apply_policy_tightened", from: pin.value, to: "unlock_required", generation: payload.generation, previousSource: pin.source });
      return;
    }
    if (payload.applyPolicy === "auto" && pin.value === "unlock_required" && this.applyPolicyAdvisoryLogged < payload.generation) {
      this.applyPolicyAdvisoryLogged = payload.generation;
      this.log({ event: "apply_policy_manifest_advisory", manifestSaid: "auto", pinned: "unlock_required", pinnedBy: pin.source, generation: payload.generation });
    }
  }

  /** S4: the policy in force on this host and where it comes from (see `AgentStatus.applyPolicy`). */
  private effectiveApplyPolicy(): AgentStatus["applyPolicy"] {
    const local = this.options.apply?.policy;
    const pin = this.store?.state.applyPolicyPin ?? null;
    const manifestSaid = this.manifestApplyPolicy?.value ?? null;
    if (local === "unlock_required") return { effective: "unlock_required", source: "local", manifestSaid };
    if (pin) return { effective: pin.value, source: pin.source === "operator" ? "operator" : "pinned", manifestSaid };
    // Nothing verified yet: the manifest that arrives will pin; until then the local value (or `auto`) is what a start would apply.
    return { effective: local ?? manifestSaid ?? "auto", source: local ? "local" : "manifest", manifestSaid };
  }

  /**
   * S4: an operator's act on this host — the one way a pinned policy loosens. `unlock_required` tightens the pin by
   * hand; `auto` loosens it, and a later manifest that says `unlock_required` tightens it again (a manifest may always
   * tighten). Logged, and host-wide through the store (every process sharing it reads the pin). Never called by sync.
   */
  /**
   * 0.4.2: turn automatic dial-up on or off in this process. Off freezes each experiment at the step it serves now and
   * never walks further (the signed arm weights for one never served); on walks again from there.
   */
  setAutoAdvance(mode: AutoAdvance): void {
    if (mode !== "on" && mode !== "off") throw new AgentStartError("invalid_options", `autoAdvance is "on" or "off" (got ${JSON.stringify(mode)})`);
    this.autoAdvanceMode = mode;
  }

  async setApplyPolicy(value: ApplyPolicy, input: { by?: string } = {}): Promise<AgentStatus["applyPolicy"]> {
    const store = this.store;
    if (!store) throw new AgentStartError("no_verified_release", "no store to record the policy in");
    const before = store.state.applyPolicyPin ?? null;
    store.pinApplyPolicy({ value, source: "operator", generation: this.manifestApplyPolicy?.generation ?? 0, setAt: this.nowIso() });
    this.log({ event: "apply_policy_set", policy: value, previous: before?.value ?? null, previousSource: before?.source ?? null, ...(input.by ? { by: input.by } : {}) });
    // A loosened policy with something already staged: the staged release waits for its own unlock; nothing activates here.
    return this.effectiveApplyPolicy();
  }

  /** T9: a STAGED release's directives, a lift included (AIR-2610 a1); its disables stood from its envelope on (`takeDisables`). */
  private takeDirectives(payload: Manifest["payload"]): void {
    const standing = this.standingDirectives;
    if (standing && standing.generation > payload.generation && this.standingStaged) return;
    const before = this.disabledNow();
    if (standing && standing.generation > payload.generation) {
      // AIR-2610 gap 3: a newer generation is standing but was never staged (refused, held back), or a newer release
      // was held and then overwritten. This release's own directives join their disables, failing closed: nothing of it
      // is lost, and nothing of a newer generation is lifted by an older one.
      this.standingDirectives = { generation: standing.generation, directives: unionDirectives(payload.directives, this.newerDisables(payload.generation)) };
    } else {
      this.standingDirectives = { generation: payload.generation, directives: [...payload.directives] };
      this.standingStaged = true;
      this.heldDirectives = { generation: payload.generation, directives: [...payload.directives] };
      this.refusedDisables = null;
    }
    const after = this.disabledNow();
    if (before.agent !== after.agent || before.slots.join(",") !== after.slots.join(",") || before.arms.join(",") !== after.arms.join(",")) this.log({ event: after.agent || after.slots.length || after.arms.length ? "disabled_by_directive" : "disable_lifted", generation: payload.generation, ...after });
    const requests = this.openUnlockRequests(payload);
    if (requests.length) this.log({ event: "unlock_requested", generation: payload.generation, requests: requests.map((r) => ({ releaseDigest: r.releaseDigest, expiresAt: r.expiresAt, requestedBy: r.requestedBy })) });
  }

  /**
   * AIR-2610: the disables above `generation` that no older release may lift: those of the release held last (staged,
   * then overwritten or discarded) and those of the newest generation never staged.
   */
  private newerDisables(generation: number): Directive[] {
    const held = this.heldDirectives && this.heldDirectives.generation > generation ? this.heldDirectives.directives.filter((directive) => directive?.kind === "disable") : [];
    const refused = this.refusedDisables && this.refusedDisables.generation > generation ? this.refusedDisables.directives : [];
    return unionDirectives(held, refused);
  }

  /**
   * AIR-2610 gap 4: what a manifest not staged builds on. The release staged above the active one, all of it (ruling a1:
   * its lifts landed at the stage); a release held and then overwritten or discarded, by its disables only, on top of
   * the active release's own; else the active release's own.
   */
  private heldBase(): Directive[] {
    // D39: a release kept dark past its grace is still the one in hand; its own directives are the base too.
    const inHand = this.inHand();
    const active = inHand?.payload.directives ?? [];
    const activeGeneration = inHand?.payload.generation ?? 0;
    const held = this.heldDirectives;
    if (!held || held.generation <= activeGeneration) return [...active];
    if (this.stagedManifest && this.stagedManifest.payload.generation === held.generation) return [...held.directives];
    return unionDirectives(active, held.directives.filter((directive) => directive?.kind === "disable"));
  }

  /**
   * A verified manifest this host has not staged (refused, held back, a payload missing, or about to be staged): its
   * disables join what is in force and nothing else moves; its lifts wait for the stage (AIR-2610, owner ruling a1).
   */
  private takeDisables(payload: Manifest["payload"], manifest?: Manifest, options: { restoring?: true } = {}): void {
    if (this.standingDirectives && this.standingDirectives.generation > payload.generation) return;
    // The same generation already staged: every directive of it stands; its disables alone would undo its lifts.
    if (this.standingDirectives && this.standingDirectives.generation === payload.generation && this.standingStaged) return;
    const before = this.disabledNow();
    // The held release's own directives plus this manifest's disables: each refused manifest replaces the last, so a
    // lift undoes what a refused generation added and never what the held release says (`heldBase`).
    const disables = (Array.isArray(payload.directives) ? payload.directives : []).filter((directive) => directive?.kind === "disable");
    this.standingDirectives = { generation: payload.generation, directives: unionDirectives(this.heldBase(), disables) };
    this.standingStaged = false;
    this.refusedDisables = { generation: payload.generation, directives: disables };
    const after = this.disabledNow();
    if (JSON.stringify(before) !== JSON.stringify(after)) this.log({ event: "disabled_by_directive", generation: payload.generation, ...after });
    if (!options.restoring) this.keepRefusedDisables(payload, disables.length > 0 ? manifest : undefined);
  }

  /** AIR-2610 (b1): store.json keeps the newest verified, unactivated manifest with a disable (unless `persistRefusedDisables: false`, AIR-2631); one without clears it. */
  private keepRefusedDisables(payload: Manifest["payload"], manifest: Manifest | undefined): void {
    const store = this.store;
    const held = store?.state.refusedDisables?.manifest.payload.generation;
    if (!store || (held !== undefined && held > payload.generation)) return;
    this.storeWrite(payload.generation, () => {
      if (manifest && this.options.persistRefusedDisables !== false) {
        if (held !== payload.generation) store.recordRefusedDisables(manifest);
      } else if (!manifest || held === undefined || payload.generation > held) store.clearRefusedDisables();
    });
  }

  /** A store that cannot be written never stops a disable in memory: logged, and it stands for this process. */
  private storeWrite(generation: number | null, write: () => void): void {
    try {
      write();
    } catch (error) {
      this.log({ event: "refused_disables_unsaved", generation, reason: (error as Error).message });
    }
  }

  /** AIR-2610: an active release at or above the kept generation supersedes the record. */
  private settleRefusedDisables(): void {
    const held = this.store?.state.refusedDisables?.manifest.payload.generation;
    if (held !== undefined && this.active && this.active.generation >= held) this.storeWrite(held, () => this.store!.clearRefusedDisables());
  }

  /** AIR-2610 (b1), at start: the kept manifest's envelope is re-verified against the trusted root before its disables stand again; one that fails is dropped and logged. Never throws. */
  private restoreRefusedDisables(now: string): void {
    const store = this.store!;
    const manifest = store.state.refusedDisables?.manifest;
    if (manifest === undefined) return;
    const generation = typeof manifest?.payload?.generation === "number" ? manifest.payload.generation : null;
    let reason: string | null;
    try {
      reason = generation === null ? "schema_invalid" : this.envelopeRefusal(manifest, now, store.state.generation);
    } catch {
      reason = "schema_invalid";
    }
    if (reason === null && this.active && generation! <= this.active.generation) reason = "superseded";
    // A release staged at or above the kept generation supersedes it too: its own directives were taken at start.
    if (reason === null && this.stagedManifest && generation! <= this.stagedManifest.payload.generation) reason = "superseded";
    if (reason !== null) {
      this.storeWrite(generation, () => store.clearRefusedDisables());
      if (reason === "superseded") this.log({ event: "refused_disables_superseded", generation, activeGeneration: this.active?.generation ?? null, stagedGeneration: this.stagedManifest?.payload.generation ?? null });
      else this.log({ event: "refused_disables_rejected", reason, generation, message: "the disables kept in store.json did not verify against the trusted root and were dropped; the release in hand keeps serving" });
      return;
    }
    this.takeDisables(manifest.payload, manifest, { restoring: true });
    this.log({ event: "refused_disables_restored", generation, ...this.disabledNow() });
  }

  /**
   * AIR-2610: a manifest this host will not stage contributes its disables (never a lift) when its envelope verifies
   * against this host's trusted root, or against a newer root `keySet` that root chain-verifies. Never throws.
   */
  private takeVerifiedDisables(manifest: Manifest, now: string, keySet?: RootMetadata): void {
    const generation = typeof manifest?.payload?.generation === "number" ? manifest.payload.generation : null;
    try {
      const refusal = this.envelopeRefusal(manifest, now, this.store?.state.generation ?? 0, this.disablesRoot(keySet, now));
      if (refusal === null) this.takeDisables(manifest.payload, manifest);
      else this.log({ event: "refused_disables_unverified", generation, reason: refusal });
    } catch (error) {
      this.log({ event: "refused_disables_unusable", generation, reason: (error as Error).message });
    }
  }

  /** The options every verify of a release under this host's trust takes (Python `_verify_options`). */
  private verifyOptions(now: string): VerifyOptions {
    return { now, root: this.trustedRoot, countersignRoot: this.options.countersignRoot ?? null, ...(this.options.requireCountersign !== undefined ? { requireCountersign: this.options.requireCountersign } : {}) };
  }

  private scope(): { organizationId: string; agentId: string; target: Target } {
    return { organizationId: this.options.organizationId, agentId: this.options.agentId, target: this.options.target };
  }

  /**
   * A root carried in a bundle or a datastore row, taken when it is newer and chains (`acceptRoot`: never an expired
   * root over a live one). It settles a root refusal; the same root again says nothing about the root URL.
   */
  private takeNewerRoot(keySet: RootMetadata, now: string): void {
    if (keySet.signed.version <= this.trustedRoot.signed.version || !verifyRootMetadata({ candidate: keySet, trusted: this.trustedRoot, now }).ok) return;
    this.rootRefusal = null;
    if (this.store!.acceptRoot(keySet, now)) this.trustedRoot = keySet;
  }

  /** D39: the release this host holds: the one served, else the one kept dark past its grace. */
  private inHand(): Manifest | null {
    return this.active?.manifest ?? this.graceHeld;
  }

  /** Every activation: the release goes live and nothing is kept dark any more. */
  private serve(release: LoadedSlot): LoadedSlot {
    this.active = release;
    this.graceHeld = null;
    this.graceTried = null;
    return release;
  }

  /** Serves the slot the store now points at; refused past its grace on a dark host, it is the release kept dark (D39). */
  private serveSlot(slot: SlotName, options: Parameters<SlotStore["load"]>[1]): LoadedSlot {
    try {
      return this.serve(this.store!.load(slot, options));
    } catch (error) {
      if (pastGrace(error) && !this.active) this.keepDark(this.store!.slotManifest(slot), error.code);
      throw error;
    }
  }

  /** D39: `manifest` is kept in hand, not served; it is reloaded once the trusted root or the store's slot changes. */
  private keepDark(manifest: Manifest | null, refusal: string): void {
    this.graceHeld = manifest;
    this.lastRefusal = refusal;
    this.graceTried = { key: this.graceKey(), refusal };
  }

  private graceKey(): string {
    return `${this.trustedRoot.signed.version}:${this.store?.state.active ?? ""}`;
  }

  /** D39: the grace days of the release in hand (never positive while nothing is served); null with none. */
  private graceDaysLeft(now: string): number | null {
    const held = this.inHand();
    const days = held ? heldGraceDaysLeft(this.trustedRoot, now, held) : null;
    return this.active || days === null ? days : Math.min(-1, days);
  }

  /**
   * D39, on every tick (a sync pass, a datastore read, the spool minute): the release in hand past its grace stops being
   * served, and a dark one is reloaded once per trusted root and slot (trust-chain.md › Expiry degrades). Never throws.
   */
  private checkGrace(): void {
    try {
      const now = this.nowIso();
      const slot = this.store?.state.active;
      if (!this.active && this.graceHeld && slot && this.graceTried?.key !== this.graceKey()) {
        try {
          const active = this.serve(this.store!.load(slot, this.verifyOptions(now)));
          this.lastRefusal = null;
          this.log({ event: "release_served_again", generation: active.generation });
          this.emitChange();
        } catch (error) {
          const refusal = isStoreError(error) ? (error.detail ?? error.code) : String((error as Error)?.message ?? error);
          if (refusal !== this.graceTried?.refusal) this.log({ event: "release_reload_refused", slot, reason: refusal });
          this.keepDark(this.store!.slotManifest(slot) ?? this.graceHeld, refusal);
        }
      }
      const active = this.active;
      const graceDaysLeft = active ? heldGraceDaysLeft(this.trustedRoot, now, active.manifest) : null;
      if (active && graceDaysLeft !== null && graceDaysLeft < 0) {
        const verdict = verifyManifest({ ...this.verifyOptions(now), manifest: active.manifest, rootExpiry: "held", scope: this.scope(), storedGeneration: 0, payloads: null });
        if (!verdict.ok && isExpiryRefusal(verdict.reason)) {
          this.active = null;
          this.keepDark(active.manifest, verdict.reason);
          this.log({ event: "release_past_grace", generation: active.generation, reason: verdict.reason, graceDaysLeft });
          this.emitChange();
        }
      }
      this.logExpiryPhase(now);
    } catch (error) {
      this.log({ event: "grace_check_failed", reason: (error as Error).message });
    }
  }

  /** The expiry warnings (`EXPIRY_WARNING_DAYS`), logged once each time a threshold is crossed: at start or on a tick. */
  private logExpiryPhase(now: string): void {
    const daysLeft = rootDaysLeft(this.trustedRoot, now);
    const graceDaysLeft = this.graceDaysLeft(now);
    const phase = graceDaysLeft !== null && graceDaysLeft < EXPIRY_WARNING_DAYS ? (graceDaysLeft < 0 ? "grace_expired" : "grace_ending_soon") : daysLeft !== null && daysLeft < EXPIRY_WARNING_DAYS ? (daysLeft < 0 ? "root_past_expires" : "root_expiring_soon") : null;
    if (phase === this.expiryPhase) return;
    this.expiryPhase = phase;
    if (phase) this.log({ event: phase, rootVersion: this.trustedRoot.signed.version, expires: this.trustedRoot.signed.expires, daysLeft, graceDaysLeft });
  }

  /** The root a refused manifest's disables verify under: a carried `keySet` that chains, expired too (D39); never persisted. */
  private disablesRoot(keySet: RootMetadata | undefined, now: string): RootMetadata {
    return keySet && verifyHeldRoot({ candidate: keySet, trusted: this.trustedRoot, now }).ok ? keySet : this.trustedRoot;
  }

  /**
   * Null when the envelope verifies (signature, scope, generation), so its disables may stand; else why not. "held"
   * (D39): the root's grace is waived for disables, the key's is not (trust-chain.md › Expiry degrades).
   */
  private envelopeRefusal(manifest: Manifest, now: string, storedGeneration: number, trusted: RootMetadata = this.trustedRoot): string | null {
    const verdict = verifyDisablesManifest({ ...this.verifyOptions(now), manifest, root: trusted, rootExpiry: "held", scope: this.scope(), storedGeneration, payloads: null });
    return verdict.ok || verdict.directivesStand ? null : verdict.reason;
  }

  /** What is disabled right now: the standing directives when they are as new as the active manifest, else the active manifest's own. */
  private disabledNow(): { agent: boolean; slots: string[]; arms: string[] } {
    // The public shape (status, heartbeat) is agent / slots / arms; the per-experiment detail stays in the resolver.
    const detail = !this.active ? (this.standingDirectives ? disabledFrom(this.standingDirectives.directives) : null) : this.resolver().disabled();
    if (!detail) return { agent: false, slots: [], arms: [] };
    return { agent: detail.agent, slots: detail.slots, arms: Object.values(detail.armsByExperiment).flat() };
  }

  /**
   * 0.4.2: the one merge of rollout-hold reads. Every carrier hands its read here; the newest by read time is kept and
   * an older one never replaces it (`newerHoldObservation`). The resolver reads the result at each slot's first place.
   */
  private observeHolds(observation: HoldObservation | null): void {
    this.holdObservation = newerHoldObservation(this.holdObservation, observation, this.nowMs());
  }

  /** A read of the edge pointer's holds: counted unless the API's answer superseded it (`HoldOrder`). */
  private takePointerHolds({ document, holds, readAtMs }: PointerHolds & { readAtMs: number }): void {
    const { take, ask } = this.holdOrder.readPointer({ document, holds });
    if (ask) this.asks += 1;
    if (take && holds) this.observeHolds({ holds, readAtMs });
  }

  /** S10: the runtime over the active release — resolution, the ramp walk and rendering live in `@airprompter/agent-sdk/runtime`. */
  private resolver(): ReleaseResolver {
    const release = this.active;
    if (!release) throw new AgentStartError("no_verified_release", this.stagedManifest ? `no active release: generation ${this.stagedManifest.payload.generation} is staged under unlock_required and waiting for an unlock` : "no active release");
    if (this.resolverFor?.release === release && this.resolverFor.standing === this.standingDirectives) return this.resolverFor.resolver;
    const activation = this.resolverFor?.release !== release;
    const resolver = new ReleaseResolver({
      release,
      runRefKey: this.runRefKey,
      agentId: this.options.agentId,
      target: this.options.target,
      instanceId: this.ownInstanceId,
      nowMs: () => this.nowMs(),
      tags: () => this.audienceTags,
      ...(this.options.delimiters ? { delimiters: this.options.delimiters } : {}),
      standingDirectives: this.standingDirectives,
      holdObservation: () => this.holdObservation,
      autoAdvance: () => this.autoAdvanceMode,
      rampSteps: this.rampSteps,
      onVariantRulesOverlap: (tag) => this.logVariantRulesOverlap(release.generation, tag), onRunSplitUnnamed: (tag, experimentId) => this.onceLogged.first(["run_split_unnamed", tag]) && this.log({ event: "run_split_unnamed", tag, experimentId }),
    });
    // 0.4.8: a segments block this host cannot read, whole or in part, is served, unmeasured there, and logged once per
    // activation from the block the resolver has read.
    if (activation && !resolver.segmentsWhole) this.log({ event: "segments_unreadable", generation: release.generation });
    this.resolverFor = { release, standing: this.standingDirectives, resolver };
    return resolver;
  }

  // ---------------------------------------------------------------------------
  // T9: the heartbeat
  // ---------------------------------------------------------------------------

  /** T15: the models this application declared it can call; null when it declared nothing (then no release is refused over a model). */
  private declaredModels(): string[] | null {
    if (this.options.models === undefined) return null;
    return Array.isArray(this.options.models) ? [...this.options.models] : Object.keys(this.options.models);
  }

  /** The host this agent's control plane calls go to (baseUrl's, never its user:password or the key), named when the key is refused. */
  private controlPlaneHost(): string {
    const base = this.options.baseUrl ?? "https://api.airprompter.com";
    return URL.canParse(base) ? new URL(base).host : "the configured baseUrl";
  }

  /** Explain a failed boot sync with an actionable, content-free message. */
  private describeFetchFailure(): string {
    const scope = `${this.options.agentId} on ${this.options.target}`;
    const { reason, detail } = this.lastSyncDetail;
    if (!this.client) return "no control plane is configured (no apiKey/baseUrl), so nothing could be fetched";
    switch (this.lastSyncOutcome) {
      case "nothing_promoted":
        return `the control plane has no release promoted to ${this.options.target} for ${scope} (HTTP 404) — promote one from the app's board, or check that this key is bound to this app and environment`;
      case "refused":
        return `the manifest for ${scope} was fetched but refused: ${reason ?? "unknown"}`;
      case "unavailable":
        if (reason === "unauthorized") return `the control plane at ${this.controlPlaneHost()} refused this key for ${scope} (HTTP 401) — the key is wrong, revoked, or minted for another environment (check baseUrl)`;
        if (reason === "forbidden") return `the control plane at ${this.controlPlaneHost()} forbade the read for ${scope} (HTTP 403${detail ? ` ${detail}` : ""})`;
        if (reason === "network") return `the control plane at ${this.options.baseUrl ?? "the configured baseUrl"} could not be reached${detail ? `: ${detail}` : ""}`;
        return `the control plane answered ${reason ?? "an error"} for ${scope}`;
      case null:
        return "nothing could be fetched";
      default:
        return `the sync ended ${this.lastSyncOutcome} for ${scope} without a release`;
    }
  }

  /** A candidate root document failed R1–R5: logged, and reported as `rootRefusal` (its first time for this reason kept). */
  private refuseRoot(reason: RefusalCode): void {
    // R1–R5 refuse with these five only; anything else (never expected) reads as a bad signature, as an unreadable body does.
    const code: RootRefusalCode = (ROOT_REFUSALS as readonly string[]).includes(reason) ? (reason as RootRefusalCode) : "root_signature_invalid";
    if (this.rootRefusal?.reason !== code) this.rootRefusal = { reason: code, at: this.nowIso() };
    this.log({ event: "root_refused", reason: code });
  }

  heartbeatBody(): Record<string, unknown> {
    const status = this.status();
    const store = this.store?.state ?? null;
    const models = this.declaredModels() ?? [];
    const activeDigest = this.active?.manifest.payload.releaseDigest;
    const stagedDigest = this.stagedManifest?.payload.releaseDigest;
    const applyState = status.applyState === "awaiting_unlock" && this.stagedManifest ? (this.options.requireCountersign && !this.stagedManifest.countersignatures?.length ? "awaiting_countersign" : "awaiting_unlock") : status.applyState;
    const report = this.spoolReporter?.() ?? null;
    return {
      protocol: PROTOCOL_VERSION,
      capabilities: [...SUPPORTED_CAPABILITIES],
      registration: {tagKeys: [...this.audienceTagKeys].sort(), prompts: [...this.audiencePromptLabels].sort(([a],[b])=>a < b ? -1 : a > b ? 1 : 0).map(([tag,displayName])=>({tag,displayName}))},
      // Cumulative since this process started, so a retried heartbeat cannot double count.
      runCounters: { passthrough: { ...this.passthroughCounts } },
      instanceId: this.ownInstanceId,
      instanceClass: this.options.telemetry?.instanceClass ?? ((this.options.sync?.mode ?? "resident") === "on_invoke" ? "ephemeral" : "resident"),
      sdk: this.options.sdk ?? { name: "agent-sdk-typescript", version: SDK_VERSION },
      host: { os: process.platform === "linux" || process.platform === "darwin" || process.platform === "win32" ? (process.platform === "win32" ? "windows" : process.platform) : "other", arch: process.arch.slice(0, 16), runtime: `node ${process.versions.node}`.slice(0, 64) },
      syncMode: (this.options.sync?.mode ?? "resident") === "on_invoke" ? "on_invoke" : this.client ? "resident" : "offline",
      heartbeatIntervalSeconds: this.heartbeatIntervalSeconds,
      generation: { active: status.generation, ...(status.stagedGeneration !== null ? { staged: status.stagedGeneration } : {}) },
      ...(activeDigest ? { activeReleaseDigest: activeDigest } : {}),
      ...(stagedDigest ? { stagedReleaseDigest: stagedDigest } : {}),
      applyState,
      ...(status.applyState === "refused" && status.lastRefusal && /^[a-z_]+$/.test(status.lastRefusal) ? { refusal: status.lastRefusal } : {}),
      ...(status.applyState === "refused" && status.lastRefusal === "model_unavailable" && this.unavailableModels.length > 0 ? { unavailableModels: this.unavailableModels.slice(0, 16) } : {}),
      // 0.4.3: a root document turned down is its own member; applyState and refusal stay about the release.
      ...(status.rootRefusal ? { rootRefusal: status.rootRefusal } : {}),
      ...(status.signingKeyId ? { signingKeyId: status.signingKeyId } : {}),
      storageProtection: status.storageProtection,
      // The variable names this application can fill from its own sources, names and never values, so the seal can warn
      // about a `source: runtime` variable no live instance fills before the promotion, not after. An empty list says
      // "I fill nothing".
      catalog: { models: [...new Set(models)].slice(0, 256), variables: this.variables.names().slice(0, 256), ...(this.externalTools ? { tools: this.externalTools.list() } : {}), reportedAt: this.nowIso() },
      lease: { ...(status.leaseExpiresAt ? { expiresAt: status.leaseExpiresAt } : {}), expired: status.leaseExpired },
      ...(store ? { localRollback: { active: store.heldBackBelow !== undefined, forced: store.forcedDowngrade === true } } : {}),
      spool: {
        depthSegments: status.spool.depthSegments,
        depthBytes: status.spool.depthBytes,
        droppedSegments: report?.droppedSegments ?? 0,
        quarantinedSegments: report?.quarantinedSegments ?? 0,
        ...(report?.lastUploadAt ? { lastUploadAt: report.lastUploadAt } : {}),
        ...(report?.backoffUntil ? { backoffUntil: report.backoffUntil } : {}),
      },
      unlockRequestsSeen: status.unlockRequests.map((r) => r.releaseDigest).slice(0, 8),
      disabled: { agent: status.disabled.agent, slots: status.disabled.slots, ...(status.disabled.arms.length ? { arms: status.disabled.arms } : {}) },
      // S4: what this host runs under, so the fleet view can say "pinned on the host" when the console's setting is advisory here.
      applyPolicy: { effective: status.applyPolicy.effective, source: status.applyPolicy.source },
    };
  }

  /**
   * For framework adapters: the customer's own tools one agent (a prompt's slot, and its step when it has a name) offers
   * its model now. `read` runs only under `start({ reportTools: true })`. Never throws and sends nothing itself: this
   * never fails or holds up a model call.
   */
  noteTools({ slot, step, read }: { slot: string; step?: string | undefined; read: () => readonly ExternalTool[] }): void {
    if (!this.externalTools) return;
    try {
      if (!this.externalTools.note(`${slot}\0${step ?? ""}`, read(), this.nowMs()) || this.toolsDue) return;
      this.toolsDue = true;
      if (this.heartbeatTimer) this.scheduleHeartbeat(); // sooner; an on_invoke host sends it when the invocation ends
    } catch (error) {
      // Its text may quote the customer's code: the class alone is logged.
      if (!this.toolsUnreadSaid) this.log({ event: "tools_not_reported", error: (error as Error | null)?.name });
      this.toolsUnreadSaid = true;
    }
  }

  /** One heartbeat now (resident timers call this; on_invoke hosts send one when the interval has elapsed). Never throws. */
  async heartbeatNow(): Promise<void> {
    if (!this.client) return;
    if (this.heartbeating) return this.heartbeating;
    this.heartbeating = (async () => {
      const carried = this.toolsDue;
      let sent = false;
      try {
        if (carried) this.toolsSentMs = this.nowMs();
        this.toolsDue = false;
        const result = await this.client!.heartbeat(this.heartbeatBody());
        if (result.status === "ok") {
          sent = true;
          this.lastHeartbeatMs = this.nowMs();
          this.lastHeartbeatRefusal = null;
          this.heartbeatFailures = 0;
          this.heartbeatKeyRefused = false;
          this.heartbeatForbidden = false;
          this.markContact();
          this.takePointerUrl(pointerWord(result.response));
          this.takeLatestGeneration(result.response);
          const interval = Number(result.response.heartbeatIntervalSeconds);
          if (Number.isFinite(interval) && interval >= 30 && interval <= 3600) this.heartbeatIntervalSeconds = interval;
          this.takeGrant(result.response);
          this.log({ event: "heartbeat", intervalSeconds: this.heartbeatIntervalSeconds, expiresAt: result.response.expiresAt ?? null, grant: this.uploadGrant ? this.uploadGrant.grantId : null });
        } else if (result.status === "refused") {
          this.lastHeartbeatRefusal = result.code ?? `http_${result.httpStatus}`;
          this.heartbeatRefused(result.httpStatus);
          this.log({ event: "heartbeat_refused", httpStatus: result.httpStatus, code: result.code, ...(result.httpStatus === 401 || result.httpStatus === 403 ? { host: this.controlPlaneHost() } : {}), ...(result.message ? { message: result.message } : {}), ...(result.issues.length ? { issues: result.issues } : {}) });
        } else {
          this.heartbeatUnanswered();
          this.log({ event: "heartbeat_failed", httpStatus: result.httpStatus });
        }
      } catch (error) {
        this.heartbeatUnanswered();
        this.log({ event: "heartbeat_failed", reason: (error as Error).message });
      }
      // An on_invoke host tries again as a later invocation ends; a timer's next one carries it anyway.
      if (carried && !sent && !this.heartbeatTimer) this.toolsDue = true;
    })().finally(() => {
      this.heartbeating = null;
    });
    return this.heartbeating;
  }

  /**
   * A 401 is the key's end. A 403 may be the heartbeat's alone (a key without its scope, one live copy over the cap), so
   * the manifest API decides (`settleForbidden`). No refusal names the newest generation, so on all but a dead key the next
   * pass asks the API: a stuck pointer hides a Freeze no longer than from a host whose heartbeats are accepted.
   */
  private heartbeatRefused(httpStatus: number): void {
    this.heartbeatForbidden = httpStatus === 403;
    this.heartbeatFailures = this.heartbeatForbidden ? 0 : this.heartbeatFailures + 1;
    if (!this.heartbeatForbidden) this.heartbeatKeyRefused = httpStatus === 401;
    if (httpStatus !== 401) this.asks += 1;
  }

  /** What a pass says of the 403 the last heartbeat got: refused there too, the key is refused; answered, it is not. */
  private settleForbidden({ outcome, reason }: { outcome: string; reason?: string }): void {
    if (!this.heartbeatForbidden || outcome === "pointer_unchanged") return;
    const refused = reason === "unauthorized" || reason === "forbidden";
    if (outcome !== "unavailable" || refused) this.heartbeatKeyRefused = refused;
  }

  /** No answer: an idle host reads the CDN, so its next pass asks the API whether it is down (`sync_failing` at the third failed pass). */
  private heartbeatUnanswered(): void {
    this.heartbeatFailures += 1;
    this.heartbeatKeyRefused = false;
    this.heartbeatForbidden = false;
    this.asks += 1;
  }

  /** How long a changed tool list still waits for its own check-in. */
  private toolsWaitMs(): number {
    return this.toolsSentMs === null ? 0 : Math.max(0, this.toolsSentMs + TOOLS_GAP_MS - this.nowMs());
  }

  private scheduleHeartbeat(): void {
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    if (this.stopped || !this.client) return;
    const regular = jitteredDelayMs(this.heartbeatIntervalSeconds, this.options.random);
    // A few seconds, so the agents one request runs are in one list.
    const delay = this.toolsDue ? Math.min(regular, jitteredDelayMs(10, this.options.random) + this.toolsWaitMs()) : regular;
    this.nextHeartbeatMs = this.nowMs() + delay;
    this.heartbeatTimer = setTimeout(() => {
      void this.heartbeatNow().finally(() => this.scheduleHeartbeat());
    }, delay);
    this.heartbeatTimer.unref?.();
  }

  /** T26: the heartbeat's answer carries the grant (or a hold) and the upload cadence. */
  private takeGrant(response: Record<string, unknown>): void {
    const interval = Number(response.uploadIntervalSeconds);
    if (Number.isFinite(interval) && interval >= 1) this.uploadIntervalSeconds = interval;
    const grant = response.uploadGrant as UploadGrant | undefined;
    if (grant && typeof grant.url === "string" && typeof grant.keyPrefix === "string") {
      this.uploadGrant = grant;
      this.uploadRetryAfterMs = null;
    } else {
      this.uploadGrant = null;
      const retryAfter = Number(response.retryAfterSeconds);
      this.uploadRetryAfterMs = Number.isFinite(retryAfter) && retryAfter > 0 ? this.nowMs() + retryAfter * 1000 : null;
    }
  }

  /** T26: an uploader other than this process's own tells the heartbeat what it knows about the spool (drops, quarantine, last upload, backoff). */
  setSpoolReporter(reporter: (() => SpoolReport) | null): void {
    this.spoolReporter = reporter;
  }

  /**
   * T26: an upload grant for one writer's prefix — a heartbeat carrying that writer's instance id (this runtime's own
   * by default). The uploader asks once per writer whose segments sit in this folder (a sibling that exited, a
   * reclaimed segment); `report` is that writer's own heartbeat report from its manifest, sent with this process's
   * `spool` block. The answer is cached by the uploader until a minute before it lapses. Never throws.
   */
  async requestUploadGrant(input: { instanceId?: string; instanceClass?: "resident" | "ephemeral"; report?: Record<string, unknown> } = {}): Promise<GrantDecision> {
    if (!this.client) return { kind: "unavailable", reason: "offline" };
    const own = input.instanceId === undefined || input.instanceId === this.ownInstanceId;
    if (own) {
      await this.heartbeatNow();
      if (this.uploadGrant) return { kind: "grant", grant: this.uploadGrant, uploadIntervalSeconds: this.uploadIntervalSeconds };
      if (this.uploadRetryAfterMs !== null) return { kind: "hold", retryAfterSeconds: Math.max(1, Math.ceil((this.uploadRetryAfterMs - this.nowMs()) / 1000)), reason: "retry_after" };
      return { kind: "unavailable", reason: this.lastHeartbeatRefusal ?? "heartbeat_failed" };
    }
    try {
      const own = this.heartbeatBody();
      const body = input.report ? { ...input.report, instanceId: input.instanceId, spool: own.spool } : { ...own, instanceId: input.instanceId, ...(input.instanceClass ? { instanceClass: input.instanceClass } : {}) };
      const result = await this.client.heartbeat(body);
      if (result.status === "ok") {
        const interval = Number(result.response.uploadIntervalSeconds);
        if (Number.isFinite(interval) && interval >= 1) this.uploadIntervalSeconds = interval;
        const grant = result.response.uploadGrant as UploadGrant | undefined;
        if (grant && typeof grant.url === "string") return { kind: "grant", grant, uploadIntervalSeconds: this.uploadIntervalSeconds };
        const retryAfter = Number(result.response.retryAfterSeconds);
        return { kind: "hold", retryAfterSeconds: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 900, reason: "retry_after" };
      }
      return { kind: "unavailable", reason: result.status === "refused" ? (result.code ?? `http_${result.httpStatus}`) : `http_${result.httpStatus}` };
    } catch (error) {
      return { kind: "unavailable", reason: `network:${(error as Error).message}` };
    }
  }

  /** T26: the runtime's own grant as the last heartbeat left it, for hosts that upload themselves. */
  get grant(): { grant: UploadGrant | null; uploadIntervalSeconds: number; retryAfterUntil: string | null } {
    return { grant: this.uploadGrant, uploadIntervalSeconds: this.uploadIntervalSeconds, retryAfterUntil: this.uploadRetryAfterMs === null ? null : new Date(this.uploadRetryAfterMs).toISOString() };
  }

  /**
   * T26 (D25 survives on serverless): the memory sink's rows, closed as one segment and POSTed under this runtime's own
   * grant. Rows that cannot go (no grant, a hold, a refused POST) are put back so the next flush carries them; past the
   * buffer the sink's own eviction reports the loss. Never throws; returns what happened.
   */
  async flushTelemetry(options: { signal?: AbortSignal } = {}): Promise<FlushOutcome> {
    // After the flush `stop()` stopped waiting for has put its rows back; flushes on the request path never wait on each other.
    if (this.stopFlush) await this.stopFlush;
    return this.flushOnce(options);
  }

  private stopFlush: Promise<unknown> | null = null;
  /** Aborted at `stop()`'s bound: every request this runtime makes carries it, so none holds the process's exit. */
  private readonly closing = new AbortController();
  private readonly fetchImpl: FetchLike = (url, init) => {
    const base = this.options.fetch ?? (globalThis.fetch as unknown as FetchLike);
    return base(url, { ...init, signal: init?.signal ? anySignal(init.signal, this.closing.signal) : this.closing.signal });
  };

  private async flushOnce(options: { signal?: AbortSignal }): Promise<FlushOutcome> {
    // Capability, not class: a buffered sink is one that can hand its rows back (another copy of this package counts too).
    if (typeof this.sink.drain !== "function") return { status: "nothing" };
    const rows = this.sink.drain(this.nowMs());
    if (rows.length === 0) return { status: "nothing" };
    const requeue = () => {
      for (const row of rows) this.sink.append(row as SpoolRow, this.nowMs());
    };
    const decision = this.uploadGrant && Date.parse(this.uploadGrant.expiresAt) - 60_000 > this.nowMs() ? { kind: "grant" as const, grant: this.uploadGrant } : await this.requestUploadGrant();
    if (decision.kind !== "grant") {
      requeue();
      return { status: "held", reason: decision.kind === "hold" ? `retry_after:${decision.retryAfterSeconds}` : decision.reason, rows: rows.length };
    }
    const segment = this.flushNames.take(epochMinute(this.nowMs())).name;
    const bytes = Buffer.from(rows.map((row) => JSON.stringify(row)).join("\n") + "\n", "utf8");
    const outcome = await postSegment({ grant: decision.grant, segment, bytes, fetch: this.fetchImpl, now: () => this.nowMs(), ...(options.signal ? { signal: options.signal } : {}) });
    if (outcome.status === "ok") {
      this.log({ event: "telemetry_flushed", segment, rows: rows.length });
      return { status: "uploaded", segment, rows: rows.length };
    }
    requeue();
    if (outcome.status === "refused" && outcome.expired) this.uploadGrant = null;
    const reason = outcome.status === "refused" ? `http_${outcome.httpStatus}` : outcome.status === "too_large" ? "too_large" : `network:${outcome.reason}`;
    this.log({ event: "telemetry_flush_failed", reason, rows: rows.length });
    return { status: "held", reason, rows: rows.length };
  }

  private async fetchRoot(url: string): Promise<RootMetadata | null> {
    try {
      const response = await this.fetchImpl(url, { headers: { "user-agent": `${SDK_NAME}/${SDK_VERSION}`, ...(this.rootEtag ? { "if-none-match": this.rootEtag } : {}) } });
      if (response.status !== 200) return null;
      const root = JSON.parse(await response.text()) as RootMetadata;
      this.rootFetched = { root, etag: response.headers.get("etag") };
      return root;
    } catch {
      return null;
    }
  }

  /**
   * on_invoke mode: run the handler between two sync passes (the trailing one is not awaited on the response path).
   * S5: the invocation's rows are flushed before `invoke()` returns — a platform that freezes the process at the
   * response (Lambda) would otherwise lose them with no `dropped` row possible. `telemetry.flush: "background"` is the
   * documented opt-out for hosts that keep running after the response.
   */
  async invoke<T>(handler: () => Promise<T>): Promise<T> {
    // A serverless host has no spool timer, so a run idle past its timeout ends at an invocation's edges.
    this.runs.sweep();
    await this.syncNow();
    if (this.lastHeartbeatMs === null || this.nowMs() - this.lastHeartbeatMs >= this.heartbeatIntervalSeconds * 1000) void this.heartbeatNow();
    try {
      return await handler();
    } finally {
      this.runs.sweep();
      this.spool.closeWindows(this.nowMs());
      void this.syncNow();
      // The check-in above left before the handler's first model call, and this host may not live to the next one.
      if (this.toolsDue && this.client && !this.heartbeatTimer && this.toolsWaitMs() === 0) {
        const sent = (this.heartbeating ?? Promise.resolve()).then(() => this.heartbeatNow());
        if (this.options.telemetry?.flush !== "background") await sent;
      }
      // D25 on serverless: the invocation's rows go out under the runtime's own grant; a failure keeps them for the next one.
      if (this.client && typeof this.sink.drain === "function") {
        if (this.options.telemetry?.flush === "background") void this.flushTelemetry();
        else await this.flushTelemetry();
      }
    }
  }

  /** Make a staged release live (an operator's `airprompter unlock`, an update window, or the change-control hook). */
  async unlock(): Promise<{ generation: number } | null> {
    const store = this.store!;
    if (!store.state.staged) return null;
    if (this.windowTimer) clearTimeout(this.windowTimer);
    this.windowTimer = null;
    const active = this.serveSlot(store.activate(), { now: this.nowIso(), root: this.trustedRoot, countersignRoot: this.options.countersignRoot ?? null });
    this.stagedManifest = null;
    this.source = "store";
    this.emitChange();
    return { generation: active.generation };
  }

  /**
   * Instant local rollback to the other slot. Forced when it goes below the stored generation; stamped on evidence.
   * Throws `StoreError` `release_staged` while a release is staged (a rollback is never a quiet unlock) and
   * `no_previous_release` when this host has held one release only.
   */
  async rollback(): Promise<{ generation: number; forced: boolean }> {
    const store = this.store!;
    const before = store.state.generation;
    const active = this.serveSlot(store.rollbackLocal(), { now: this.nowIso(), root: this.trustedRoot, countersignRoot: this.options.countersignRoot ?? null });
    const forced = active.generation < before;
    if (forced) this.spool.refusal({ at: this.nowIso(), reason: "forced_downgrade", generation: active.generation, tag: null }, this.nowMs());
    this.emitChange();
    return { generation: active.generation, forced };
  }

  private stampRefusal(reason: RefusalRow["reason"], generation: number, tag: string | null): void {
    // One row per (reason, generation, tag): the spool reports the condition, not every render that hit it.
    const key = `${reason}\u0000${generation}\u0000${tag ?? ""}`;
    if (this.stampedRefusals.has(key)) return;
    this.stampedRefusals.add(key);
    this.spool.refusal({ at: this.nowIso(), reason, generation, tag }, this.nowMs());
  }

  private leaseExpiresAt(): string | null {
    const manifest = this.active?.manifest.payload;
    if (!manifest) return null;
    if (this.lastContactMs !== null) return new Date(this.lastContactMs + manifest.leaseSeconds * 1000).toISOString();
    if (this.bundleNotAfter && this.source === "vendored_bundle") return new Date(instant(this.bundleNotAfter)).toISOString();
    return new Date(instant(manifest.issuedAt) + manifest.leaseSeconds * 1000).toISOString();
  }

  /** The lease: the facade's rule (it knows the origin); the runtime knows nothing of contact. A lapsed lease is staleness: the spool carries one row and rendering goes on. */
  private guardLease(): void {
    const active = this.active!;
    const expiresAt = this.leaseExpiresAt();
    if (expiresAt && instant(expiresAt) <= this.nowMs()) this.stampRefusal("lease_expired", active.generation, null);
  }

  /** S10: the runtime resolves; the facade turns a refusal into the spool row and the thrown error, and guards the lease. */
  private resolveSlot(tag: string, subject: string | undefined, tags?: Readonly<Record<string,string>>, split?: RunSplit): { slot: ManifestSlot; arm: string; bucket: number | null; audienceIds?: readonly string[]; runMinute?: string; variantId?: string; experimentId?: string; servedSegments?: readonly string[]; segments?: Readonly<Record<string, SegmentMembership>>; segmentIndex?: SegmentIndex; generation?: number } {
    const resolver = this.resolver();
    const active = this.active!;
    const outcome = resolver.resolve(tag, subject, tags, split);
    if (!outcome.ok) {
      if (outcome.reason === "no_slot") throw new Error(`no slot ${tag} on generation ${active.generation}`);
      this.stampRefusal("disabled", active.generation, outcome.tag);
      throw new RenderRefusedError("disabled", tag, active.generation);
    }
    this.guardLease();
    return { slot: outcome.slot, arm: outcome.arm, bucket: outcome.bucket, ...(outcome.audienceIds ? {audienceIds: outcome.audienceIds} : {}), runMinute: outcome.runMinute!, ...(outcome.variantId ? { variantId: outcome.variantId } : {}), ...(outcome.experimentId ? { experimentId: outcome.experimentId } : {}), ...(outcome.servedSegments ? { servedSegments: outcome.servedSegments } : {}), ...(outcome.segments ? { segments: outcome.segments } : {}), ...(outcome.segmentIndex ? { segmentIndex: outcome.segmentIndex } : {}), ...(outcome.generation !== undefined ? { generation: outcome.generation } : {}) };
  }

  /** Replace process tags locally. Registration remembers key names, never their values. */
  setTags(tags: Readonly<Record<string,string>>): void {
    const copied = copyAudienceTags(tags);
    this.audienceTags = copied;
    this.rememberAudienceTagKeys(Object.keys(copied));
  }

  private rememberAudienceTagKeys(activeKeys: Iterable<string>): void {
    const active = [...new Set(activeKeys)];
    const activeSet = new Set(active);
    const stale = [...this.audienceTagKeys].filter((key) => !activeSet.has(key));
    this.audienceTagKeys.clear();
    for (const key of [...active, ...stale].slice(0, 64)) this.audienceTagKeys.add(key);
  }

  private registerPromptLabel(tag: string, label: string): void {
    if (!/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(tag) || tag.length > 128 || !validAudienceLabel(label)) throw new Error("prompt_label_invalid");
    if (!this.audiencePromptLabels.has(tag) && this.audiencePromptLabels.size >= 32) {
      const oldest = this.audiencePromptLabels.keys().next().value;
      if (oldest !== undefined) this.audiencePromptLabels.delete(oldest);
    }
    this.audiencePromptLabels.set(tag,label);
  }

  /**
   * One prompt slot for one subject. `conversationId` is for a render outside any run: a test split by run hashes it, so
   * calls that name one conversation share an arm. It opens no run, no other split reads it, and inside a run the run's
   * own conversation stands.
   */
  prompt(tag: string, options: { subject?: string; conversationId?: string; tags?: Readonly<Record<string,string>>; displayName?: string } = {}) {
    this.registerPromptLabel(tag, options.displayName ?? this.audiencePromptLabels.get(tag) ?? tag);
    // One id for the whole prompt() call, so needs(), variables() and render() read the same arm. A variable source
    // still gets the caller's own subject. A run split never hashes the subject: outside a run it hashes the conversation named, else this id.
    const fresh = newSubject(), outsideRun: RunSplit = { value: typeof options.conversationId === "string" && options.conversationId ? options.conversationId : fresh }, subject = options.subject ?? fresh;
    // Snapshot caller-owned selectors now; process tags from setTags() remain live per render.
    const tagOverride = options.tags ? copyAudienceTags(options.tags) : undefined;

    // Every path captures the resolver and the resolved slot FIRST: a release that activates while a source is being
    // awaited must not mix generation N+1's text with generation N's run reference. The payload is decoded once here
    // and handed to the resolver's render.
    const prepare = (values: RenderValues) => {
      // AIR-2227: inside a forced run that forces this slot, the release under test renders it (it may be staged).
      const resolver = this.runs.forcedResolverFor(tag) ?? this.resolver();
      const localTags = tagOverride ? copyAudienceTags({...this.audienceTags,...tagOverride}) : this.audienceTags;
      this.rememberAudienceTagKeys(Object.keys(localTags));
      // Inside a run the slot resolves through the run's pin (rule 2 applied), so one request stays on one version.
      const { resolved, run } = this.runs.resolveThrough(tag, subject, tagOverride, (runSubject, runTags, split) => this.resolveSlot(tag, runSubject, runTags ? copyAudienceTags({ ...this.audienceTags, ...runTags }) : localTags, split ?? outsideRun), { entry: true });
      const text = resolver.textOf(resolved.slot);
      const plan = planFill({ tag, variables: resolved.slot.variables, text, values, registry: this.variables });
      // AIR-2227: rendered inside a forced run, which writes nothing, even once it has ended.
      return { resolver, resolved, text, plan, run, forced: this.runs.currentForced() !== undefined };
    };
    const finish = (prepared: ReturnType<typeof prepare>, filled: FilledRender): Rendered => {
      const rendered = this.renderObserved(() => prepared.resolver.render(prepared.resolved, filled.values, { fenced: filled.fenced, text: prepared.text }), { tag, artifactId: prepared.resolved.slot.artifactId, versionId: prepared.resolved.slot.versionId, arm: prepared.resolved.arm, model: prepared.resolved.slot.model, ...(prepared.resolved.audienceIds ? {audienceIds: prepared.resolved.audienceIds} : {}), ...(prepared.resolved.runMinute ? {runMinute: prepared.resolved.runMinute} : {}) }, prepared.forced);
      this.sayStricter(tag, prepared.resolved.slot, filled);
      // The run's reference, which names every slot the run used, replaces the one-slot ref.
      // A forced run's render keeps the run's (marked) reference even when it finishes after the run ended.
      return prepared.run && (!prepared.run.isEnded || prepared.forced) ? { ...rendered, runRef: prepared.run.runRef } : rendered;
    };
    /** Synchronous: the call site's values and literal sources. A callable source in the way is `VariableSourceRequiredError`. */
    const render = (values: RenderValues = {}): Rendered => {
      const prepared = prepare(values);
      return finish(prepared, fillSync(prepared.plan, this.variables));
    };
    /** The same render, with callable sources awaited (each under its own timeout), values fenced by the stricter trust. */
    const renderAsync = async (values: RenderValues = {}): Promise<Rendered> => {
      const prepared = prepare(values);
      const filled = await this.fillObserved(prepared.plan, { tag, subject: options.subject, versionId: prepared.resolved.slot.versionId, arm: prepared.resolved.arm }, { tag, artifactId: prepared.resolved.slot.artifactId, versionId: prepared.resolved.slot.versionId, arm: prepared.resolved.arm, model: prepared.resolved.slot.model, ...(prepared.resolved.audienceIds ? {audienceIds: prepared.resolved.audienceIds} : {}), ...(prepared.resolved.runMinute ? {runMinute: prepared.resolved.runMinute} : {}) }, prepared.forced);
      return finish(prepared, filled);
    };
    /** The required names a render would still lack after these values and the registered sources — check it at start-up. */
    const localTags = () => tagOverride ? copyAudienceTags({...this.audienceTags,...tagOverride}) : this.audienceTags;
    // Inside a run, the version the run serves: the arm render() will use, not a fresh assignment.
    const served = () => this.runs.resolveThrough(tag, subject, tagOverride, (runSubject, runTags, split) => this.resolveSlot(tag, runSubject, runTags ? copyAudienceTags({ ...this.audienceTags, ...runTags }) : localTags(), split ?? outsideRun), { entry: true }).resolved;
    const needs = (values: RenderValues = {}): string[] => unsourced({ variables: served().slot.variables, values, registry: this.variables });
    /** AIR-2683: the value of the one branch (`aud_` ids joined by `&`, AND) the slot's pin is in, else `default`. Local only. */
    const bySegment = <T, D = T>(values: Readonly<Record<string, T>> | ReadonlyMap<string, T>, options: { default: D }): T | D => {
      if (typeof options !== "object" || options === null || !Object.prototype.hasOwnProperty.call(options, "default")) throw new TypeError("bySegment needs { default }");
      const branches = segmentBranches<T>(values);
      // What the keys show alone is refused before the slot is placed, whatever it serves (as Python does).
      chooseBySegment(undefined, null, branches, options.default);
      const { segments, segmentIndex, generation = null } = served();
      const chosen = chooseBySegment(segments && Object.fromEntries(Object.entries(segments).map(([key, membership]) => [key, membership.id])), segmentIndex ?? null, branches, options.default);
      const keys = segmentLogKeys(branches);
      if (chosen.reasons.length > 0 && this.bySegmentLogged.first([generation, tag, keys])) this.log({ event: "by_segment_ignored", tag, generation, keys, reasons: chosen.reasons });
      return chosen.value;
    };
    const handle = { render, renderAsync, needs, variables: () => served().slot.variables, bySegment };
    // Not enumerable: a logger, JSON.stringify or a spread must not place the slot.
    return Object.defineProperties(handle, {
      servedSegments: { get: () => Object.freeze([...(served().servedSegments ?? [])]), enumerable: false },
      segments: { get: () => Object.freeze(Object.values(served().segments ?? {}).map((membership) => membership.id).sort()), enumerable: false },
    }) as typeof handle & {
      /** AIR-2683: the segment combination of the rule that served the slot, sorted and frozen (a copy); none when no segment rule served it (the slot's own pin, an overlap, a forced run, or a rule without `segments`). Diagnostic; branch with `bySegment`. */
      readonly servedSegments: readonly string[];
      /** AIR-2683: the slot's segment ids, one per attribute it can read (Unknown included), sorted and frozen; none without a block. */
      readonly segments: readonly string[];
    };
  }

  /** Count a render failure against its selected artifact and audience. */
  private renderObserved<T>(render: () => T, row: { tag: string; artifactId: string; versionId: string; arm: string; model: string; audienceIds?: readonly string[]; runMinute?: string }, forced = false): T {
    try {
      return render();
    } catch (error) {
      if (errorNamed(error, "MissingVariableError") && !forced && !this.runs.renderFailed(row.tag)) this.observeGuarded({ ...row, status: "error", errorClass: "render_missing_variable", latencyMs: 0, usageSource: "unavailable" }, this.nowMs());
      throw error;
    }
  }

  /** Count a variable-source failure against its selected artifact and audience. */
  private async fillObserved(plan: FillPlan, context: { tag: string; subject: string | undefined; versionId: string; arm: string }, row: { tag: string; artifactId: string; versionId: string; arm: string; model: string; audienceIds?: readonly string[]; runMinute?: string }, forced = false): Promise<FilledRender> {
    try {
      return await fillAsync(plan, context, this.variables);
    } catch (error) {
      if (isVariableSourceError(error)) {
        this.log({ event: "variable_source_failed", tag: context.tag, name: error.variable, reason: error.reason });
        if (!forced && !this.runs.renderFailed(row.tag)) this.observeGuarded({ ...row, status: "error", errorClass: "render_missing_variable", latencyMs: 0, usageSource: "unavailable" }, this.nowMs());
      }
      throw error;
    }
  }

  /**
   * A source stricter than the prompt's declaration is said once per slot and name for the life of the process —
   * bounded by declared names; a declaration that later loosens again is not said a second time, by design.
   */
  private sayStricter(tag: string, slot: ManifestSlot, filled: FilledRender): void {
    for (const entry of filled.filled) {
      if (!entry.stricter) continue;
      const key = `${tag}\u0000${entry.name}`;
      if (this.stricterSaid.has(key)) continue;
      this.stricterSaid.add(key);
      this.log({ event: "variable_source_trust_stricter", tag, name: entry.name, declared: slot.variables.find((v) => v.name === entry.name)?.trust ?? null });
    }
  }

  /** A workflow slot's steps in ordinal order, each with its prompt text. `conversationId` is what it is for `prompt`. */
  workflow(tag: string, options: { subject?: string; conversationId?: string } = {}) {
    const fresh = newSubject();
    // Inside a run the workflow slot pins through the run, so every step stays on one arm. Each step keeps its own ref.
    const { resolved } = this.runs.resolveThrough(tag, options.subject ?? fresh, undefined, (subject, runTags, split) => this.resolveSlot(tag, subject, runTags ? copyAudienceTags({ ...this.audienceTags, ...runTags }) : undefined, split ?? { value: typeof options.conversationId === "string" && options.conversationId ? options.conversationId : fresh }), { entry: false });
    // AIR-2227: inside a forced run that forces this slot, the release under test serves its steps (it may be staged).
    const resolver = this.runs.forcedResolverFor(tag) ?? this.resolver();
    const served = resolver.workflow(resolved);
    // Inside any forced run each step's reference is the forced run's, marked: nothing files against it, on any instance.
    const forced = this.runs.currentForced();
    const workflow = forced ? { ...served, steps: served.steps.map((step) => ({ ...step, runRef: this.forcedStepRef(step.runRef, forced) })) } : served;
    /** Render one workflow step with the workflow's variable rules. */
    const row = { tag, artifactId: resolved.slot.artifactId, versionId: resolved.slot.versionId, arm: workflow.arm, model: workflow.model, ...(resolved.audienceIds ? { audienceIds: resolved.audienceIds } : {}), ...(resolved.runMinute ? { runMinute: resolved.runMinute } : {}) };
    const renderStepAsync = async (stepId: string, values: RenderValues = {}): Promise<string> => {
      const step = workflow.steps.find((entry) => entry.stepId === stepId);
      if (!step) throw new Error(`no step ${stepId} on ${tag}`);
      const plan = planFill({ tag: step.stepId, variables: resolved.slot.variables, text: step.text, values, registry: this.variables });
      const filled = await this.fillObserved(plan, { tag: step.stepId, subject: options.subject, versionId: step.versionId, arm: workflow.arm }, row, forced !== undefined);
      const text = this.renderObserved(() => resolver.renderText({ tag: step.stepId, text: step.text, variables: resolved.slot.variables, values: filled.values, fenced: filled.fenced }), row, forced !== undefined);
      this.sayStricter(step.stepId, resolved.slot, filled);
      return text;
    };
    return { ...workflow, renderStepAsync };
  }

  /** AIR-2227: a rendered prompt or step a forced run handed out (its reference carries the mark), or an attribution from one (`forced`). */
  private isForcedTarget(target: { runRef?: unknown; forced?: unknown }): boolean {
    return target.forced === true || (typeof target.runRef === "string" && isForcedRunRef(parseRunRef(target.runRef, this.runRefKeys)));
  }

  /** AIR-2227: a workflow step's reference re-minted under a forced run's id, with the forced mark (the run's own when it cannot be). */
  private forcedStepRef(runRef: string, run: RunSession & { runId: string }): string {
    const facts = parseRunRef(runRef, this.runRefKey);
    if (!facts) return run.runRef;
    const runId = run.runId;
    return mintRunRef({ ...facts, runId, extra: [...(facts.extra ?? []), FORCED_RUN_MARK] }, this.runRefKey);
  }

  /** Open a run, or get the live one named by `resume`. Its slots stay on one version, and it counts once. */
  openRun(input: RunInput = {}): RunSession {
    return this.runs.open(input);
  }

  /** The run this async scope is inside, if any. */
  currentRun(): RunSession | undefined {
    return this.runs.current();
  }

  /** Run `fn` inside a run's scope. A promise it returns holds the scope, so a long tool does not look idle. */
  withRun<T>(run: RunSession, fn: () => T): T {
    return this.runs.withRun(run, fn);
  }

  /** One request as one run: ended here, with the thrown error's class if `fn` rejects. */
  async run<T>(input: RunInput, fn: (run: RunSession) => T | Promise<T>): Promise<T> {
    const run = this.openRun(input);
    try {
      const result = await this.withRun(run, async () => fn(run));
      run.end();
      return result;
    } catch (error) {
      run.end({ errorClass: classifyError(error) });
      throw error;
    }
  }

  /** Content-free measurements for one one-call run, with `toolCalls` and a `step` when the caller has them. */
  report(observation: Observation): void {
    this.observeGuarded(observation, this.nowMs());
  }

  /** A row that cannot be written is logged and dropped: telemetry never replaces what the caller is doing. */
  private observeGuarded(observation: Observation, nowMs: number): void {
    try {
      this.spool.observe(observation, nowMs);
    } catch (error) {
      this.log({ event: "observation_dropped", reason: (error as Error).message });
    }
  }

  /** Observe a provider call without changing its return or error. */
  async observe<T>(rendered: Pick<Rendered, "tag" | "artifactId" | "versionId" | "arm" | "model" | "audienceIds" | "runMinute" | "variantId"> & { step?: string; runRef?: string; forced?: true }, call: () => Promise<T> | T, options: ObserveOptions = {}): Promise<T> {
    // T29: the slot's declared output checks run on the result here, on the host, and only their counts leave. A step's output is not the slot's.
    const declared = rendered.step === undefined ? this.declaredChecksFor(rendered.tag, rendered.arm, rendered.variantId) : [];
    const evaluate: ObserveOptions["evaluate"] | undefined =
      declared.length > 0
        ? (result, usage) => {
            const text = outputTextOf(result);
            if (text === null) return undefined;
            const outcome = evaluateChecks(declared, { text, outputTokens: usage.source === "reported" ? usage.output : null });
            return { passed: outcome.passed, failed: outcome.failed };
          }
        : undefined;
    // Inside a run that pinned this slot, the call folds into the run's counters: one request counts once.
    // AIR-2227: a forced run's render observed outside the run (after it ended, off its scope, or inside a production run) is never counted.
    const forced = this.isForcedTarget(rendered);
    return observeCall(rendered, call, (observation) => void (((!forced || this.runs.currentForced() !== undefined) && this.runs.take(observation)) || (forced ? this.log({ event: "observation_dropped", reason: "forced_run" }) : this.spool.observe(observation, this.nowMs()))), { ...options, ...(evaluate ? { evaluate } : {}), now: () => this.nowMs(), log: (event) => this.log(event) });
  }

  /**
   * T29: run the slot's declared output checks on an output you already have (an app that calls the model without
   * `observe()`, or one that wants the per-check results), and count them on the window. Never throws.
   */
  checks(rendered: Pick<Rendered, "tag" | "artifactId" | "versionId" | "arm" | "model" | "audienceIds" | "runMinute" | "variantId"> & { runRef?: string; forced?: true }, output: unknown, options: { outputTokens?: number | null; record?: boolean } = {}): CheckOutcome {
    const declared = this.declaredChecksFor(rendered.tag, rendered.arm, rendered.variantId);
    const text = typeof output === "string" ? output : outputTextOf(output);
    if (declared.length === 0 || text === null) return { passed: 0, failed: 0, results: [] };
    const outcome = evaluateChecks(declared, { text, outputTokens: options.outputTokens ?? null });
    if (options.record !== false && (outcome.passed > 0 || outcome.failed > 0) && !this.isForcedTarget(rendered)) {
      this.spool.checks({ tag: rendered.tag, artifactId: rendered.artifactId, versionId: rendered.versionId, arm: rendered.arm, model: rendered.model, ...(rendered.audienceIds !== undefined ? {audienceIds:rendered.audienceIds} : {}), runMinute:rendered.runMinute! }, { passed: outcome.passed, failed: outcome.failed }, this.nowMs());
    }
    return outcome;
  }

  /**
   * A servable slot as an arm serves it: the arm's override when it carries one, or (0.4.4) the variant pin the run
   * chose, by `variantId`: a variant serves under arm `none`, so the arm alone cannot tell it from the slot. A run
   * reference carries no variant id, so a reader with only a reference (the `"prompt"` judge) names the version served.
   */
  private slotOn(payload: ManifestPayload, tag: string, arm: string, served: { variantId?: string | undefined; versionId?: string | undefined } = {}): ManifestSlot | undefined {
    const override = servableExperiments(payload).find((experiment) => experiment.tag === tag)?.arms.find((entry) => entry.arm === arm)?.overrides.find((entry) => entry.tag === tag);
    const slot = servableSlots(payload).find((entry) => entry.tag === tag);
    if (served.variantId !== undefined && slot) {
      const rule = Array.isArray(slot.variants) ? slot.variants.find((entry) => entry?.variantId === served.variantId) : undefined;
      if (rule && servableVariantPins(slot).includes(rule.pin)) return rule.pin;
    }
    const base = override ?? slot;
    if (served.versionId === undefined || !slot || base?.versionId === served.versionId) return base;
    return servableVariantPins(slot).find((pin) => pin.versionId === served.versionId) ?? base;
  }

  /** The active manifest's checks for a slot on an arm (the arm's override, or the variant the run chose, when it carries one). */
  private declaredChecksFor(tag: string, arm: string, variantId?: string): NonNullable<ManifestSlot["outputChecks"]> {
    const payload = this.active?.manifest.payload;
    if (!payload) return [];
    return this.slotOn(payload, tag, arm, { variantId })?.outputChecks ?? [];
  }

  // ------------------------------------------------------------------ the direct path's scope

  /** Run `fn` with every instrumented call inside it (across awaits) attributed to `rendered`: the caller placed the text. */
  attribute<T>(rendered: (Pick<Rendered, "tag" | "artifactId" | "versionId" | "arm" | "model" | "inference" | "audienceIds" | "runMinute"> & { runRef?: string; forced?: true }) | (Pick<Rendered, "artifactId" | "versionId" | "model" | "inference"> & { stepId: string; arm?: string; runRef?: string; forced?: true }), fn: () => T): T {
    // A workflow step attributes under the slot tag with its step id in `step`; its arm is the one its run reference
    // carries (the workflow's), unless the caller names one.
    const entry = "runRef" in rendered && rendered.runRef ? parseRunRef(rendered.runRef, this.runRefKeys)?.entries[0] : undefined;
    const tag = "stepId" in rendered ? (entry?.tag ?? rendered.stepId.split("#")[0]!) : rendered.tag;
    const arm = rendered.arm ?? entry?.arm ?? "none";
    const cohort = "audienceIds" in rendered ? rendered : entry;
    return withAttribution({ ...(cohort?.audienceIds ? {audienceIds: cohort.audienceIds} : {}), runMinute: cohort?.runMinute!, artifactId: entry?.artifactId ?? rendered.artifactId, tag, ...("stepId" in rendered ? { step: rendered.stepId } : {}), versionId: rendered.versionId, arm, model: rendered.model, ...(rendered.inference ? { inference: rendered.inference } : {}), ...(this.isForcedTarget(rendered) ? { forced: true as const } : {}) }, fn);
  }

  /** The attribution an enclosing `attribute()` scope set, if any: how an instrumented client with no slot finds its render. */
  currentAttribution(): Attribution | undefined {
    return currentAttribution();
  }

  /** Run active or staged golden sets and record pass counts. */
  async golden(options: { invoke?: GoldenInvoke; tag?: string; staged?: boolean; concurrency?: number } = {}): Promise<GoldenReport[]> {
    const invoke = options.invoke ?? this.options.golden?.invoke;
    if (!invoke) throw new Error("golden(): no model call — pass invoke, or start with golden.invoke");
    if (options.staged) {
      const store = this.store;
      if (!store?.state.staged || !this.stagedManifest) return [];
      const loaded = store.load(store.state.staged, { now: this.nowIso(), root: this.trustedRoot, countersignRoot: this.options.countersignRoot ?? null });
      return this.runGoldenFor(loaded.manifest, loaded.payloads, invoke, options.concurrency ?? this.options.golden?.concurrency, options.tag);
    }
    if (!this.active) return [];
    return this.runGoldenFor(this.active.manifest, this.active.payloads, invoke, options.concurrency ?? this.options.golden?.concurrency, options.tag);
  }

  private async runGoldenFor(manifest: Manifest, payloads: ReadonlyMap<string, Uint8Array>, invoke: GoldenInvoke, concurrency: number | undefined, onlyTag?: string): Promise<GoldenReport[]> {
    const payload = manifest.payload;
    // Every pin a run may serve: slots, their variant pins (0.4.4) and arm overrides.
    const targets = servablePins(payload).filter(({ pin }) => pin.goldenSet && (!onlyTag || pin.tag === onlyTag)).map(({ pin, arm }) => ({ slot: pin, arm }));
    const reports: GoldenReport[] = [];
    // AIR-2227: `invocation.run` forces this release's pin (staged or active), never re-read from the active release.
    const release = { manifest, generation: payload.generation, payloads };
    const resolver = this.resolverOver(release);
    for (const { slot, arm } of targets) {
      const setBytes = payloads.get(slot.goldenSet!.contentHash);
      const text = payloads.get(slot.contentHash);
      if (!setBytes || !text) {
        this.log({ event: "golden_set_unavailable", tag: slot.tag, arm, generation: payload.generation });
        continue;
      }
      const set = parseGoldenSet(setBytes, slot.goldenSet!);
      const openRun = <T>(context: { variables: Readonly<Record<string, string>> }, fn: () => T | Promise<T>) => openForcedRun(this.runs, { release, resolver, forced: new Map([[slot.tag, { slot, arm, bucket: null, runMinute: minuteOf(this.nowMs()) }]]), variables: context.variables }, fn);
      const report = await runGoldenSet({ slot, arm, text: Buffer.from(text).toString("utf8"), set, invoke, openRun, ...(concurrency !== undefined ? { concurrency } : {}), ...(this.options.delimiters ? { delimiters: this.options.delimiters } : {}) });
      // One `goldenPass` per case on the arm's window: the rollout reads pass counts per arm; nothing else leaves the host.
      const outcomeRunMinute = new Date(Math.floor(this.nowMs()/60_000)*60_000).toISOString();
      for (const result of report.results) this.spool.outcomes({ tag: slot.tag, artifactId: slot.artifactId, versionId: slot.versionId, arm, model: slot.model, outcomeRunMinute }, { goldenPass: result.ok }, this.nowMs());
      this.log({ event: "golden_set_run", generation: payload.generation, tag: slot.tag, arm, setId: set.setId, cases: report.cases, passed: report.passed, minPassBps: report.minPassBps, repeats: report.repeats, met: report.meetsThreshold });
      reports.push(report);
    }
    this.lastGolden = { generation: payload.generation, met: goldenReportsMeet(reports), reports: reports.map((r) => ({ tag: r.tag, arm: r.arm, cases: r.cases, passed: r.passed, minPassBps: r.minPassBps, repeats: r.repeats })) };
    return reports;
  }

  /**
   * @internal AIR-2227, `testing(ap).run` only (`@airprompter/agent-sdk/testing`): a run forced to these versions, each
   * pinned for its slot by the staged release, else the active one (the slot, a variant pin or an arm override).
   */
  [FORCED_RUN]: ForcedRunDoor = async (options, fn) => {
    const staged = this.store?.state.staged && this.stagedManifest ? this.store.load(this.store.state.staged, { now: this.nowIso(), root: this.trustedRoot, countersignRoot: this.options.countersignRoot ?? null }) : null;
    const entries = Object.entries(options.force);
    for (const release of [staged, this.active]) {
      const forced = release ? entries.map(([tag, versionId]) => [tag, forcedResolved(release.manifest.payload, tag, versionId, this.nowMs())] as const) : [];
      if (release && forced.every(([, resolved]) => resolved)) return openForcedRun(this.runs, { release, resolver: this.resolverOver(release), forced: new Map(forced.map(([tag, resolved]) => [tag, resolved!])), ...(options.variables ? { variables: options.variables } : {}) }, fn);
    }
    const [tag, versionId] = entries.find(([slot, version]) => ![staged, this.active].some((release) => release && forcedResolved(release.manifest.payload, slot, version, 0))) ?? entries[0] ?? ["", ""];
    throw new ForceVersionUnknownError(tag, versionId);
  };

  /** @internal AIR-2227: the release a forced run's reference was served from (a golden case's, or `testing(ap).run`'s), else null: what a judge grades it against. */
  private forcedReleaseOf(runRef: string): LoadedRelease | null {
    return this.runs.forcedReleaseOf(runRef) ?? null;
  }

  /** AIR-2227: a forced run's reference, by its mark (every reference a forced run hands out carries it): nothing files against it. */
  private isForcedRun(runRef: string): boolean {
    return isForcedRunRef(parseRunRef(runRef, this.runRefKeys));
  }

  /** A resolver over a release this host is not serving (one under test), with this agent's keys, clock and tags. */
  private resolverOver(release: LoadedRelease): ReleaseResolver {
    return new ReleaseResolver({ release, runRefKey: this.runRefKey, agentId: this.options.agentId, target: this.options.target, instanceId: this.ownInstanceId, nowMs: () => this.nowMs(), tags: () => this.audienceTags, ...(this.options.delimiters ? { delimiters: this.options.delimiters } : {}), onVariantRulesOverlap: (tag) => this.logVariantRulesOverlap(release.generation, tag) });
  }

  /**
   * 0.4.8: a release whose rules on one slot overlap (a writer's bug) is served the slot's own pin; say so once per
   * distinct `{ tag, generation }`, not once per run (`OnceLog`, capped).
   */
  private logVariantRulesOverlap(generation: number, tag: string): void {
    if (this.onceLogged.first([generation, tag])) this.log({ event: "variant_rules_overlap", tag, generation });
  }

  /**
   * T34: a rubric on the customer's own model, reporting only the score. `rubric` is one of:
   * - a criteria list: 1 to 7 strings of 1 to 300 UTF-16 code units, not blank, without control or format characters,
   *   graded in order with the protection lens after them (`rubricFromList`; a list out of bounds rejects);
   * - a `JudgeRubric` (`{ name, criteria, protection? }`), graded exactly as given: no protection lens unless it carries
   *   `protection`;
   * - a template, `"protection"` or `"helpfulness"`;
   * - `"prompt"`: the list items under the `## Success criteria` heading of the prompt the run rendered (a forced or
   *   golden run's: the version under test's), markers stripped, at most 7 of at most 300 UTF-16 code units each (more
   *   is cut, not refused), with the protection lens after them. It grades each arm against its own prompt's criteria,
   *   so to compare arms pass one fixed list.
   * `invoke` receives the judge prompt and returns the reply. Grade one finished run: its `runRef` and its final answer,
   * once. The score (share of resolved task criteria that passed) lands as `judgeScore` on the run's arm window, a failed
   * protection criterion as `flagged` (a forced or golden run's reference files nothing: the result is still returned);
   * the output, the rubric text and the reply never reach the spool. An unknown rubric name, or a list out of bounds,
   * rejects with `TypeError` before the model is asked.
   */
  async judge(runRef: string, output: string, rubric: readonly string[] | JudgeRubric | "protection" | "helpfulness" | "prompt", invoke: (prompt: string) => Promise<string>): Promise<JudgeResult> {
    const resolved = Array.isArray(rubric) ? rubricFromList(rubric) : typeof rubric === "object" && rubric !== null ? (rubric as JudgeRubric) : rubric === "prompt" ? this.promptRubricFor(runRef) : typeof rubric === "string" && Object.hasOwn(JUDGE_RUBRICS, rubric) ? JUDGE_RUBRICS[rubric as "protection" | "helpfulness"] : undefined;
    if (!resolved) throw new TypeError(`judge: unknown rubric ${typeof rubric === "string" ? JSON.stringify(rubric) : "(not a string)"}: pass a criteria list, a JudgeRubric, or "protection", "helpfulness" or "prompt"`);
    const reply = await invoke(judgePrompt(resolved, output));
    const result = parseJudgeReply(reply, resolved);
    const forced = this.isForcedRun(runRef);
    const filed = !forced && this.feedback(runRef, judgeSignalsOf(result));
    this.log({ event: "judged", rubric: resolved.name, criteria: resolved.criteria.length, score: result.score, flagged: result.flagged, filed, ...(forced ? { notFiled: "forced_run" } : {}) });
    return result;
  }

  /**
   * The criteria of the `## Success criteria` section of the prompt the run rendered: a forced run's from its release
   * under test, else the active release's. A forced run whose release under test is no longer held (evicted from the
   * bounded registry) has no criteria, never the active release's, logged as `judge_prompt_unavailable`.
   */
  private promptRubricFor(runRef: string): JudgeRubric {
    const entry = parseRunRef(runRef, this.runRefKeys)?.entries[0];
    const forcedRelease = this.forcedReleaseOf(runRef);
    if (!forcedRelease && this.isForcedRun(runRef)) this.log({ event: "judge_prompt_unavailable", reason: "forced_release_gone" });
    const release = forcedRelease ?? (this.isForcedRun(runRef) ? null : this.active);
    const payload = release?.manifest.payload;
    const slot = entry && payload ? this.slotOn(payload, entry.tag, entry.arm, { versionId: entry.versionId }) : undefined;
    const text = slot ? release?.payloads.get(slot.contentHash) : undefined;
    const criteria = text ? rubricFromPrompt(Buffer.from(text).toString("utf8")) : [];
    return { name: "prompt", criteria, protection: [...JUDGE_RUBRICS.protection.criteria] };
  }

  /**
   * File bounded quality signals against a run. With no `slot`, they file once per entry of the reference, each on
   * that entry's own version, arm and minute; with `slot`, on that entry only, and false when the run did not use it.
   * `options.model` names the provider model that actually answered when it overrode the slot, so on a reference with
   * several entries it needs `slot`. `RunRating` is how an end user rates a run, `{ thumbs: "up" }` or `"down"`; any other
   * catalogue signal rides in the same record. A star `rating`, a value out of range, or free text is refused and logged
   * by name only, never by value.
   */
  feedback(runRef: string, signals: RunRating & { rating?: never } & Record<string, unknown>, options: { model?: string; slot?: string } = {}): boolean {
    if (typeof runRef !== "string") return false;
    const facts = parseRunRef(runRef, this.runRefKeys);
    const all = facts?.entries;
    if (!all || all.length === 0) return false;
    // AIR-2227: a forced (golden or `testing(ap).run`) run is not a run: nothing files against it, on any instance.
    if (isForcedRunRef(facts)) return void this.log({ event: "feedback_rejected", rejected: { runRef: "forced_run" } }), false;
    const entries = options.slot === undefined ? all : all.filter((entry) => entry.tag === options.slot);
    if (entries.length === 0) return false;
    if (options.model !== undefined && (typeof options.model !== "string" || options.model.length < 1 || options.model.length > 128 || /[\u0000-\u001f\u007f]/u.test(options.model))) {
      this.log({ event: "feedback_rejected", rejected: { model: "invalid_model" } });
      return false;
    }
    if (options.model !== undefined && entries.length > 1) {
      this.log({ event: "feedback_rejected", rejected: { model: "slot_required" } });
      return false;
    }
    const normalized = normalizeFeedback(signals);
    if (Object.keys(normalized.rejected).length) this.log({ event: "feedback_rejected", rejected: normalized.rejected });
    if (!normalized.accepted) return false;
    // Feedback rides on each run window: same dimension set, no extra count (the run was already counted).
    for (const facts of entries) this.spool.outcomes({ tag: facts.tag, artifactId: facts.artifactId, versionId: facts.versionId, arm: facts.arm, model: options.model ?? facts.model, ...(facts.audienceIds ? {audienceIds: facts.audienceIds} : {}), outcomeRunMinute: facts.runMinute }, normalized.outcomes, this.nowMs());
    return true;
  }

  /**
   * Count a run whose prompt rendered in an earlier, separate invocation (`render()` outside a run, which writes no
   * row), with what its model step returned: one run row, `count` 1, on the slot, version, arm and audience the
   * reference carries, never on whatever release this process now holds. This call is the run's only count, so call
   * it once per reference, with or without usage; a reference from `ap.run` / `openRun` is counted by its session and
   * must not come here. False, with nothing written, for a reference that does not verify under this agent's keys, a
   * `slot` it does not name, several entries and no `slot`, or a value out of range. Never throws.
   */
  reportRun(runRef: string, report: RunReport = {}): boolean {
    const refuse = (reason: string): false => {
      this.log({ event: "run_report_rejected", reason });
      return false;
    };
    if (typeof runRef !== "string" || report === null || typeof report !== "object") return refuse("invalid_input");
    const facts = parseRunRef(runRef, this.runRefKeys);
    const all = facts?.entries;
    if (!all || all.length === 0) return refuse("run_ref_invalid");
    if (isForcedRunRef(facts)) return refuse("forced_run"); // AIR-2227: a forced run is never counted
    const entries = report.slot === undefined ? all : all.filter((entry) => entry.tag === report.slot);
    if (entries.length === 0) return refuse("slot_not_in_run");
    // Usage belongs to one model step, and one step ran one slot: it is never split across a reference's entries.
    if (entries.length > 1) return refuse("slot_required");
    const entry = entries[0]!;
    const model: unknown = report.model ?? entry.model;
    if (typeof model !== "string" || model.length < 1 || model.length > 128 || /[\u0000-\u001f\u007f]/u.test(model)) return refuse("invalid_model");
    const isCount = (value: unknown): boolean => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
    for (const name of ["inputTokens", "cachedInputTokens", "outputTokens"] as const) if (report[name] !== undefined && !isCount(report[name])) return refuse(`invalid_${name}`);
    if (report.latencyMs !== undefined && !(typeof report.latencyMs === "number" && Number.isFinite(report.latencyMs) && report.latencyMs >= 0)) return refuse("invalid_latencyMs");
    const cached = report.cachedInputTokens ?? 0;
    if (report.inputTokens !== undefined && cached > report.inputTokens) return refuse("invalid_cachedInputTokens");
    // `reported` needs both sides: half a usage would read as a cheap run on the gate's tokens per run.
    const reported = report.inputTokens !== undefined && report.outputTokens !== undefined;
    const failed = report.error !== undefined && report.error !== null && report.error !== false && report.error !== "";
    const errorClass: ErrorClass | null = !failed ? null : typeof report.error === "string" && (ERROR_CLASSES as readonly string[]).includes(report.error) ? (report.error as ErrorClass) : classifyError(typeof report.error === "string" ? { message: report.error } : report.error);
    const nowMs = this.nowMs();
    try {
      this.spool.observe(
        {
          tag: entry.tag,
          artifactId: entry.artifactId,
          versionId: entry.versionId,
          arm: entry.arm,
          model,
          ...(entry.audienceIds ? { audienceIds: entry.audienceIds } : {}),
          runMinute: entry.runMinute,
          status: errorClass ? "error" : "ok",
          errorClass,
          // The reference keeps its render minute and no finer time, so with no measured duration this is an upper bound.
          latencyMs: report.latencyMs ?? Math.max(0, nowMs - Date.parse(entry.runMinute)),
          ...(reported ? { tokens: { input: report.inputTokens! - cached, cachedInput: cached, output: report.outputTokens! } } : {}),
          usageSource: reported ? "reported" : "unavailable",
        },
        nowMs,
      );
    } catch (error) {
      this.log({ event: "observation_dropped", reason: (error as Error).message });
      return false;
    }
    return true;
  }

  /** Why a run got the versions it did: the reference's entries, or null when it does not verify. Reads no release, writes nothing. */
  explain(runRef: string): readonly RunRefEntry[] | null {
    if (typeof runRef !== "string") return null;
    return parseRunRef(runRef, this.runRefKeys)?.entries ?? null;
  }

  /** S14: the in-process healthz — the rules on `Healthz`, over this process's own status. Never throws. */
  healthz(): Healthz {
    return healthzOf(this.status(), { spoolBudgetBytes: this.sink.depth ? (this.options.telemetry?.spoolBudgetBytes ?? HOST_SPOOL_BUDGET_BYTES) : null, nowMs: this.nowMs() });
  }

  /**
   * S14: a request handler for Node's `http` (or any framework with `(req, res)`): `GET /healthz` → 200 with the
   * document. Mount it where your probes look; nothing else is served.
   */
  healthzHandler(): (request: { method?: string }, response: { writeHead(status: number, headers: Record<string, string>): unknown; end(body?: string): unknown }) => void {
    return (request, response) => {
      if (request.method && request.method !== "GET" && request.method !== "HEAD") {
        response.writeHead(405, { allow: "GET, HEAD" });
        response.end();
        return;
      }
      const answer = healthzResponse(this.healthz());
      response.writeHead(answer.status, answer.headers);
      response.end(request.method === "HEAD" ? undefined : answer.body);
    };
  }

  /**
   * Per slot and arm of the active release: the required variables neither a literal nor a source fills, so the
   * call site must. Declarations only — a required variable is needed whether or not the text uses it — so no
   * payload is read; `status()` stays cheap for a probe. Every arm override for a tag counts, since a subject may
   * land on any arm.
   */
  private variablesStatus(): AgentStatus["variables"] {
    const sources = this.variables.names();
    const payload = this.active?.manifest.payload;
    if (!payload) return { sources, unsourced: [] };
    const seen = new Map<string, { tag: string; arm: string; names: string[] }>();
    // A slot's variant pins serve under arm `none` beside the slot: their names merge under one entry.
    const consider = (slot: ManifestSlot, arm: string) => {
      const names = unsourced({ variables: slot.variables, values: {}, registry: this.variables });
      if (names.length === 0) return;
      const key = `${slot.tag}\u0000${arm}`;
      const merged = [...new Set([...(seen.get(key)?.names ?? []), ...names])];
      seen.set(key, { tag: slot.tag, arm, names: merged });
    };
    for (const { pin, arm } of servablePins(payload)) consider(pin, arm);
    return { sources, unsourced: [...seen.values()].sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : a.arm < b.arm ? -1 : 1)) };
  }

  status(): AgentStatus {
    const state = this.store?.state ?? null;
    const manifest = this.active?.manifest.payload;
    const leaseExpiresAt = this.leaseExpiresAt();
    const depth = this.sink.depth?.() ?? { segments: 0, bytes: 0 };
    // S9/S16: every experiment's plan as this host walks it — per slot, each on its own clock and retreat.
    const ramps: AgentRampStatus[] = manifest
      ? servableExperiments(manifest).map((experiment) => {
          const arms = this.resolver().arms(experiment);
          const plan = experiment.ramp ?? [];
          const held = this.resolver().rampStep(experiment);
          // The next step only when this host walks the plan at all.
          const next = experiment.autoAdvance === false || this.autoAdvanceMode === "off" ? null : (plan[held.step + 1] ?? null);
          return { experimentId: experiment.experimentId, tag: experiment.tag, weightBps: arms ? arms.map((arm) => arm.weightBps) : held.weightBps, arms: experiment.arms.map((arm) => arm.arm), step: held.step, nextStepAt: next ? next.notBefore : null, plan: plan.map((entry) => ({ notBefore: entry.notBefore, weightBps: [...entry.weightBps] })), holdGated: experiment.holdGated === true };
        })
      : [];
    return {
      instanceId: this.ownInstanceId,
      generation: this.active?.generation ?? 0,
      stagedGeneration: this.stagedManifest?.payload.generation ?? null,
      applyState: this.stagedManifest ? "awaiting_unlock" : this.lastRefusal ? "refused" : this.source === "vendored_bundle" ? "vendored_fallback" : "active",
      lastRefusal: this.lastRefusal,
      rootRefusal: this.rootRefusal ? { ...this.rootRefusal } : null,
      rootDaysLeft: rootDaysLeft(this.trustedRoot, this.nowIso()),
      graceDaysLeft: this.graceDaysLeft(this.nowIso()),
      storageProtection: this.store?.storageProtection ?? "custom",
      signingKeyId: this.active?.signingKeyId ?? null,
      leaseExpiresAt,
      leaseExpired: leaseExpiresAt ? instant(leaseExpiresAt) <= this.nowMs() : false,
      lastContactAt: this.lastContactMs === null ? null : new Date(this.lastContactMs).toISOString(),
      forcedDowngrade: state?.forcedDowngrade === true,
      disabled: this.disabledNow(),
      ramp: ramps[0] ?? null,
      ramps,
      unlockRequests: this.openUnlockRequests(manifest ?? this.stagedManifest?.payload ?? null).map((d) => ({ releaseDigest: d.releaseDigest, requestedBy: d.requestedBy, requestedAt: d.requestedAt, expiresAt: d.expiresAt, ...(d.note !== undefined ? { note: d.note } : {}) })),
      applyPolicy: this.effectiveApplyPolicy(),
      window: (() => {
        const governing = this.windowInForce(this.stagedManifest ?? this.active?.manifest ?? null);
        if (!governing) return null;
        const state = windowState(governing.window, this.nowMs());
        return { source: governing.source, open: state.open, opensAt: new Date(state.opensAtMs).toISOString(), closesAt: new Date(state.closesAtMs).toISOString() };
      })(),
      heartbeat: { lastAt: this.lastHeartbeatMs === null ? null : new Date(this.lastHeartbeatMs).toISOString(), nextAt: this.nextHeartbeatMs === null || !this.heartbeatTimer ? null : new Date(this.nextHeartbeatMs).toISOString(), intervalSeconds: this.heartbeatIntervalSeconds, lastRefusal: this.lastHeartbeatRefusal, consecutiveFailures: this.heartbeatFailures, keyRefused: this.heartbeatKeyRefused },
      spool: { depthSegments: depth.segments, depthBytes: depth.bytes },
      source: this.source,
      telemetry: this.telemetryPlacement(),
      lastSyncAt: this.lastSyncMs === null ? null : new Date(this.lastSyncMs).toISOString(),
      golden: this.lastGolden,
      variables: this.variablesStatus(),
      upload: this.uploader?.status() ?? null,
      lastSyncOutcome: this.lastSyncOutcome,
      consecutiveSyncFailures: this.consecutiveSyncFailures,
      nextSyncAt: this.nextSyncMs === null || !this.timer ? null : new Date(this.nextSyncMs).toISOString(),
      ...(this.options.datastore ? { datastore: this.datastoreStatus ?? { region: this.options.datastore.region ?? null, lastHydrateAt: null, lastOutcome: null, newestGeneration: 0, rowsFrom: null, rollback: null } } : {}),
    };
  }

  get generation(): number {
    return this.active?.generation ?? 0;
  }

  get manifest(): Manifest | null {
    return this.active?.manifest ?? null;
  }

  get trustedRootKeyIds(): string[] {
    return Object.keys(this.trustedRoot.signed.keys);
  }

  private stopped = false;

  /** Stop timers and uploads, and close the spool. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.windowTimer) clearTimeout(this.windowTimer);
    this.windowTimer = null;
    if (this.spoolTimer) clearInterval(this.spoolTimer);
    this.spoolTimer = null;
    if (this.datastoreTimer) clearInterval(this.datastoreTimer);
    this.datastoreTimer = null;
    if (this.datastoreRetryTimer) clearTimeout(this.datastoreRetryTimer);
    this.datastoreRetryTimer = null;
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = null;
    // AIR-2261: one bound from here covers the waits and the last pass; at it every request in flight is aborted.
    const telemetry = this.options.telemetry;
    const boundMs = telemetry?.upload === false ? 0 : (telemetry?.stopUploadTimeoutMs ?? 2000);
    let boundTimer: ReturnType<typeof setTimeout> | null = null;
    const atBound =
      boundMs > 0
        ? new Promise<"bound">((resolve) => {
            boundTimer = setTimeout(() => {
              this.closing.abort();
              this.log({ event: "stop_upload_bounded", boundMs });
              resolve("bound");
            }, boundMs);
          })
        : null;
    const wait = (p: Promise<unknown> | null) => (p ? (atBound ? Promise.race([p, atBound]) : p) : undefined);
    let uploader: SpoolUploader | null = null;
    try {
      await wait(this.heartbeating);
      await wait(this.syncing);
      await wait(this.placing);
      // The uploader first: a pass in flight cannot see a segment closed after it began. The bound aborts its POST.
      uploader = this.uploader;
      if (uploader) await wait(uploader.stop({ signal: this.closing.signal }));
      // an observation settled by an instrumented client's stream helper lands a few microtasks after the customer's own
      // await; one turn of the event loop lets everything in flight reach the spool before the windows close.
      await new Promise<void>((resolve) => setImmediate(resolve));
      this.runs.endAll();
      this.spool.closeWindows(this.nowMs());
      if (atBound && !this.closing.signal.aborted) await this.lastUpload(uploader, atBound);
    } finally {
      if (boundTimer) clearTimeout(boundTimer);
    }
    // AIR-2677: what stop() could not send stays spooled; say so. Never throws.
    let left = 0;
    try {
      left = uploader?.depth().segments ?? 0;
    } catch {
      /* unlistable: counts none */
    }
    if (left > 0) this.log({ event: "stop_upload_left", segments: left });
  }

  /** AIR-2261/AIR-2677: the uploader's drain at `stop()`, until the bound. Never throws. */
  private async lastUpload(uploader: SpoolUploader | null, atBound: Promise<"bound">): Promise<void> {
    const signal = this.closing.signal;
    let pass: Promise<boolean> | null = null;
    // A directory sink with no uploader of its own (a daemon's folder, or an on_invoke host's) is not this process's to ship.
    if (uploader) pass = uploader.drain({ signal }).then((r) => r.held);
    else if (!this.directorySink && this.client && typeof this.sink.drain === "function") pass = (this.stopFlush = this.flushOnce({ signal })).then((r) => r.status === "held");
    if (!pass) return;
    if ((await Promise.race([pass.catch(() => true), atBound])) === true) this.log({ event: "stop_upload_held" });
  }

  /** The runtime's own random id — this process's, fresh at every start (S6); never a hostname, never the store's. */
  get instanceId(): string {
    return this.ownInstanceId;
  }

  /** S6: the store's id (store.json), shared by every process on the host. */
  get storeInstanceId(): string | null {
    return this.store?.instanceId ?? null;
  }

  static thumbprint(jwk: P256PublicJwk): string {
    return keyThumbprint(jwk);
  }

  /** The memory sink's rows on serverless hosts (the host's uploader takes them at invocation end); a `dropped` row closes an over-budget invocation. */
  drainMemorySink(): unknown[] {
    return this.sink.drain?.(this.nowMs()) ?? [];
  }

  static newInstanceId(): string {
    return `i-${randomBytes(12).toString("base64url")}`;
  }

  refusalRow(row: Omit<RefusalRow, "type" | "v" | "instanceId">): void {
    this.spool.refusal(row, this.nowMs());
  }
}

/**
 * `protocol/daemon.md` › What an SDK does: the folder this process writes — `telemetry.spoolDir`, else
 * `AIRPROMPTER_SPOOL_DIR`, else a live daemon's published `spoolDir`, else `<storeDir>/spool/telemetry`.
 */
function spoolPlacement(options: StartOptions, storeDir: string, nowMs: number): { dir: string; from: SpoolDirSource; discovery: DiscoveryResult | null } {
  const discovery = readDaemonDiscovery(options.fs ?? nodeFs, storeDir, { agentId: options.agentId, target: options.target, organizationId: options.organizationId, nowMs });
  const explicit = options.telemetry?.spoolDir;
  if (explicit) return { dir: resolvePath(explicit), from: "option", discovery };
  const env = process.env[SPOOL_DIR_ENV];
  if (env) return { dir: resolvePath(env), from: "env", discovery };
  if (discovery.live) return { dir: resolvePath(discovery.discovery.spoolDir), from: "daemon", discovery };
  return { dir: join(storeDir, "spool", "telemetry"), from: "default", discovery };
}

/** Two folders are one when they resolve to the same real path (a symlinked volume); a path that cannot be resolved compares as written. */
function samePath(a: string, b: string): boolean {
  const real = (path: string) => {
    try {
      return realpathSync(path);
    } catch {
      return resolvePath(path);
    }
  };
  return resolvePath(a) === resolvePath(b) || real(a) === real(b);
}

const HOSTED_ROOT_URLS: Readonly<Partial<Record<HostedEnvironment, string>>> = { dev: "https://api.airprompter.dev/roots/dev/root.json", prod: "https://api.airprompter.com/roots/prod/root.json" };

/** Where the root document is read (see `sync.rootUrl`); only ever where to look, never what is trusted. */
function rootUrlFor(options: StartOptions): { url: string | null; defaultFor?: HostedEnvironment; missing?: string } {
  if (options.sync?.rootUrl) return { url: options.sync.rootUrl };
  if (!("pinned" in options.root) || !options.apiKey || options.sync?.mode === "offline") return { url: null };
  const environment = options.root.hostedEnvironment ?? "prod";
  const named = hostedEnvironmentOfRoot(options.root.pinned);
  const url = named === environment ? HOSTED_ROOT_URLS[named] : undefined;
  if (url) return { url, defaultFor: environment };
  if (named !== null) throw new AgentStartError("invalid_options", `root.pinned is AirPrompter's ${named} root, but root.hostedEnvironment is "${environment}"${options.root.hostedEnvironment === undefined ? " (the default)" : ""}. Add hostedEnvironment: "${named}" to root, or pin the ${environment} root.`);
  const base = options.baseUrl?.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, "$1").replace(/\/+$/, "");
  const service = base ? ` For the service at ${base} that is usually ${base}/roots/${environment}/root.json.` : "";
  const missing = `root.pinned is not one of AirPrompter's hosted roots, so the SDK cannot know where its root document is, and without it this runtime cannot learn the keys that sign your releases. Add sync: { rootUrl: "https://<your service>/roots/${environment}/root.json" }, the root document of the service that signs them.${service}`;
  if (options.vendoredBundle || options.datastore) return { url: null, missing: `${missing} Until then only the keys this host's bundle or datastore carries verify: a release signed after a key rotation is refused.` };
  throw new AgentStartError("invalid_options", missing);
}

function defaultStateDir(): string {
  const home = process.env.HOME ?? process.env.USERPROFILE ?? ".";
  if (process.env.XDG_STATE_HOME) return process.env.XDG_STATE_HOME;
  if (process.platform === "darwin") return join(home, "Library", "Application Support");
  if (process.platform === "win32") return process.env.LOCALAPPDATA ?? join(home, "AppData", "Local");
  return join(home, ".local", "state");
}

/** T34: whether any slot (its variant pins, or an arm override) of a manifest carries a golden set. */
function manifestHasGolden(manifest: Manifest): boolean {
  const payload = manifest.payload;
  return servablePins(payload).some(({ pin }) => !!pin.goldenSet);
}
