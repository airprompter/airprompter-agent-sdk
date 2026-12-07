/**
 * `airprompter dev` takes uploads (AIR-2626): every heartbeat answers an upload grant pointing at the registry, the
 * segment an SDK posts under it is checked as the hosted ingest checks it, its rows are written under the state dir,
 * and one line says the runs and tokens. End to end through the automation client the n8n and Zapier Report Run steps
 * use, and through a plain SDK agent's flush; the ingest's refusals and quarantine unit by unit.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { request } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AirPrompterAgent } from "../../sdk-typescript/packages/sdk/src/agent.js";
import { createAutomationClient, kvAutomationDatastore } from "../../sdk-typescript/packages/sdk/src/frameworks/steps/index.js";
import { MemoryKvStore } from "../../sdk-typescript/packages/sdk/src/sync/index.js";
import { MemorySink, SpoolWriter, epochMinute, segmentName, type SpoolRow } from "../../sdk-typescript/packages/sdk/src/telemetry/spool/writer.js";
import { validateSpoolRow } from "../../sdk-typescript/packages/sdk/src/telemetry/uploader.js";
import { DEV_API_KEY } from "../src/commands/dev.js";
import { devIngestEvent, ingestDevSegment, parseDevObjectKey } from "../src/commands/devTelemetry.js";
import { childLines, jsonLines } from "./helpers/child.js";
import { until } from "./helpers/wait.js";

const cliRoot = join(import.meta.dirname, "..");
const skip = process.platform === "win32" ? "the ubuntu and macOS lanes run the registry end to end" : false;

/** The protocol's own row schema, through the conformance runner's ajv (CI installs it for the dev tests). */
function spoolRowSchema(): ((row: unknown) => string | null) | null {
  const conformance = join(cliRoot, "..", "conformance");
  if (!existsSync(join(conformance, "node_modules", "ajv"))) return null;
  const require = createRequire(join(conformance, "package.json"));
  const Ajv2020 = require("ajv/dist/2020.js") as { default: new (options: object) => { addSchema(schema: object): void; getSchema(id: string): ((value: unknown) => boolean) & { errors?: unknown } } };
  const addFormats = require("ajv-formats") as { default: (ajv: unknown) => void };
  const ajv = new Ajv2020.default({ strict: true, strictRequired: false, allErrors: true, allowUnionTypes: true });
  addFormats.default(ajv);
  const schemaDir = join(cliRoot, "..", "protocol", "schemas");
  for (const file of readdirSync(schemaDir).filter((f) => f.endsWith(".schema.json")).sort()) ajv.addSchema(JSON.parse(readFileSync(join(schemaDir, file), "utf8")) as object);
  const validate = ajv.getSchema("https://airprompter.com/protocol/spool-rows/1");
  assert.ok(validate, "the spool-rows schema compiles");
  return (row) => (validate(row) ? null : JSON.stringify(validate.errors));
}

function startDev(dir: string) {
  const child = spawn(process.execPath, ["--import", "tsx", join(cliRoot, "src", "main.ts"), "dev", dir, "--port", "0", "--json"], { cwd: cliRoot, stdio: ["ignore", "pipe", "pipe"] });
  const lines = childLines(child);
  return { stderr: lines.stderr, stdout: lines.stdout, facts: () => JSON.parse(lines.stdout[0]!) as Record<string, unknown>, events: () => jsonLines(lines.stderr), stop: async () => void (await lines.stop()) };
}

function readRows(file: string): SpoolRow[] {
  return readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as SpoolRow);
}

test("Report Run against airprompter dev: the heartbeat grants an upload to the registry, the segment lands under the state dir, and one line says the runs and tokens", { skip }, async () => {
  const work = mkdtempSync(join(tmpdir(), "ap-dev-upload-"));
  const dir = join(work, "prompts");
  mkdirSync(join(dir, "support"), { recursive: true });
  writeFileSync(join(dir, "support", "triage.md"), "---\nmodel: gpt-5-mini\nvariables: ticket?\nversion: v1\n---\nTriage this ticket: {{ticket}}\n");
  const dev = startDev(dir);
  try {
    await until(() => dev.stdout.length > 0, () => `the facts (dev said: ${dev.stderr.join(" | ")})`);
    const facts = dev.facts();
    assert.equal(facts.telemetry, join(dir, ".airprompter-dev", "telemetry"), "the facts say where uploads land");
    const root = JSON.parse(readFileSync(String(facts.root), "utf8"));

    // The n8n and Zapier steps' own client: Get prompt, the platform's model step, Report Run.
    const client = createAutomationClient({ agentId: "agt_dev", updateKey: DEV_API_KEY, baseUrl: String(facts.baseUrl), environment: "dev", hostedEnvironment: "dev", root, rootUrl: String(facts.rootUrl), datastore: kvAutomationDatastore(new MemoryKvStore()), requestTimeoutMs: 5000 });
    const served = await client.getPrompt({ slot: "support.triage", variables: { ticket: "Refund" } });
    await client.reportRun({ runRef: served.runRef, inputTokens: 812, outputTokens: 96, thumbs: "up" });

    await until(() => dev.events().some((e) => e.event === "upload"), () => `the upload line (dev said: ${dev.stderr.join(" | ")})`);
    const line = dev.events().find((e) => e.event === "upload")!;
    assert.equal(line.runs, 1);
    assert.equal(line.inputTokens, 812);
    assert.equal(line.outputTokens, 96);
    assert.equal(line.quarantinedLines, undefined, "nothing quarantined");
    const file = String(line.file);
    assert.ok(file.startsWith(join(dir, ".airprompter-dev", "telemetry") + "/"), file);
    const rows = readRows(file);
    const windows = rows.filter((row) => row.type === "window");
    assert.equal(windows.length, 1);
    assert.equal(windows[0]!.count, 1);
    assert.equal(windows[0]!.versionId, "v1");
    assert.deepEqual(windows[0]!.outcomes?.thumbs, { n: 1, sum: 1, sumSq: 1 }, "the thumbs rode along");
    const schema = spoolRowSchema();
    for (const row of rows) {
      assert.equal(validateSpoolRow(row).ok, true, JSON.stringify(row));
      if (schema) assert.equal(schema(row), null, `spool-rows.schema.json: ${JSON.stringify(row)}`);
    }

    // The grant names the origin the client called (its Host header): n8n in Docker reaches the registry as
    // host.docker.internal, and must post its report there, not to the listen address.
    const heartbeat = JSON.parse(readFileSync(join(cliRoot, "..", "protocol", "examples", "heartbeat.request.json"), "utf8")) as Record<string, unknown>;
    const base = new URL(String(facts.baseUrl));
    const answer = await new Promise<Record<string, unknown>>((done, fail) => {
      const req = request({ host: base.hostname, port: base.port, method: "POST", path: "/v1/agents/agt_dev/targets/dev/heartbeat", headers: { host: `host.docker.internal:${base.port}`, authorization: `Bearer ${DEV_API_KEY}`, "content-type": "application/json" } }, (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (chunk) => (text += chunk)).on("end", () => done(JSON.parse(text) as Record<string, unknown>));
      });
      req.on("error", fail);
      req.end(JSON.stringify(heartbeat));
    });
    assert.equal((answer.uploadGrant as { url: string }).url, `http://host.docker.internal:${base.port}/s3/agent-telemetry`);

    // A plain SDK agent: a reported run, flushed under its own grant at the end of the invocation.
    const ap = await AirPrompterAgent.start({ organizationId: "org_dev", agentId: "agt_dev", target: "dev", apiKey: DEV_API_KEY, baseUrl: String(facts.baseUrl), stateDir: join(work, "sdk-state"), root: { pinned: root, hostedEnvironment: "dev" }, sync: { mode: "on_invoke", edgePointerUrl: String(facts.edgePointerUrl), rootUrl: String(facts.rootUrl) }, telemetry: { sink: "memory" } });
    try {
      const rendered = ap.prompt("support.triage").render({ ticket: "Late" });
      assert.equal(ap.reportRun(rendered.runRef, { inputTokens: 40, outputTokens: 7 }), true);
    } finally {
      await ap.stop();
    }
    // `stop()` sends the rows itself; a flush after it finds nothing left, and never a hold.
    const flushed = await ap.flushTelemetry();
    assert.notEqual(flushed.status, "held", JSON.stringify(flushed));
    await until(() => dev.events().filter((e) => e.event === "upload").length === 2, () => `the second upload line (dev said: ${dev.stderr.join(" | ")})`);
    const second = dev.events().filter((e) => e.event === "upload")[1]!;
    assert.deepEqual([second.runs, second.inputTokens, second.outputTokens], [1, 40, 7]);
  } finally {
    await dev.stop();
    rmSync(work, { recursive: true, force: true });
  }
});

const scope = { organizationId: "org_dev", agentId: "agt_dev", target: "dev" };
const instanceId = "i-devuploadtest";
const T0 = Date.parse("2026-11-29T21:03:10Z");

function segmentRows(at = T0): SpoolRow[] {
  const sink = new MemorySink();
  const writer = new SpoolWriter(sink, { instanceId, instanceClass: "ephemeral", sdk: "t/0" });
  writer.recordRun({ dimensions: { tag: "support.triage", artifactId: "art_support.triage", versionId: "v1", arm: "none", model: "gpt-5-mini" }, status: "ok", errorClass: null, usageSource: "reported", toolsReported: false, callsReported: true, agentRun: 1, modelCalls: 1, latencyMs: 120, tokens: { input: 812, cachedInput: 0, output: 96 }, tools: { calls: 0, errors: 0 } }, at);
  writer.closeWindows(at + 60_000);
  return sink.drain() as SpoolRow[];
}

const keyFor = (minute = epochMinute(T0), instance = instanceId, segmentInstance = instance) => `org/org_dev/agent/agt_dev/dev/${instance}/${segmentName(segmentInstance, minute, 0)}`;
const ndjson = (lines: unknown[]) => Buffer.from(lines.map((line) => `${typeof line === "string" ? line : JSON.stringify(line)}\n`).join(""), "utf8");

test("the dev ingest: the key is authoritative, every line is held to the row contract, corrupt lines are quarantined and the rest kept", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "ap-dev-ingest-"));
  try {
    const rows = segmentRows();
    assert.ok(parseDevObjectKey(keyFor(), scope));
    // Not a segment, another scope, a segment naming another instance: nothing kept.
    for (const key of ["org/org_dev/notes.txt", keyFor().replace("agt_dev", "agt_other"), keyFor().replace("/dev/", "/prod/"), keyFor(undefined, instanceId, "i-someoneelse")]) {
      assert.deepEqual(ingestDevSegment({ key, bytes: ndjson(rows), scope, stateDir }), { ok: false, key, reason: "key_not_a_segment" }, key);
    }
    assert.equal(existsSync(join(stateDir, "telemetry")), false, "a refused key writes nothing");
    assert.deepEqual(devIngestEvent({ ok: false, key: "k", reason: "key_not_a_segment" }), { event: "upload_refused", reason: "key_not_a_segment", key: "k" });

    // A clean segment: kept whole, counted.
    const clean = ingestDevSegment({ key: keyFor(), bytes: ndjson(rows), scope, stateDir, nowMs: T0 });
    assert.ok(clean.ok);
    assert.deepEqual([clean.runs, clean.inputTokens, clean.outputTokens, clean.quarantinedLines, clean.skippedLines], [1, 812, 96, 0, 0]);
    assert.deepEqual(readRows(clean.file!), rows);
    assert.equal(clean.quarantineFile, null);

    // A corrupt line, a row from another instance, a row a minute too far off, a row a later 0.4.x wrote, an unknown field.
    const [window] = rows;
    const far = segmentRows(T0 + 11 * 60_000)[0]!;
    const withTail = Buffer.concat([ndjson(["{not json", { ...window, instanceId: "i-someoneelse" }, far, { ...window, v: 99 }, { ...window, futureField: 1 }]), Buffer.from("{\"partial\":")]);
    const dirty = ingestDevSegment({ key: keyFor(), bytes: withTail, scope, stateDir, nowMs: T0 });
    assert.ok(dirty.ok);
    assert.deepEqual(dirty.quarantineReasons, { not_json: 1, instance_mismatch: 1, minute_out_of_range: 1 });
    assert.equal(dirty.skippedLines, 1, "the later row is skipped and counted, never quarantined");
    assert.equal(dirty.runs, 1, "the good row still counts, its unknown field stripped");
    assert.equal(dirty.dropped, 1, "the skipped line is reported as a dropped row");
    const kept = readRows(dirty.file!);
    assert.equal(kept.some((row) => "futureField" in row), false);
    assert.deepEqual(readFileSync(dirty.quarantineFile!), withTail, "the whole object is copied to quarantine/");
    const event = devIngestEvent(dirty);
    assert.equal(event.event, "upload");
    assert.equal(event.quarantinedLines, 3);

    // Bytes that hold no row at all.
    assert.deepEqual(ingestDevSegment({ key: keyFor(), bytes: Buffer.from("   \n"), scope, stateDir }).ok, true, "an empty segment is nothing, not a refusal");
    const garbage = ingestDevSegment({ key: keyFor(), bytes: Buffer.from("no newline at all"), scope, stateDir });
    assert.deepEqual(garbage, { ok: false, key: keyFor(), reason: "not_ndjson" });
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});
