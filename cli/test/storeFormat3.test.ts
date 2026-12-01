/**
 * AIR-2610: store.json format 3. The CLI is a reader and a writer of the store the runtime keeps; the runtime writes the
 * record by default (AIR-2631), and this CLI opens a format-3 store a runtime wrote (one holding `refusedDisables`), reports on it, and
 * an operator's write through it keeps the record and the format, naming the CLI as the writer.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AirPrompterAgent } from "../../sdk-typescript/packages/sdk/src/agent.js";
import { publicJwkOf } from "../../sdk-typescript/packages/sdk/src/core/protocol/trust.js";
import { SlotStore } from "../../sdk-typescript/packages/sdk/src/sync/store/slotStore.js";
import { FakeControlPlane } from "../../sdk-typescript/test/helpers/controlPlane.js";
import { run } from "../src/cli.js";
import { EXIT, type Context } from "../src/io.js";

const scope = { organizationId: "org_1", agentId: "agt_1", target: "prod" as const };

test("the CLI reads a format-3 store a runtime wrote, and its own write keeps the record and the format", async () => {
  const work = mkdtempSync(join(tmpdir(), "ap-cli-fmt3-"));
  const stateDir = join(work, "state");
  const plane = new FakeControlPlane(scope);
  plane.promote([plane.slot({ tag: "support.reply", text: "Reply v1." })]);
  const ap = await AirPrompterAgent.start({ ...scope, apiKey: plane.apiKey, baseUrl: "https://api.test", stateDir, root: { pinned: publicJwkOf(plane.rootKey) }, sync: { mode: "resident", pollSeconds: 3600, rootUrl: "https://edge.test/roots/prod/root.json" }, fetch: plane.fetch() });
  // Generation 2 disables the slot and its payload cannot be fetched: refused, and its disable kept in store.json.
  const next = plane.slot({ tag: "support.reply", text: "Reply v2.", versionId: "ver_2" });
  plane.payloads.delete(next.contentHash);
  plane.promote([next], { directives: [{ kind: "disable", scope: "slot", tag: "support.reply", issuedAt: "2026-11-30T10:00:00Z" }] });
  await ap.syncNow();
  await ap.stop();
  const storePath = join(SlotStore.path({ stateDir, ...scope }), "store.json");
  const read = () => JSON.parse(readFileSync(storePath, "utf8")) as { version: number; writer: { name: string }; refusedDisables?: { manifest: { payload: { generation: number } } } };
  assert.equal(read().version, 3);

  const stdout: string[] = [];
  const ctx: Context = { stdout: (line) => stdout.push(line), stderr: () => undefined, env: { HOME: work, AIRPROMPTER_AGENT_KEY: "" }, cwd: work, now: () => Date.now(), fetch: null, isTTY: false };
  const store = ["--agent", scope.agentId, "--environment", scope.target, "--state-dir", stateDir];
  try {
    assert.equal(await run(["status", ...store, "--json"], ctx), EXIT.ok, stdout.join("\n"));
    const report = JSON.parse(stdout[stdout.length - 1]!) as { generation: number; keptFreeze: { generation: number; recordedAt: string } | null };
    assert.equal(report.generation, 1);
    assert.equal(report.keptFreeze?.generation, 2, "status shows the kept Freeze");
    assert.ok(Number.isFinite(Date.parse(report.keptFreeze!.recordedAt)));
    assert.equal(await run(["policy", "set", "unlock_required", ...store, "--json"], ctx), EXIT.ok, stdout.join("\n"));
    const after = read();
    assert.equal(after.version, 3, "the record is kept, so the format is too");
    assert.equal(after.writer.name, "airprompter-cli");
    assert.equal(after.refusedDisables?.manifest.payload.generation, 2);

    // A half-edited record (an operator mid hand edit) is reported as nulls, never a crash.
    writeFileSync(storePath, JSON.stringify({ ...after, refusedDisables: {} }, null, 2));
    stdout.length = 0;
    assert.equal(await run(["status", ...store, "--json"], ctx), EXIT.ok, stdout.join("\n"));
    const malformed = JSON.parse(stdout[stdout.length - 1]!) as { keptFreeze: { generation: unknown; recordedAt: unknown } | null };
    assert.deepEqual(malformed.keptFreeze, { generation: null, recordedAt: null });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
