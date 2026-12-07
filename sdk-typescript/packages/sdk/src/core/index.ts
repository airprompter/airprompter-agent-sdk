/**
 * The core layer's barrel, what the layers above import (the subpath `@airprompter/agent-sdk/core` is the curated `./public.ts`): the pure half of the SDK: the protocol
 * (types, trust chain, canonical JSON, arm assignment and the ramp walk),
 * rendering, output checks, golden sets, the judge, bundle reading, the
 * telemetry row schemas, the control-plane HTTP client, the port
 * interfaces and their Node adapters. No module here opens a file, a
 * socket or a timer at import time, and nothing here imports another
 * layer: `sync`, `runtime` and `telemetry` all build on this one and never
 * on each other (`scripts/lint-imports.mjs` pins the direction).
 *
 * @example
 * ```ts
 * import { BundleRelease, trustedRootFromPinnedKey } from "@airprompter/agent-sdk/core";
 *
 * const root = trustedRootFromPinnedKey({ purpose: "platform", environment: "prod", pinnedRoot: PINNED_ROOT_JWK });
 * const loaded = BundleRelease.load({ bundle, root, scope, now: new Date().toISOString() });
 * if (!loaded.ok) throw new Error(`bundle refused: ${loaded.reason}`); // the same chain as OTA: signatures, scope, expiry, every payload hash
 * const release = loaded.release.current(); // what `ReleaseResolver` (`@airprompter/agent-sdk/runtime`) renders and assigns over
 * ```
 */

export { PROTOCOL_VERSION, SDK_VERSION } from "./protocol/version.js";
export { SUPPORTED_CAPABILITIES } from "./protocol/capabilities.js";
export type * from "./protocol/types.js";
export { DIRECTIVE_KINDS, AGENT_ID, TARGET_SLUG, experimentConflict } from "./protocol/types.js";
export { errorNamed } from "./protocol/errors.js";
export type { FsPort, FsFailure, FsOpenFlags, ClockPort, FetchPort } from "./protocol/ports.js";
export { fsFailureCode } from "./protocol/ports.js";
export { nodeFs, systemClock } from "./ports/node.js";
export { canonicalJson, canonicalBytes, sha256Prefixed, CanonicalJsonError } from "./protocol/canonicalJson.js";
export { assignArm, subjectHash, bucketFromHash, armForBucket, validateArms, validateRamp, rampWeightsAt, effectiveArms, isAssignmentError, orderedSteps, capabilitiesImplemented, servableExperiments, servableOverrides, frozenExperiment, servableSlots, servablePins, servableVariantPins, resolveVariant, AssignmentError, StepError, ASSIGNMENT_MODULUS, RAMP_MIN_STEP_MS, RAMP_MAX_STEPS, VARIANT_LIMITS, VARIANT_ID, DEFAULT_VARIANT } from "./protocol/assignment.js";
export { liveRampStep, heldRampStep, parseRolloutHolds, newerHoldObservation, datastoreHoldObservation } from "./protocol/liveRampStep.js";
export type { AutoAdvance, HeldRampStep } from "./protocol/liveRampStep.js";
export { keyThumbprint, publicJwkOf, signBytes, verifyBytes, trustedRootFromPinnedKey, verifyRootMetadata, verifyManifest, verifyDisablesManifest, protocolLineRefusal, verifyHeldRoot, rootDaysLeft, heldGraceDaysLeft, isExpiryRefusal, rootExpiryFor, EXPIRY_WARNING_DAYS, HELD_ROOT_GRACE_DAYS, referencedPayloads, slotHashes, optionalPayloads, carriedPayloads, releaseDigest, releaseDigestInput, slotDigestInput, instant } from "./protocol/trust.js";
export type { RootExpiry, Verdict, VerifyManifestInput } from "./protocol/trust.js";
export { HOSTED_ROOTS, hostedEnvironmentOfRoot } from "./protocol/hostedRoots.js";
export type { AssignmentRefusal, ResolvedVariant } from "./protocol/assignment.js";
export type { CanonicalJsonRefusal } from "./protocol/canonicalJson.js";

export { renderTemplate, placeholdersOf, defaultOf, xmlDelimiters, MissingVariableError, UnknownVariableError } from "./render/template.js";
export type { Delimiters, RenderInput } from "./render/template.js";
export { FORCED_RUN_MARK, isForcedRunRef, mintRunRef, newRunId, parseRunRef, runRefKeyFrom, RUN_REF_MAX_ENTRIES, RUN_REF_MAX_TOKEN_LENGTH, RUN_REF_READ_MAX_ENTRIES, RUN_REF_READ_MAX_TOKEN_LENGTH } from "./render/runRef.js";
export type { RunRefEntry, RunRefFacts } from "./render/runRef.js";

export { CHECK_BOUNDS, checkRefusal, checksRefusals, patternRefusal, validateJsonSchema, valueAtPath, evaluateCheck, evaluateChecks, projectChecks, outputTextOf, estimateTokens, type DeclaredCheck, type CheckResult, type CheckOutcome } from "./checks/index.js";
export { parseGoldenSet, runGoldenSet, goldenReportsMeet, goldenRepeatsOf, passBpsOf, GoldenSetError, GOLDEN_SET_FORMAT, GOLDEN_SET_VERSION, type GoldenSet, type GoldenCase, type GoldenInvoke, type GoldenInvocation, type GoldenReport, type GoldenCaseResult } from "./golden/index.js";
export { JUDGE_RUBRICS, PROTECTION_CRITERIA, judgePrompt, parseJudgeReply, rubricFromList, rubricFromPrompt, judgeSignalsOf, type JudgeRubric, type JudgeResult } from "./judge/index.js";

export { createPlaintextBundle, createEncryptedBundle, openBundle, bundlePayloadBytes, distributionKeyId, BundleError, APBUNDLE_INFO } from "./bundle/apbundle.js";
export type { DistributionKey } from "./bundle/apbundle.js";
export { generateX25519KeyPair, x25519PrivateKeyFromRaw, x25519PublicKeyFromRaw } from "./bundle/hpke.js";
export { BundleRelease } from "./release/bundleRelease.js";
export type { ReleaseReader, ReleaseSlot, LoadedRelease } from "./release/reader.js";
export type { BundleReleaseInput, BundleReleaseRefusal } from "./release/bundleRelease.js";
export { diffReleases } from "./release/diff.js";
export type { ReleaseSlotDiff, ReleaseSnapshot, SlotReleaseChange, SlotReleaseState } from "./release/diff.js";

export { SyncClient, holdsHeader } from "./control/client.js";
export type { ControlPlaneRefusal, FetchLike, ManifestFetch, SyncClientOptions } from "./control/client.js";

export { LATENCY_BUCKET_EDGES_MS, STEP_BOUNDS, SLOT_TAG, WINDOW_STATUSES, STEP_STATUSES, USAGE_SOURCES, ERROR_CLASSES, countOf, latencyBucketIndex, minuteOf, epochMinute, stepName, validStepName } from "./telemetry/rows.js";
export type { Observation, RunDimensions, RunTotals, StepTotals, TokenMoments, TokenTotals, UsageSource, WindowRow, StepRow, RefusalRow, DroppedRow, SpoolRow, ErrorClass } from "./telemetry/rows.js";
export type { UploadSink, UploadSegment, UploadOutcome } from "./telemetry/uploadSink.js";
export { normalizeFeedback, outcomeTotalsFit, BOOLEAN_SIGNALS, UNIT_SIGNALS, COUNT_SIGNALS, RUNTIME_SIGNALS, CATALOGUE, OUTCOME_NAME, type NormalizedFeedback, type FeedbackRejection, type RunRating } from "./telemetry/feedback.js";

// Audience primitives live with assignment; never export observed values.
export { AUDIENCE_LIMITS, validAudienceKey, validAudienceLabel, validAudienceIds, validAudienceSelector, matchesAudience, copyAudienceTags, validAudienceManifest, capturedAudienceIds, readSegments, measureSegments, runAudienceIds } from "./protocol/assignment.js";
export type { AudienceCondition, AudienceSelector, AudienceSnapshot, AudienceObservation, ManifestSegments, SealedSegments, SegmentMembership } from "./protocol/assignment.js";
// AIR-2683: `bySegment`, for the prompt handle (internal: not on `/core`).
export { bySegment, segmentAttributeIndex, segmentBranches, segmentKeyIds, segmentLogKeys, SEGMENT_KEY_INVALID } from "./protocol/segments.js";
export type { SegmentIndex } from "./protocol/segments.js";


export { disabledFrom } from "./protocol/assignment.js";

export { snapshotInference } from "./protocol/assignment.js";

export { validAudienceInstant, validAudienceMinute } from "./protocol/assignment.js";
