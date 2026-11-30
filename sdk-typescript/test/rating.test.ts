/**
 * AIR-2318: an end user's thumbs or 1 to 5 stars, sent with `ap.feedback(runRef, RunRating)`. Thumbs and stars land on
 * the run's window as they always have; a value out of range, a sideways thumb or a comment writes nothing; and the
 * text of a refused comment reaches no spool file and no log line.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AirPrompterAgent, type RunRating } from "../packages/sdk/src/index.js";
import { publicJwkOf } from "../packages/sdk/src/core/protocol/trust.js";
import type { WindowRow } from "../packages/sdk/src/telemetry/spool/writer.js";
import { FakeControlPlane } from "./helpers/controlPlane.js";

const scope = { organizationId: "org_1", agentId: "agt_rating", target: "prod" as const };
const CANARY = "canary-7f3e-the-customer-said-something-private";

async function rated(file: (ap: AirPrompterAgent, runRef: string) => void) {
  const stateDir = mkdtempSync(join(tmpdir(), "ap-rating-"));
  const plane = new FakeControlPlane(scope);
  plane.promote([plane.slot({ tag: "support.reply", text: "Reply politely.", model: "gpt-5" })]);
  const events: Array<Record<string, unknown>> = [];
  let clock = Date.parse("2026-11-29T14:03:10Z");
  const ap = await AirPrompterAgent.start({
    ...scope,
    apiKey: plane.apiKey,
    baseUrl: "https://api.test",
    stateDir,
    root: { pinned: publicJwkOf(plane.rootKey) },
    sync: { mode: "resident", pollSeconds: 3600, edgePointerUrl: "https://edge.test/g/token/generation.json", rootUrl: "https://edge.test/roots/prod/root.json" },
    fetch: plane.fetch(),
    now: () => clock,
    logger: (event) => void events.push(event),
  });
  const runRef = await ap.run({ subject: "user-1" }, async (run) => {
    await run.place("support.reply");
    return run.runRef;
  });
  file(ap, runRef);
  clock += 60_000;
  await ap.stop();
  const spoolDir = join(stateDir, "airprompter", scope.agentId, "prod", "spool", "telemetry");
  const files = readdirSync(spoolDir).filter((name) => name.endsWith(".ndjson"));
  const text = files.map((name) => readFileSync(join(spoolDir, name), "utf8")).join("");
  const windows = text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as WindowRow).filter((row) => row.type === "window");
  rmSync(stateDir, { recursive: true, force: true });
  return { windows, text, events };
}

const outcomesOf = (windows: WindowRow[]) => windows.map((row) => row.outcomes ?? {}).reduce((all, outcomes) => ({ ...all, ...outcomes }), {});

test("thumbs and a 1 to 5 rating land on the run's window as before, and raise no run count", async () => {
  const filed: boolean[] = [];
  const { windows } = await rated((ap, runRef) => {
    const thumbs: RunRating = { thumbs: "up" };
    const stars: RunRating = { rating: 4 };
    filed.push(ap.feedback(runRef, thumbs), ap.feedback(runRef, stars));
  });
  assert.deepEqual(filed, [true, true]);
  assert.equal(windows.reduce((runs, row) => runs + row.count, 0), 1, "one run, however many ratings");
  assert.deepEqual(outcomesOf(windows), { thumbs: { n: 1, sum: 1, sumSq: 1 }, rating: { n: 1, sum: 4, sumSq: 16 } });
});

test("a rating of 6, a sideways thumb and a half star are refused and write nothing", async () => {
  const filed: boolean[] = [];
  const { windows, events } = await rated((ap, runRef) => {
    filed.push(
      // @ts-expect-error 6 is not a star rating
      ap.feedback(runRef, { rating: 6 }),
      // @ts-expect-error a thumb is up or down
      ap.feedback(runRef, { thumbs: "sideways" }),
      // @ts-expect-error stars are whole
      ap.feedback(runRef, { rating: 3.5 }),
      ap.feedback(runRef, { rating: 0 as unknown as 1 }),
    );
  });
  assert.deepEqual(filed, [false, false, false, false]);
  assert.deepEqual(outcomesOf(windows), {}, "no outcome reached the spool");
  assert.deepEqual(events.filter((event) => event.event === "feedback_rejected").map((event) => event.rejected), [{ rating: "invalid_value" }, { thumbs: "invalid_value" }, { rating: "invalid_value" }, { rating: "invalid_value" }]);
});

test("a comment is refused as unknown_signal, and its text reaches no spool file and no log line", async () => {
  let filed: boolean | undefined;
  const { windows, text, events } = await rated((ap, runRef) => {
    filed = ap.feedback(runRef, { rating: 5, comment: CANARY });
  });
  assert.equal(filed, true, "the rating beside it is still filed");
  assert.deepEqual(outcomesOf(windows), { rating: { n: 1, sum: 5, sumSq: 25 } });
  assert.deepEqual(events.find((event) => event.event === "feedback_rejected")?.rejected, { comment: "unknown_signal" });
  assert.equal(text.includes(CANARY), false, "the spool never holds the comment");
  assert.equal(JSON.stringify(events).includes(CANARY), false, "no log line holds the comment");
});
