/**
 * `airprompter dev`'s telemetry side (AIR-2626): the registry answers every heartbeat with an upload grant that points
 * at itself, takes the presigned POST the way the bucket would (the fake control plane's policy checks), then ingests
 * the object as the hosted processor does, on the laptop:
 *
 * - **The key is authoritative.** `org/<org>/agent/<agent>/<target>/<instanceId>/seg-<instanceId>-<minute>-<n>.ndjson`,
 *   under this registry's own scope, the instance in the name the prefix's; anything else is `key_not_a_segment` and
 *   nothing of it is kept.
 * - **Every line against the protocol's row contract** (`protocol/schemas/spool-rows.schema.json`), with the SDK's own
 *   reader (`inspectSegment`, the one the conformance vectors hold to that schema): an unknown field is stripped, a row
 *   a later 0.4.x may have written is skipped and counted, a corrupt line, a row from another instance, and a window or
 *   step whose minute is more than 10 minutes from the segment's are quarantined. A partial last line is skipped.
 * - **Written to the state dir.** The rows kept go to `<dir>/.airprompter-dev/telemetry/<instanceId>/<segment>` (one
 *   JSON row per line; the same key uploaded again replaces the file, as the hosted SET semantics do); a segment with a
 *   quarantined line is also copied whole to `telemetry/quarantine/`.
 * - **One line per upload**: runs (the run rows' `count`), input and output tokens, and what was skipped or quarantined.
 *
 * Nothing here is prompt text or model output: the rows carry none (`spool-format.md`).
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { SpoolRow } from "../../../sdk-typescript/packages/sdk/src/core/telemetry/rows.js";
import { SEGMENT_NAME, inspectSegment } from "../../../sdk-typescript/packages/sdk/src/telemetry/uploader.js";

/** The hosted ingest's bound: a window or step may name a minute this far from its segment's own (`AGENT_TELEMETRY_MINUTE_SKEW_MINUTES`). */
export const DEV_MINUTE_SKEW_MINUTES = 10;

export interface DevIngestScope {
  organizationId: string;
  agentId: string;
  target: string;
}

export type DevIngestResult =
  | { ok: false; key: string; reason: "key_not_a_segment" | "not_ndjson" }
  | {
      ok: true;
      key: string;
      segment: string;
      instanceId: string;
      runs: number;
      inputTokens: number;
      cachedInputTokens: number;
      outputTokens: number;
      windows: number;
      steps: number;
      refusals: number;
      dropped: number;
      skippedLines: number;
      quarantinedLines: number;
      quarantineReasons: Record<string, number>;
      /** Where the kept rows were written; null when nothing was kept. */
      file: string | null;
      /** The whole object's copy when a line was quarantined. */
      quarantineFile: string | null;
    };

/** `org/<org>/agent/<agent>/<target>/<instanceId>/<segment>` under this scope, the segment naming the prefix's instance. */
export function parseDevObjectKey(key: string, scope: DevIngestScope): { instanceId: string; segment: string; epochMinute: number } | null {
  const match = /^org\/([^/]+)\/agent\/([^/]+)\/([^/]+)\/([A-Za-z0-9._~-]{8,64})\/([^/]+)$/.exec(key);
  if (!match || match[1] !== scope.organizationId || match[2] !== scope.agentId || match[3] !== scope.target) return null;
  const segment = SEGMENT_NAME.exec(match[5]!);
  if (!segment || segment[1] !== match[4]) return null;
  return { instanceId: match[4]!, segment: match[5]!, epochMinute: Number(segment[2]) };
}

/** One uploaded object, ingested into `<stateDir>/telemetry/`. Never throws on content; a write failure does throw. */
export function ingestDevSegment(input: { key: string; bytes: Uint8Array; scope: DevIngestScope; stateDir: string; nowMs?: number }): DevIngestResult {
  const ref = parseDevObjectKey(input.key, input.scope);
  if (!ref) return { ok: false, key: input.key, reason: "key_not_a_segment" };
  const inspection = inspectSegment(input.bytes, ref.instanceId, input.nowMs ?? Date.now());
  const quarantineReasons: Record<string, number> = {};
  const quarantine = (reason: string) => {
    quarantineReasons[reason] = (quarantineReasons[reason] ?? 0) + 1;
  };
  for (const problem of inspection.invalid) quarantine(problem.reason);
  const segmentMinuteMs = ref.epochMinute * 60_000;
  const kept: SpoolRow[] = [];
  for (const row of inspection.rows) {
    if (row.type === "window" || row.type === "step") {
      const minute = row.type === "window" && row.count === 0 && row.outcomeRunMinute ? row.outcomeRunMinute : row.minute;
      const skew = Math.abs(Date.parse(minute) - segmentMinuteMs);
      if (!Number.isFinite(skew) || skew > DEV_MINUTE_SKEW_MINUTES * 60_000) {
        quarantine("minute_out_of_range");
        continue;
      }
    }
    kept.push(row);
  }
  const quarantinedLines = Object.values(quarantineReasons).reduce((n, count) => n + count, 0);
  const skippedLines = inspection.skipped.length;
  if (kept.length === 0 && quarantinedLines === 0 && skippedLines === 0 && Buffer.from(input.bytes).toString("utf8").trim().length > 0) return { ok: false, key: input.key, reason: "not_ndjson" };

  const telemetryDir = join(input.stateDir, "telemetry");
  let file: string | null = null;
  if (kept.length > 0) {
    const instanceDir = join(telemetryDir, ref.instanceId);
    mkdirSync(instanceDir, { recursive: true, mode: 0o700 });
    file = join(instanceDir, ref.segment);
    writeFileSync(file, kept.map((row) => `${JSON.stringify(row)}\n`).join(""), { mode: 0o600 });
  }
  let quarantineFile: string | null = null;
  if (quarantinedLines > 0) {
    const quarantineDir = join(telemetryDir, "quarantine");
    mkdirSync(quarantineDir, { recursive: true, mode: 0o700 });
    quarantineFile = join(quarantineDir, ref.segment);
    writeFileSync(quarantineFile, input.bytes, { mode: 0o600 });
  }

  const totals = { runs: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, windows: 0, steps: 0, refusals: 0, dropped: 0 };
  for (const row of kept) {
    if (row.type === "window") {
      totals.windows += 1;
      totals.runs += row.count;
      totals.inputTokens += row.tokens.input;
      totals.cachedInputTokens += row.tokens.cachedInput ?? 0;
      totals.outputTokens += row.tokens.output;
    } else if (row.type === "step") totals.steps += 1;
    else if (row.type === "refusal") totals.refusals += 1;
    else totals.dropped += 1;
  }
  return { ok: true, key: input.key, segment: ref.segment, instanceId: ref.instanceId, ...totals, skippedLines, quarantinedLines, quarantineReasons, file, quarantineFile };
}

/** The one-line summary's fields (the `dev` logger prints them as `k=v`, or as one JSON object with `--json`). */
export function devIngestEvent(result: DevIngestResult): Record<string, unknown> {
  if (!result.ok) return { event: "upload_refused", reason: result.reason, key: result.key };
  return {
    event: "upload",
    segment: result.segment,
    runs: result.runs,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
    ...(result.cachedInputTokens > 0 ? { cachedInputTokens: result.cachedInputTokens } : {}),
    ...(result.steps > 0 ? { steps: result.steps } : {}),
    ...(result.refusals > 0 ? { refusals: result.refusals } : {}),
    ...(result.dropped > 0 ? { dropped: result.dropped } : {}),
    ...(result.skippedLines > 0 ? { skippedLines: result.skippedLines } : {}),
    ...(result.quarantinedLines > 0 ? { quarantinedLines: result.quarantinedLines, quarantineReasons: result.quarantineReasons, quarantineFile: result.quarantineFile } : {}),
    file: result.file,
  };
}
