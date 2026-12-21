/**
 * The Zapier app through `zapier-platform-core`'s app tester, against the local registry (`airprompter dev`'s code):
 * the connection test, the slot dropdown and variable fields, Get prompt (approved version, sticky A/B), the copy kept
 * in `z.cache` serving while the registry is down, a tampered copy and a lapsed lease refused, the trigger's dedupe,
 * Report run with Zapier's retry on an undeliverable report, Rate run (AIR-2318), and what SDK 1.0.0-rc.6 changed: an
 * empty required variable writes no run row (AIR-2559), and a root that does not verify stops the step (AIR-2565).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";

import zapier from "zapier-platform-core";
import App from "../src/zapier/app.js";
import { VARIABLE_PREFIX, variableField } from "../src/zapier/steps.js";
import { ALLOWED_API_HOSTS, baseUrlOf, connectionOf, DEV_API, hostedEnvironmentOf, LOCAL_REGISTRY_ENV, PRODUCTION_API } from "../src/zapier/connection.js";
import { heldPin } from "../../../conformance/frameworks/heldPins.mjs";
import { DEV_API_KEY, SCOPE, abRelease, startRegistry, type Registry } from "../../../sdk-typescript/test/frameworks/steps/registry.js";

/**
 * The local registry seals at this repository's protocol, and the app runs on the SDK it pins from npm. While that pin is
 * the held one (`conformance/frameworks/heldPins.mjs`: an SDK of an older protocol line, until the new line's first
 * release is published), it refuses every release the registry serves, so the tests that need one are held (skipped
 * with the reason); the bump ends the hold, and a hold past `HELD_UNTIL_SDK` fails here. Nothing is held while the app
 * pins the current line (0.4).
 */
const HELD = heldPin("zapier") ?? false;
if (HELD) console.warn(HELD);
/** A test that the local registry must serve a release to: held while the app's SDK pin is. */
const registryTest = (name: string, fn: () => Promise<void>) => test(name, { skip: HELD }, fn);

const PROMPTS = {
  "support/triage.md": "---\nvariables: team!, ticket?\nversion: triage_v1\n---\nRoute this ticket for {{team}}: {{ticket}}",
  "sales/reply.md": "---\nvariables: name, tone=friendly\nversion: reply_v1\n---\nReply to {{name}} in a {{tone}} tone.",
};

// The tests run against a registry on this machine, which only a developer's own shell may allow (see `baseUrlOf`).
process.env[LOCAL_REGISTRY_ENV] = "1";

const authOf = (registry: Registry, extra: Record<string, string> = {}) => ({ agentId: SCOPE.agentId, updateKey: DEV_API_KEY, environment: SCOPE.target, baseUrl: registry.baseUrl, rootKey: JSON.stringify(registry.root), ...extra });

type Perform = (z: unknown, bundle: unknown) => Promise<unknown>;
const perform = (step: { operation: { perform: unknown } }) => step.operation.perform as Perform;
const getPrompt = perform(App.creates.get_prompt);
const reportRun = perform(App.creates.report_run);
const rateRun = perform(App.creates.rate_run);
const slotList = perform(App.triggers.slot_list);
const rollout = perform(App.triggers.rollout_changed);

test("the signing root follows the API host (AIR-2695)", () => {
  assert.equal(hostedEnvironmentOf(PRODUCTION_API), "prod");
  assert.equal(hostedEnvironmentOf(`${PRODUCTION_API}/`), "prod");
  assert.equal(hostedEnvironmentOf(DEV_API), "dev");
  assert.equal(hostedEnvironmentOf("http://127.0.0.1:4180"), "dev");
});

test("the connection takes the root of its host: dev API + prod slug → dev root, production API + staging slug → prod root, custom slugs on both", () => {
  const cases: Array<[string, string, string]> = [[DEV_API, "prod", "dev"], [PRODUCTION_API, "staging", "prod"], [PRODUCTION_API, "eu-canary", "prod"], [DEV_API, "eu-canary", "dev"]];
  for (const [baseUrl, environment, root] of cases) {
    const connection = connectionOf({ agentId: "agt_1", updateKey: "apa_x", environment, baseUrl });
    assert.equal(connection.hostedEnvironment, root, `${baseUrl} + ${environment}`);
    assert.equal(connection.environment, environment, "the slug is sent as given");
    assert.equal(connection.root, undefined, "no root key: the pinned root of the host");
  }
});

registryTest("connection test, slot dropdown, variable fields, Get prompt", async () => {
  const registry = await startRegistry(PROMPTS);
  const appTester = zapier.createAppTester(App);
  try {
    const authData = authOf(registry);
    assert.deepEqual(await appTester(App.authentication.test as Perform, { authData }), { ok: true, agentId: SCOPE.agentId, environment: SCOPE.target });
    await assert.rejects(appTester(App.authentication.test as Perform, { authData: authOf(registry, { updateKey: "apa_wrong" }) }), /reconnect|refused the Update key/i);

    const slots = (await appTester(slotList, { authData })) as Array<{ id: string; name: string }>;
    assert.deepEqual(slots.map((s) => s.id), ["sales.reply", "support.triage"]);
    assert.match(slots[0]!.name, /reply_v1/);

    const dynamic = App.creates.get_prompt.operation.inputFields[1] as unknown as Perform;
    const fields = (await appTester(dynamic, { authData, inputData: { slot: "support.triage" } })) as Array<{ key: string; required: boolean }>;
    assert.deepEqual(fields.map((f) => [f.key, f.required]), [[`${VARIABLE_PREFIX}team`, true], [`${VARIABLE_PREFIX}ticket`, true]]);

    const served = (await appTester(getPrompt, { authData, inputData: { slot: "support.triage", [`${VARIABLE_PREFIX}team`]: "Billing", [`${VARIABLE_PREFIX}ticket`]: "refund please" } })) as Record<string, unknown>;
    assert.equal(served.version_id, "triage_v1");
    assert.equal(served.model, "claude-sonnet-5");
    assert.equal(served.served_from, "network");
    assert.match(String(served.prompt), /^Route this ticket for Billing: /);
    assert.match(String(served.prompt), /refund please/);
    assert.equal(served.id, served.run_ref);

    // A missing required variable fails the step with what to fix (not a retry).
    await assert.rejects(appTester(getPrompt, { authData, inputData: { slot: "support.triage" } }), (e: Error) => e.name !== "ThrottledError" && /team/.test(e.message));
  } finally {
    await registry.close();
  }
});

registryTest("A/B through the app: a Subject is sticky", async () => {
  const registry = await startRegistry(PROMPTS);
  const appTester = zapier.createAppTester(App);
  try {
    const ab = abRelease(registry, { tag: "sales.reply", control: "A {{name}}", candidate: "B {{name}}", weights: [5000, 5000], variables: [{ name: "name", required: false, trust: "operator" }] });
    registry.promote([ab.control], { experiments: [ab.experiment] });
    const authData = authOf(registry);
    const arms = new Set<string>();
    for (let i = 0; i < 4; i += 1) arms.add(String(((await appTester(getPrompt, { authData, inputData: { slot: "sales.reply", subject: "ticket-7", [`${VARIABLE_PREFIX}name`]: "x" } })) as Record<string, unknown>).arm));
    assert.equal(arms.size, 1);
  } finally {
    await registry.close();
  }
});

registryTest("z.cache keeps the signed copy: served while the registry is down; tampered or past the lease it is refused", async () => {
  const registry = await startRegistry(PROMPTS, { leaseSeconds: 3600 });
  const appTester = zapier.createAppTester(App);
  try {
    const authData = authOf(registry);
    const input = { slot: "sales.reply", [`${VARIABLE_PREFIX}name`]: "Ada" };
    assert.equal(((await appTester(getPrompt, { authData, inputData: input })) as Record<string, unknown>).served_from, "network");
    const cache = appTester.zcacheTestObj as Record<string, string>;
    const releaseKey = Object.keys(cache).find((k) => /releases\//.test(k));
    assert.ok(releaseKey, Object.keys(cache).join(", "));
    assert.doesNotMatch(cache[releaseKey!]!, /Reply to/, "ciphertext only in Zapier's storage");

    await registry.down();
    const offline = (await appTester(getPrompt, { authData, inputData: input })) as Record<string, unknown>;
    assert.deepEqual([offline.served_from, offline.prompt], ["stored", "Reply to Ada in a friendly tone."]);

    // Tampered: one character of the sealed release changed in z.cache.
    const original = cache[releaseKey!]!;
    cache[releaseKey!] = original.replace(/(\\"ciphertext\\":\\")(.)/, (_m, head: string, c: string) => `${head}${c === "A" ? "B" : "A"}`);
    assert.notEqual(cache[releaseKey!], original);
    await assert.rejects(appTester(getPrompt, { authData, inputData: input }), /failed verification/);
    cache[releaseKey!] = original;

    // Past the lease (one hour since the last contact): refused, and Zapier is told to retry later.
    // Two hours on the clock with the registry still down.
    const realNow = Date.now;
    Date.now = () => realNow() + 2 * 3600_000;
    try {
      await assert.rejects(appTester(getPrompt, { authData, inputData: input }), (e: Error) => e.name === "ThrottledError" && /lease/.test(e.message));
    } finally {
      Date.now = realNow;
    }
  } finally {
    await registry.close();
  }
});

registryTest("Rollout changed: dedupes by id, emits one item per slot change", async () => {
  const registry = await startRegistry(PROMPTS);
  const appTester = zapier.createAppTester(App);
  try {
    const bundle = { authData: authOf(registry), meta: { zap: { id: 101 } } };
    const first = (await appTester(rollout, bundle)) as Array<{ id: string; change: string }>;
    assert.deepEqual(first.map((e) => e.change), ["current", "current"]);
    assert.deepEqual(await appTester(rollout, bundle), [], "nothing moved");
    registry.edit("sales/reply.md", "---\nvariables: name\nversion: reply_v2\n---\nHi {{name}}");
    const second = (await appTester(rollout, bundle)) as Array<{ id: string; slot: string; change: string; version_id: string }>;
    assert.deepEqual(second.map((e) => [e.slot, e.change, e.version_id]), [["sales.reply", "new_version", "reply_v2"]]);
    assert.match(second[0]!.id, /^sales\.reply:[0-9a-f]{12}:new_version$/);
    // Another Zap on the same connection has its own memory.
    const other = (await appTester(rollout, { ...bundle, meta: { zap: { id: 202 } } })) as Array<{ change: string }>;
    assert.deepEqual(other.map((e) => e.change), ["current", "current"]);
    // Loading a sample does not move the live Zap's memory.
    registry.edit("sales/reply.md", "---\nvariables: name\nversion: reply_v3\n---\nHey {{name}}");
    await appTester(rollout, { ...bundle, meta: { zap: { id: 101 }, isLoadingSample: true } });
    const third = (await appTester(rollout, bundle)) as Array<{ change: string; version_id: string }>;
    assert.deepEqual(third.map((e) => [e.change, e.version_id]), [["new_version", "reply_v3"]]);
  } finally {
    await registry.close();
  }
});

registryTest("Report run: delivered, or a ThrottledError so Zapier retries", async () => {
  const registry = await startRegistry(PROMPTS);
  const appTester = zapier.createAppTester(App);
  try {
    const authData = authOf(registry);
    const served = (await appTester(getPrompt, { authData, inputData: { slot: "sales.reply", [`${VARIABLE_PREFIX}name`]: "Ada" } })) as Record<string, unknown>;
    const before = registry.plane.uploads.length;
    const result = await appTester(reportRun, { authData, inputData: { run_ref: served.run_ref, input_tokens: 812, output_tokens: 96, thumbs: "up" } });
    assert.deepEqual(result, { id: served.run_ref, run_ref: served.run_ref, reported: true });
    assert.equal(registry.plane.uploads.length, before + 1);
    await assert.rejects(appTester(reportRun, { authData, inputData: { run_ref: "forged", input_tokens: 1 } }), (e: Error) => e.name !== "ThrottledError" && /does not verify/.test(e.message));
    await registry.down();
    await assert.rejects(appTester(reportRun, { authData, inputData: { run_ref: served.run_ref, input_tokens: 1, output_tokens: 1 } }), (e: Error) => e.name === "ThrottledError" && /not recorded/.test(e.message));
  } finally {
    await registry.close();
  }
});

/** Every window row the registry's bucket holds, from every uploaded segment. */
function uploadedRows(registry: Registry): Array<Record<string, unknown>> {
  return [...registry.plane.objects.values()].flatMap((body) => body.toString("utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)).filter((row) => row.type === "window");
}

/** The code a `z.errors.Error` carries: the app tester hands it back as JSON in the message. */
const codeOf = (error: Error): string | null => {
  try {
    return (JSON.parse(error.message) as { code?: string }).code ?? null;
  } catch {
    return null;
  }
};

registryTest("SDK 1.0.0-rc.6 (AIR-2559): Get Prompt with a required variable left empty fails and writes no run row", async () => {
  const registry = await startRegistry(PROMPTS);
  const appTester = zapier.createAppTester(App);
  try {
    const authData = authOf(registry);
    // The required `team` field left unmapped: Zapier leaves it out of inputData, as the passthrough fixture does.
    const input = { slot: "support.triage", [`${VARIABLE_PREFIX}ticket`]: "refund please" };
    await assert.rejects(appTester(getPrompt, { authData, inputData: input }), (e: Error) => e.name !== "ThrottledError" && codeOf(e) === "invalid_input" && /needs the required variable team/.test(e.message));
    // On rc.5 the failed render was flushed at stop() as an error run row (render_missing_variable); now nothing goes out.
    assert.deepEqual(uploadedRows(registry), [], "a failed Get Prompt is not a run");
    // Control: the same connection's served and reported run does reach the bucket, as its one row.
    const served = (await appTester(getPrompt, { authData, inputData: { ...input, [`${VARIABLE_PREFIX}team`]: "Billing" } })) as Record<string, unknown>;
    await appTester(reportRun, { authData, inputData: { run_ref: served.run_ref } });
    const rows = uploadedRows(registry);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.count, 1);
    assert.equal(rows[0]!.status, "ok");
  } finally {
    await registry.close();
  }
});

registryTest("Rate Run (AIR-2318): a thumbs filed later lands on the run Report Run counted, with no second count; a forged reference and no thumbs are refused", async () => {
  const registry = await startRegistry(PROMPTS);
  const appTester = zapier.createAppTester(App);
  try {
    const authData = authOf(registry);
    const served = (await appTester(getPrompt, { authData, inputData: { slot: "sales.reply", [`${VARIABLE_PREFIX}name`]: "Ada" } })) as Record<string, unknown>;
    const runRef = String(served.run_ref);
    await appTester(reportRun, { authData, inputData: { run_ref: runRef, input_tokens: "40", output_tokens: "8" } });
    const rated = await appTester(rateRun, { authData, inputData: { run_ref: runRef, thumbs: "down" } });
    assert.deepEqual(rated, { id: runRef, run_ref: runRef, rated: true, thumbs: "down" });
    const rows = uploadedRows(registry);
    assert.equal(rows.reduce((sum, row) => sum + Number(row.count), 0), 1, "the run is counted once, by Report Run");
    const feedback = rows.find((row) => row.count === 0);
    assert.ok(feedback, "the thumbs is a feedback-only row");
    assert.deepEqual((feedback!.outcomes as Record<string, unknown>).thumbs, { n: 1, sum: 0, sumSq: 0 }, "one thumbs down");

    const forged = `${runRef.slice(0, -3)}${runRef.endsWith("AAA") ? "BBB" : "AAA"}`;
    await assert.rejects(appTester(rateRun, { authData, inputData: { run_ref: forged, thumbs: "up" } }), (e: Error) => e.name !== "ThrottledError" && codeOf(e) === "invalid_input" && /does not verify/.test(e.message));
    await assert.rejects(appTester(rateRun, { authData, inputData: { run_ref: runRef } }), (e: Error) => e.name !== "ThrottledError" && codeOf(e) === "invalid_input" && /Choose thumbs up or down/.test(e.message));
    await assert.rejects(appTester(rateRun, { authData, inputData: { run_ref: runRef, thumbs: "4" } }), /Choose thumbs up or down/, "a star rating is not a thumbs");
    assert.equal(uploadedRows(registry).length, rows.length, "a refused Rate Run writes nothing");

    const fields = App.creates.rate_run.operation.inputFields as Array<{ key: string; required: boolean; choices?: Record<string, string> }>;
    assert.deepEqual(fields.map((f) => [f.key, f.required]), [["run_ref", true], ["thumbs", true]], "Run Reference and a required Up or Down");
    assert.deepEqual(fields[1]!.choices, { up: "Up", down: "Down" }, "thumbs only: no 1-to-5 rating");
  } finally {
    await registry.close();
  }
});

test("SDK 1.0.0-rc.6 (AIR-2565): a root that does not verify stops the step with refused, not a ThrottledError Zapier would retry", async () => {
  const registry = await startRegistry(PROMPTS);
  const appTester = zapier.createAppTester(App);
  try {
    const { x, y } = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "jwk" });
    const authData = authOf(registry, { rootKey: JSON.stringify({ kty: "EC", crv: "P-256", x, y }) });
    const refused = (e: Error) => e.name !== "ThrottledError" && codeOf(e) === "refused" && /does not verify/.test(e.message);
    await assert.rejects(appTester(getPrompt, { authData, inputData: { slot: "sales.reply", [`${VARIABLE_PREFIX}name`]: "Ada" } }), refused);
    // Control: AirPrompter itself unreachable, with nothing stored, is still retryable.
    await registry.down();
    await assert.rejects(appTester(getPrompt, { authData: authOf(registry), inputData: { slot: "sales.reply", [`${VARIABLE_PREFIX}name`]: "Ada" } }), (e: Error) => e.name === "ThrottledError");
  } finally {
    await registry.close();
  }
});

test("the API base URL is an https origin on AirPrompter's production or dev API", () => {
  assert.deepEqual(ALLOWED_API_HOSTS, ["api.airprompter.com", "api.airprompter.dev"]);
  for (const allowLocal of [false, true]) {
    assert.equal(baseUrlOf("https://api.airprompter.com/", { allowLocal }), PRODUCTION_API);
    assert.equal(baseUrlOf("https://api.airprompter.dev", { allowLocal }), DEV_API);
    assert.equal(baseUrlOf("https://API.AirPrompter.com", { allowLocal }), PRODUCTION_API);
  }
  const notOurs = /must be AirPrompter's API: https:\/\/api\.airprompter\.com or https:\/\/api\.airprompter\.dev/;
  for (const raw of [
    "https://example.com",
    "https://api.airprompter.com.evil.example",
    "https://evil.api.airprompter.com",
    "https://airprompter.com",
    "https://api.airprompter.com:8443",
    "https://169.254.169.254",
    "https://localhost",
  ]) assert.throws(() => baseUrlOf(raw, { allowLocal: false }), notOurs, raw);
  assert.throws(() => baseUrlOf("http://api.airprompter.com", { allowLocal: false }), /must use https/);
  assert.throws(() => baseUrlOf("ftp://api.airprompter.com", { allowLocal: false }), /must use https/);
  assert.throws(() => baseUrlOf("http://127.0.0.1:4180", { allowLocal: false }), /must use https/);
  assert.throws(() => baseUrlOf("https://user:pw@api.airprompter.com", { allowLocal: false }), /origin only/);
  assert.throws(() => baseUrlOf("https://api.airprompter.com/v1?x=1", { allowLocal: false }), /origin only/);
  assert.throws(() => baseUrlOf("api.airprompter.com", { allowLocal: false }), /not a URL/);
});

test(`a registry on this machine only with ${LOCAL_REGISTRY_ENV}=1 in the developer's shell`, () => {
  assert.equal(baseUrlOf("http://127.0.0.1:4180", { allowLocal: true }), "http://127.0.0.1:4180");
  assert.equal(baseUrlOf("http://localhost:4180", { allowLocal: true }), "http://localhost:4180");
  assert.throws(() => baseUrlOf("http://example.com", { allowLocal: true }), /must use https/);
  const saved = process.env[LOCAL_REGISTRY_ENV];
  try {
    delete process.env[LOCAL_REGISTRY_ENV];
    assert.throws(() => baseUrlOf("http://127.0.0.1:4180"), /must use https/, "off by default");
    process.env[LOCAL_REGISTRY_ENV] = "1";
    assert.equal(baseUrlOf("http://127.0.0.1:4180"), "http://127.0.0.1:4180");
  } finally {
    process.env[LOCAL_REGISTRY_ENV] = saved;
  }
});

test("the connection test refuses a base URL that is not AirPrompter's API before sending the key", async () => {
  const appTester = zapier.createAppTester(App);
  const authData = { agentId: SCOPE.agentId, updateKey: DEV_API_KEY, environment: "prod", baseUrl: "https://example.com" };
  await assert.rejects(appTester(App.authentication.test as Perform, { authData }), /must be AirPrompter's API/);
});

/** Run `body` with the developer opt-in off (the deployed app's case), then restore it. */
async function withoutOptIn<T>(body: () => Promise<T> | T): Promise<T> {
  const saved = process.env[LOCAL_REGISTRY_ENV];
  delete process.env[LOCAL_REGISTRY_ENV];
  try {
    return await body();
  } finally {
    process.env[LOCAL_REGISTRY_ENV] = saved;
  }
}

test("a root key is refused on both hosted APIs without the opt-in, before any request or manifest", async () => {
  const { x, y } = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "jwk" });
  const rootKey = JSON.stringify({ kty: "EC", crv: "P-256", x, y });
  const appTester = zapier.createAppTester(App);
  const platformFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (async () => {
    requests += 1;
    throw new Error("no request expected");
  }) as typeof fetch;
  try {
    await withoutOptIn(async () => {
      for (const baseUrl of [PRODUCTION_API, DEV_API]) {
        assert.throws(() => connectionOf({ agentId: "agt_1", updateKey: "apa_x", baseUrl, rootKey }), /Root key must be left empty/, baseUrl);
        const authData = { agentId: "agt_1", updateKey: "apa_x", environment: "prod", baseUrl, rootKey };
        await assert.rejects(appTester(App.authentication.test as Perform, { authData }), /Root key must be left empty/, baseUrl);
        await assert.rejects(appTester(getPrompt, { authData, inputData: { slot: "sales.reply" } }), /Root key must be left empty/, baseUrl);
      }
      assert.equal(connectionOf({ agentId: "agt_1", updateKey: "apa_x", baseUrl: DEV_API, rootKey: "  " }).root, undefined, "blank is empty");
    });
    assert.equal(requests, 0, "refused before fetching a manifest");
  } finally {
    globalThis.fetch = platformFetch;
  }
});

test(`a root key is honoured with ${LOCAL_REGISTRY_ENV}=1 in the app's own process`, () => {
  const { x, y } = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "jwk" });
  for (const baseUrl of [PRODUCTION_API, DEV_API, "http://127.0.0.1:4180"]) {
    assert.deepEqual(connectionOf({ agentId: "agt_1", updateKey: "apa_x", baseUrl, rootKey: JSON.stringify({ kty: "EC", crv: "P-256", x, y }) }).root, { kty: "EC", crv: "P-256", x, y }, baseUrl);
  }
});

test("every connection field's help links to a public AirPrompter docs page", () => {
  for (const field of App.authentication.fields) assert.match(field.helpText ?? "", /\[[^\]]+\]\(https:\/\/airprompter\.com\/docs\/[a-z/-]+(#[a-z0-9-]+)?\)$/, field.key);
});

test("the SDK this app pins carries the roots of both AirPrompter APIs, prod and dev, as the README says", async () => {
  const { HOSTED_ROOTS } = await import("@airprompter/agent-sdk/frameworks/steps");
  assert.ok(HOSTED_ROOTS.prod && HOSTED_ROOTS.dev, "a Production or Dev connection needs no root key");
});

test("0.4.5: a variable's type picks its Zapier field type, its choices a dropdown; no type is a one-line string", () => {
  const field = (type?: string, extra: Record<string, unknown> = {}) => variableField({ name: "v", required: false, trust: "operator", ...(type ? { type } : {}), ...extra });
  const expected: Array<[string | undefined, string]> = [
    [undefined, "string"],
    ["text", "string"],
    ["long_text", "text"],
    ["number", "number"],
    ["integer", "integer"],
    ["boolean", "boolean"],
    ["date", "datetime"],
    ["datetime", "datetime"],
    ["email", "string"],
    ["url", "string"],
    ["a_later_type", "string"],
  ];
  for (const [type, zapierType] of expected) assert.equal(field(type).type, zapierType, `${type ?? "no type"} → ${zapierType}`);
  assert.match(field("date").helpText, /YYYY-MM-DD/);
  assert.match(field("email").helpText, /email address/);
  const tone = field("text", { default: "warm", choices: ["warm", "formal", "playful"] });
  assert.deepEqual(tone.choices, [{ value: "warm", sample: "warm", label: "warm" }, { value: "formal", sample: "formal", label: "formal" }, { value: "playful", sample: "playful", label: "playful" }]);
  assert.equal(tone.placeholder, "warm");
  assert.equal(tone.key, `${VARIABLE_PREFIX}v`);
  assert.equal("choices" in field("text", { choices: [] }), false, "no empty dropdown");
  assert.match(variableField({ name: "ticket", required: true, trust: "end_user", type: "long_text" }).helpText, /^Text from the person this step serves/);
});
