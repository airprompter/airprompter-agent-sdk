/**
 * The resident poll and the CDN's edge pointer. Parity with `sdk-python/tests/test_edge_poll.py`: the shared vectors
 * (`edge-poll.json`), a fleet's API load when the CDN fails, then a real agent whose heartbeat names the pointer.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { RolloutHold } from "../packages/sdk/src/core/protocol/types.js";
import { AirPrompterAgent, RenderRefusedError, type StartOptions } from "../packages/sdk/src/agent.js";
import type { FetchLike } from "../packages/sdk/src/core/control/client.js";
import { publicJwkOf, releaseDigest } from "../packages/sdk/src/core/protocol/trust.js";
import { FakeControlPlane } from "../packages/sdk/src/core/testing/index.js";
import { EdgePoll, HoldOrder, headerWord, pointerUrlOk, pointerWord, type EdgePlan, type EdgeRead } from "../packages/sdk/src/sync/sync/edgePoll.js";

const EDGE = "https://edge.test/g/token/generation.json";
type Step = { at: number; read: EdgeRead | null; seen: number; plan: EdgePlan; etag?: string | null; ask?: boolean; failures?: boolean; after?: { answered: boolean; seen: number } };
const vectors = JSON.parse(readFileSync(new URL("../../protocol/vectors/edge-poll.json", import.meta.url), "utf8")) as {
  cases: Array<{ name: string; pollSeconds: number; leaseSeconds: number; random: number; steps: Step[] }>;
  holds: Array<{ name: string; steps: Array<{ origin?: RolloutHold[]; moved?: boolean; pointer?: string; holds?: RolloutHold[] | null; take?: boolean; ask?: boolean }> }>;
  heartbeats: Array<{ name: string; answer: Record<string, unknown>; word: string }>;
  headers: Array<{ name: string; url: string | null; named: boolean; word: string }>;
  urls: { accepted: unknown[]; refused: unknown[] };
};

for (const c of vectors.cases) {
  test(`edge-poll vector: ${c.name}`, () => {
    const edge = new EdgePoll(EDGE, c.pollSeconds, () => c.random);
    for (const step of c.steps) {
      assert.equal(edge.reads(step.at), step.read !== null, `${step.at}: reads the pointer`);
      const read = step.read?.status === "ok" ? { ...step.read, holds: null, document: "" } : step.read;
      if (step.ask) edge.ask();
      assert.equal(edge.plan(step.at, read, { seen: step.seen, leaseSeconds: c.leaseSeconds, failures: step.failures ?? false }), step.plan, String(step.at));
      if (step.etag !== undefined) assert.equal(edge.etag, step.etag, String(step.at));
      if (step.after) edge.done(step.at, { plan: step.plan, ...step.after, leaseSeconds: c.leaseSeconds });
    }
  });
}

for (const c of vectors.holds) {
  test(`edge-poll holds vector: ${c.name}`, () => {
    const order = new HoldOrder();
    c.steps.forEach((step, i) => {
      if (step.origin) order.heardOrigin(step.origin);
      else if (step.moved) order.moved();
      else assert.deepEqual(order.readPointer({ document: step.pointer!, holds: step.holds! }), { take: step.take, ask: step.ask }, String(i));
    });
  });
}

test("heartbeat vectors: what an answer says about the pointer", () => {
  for (const c of vectors.heartbeats) assert.deepEqual(pointerWord(c.answer), c.word === "use" ? { word: "use", url: c.answer.edgePointerUrl } : { word: c.word }, c.name);
});

test("header vectors: what a manifest answer says about the pointer", () => {
  for (const c of vectors.headers) assert.equal(headerWord(c.url, c.named).word, c.word, c.name);
});

test("pointer URL vectors", () => {
  assert.deepEqual(vectors.urls.accepted.filter((url) => !pointerUrlOk(url)), []);
  assert.deepEqual(vectors.urls.refused.filter((url) => pointerUrlOk(url)), []);
});

test("a CDN outage never moves the fleet to the API together", () => {
  let state = 7;
  const random = () => (state = (state * 48271) % 2147483647) / 2147483647;
  const hosts = 1000;
  const poll = 30_000;
  const minutes = new Array<number>(60).fill(0);
  for (let host = 0; host < hosts; host += 1) {
    const edge = new EdgePoll(EDGE, 30, random);
    for (let at = random() * poll; at < 3_600_000; at += poll * (0.8 + 0.4 * random())) {
      const read: EdgeRead = at >= 600_000 ? { status: "unavailable" } : edge.etag ? { status: "not_modified" } : { status: "ok", generation: 1, etag: "a", holds: null, document: "" };
      const plan = edge.plan(at, edge.reads(at) ? read : null, { seen: 1, leaseSeconds: 3600 });
      if (plan !== "origin" && plan !== "origin_no_root") continue;
      minutes[Math.floor(at / 60_000)]! += plan === "origin" ? 2 : 1;
      edge.done(at, { plan, answered: true, seen: 1, leaseSeconds: 3600 });
    }
  }
  // A poll of root and manifest every 30 s was 4 requests a minute per host, for every host.
  assert.ok(Math.max(...minutes.slice(0, 10)) < 0.12 * hosts, "a healthy CDN leaves the refresh only");
  assert.ok(Math.max(...minutes.slice(10)) < 0.4 * hosts, "an outage costs under a tenth of what polling did");
  assert.ok(Math.min(...minutes.slice(16)) > 0, "and every host still reads the origin");
});

/** A plane behind a fetch that keeps every request and can take the CDN down. */
async function rig(t: TestContext, options: { edgeUrl?: string | null; header?: string | null; refusal?: FakeControlPlane["heartbeatRefusal"]; sync?: StartOptions["sync"]; holdAt?: number } = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), "ap-edge-"));
  const plane = new FakeControlPlane({ organizationId: "org_1", agentId: "agt_edge", target: "prod" });
  plane.heartbeatEdgePointerUrl = options.edgeUrl === undefined ? EDGE : options.edgeUrl;
  plane.edgePointerUrl = options.header === undefined ? EDGE : options.header;
  plane.heartbeatRefusal = options.refusal ?? null;
  const slot = plane.slot({ tag: "support.reply", text: "Reply to {{name}}", variables: [{ name: "name", required: false, trust: "operator" }] });
  if (options.holdAt === undefined) plane.promote([slot]);
  else {
    // A hold-gated rollout whose four steps are all past on the clock: the hold alone decides.
    const candidate = plane.slot({ tag: "support.reply", text: "Answer {{name}}", versionId: "ver_b", variables: slot.variables });
    const ramp = [1000, 2500, 5000, 10000].map((share, i) => ({ notBefore: new Date(1_789_900_000_000 + i * 3_600_000).toISOString(), weightBps: [10000 - share, share] }));
    plane.promote([slot], { requiredCapabilities: ["rollout_hold"], experiments: [{ experimentId: "exp_a", tag: slot.tag, salt: "AAECAwQFBgcICQoLDA0ODw", subjectKey: "request", autoAdvance: true, holdGated: true, ramp, arms: [{ arm: "control", weightBps: 10000, releaseDigest: releaseDigest([slot]), overrides: [] }, { arm: "candidate", weightBps: 0, releaseDigest: releaseDigest([candidate]), overrides: [candidate] }] }] });
    plane.setHolds([{ experimentId: "exp_a", atStepIndex: options.holdAt }]);
  }
  const requests: Array<{ url: string; init: Parameters<FetchLike>[1] }> = [];
  const events: Record<string, unknown>[] = [];
  const inner = plane.fetch();
  const r = {
    plane,
    requests,
    clock: 1_790_000_000_000,
    edgeAnswer: null as FetchLike | null,
    /** The paths of the API that do not answer. */
    down: [] as string[],
    /** What the manifest API answers instead of the manifest. */
    manifestStatus: null as number | null,
    /** Runs once while the next manifest answer is on its way. */
    during: null as (() => Promise<unknown>) | null,
    ap: null as unknown as AirPrompterAgent,
    /** The paths each poll asked for, by host. The agent's own timers are off: each tick is made by hand. */
    async poll(times = 1, tick = () => (r.ap as unknown as { poll(): Promise<void> }).poll()): Promise<string[][]> {
      const seen: string[][] = [];
      for (let i = 0; i < times; i += 1) {
        r.clock += 30_000;
        const before = requests.length;
        await tick();
        seen.push(requests.slice(before).map(({ url }) => new URL(url)).filter((url) => !url.pathname.endsWith("/heartbeat")).map((url) => `${url.hostname}:${url.pathname.split("/").at(-1)}`));
      }
      return seen;
    },
    /** The same of `syncNow`, as an invocation makes it. */
    sync: (times = 1): Promise<string[][]> => r.poll(times, () => r.ap.syncNow()),
    promote: () => void plane.promote([slot]),
    hold: (atStepIndex: number) => plane.setHolds([{ experimentId: "exp_a", atStepIndex }]),
    step: () => r.ap.status().ramps[0]!.step,
    /** The CDN keeps answering with the pointer as it is now. */
    async stick() {
      const now = await inner(EDGE, {});
      const [body, etag] = [await now.text(), now.headers.get("etag")];
      const answer = (status: number, text: string) => ({ status, headers: { get: (name: string) => (name === "etag" ? etag : null) }, arrayBuffer: async () => new ArrayBuffer(0), text: async () => text });
      r.edgeAnswer = async (_url, init) => (init?.headers?.["if-none-match"] === etag ? answer(304, "") : answer(200, body));
    },
    logged: (event: string) => events.filter((e) => e.event === event).length,
    freeze: () => void plane.promote([slot], { directives: [{ kind: "disable", scope: "agent", issuedAt: "2026-09-13T12:00:00Z", reason: "incident" }] }),
    frozen: () => assert.throws(() => r.ap.prompt("support.reply").render({ name: "x" }), (e: unknown) => e instanceof RenderRefusedError && e.reason === "disabled"),
    /** A heartbeat, and the sync it starts when the origin is ahead. */
    async heartbeat() {
      await r.ap.heartbeatNow();
      await new Promise((resolve) => setTimeout(resolve, 20));
    },
  };
  const start = () => AirPrompterAgent.start({
    organizationId: "org_1", agentId: "agt_edge", target: "prod", apiKey: plane.apiKey, baseUrl: "https://api.test", stateDir,
    root: { pinned: publicJwkOf(plane.rootKey) }, sync: { mode: "resident", pollSeconds: 30, rootUrl: "https://api.test/roots/prod/root.json", ...options.sync },
    fetch: async (url, init) => {
      requests.push({ url, init });
      if (r.down.some((path) => url.endsWith(path))) throw new Error("connect ECONNREFUSED");
      if (r.manifestStatus && url.endsWith("/manifest")) return { status: r.manifestStatus, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0), text: async () => "{}" };
      if (new URL(url).hostname === "edge.test" && r.edgeAnswer) return r.edgeAnswer(url, init);
      const response = await inner(url, init);
      const during = r.during;
      if (during && url.endsWith("/manifest")) {
        r.during = null;
        await during();
      }
      return response;
    },
    now: () => r.clock, random: () => 0.5, telemetry: { sink: "memory" }, logger: (e) => events.push(e),
  });
  r.ap = await start();
  await r.heartbeat();
  t.after(async () => {
    await r.ap.stop();
    rmSync(stateDir, { recursive: true, force: true });
  });
  return Object.assign(r, {
    async restart() {
      await r.ap.stop();
      r.ap = await start();
      await r.heartbeat();
    },
  });
}

const POINTER = ["edge.test:generation.json"];
const ORIGIN = ["api.test:root.json", "api.test:manifest"];

test("an idle poll asks the CDN only, and carries no key", async (t) => {
  const r = await rig(t);
  assert.deepEqual(await r.poll(3), [POINTER, POINTER, POINTER]);
  assert.equal(r.ap.status().lastSyncOutcome, "pointer_unchanged");
  for (const { init } of r.requests.filter(({ url }) => url === EDGE)) {
    assert.ok(!Object.keys(init?.headers ?? {}).some((name) => name.toLowerCase() === "authorization"));
    assert.equal(init?.redirect as string, "manual");
  }
  r.freeze();
  assert.deepEqual(await r.poll(), [[...POINTER, ...ORIGIN]]);
  r.frozen();
  assert.deepEqual(await r.poll(), [POINTER]);
});

test("a forced sync reads the origin past a pinned pointer", async (t) => {
  const r = await rig(t);
  r.plane.pinnedPointer = { generation: 1 };
  await r.poll();
  r.freeze();
  assert.deepEqual(await r.poll(), [POINTER], "the pinned pointer hides it from a poll");
  await r.ap.syncNow();
  r.frozen();
});

test("the kill switch, the opt-out and an explicit URL", async (t) => {
  const r = await rig(t);
  assert.deepEqual(await r.poll(), [POINTER]);
  r.plane.heartbeatEdgePointerUrl = null;
  await r.heartbeat();
  assert.deepEqual(await r.poll(), [ORIGIN]);
  assert.equal(r.logged("edge_pointer_withdrawn"), 1);
  assert.deepEqual(await (await rig(t, { sync: { edgePointerUrl: false } })).poll(), [ORIGIN]);
  assert.deepEqual(await (await rig(t, { sync: { edgePointerUrl: "https://mirror.test/generation.json" } })).poll(), [["mirror.test:generation.json"]]);
});

for (const edgeUrl of ["http://edge.test/g/token/generation.json", "https://key:secret@edge.test/g/token/generation.json"]) {
  test(`an unsafe URL is refused once and the origin serves (${new URL(edgeUrl).protocol})`, async (t) => {
    const r = await rig(t, { edgeUrl });
    await r.heartbeat();
    assert.deepEqual(await r.poll(2), [ORIGIN, ORIGIN]);
    assert.equal(r.logged("edge_pointer_refused"), 1);
  });
}

test("a CDN that stops answering leaves the origin spaced, and a Freeze still lands by heartbeat", async (t) => {
  const r = await rig(t);
  assert.deepEqual(await r.poll(), [POINTER]);
  r.edgeAnswer = async () => ({ status: 302, headers: { get: () => "http://evil.test/generation.json" }, arrayBuffer: async () => new ArrayBuffer(0), text: async () => "" });
  const polls = await r.poll(20); // ten minutes
  assert.deepEqual(polls.filter((p) => p.includes("api.test:manifest")), [["api.test:manifest"], ["api.test:manifest"]], "one manifest read each five minutes, no root document");
  assert.equal(r.logged("edge_pointer_unavailable"), 1);
  assert.equal(r.ap.healthz().status, "ok");
  r.freeze();
  await r.heartbeat();
  r.frozen();
  r.edgeAnswer = null;
  await r.poll(11);
  assert.equal(r.logged("edge_pointer_restored"), 1);
  assert.deepEqual(await r.poll(), [POINTER]);
});

test("a host that can never reach the CDN polls the origin as before", async (t) => {
  const r = await rig(t);
  r.edgeAnswer = async () => {
    throw new Error("connect timeout");
  };
  const polls = await r.poll(40); // twenty minutes
  for (const p of polls) assert.deepEqual(p.slice(-2), ORIGIN);
  assert.equal(polls.filter((p) => p[0] === POINTER[0]).length, 3, "the pointer is tried ever more rarely");
  assert.equal(r.logged("edge_pointer_unavailable"), 1);
});

test("a pass the origin fails after the pointer moved is retried", async (t) => {
  const r = await rig(t);
  await r.poll();
  r.freeze();
  const plane = r.plane as unknown as { apiKey: string };
  const key = plane.apiKey;
  plane.apiKey = "revoked";
  assert.deepEqual(await r.poll(), [[...POINTER, ...ORIGIN]]);
  plane.apiKey = key;
  assert.deepEqual(await r.poll(), [[...POINTER, ...ORIGIN]]);
  r.frozen();
});

for (const [whose, sync] of [["the server's URL", {}], ["an explicit URL", { edgePointerUrl: EDGE }]] as const) {
  test(`a hold the API answered outlives a stuck pointer (${whose})`, async (t) => {
    const r = await rig(t, { holdAt: 3, sync });
    await r.poll(2);
    assert.equal(r.step(), 3);
    await r.stick();
    r.hold(0);
    await r.poll();
    assert.equal(r.step(), 3, "the stuck pointer hides the re-hold until the refresh");
    r.clock += 1_800_000;
    assert.deepEqual(await r.poll(), [[...POINTER, ...ORIGIN]]);
    assert.equal(r.step(), 0);
    assert.deepEqual(await r.poll(3), [POINTER, POINTER, POINTER]);
    assert.equal(r.step(), 0, "each 304 is still the document that answer superseded");
    r.edgeAnswer = null;
    r.hold(2);
    await r.poll();
    assert.equal(r.step(), 2, "a pointer that changed counts again");
  });

  test(`a restart behind a stuck pointer asks the API on its first poll (${whose})`, async (t) => {
    const r = await rig(t, { holdAt: 3, sync });
    await r.poll();
    await r.stick();
    r.hold(0);
    await r.restart();
    assert.equal(r.step(), 0, "no read yet: the first step");
    assert.deepEqual(await r.poll(), [[...POINTER, ...ORIGIN]]);
    assert.equal(r.step(), 0);
    assert.deepEqual(await r.poll(2), [POINTER, POINTER]);
    assert.equal(r.step(), 0);
  });
}

test("a revoked key degrades healthz at the next heartbeat, and a quiet CDN never hides it", async (t) => {
  const r = await rig(t);
  await r.poll();
  const plane = r.plane as unknown as { apiKey: string };
  const key = plane.apiKey;
  plane.apiKey = "revoked";
  await r.heartbeat();
  assert.deepEqual(r.ap.healthz().reasons, ["heartbeat_refused"]);
  await r.poll(3);
  assert.deepEqual(r.ap.healthz().reasons, ["heartbeat_refused"]);
  plane.apiKey = key;
  await r.heartbeat();
  assert.equal(r.ap.healthz().status, "ok");
});

for (const code of ["scope_missing", "instance_cap_reached"]) {
  test(`a heartbeat 403 the manifest API does not share is shown, never a reason (${code})`, async (t) => {
    const r = await rig(t);
    await r.poll();
    r.plane.heartbeatRefusal = { status: 403, code };
    for (let beat = 0; beat < 4; beat += 1) {
      await r.heartbeat();
      assert.equal(r.ap.healthz().status, "ok", "not before the API was asked either");
      assert.deepEqual(await r.poll(10), [[...POINTER, ...ORIGIN], ...Array.from({ length: 9 }, () => POINTER)], "the next poll asks it");
      assert.equal(r.ap.healthz().status, "ok");
    }
    const { lastRefusal, keyRefused, consecutiveFailures } = r.ap.status().heartbeat;
    assert.deepEqual([lastRefusal, keyRefused, consecutiveFailures], [code, false, 0]);
  });
}

test("a heartbeat 403 the manifest API shares is heartbeat_refused, until the API answers again", async (t) => {
  const r = await rig(t);
  await r.poll();
  r.plane.heartbeatRefusal = { status: 403, code: "target_mismatch" };
  r.manifestStatus = 403;
  await r.heartbeat();
  assert.equal(r.ap.healthz().status, "ok");
  await r.poll();
  assert.deepEqual(r.ap.healthz().reasons, ["heartbeat_refused"]);
  await r.heartbeat();
  assert.deepEqual(r.ap.healthz().reasons, ["heartbeat_refused"], "no flapping at the next 403");
  r.manifestStatus = null;
  await r.poll(2);
  assert.equal(r.ap.healthz().status, "ok");
});

test("a pointer adopted after failed polls does not outlive the recovery", async (t) => {
  const r = await rig(t, { edgeUrl: null });
  r.down = ["/heartbeat", "/manifest"];
  await r.poll(3);
  assert.deepEqual(r.ap.healthz().reasons, ["sync_failing"]);
  r.down = ["/manifest"];
  r.plane.heartbeatEdgePointerUrl = EDGE;
  await r.heartbeat();
  assert.deepEqual(await r.poll(2), [[...POINTER, ...ORIGIN], [...POINTER, ...ORIGIN]], "asked at once, then after 30 seconds");
  r.down = [];
  await r.poll(2);
  assert.equal(r.ap.healthz().status, "ok");
  assert.deepEqual(await r.poll(), [POINTER]);
});

test("failed syncNow calls do not outlive the recovery", async (t) => {
  const r = await rig(t);
  await r.poll();
  r.down = ["/manifest"];
  for (let i = 0; i < 3; i += 1) await r.ap.syncNow();
  assert.deepEqual(r.ap.healthz().reasons, ["sync_failing"]);
  r.down = [];
  assert.deepEqual(await r.poll(2), [[...POINTER, ...ORIGIN], POINTER]);
  assert.equal(r.ap.healthz().status, "ok");
});

test("a host whose heartbeats are refused takes the pointer, and its withdrawal, from the manifest answer", async (t) => {
  const r = await rig(t, { refusal: { status: 403, code: "scope_missing" } });
  assert.deepEqual(await r.poll(2), [ORIGIN, POINTER]);
  r.freeze();
  r.plane.pinnedPointer = { generation: 1 };
  await r.poll();
  await r.heartbeat();
  await r.poll();
  r.frozen();
  r.plane.pinnedPointer = null;
  r.plane.edgePointerUrl = null;
  r.clock += 300_000;
  await r.heartbeat();
  assert.deepEqual(await r.poll(2), [[...POINTER, ...ORIGIN], ORIGIN]);
  assert.equal(r.logged("edge_pointer_withdrawn"), 1);
  r.plane.edgePointerUrl = "http://edge.test/g/token/generation.json";
  assert.deepEqual(await r.poll(2), [ORIGIN, ORIGIN]);
  assert.equal(r.logged("edge_pointer_refused"), 1);
});

test("an accepted heartbeat's word beats the manifest answer's, and a header never sent withdraws nothing", async (t) => {
  const r = await rig(t, { edgeUrl: null });
  assert.deepEqual(await r.poll(2), [ORIGIN, ORIGIN], "the manifest answer names one, the heartbeat does not");
  const silent = await rig(t, { header: null });
  silent.down = ["/heartbeat"];
  await silent.heartbeat();
  assert.deepEqual(await silent.poll(2), [[...POINTER, ...ORIGIN], POINTER]);
  assert.equal(silent.logged("edge_pointer_withdrawn"), 0);
});

test("a lagging CDN location never undoes a newer hold (a, b, a)", async (t) => {
  const r = await rig(t, { holdAt: 3 });
  await r.poll();
  await r.stick();
  const lagging = r.edgeAnswer;
  r.edgeAnswer = null;
  r.hold(0);
  await r.poll();
  assert.equal(r.step(), 0);
  r.edgeAnswer = lagging;
  assert.deepEqual(await r.poll(), [[...POINTER, ...ORIGIN]]);
  assert.equal(r.step(), 0);
  await r.poll(3);
  assert.equal(r.step(), 0);
});

test("an API that is down is sync_failing four polls after the heartbeat that failed, and only its answer ends it", async (t) => {
  const r = await rig(t);
  await r.poll();
  r.down = ["/heartbeat", "/manifest"];
  await r.heartbeat();
  assert.equal(r.ap.healthz().status, "ok", "one failed heartbeat is a bad minute");
  assert.deepEqual(await r.poll(4), [[...POINTER, ...ORIGIN], [...POINTER, ...ORIGIN], POINTER, [...POINTER, ...ORIGIN]]);
  assert.deepEqual(r.ap.healthz().reasons, ["sync_failing"]);
  assert.deepEqual(await r.poll(), [POINTER]);
  assert.deepEqual([r.ap.healthz().reasons, r.ap.status().lastSyncOutcome, r.ap.status().consecutiveSyncFailures], [["sync_failing"], "unavailable", 3], "a quiet poll is no word from the API");
  await r.heartbeat();
  await r.heartbeat();
  assert.deepEqual(r.ap.healthz().reasons, ["sync_failing", "heartbeat_failing"]);
  r.down = [];
  await r.heartbeat();
  assert.deepEqual(r.ap.healthz().reasons, ["sync_failing"], "the manifest has not answered yet");
  await r.poll(10);
  assert.equal(r.ap.healthz().status, "ok");
  assert.equal(r.ap.status().lastSyncOutcome, "pointer_unchanged");
});

test("a manifest API that fails alone is sync_failing after its first failed refresh and two retries", async (t) => {
  const r = await rig(t);
  await r.poll();
  r.down = ["/manifest"];
  r.clock += 900_000;
  await r.poll(4);
  await r.heartbeat();
  assert.deepEqual(r.ap.healthz().reasons, ["sync_failing"]);
});

test("a heartbeat that names neither a pointer nor a generation keeps the pointer", async (t) => {
  const r = await rig(t);
  r.plane.heartbeatEdgePointerUrl = null;
  r.plane.heartbeatLatestGeneration = false;
  await r.heartbeat();
  assert.deepEqual(await r.poll(), [POINTER]);
  assert.equal(r.logged("edge_pointer_withdrawn"), 0);
});

test("a due refresh that joins a pass in flight stays due", async (t) => {
  const r = await rig(t, { sync: { edgePointerUrl: EDGE } });
  await r.poll();
  await r.ap.syncNow(); // so the next one ends at the pointer's 304
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const plane = r.plane.fetch();
  let asked = 0;
  r.edgeAnswer = async (url, init) => {
    asked += 1;
    if (asked === 1) await held; // the forced sync's read; the poll's own is answered
    return plane(url, init);
  };
  const mine = r.ap.syncNow();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(asked, 1);
  r.clock += 1_800_000;
  const joined = r.poll();
  await new Promise((resolve) => setTimeout(resolve, 20));
  release();
  await mine;
  assert.deepEqual((await joined).flat().filter((path) => path === "api.test:manifest"), [], "the poll made no pass of its own");
  assert.deepEqual(await r.poll(), [[...POINTER, ...ORIGIN]]);
});

test("an agent stopped during a poll never polls again", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "ap-edge-stop-"));
  const alive = setInterval(() => {}, 1000); // the agent's own timers do not hold the process
  t.after(() => { clearInterval(alive); rmSync(stateDir, { recursive: true, force: true }); });
  const plane = new FakeControlPlane({ organizationId: "org_1", agentId: "agt_edge", target: "prod" });
  plane.promote([plane.slot({ tag: "support.reply", text: "Hello", variables: [] })]);
  const inner = plane.fetch();
  let gate: Promise<void> | null = null;
  let polled = () => {};
  const inFlight = new Promise<void>((resolve) => { polled = resolve; });
  const ap = await AirPrompterAgent.start({
    organizationId: "org_1", agentId: "agt_edge", target: "prod", apiKey: plane.apiKey, baseUrl: "https://api.test", stateDir, root: { pinned: publicJwkOf(plane.rootKey) },
    sync: { mode: "resident", pollSeconds: 0.01, rootUrl: "https://edge.test/roots/prod/root.json", edgePointerUrl: false }, telemetry: { sink: "memory" },
    fetch: async (url, init) => {
      if (gate) { polled(); await gate; }
      return inner(url, init);
    },
  });
  let open = () => {};
  gate = new Promise<void>((resolve) => { open = resolve; });
  await inFlight;
  const stopping = ap.stop();
  await new Promise((resolve) => setTimeout(resolve, 20));
  gate = null;
  open();
  await stopping;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((ap as unknown as { timer: unknown }).timer, null, "no next poll is set");
});

test("an on_invoke host stays on the origin", async (t) => {
  const r = await rig(t, { sync: { mode: "on_invoke" } });
  const before = r.requests.length;
  await r.ap.invoke(async () => undefined);
  assert.ok(!r.requests.slice(before).some(({ url }) => url.includes("edge.test")));
});

const ON_INVOKE_MINE = { mode: "on_invoke", edgePointerUrl: EDGE } as const;
// A sync with a URL of your own reads the root document, then the pointer, and the manifest only when it moved.
const QUIET = [ORIGIN[0]!, ...POINTER];
const MOVED = [ORIGIN[0]!, ...POINTER, ORIGIN[1]!];
const manifests = (polls: string[][]) => polls.flatMap((paths, i) => (paths.includes(ORIGIN[1]!) ? [i] : []));

test("an on_invoke host with its own URL asks the API until its failures end", async (t) => {
  const r = await rig(t, { sync: ON_INVOKE_MINE });
  assert.deepEqual(await r.sync(2), [QUIET, QUIET]);
  r.freeze();
  r.manifestStatus = 503;
  assert.deepEqual(await r.sync(3), [MOVED, ORIGIN, ORIGIN], "the pointer's 304 never hides the pass that failed");
  assert.deepEqual(r.ap.healthz().reasons, ["sync_failing"]);
  r.manifestStatus = null;
  assert.deepEqual(await r.sync(), [ORIGIN]);
  assert.deepEqual(r.ap.healthz().reasons, []);
  r.frozen();
  assert.deepEqual(await r.sync(2), [QUIET, QUIET]);
});

test("an on_invoke host with its own URL asks the API about a heartbeat 403 at most every five minutes", async (t) => {
  const r = await rig(t, { refusal: { status: 403, code: "scope_missing" }, sync: ON_INVOKE_MINE });
  const asked: string[][] = [];
  for (let i = 0; i < 20; i += 1) {
    asked.push(...(await r.sync()));
    await r.ap.heartbeatNow();
  }
  assert.deepEqual(manifests(asked), [0, 10], "one question each five minutes");
  assert.deepEqual(r.ap.healthz().reasons, []);
  r.manifestStatus = 403;
  await r.sync(10);
  assert.deepEqual([...r.ap.healthz().reasons].sort(), ["heartbeat_refused", "sync_failing"]);
  r.manifestStatus = null;
  await r.sync();
  assert.deepEqual(r.ap.healthz().reasons, []);
});

for (const status of [503, 409, 401]) {
  test(`a manifest that fails after a heartbeat named a new generation is retried with the backoff (${status})`, async (t) => {
    const r = await rig(t);
    await r.poll();
    r.plane.pinnedPointer = { generation: 1 };
    r.freeze();
    r.manifestStatus = status;
    await r.heartbeat();
    assert.deepEqual(manifests(await r.poll(20)), [0, 1, 3, 7, 15], "at once, then after 30 seconds, 1, 2 and 4 minutes");
    await r.heartbeat();
    assert.equal(r.logged("pointer_behind"), 1);
    r.manifestStatus = null;
    assert.deepEqual(await r.poll(), [POINTER]);
    await r.heartbeat();
    r.frozen(); // the first heartbeat the API answers lands it, whatever the backoff
    await r.poll(12);
    assert.deepEqual(r.ap.healthz().reasons, []);
  });
}

for (const [whose, sync] of [["resident", {}], ["on_invoke with its own URL", ON_INVOKE_MINE]] as const) {
  test(`a heartbeat 403 while a pass is in flight still sends the next one to the API (${whose})`, async (t) => {
    const r = await rig(t, { sync });
    const tick = whose === "resident" ? () => r.poll() : () => r.sync();
    await tick();
    r.freeze();
    r.plane.heartbeatRefusal = { status: 403, code: "target_mismatch" };
    r.during = () => r.ap.heartbeatNow();
    assert.equal(manifests(await tick()).length, 1);
    assert.equal(r.during, null);
    r.manifestStatus = 403;
    assert.deepEqual((await tick())[0]!.slice(-2), ORIGIN, "that pass was asked before the refusal, so it did not settle it");
    assert.deepEqual(r.ap.healthz().reasons, ["heartbeat_refused"]);
  });
}

test("a generation named while a pass is in flight is fetched after it", async (t) => {
  const r = await rig(t);
  await r.poll();
  r.plane.pinnedPointer = { generation: 1 };
  r.clock += 1_800_000;
  r.during = async () => {
    r.freeze();
    await r.ap.heartbeatNow();
  };
  await r.poll();
  assert.equal(r.logged("pointer_behind"), 1);
  await r.poll();
  r.frozen();
});

// Every way a host runs, through an API outage: the passes it may make in an hour of ticks, one each 30 seconds
// (docs/change-notification.md › A resident host), and what makes the mode. An accepted heartbeat that names a generation
// this host lacks adds a pass of its own (once, on a host that polls no pointer).
const SPACED = 20;
const BEATS = 12;
const EVERY_TICK = 120;
const REFUSED = { status: 403, code: "scope_missing" };
type Mode = { bound: number; cdn?: "stopped" | "never" | "split"; silent?: true; promoted?: true; pinned?: true; unloaded?: true; forced?: true } & NonNullable<Parameters<typeof rig>[1]>;
const MODES: Record<string, Mode> = {
  "resident, the server's pointer": { bound: SPACED },
  "resident, its own URL": { bound: SPACED + BEATS, sync: { edgePointerUrl: EDGE }, promoted: true },
  "resident, the pointer turned off": { bound: EVERY_TICK, sync: { edgePointerUrl: false } },
  "resident, no pointer named": { bound: EVERY_TICK, edgeUrl: null, header: null },
  "resident, the CDN stopped answering": { bound: SPACED, cdn: "stopped" },
  "resident, the CDN never answered": { bound: EVERY_TICK, cdn: "never" },
  "resident, CDN locations that disagree": { bound: SPACED + BEATS, cdn: "split", promoted: true },
  "resident, heartbeats refused": { bound: SPACED, refusal: REFUSED, sync: { edgePointerUrl: EDGE }, promoted: true },
  "resident, heartbeats not answered": { bound: SPACED, silent: true },
  "resident, heartbeats name a newer generation": { bound: SPACED + BEATS, promoted: true, pinned: true },
  "resident, a stored release to fetch again": { bound: SPACED, unloaded: true },
  "resident, a forced sync each tick": { bound: EVERY_TICK, forced: true },
  "on_invoke, no pointer": { bound: EVERY_TICK, sync: { mode: "on_invoke" }, forced: true },
  "on_invoke, its own URL": { bound: EVERY_TICK + 1, sync: ON_INVOKE_MINE, forced: true, promoted: true },
  "on_invoke, its own URL, heartbeats refused": { bound: EVERY_TICK, sync: ON_INVOKE_MINE, forced: true, promoted: true, refusal: REFUSED },
};

for (const [name, mode] of Object.entries(MODES)) {
  for (const ticks of [1, 10, 120]) {
    test(`an outage of ${ticks} ticks stays under the bound, and the first answer is ok: ${name}`, async (t) => {
      const r = await rig(t, mode);
      const tick = () => (mode.forced ? r.sync() : r.poll());
      const broken = async () => {
        throw new Error("connect timeout");
      };
      if (mode.cdn === "never") r.edgeAnswer = broken;
      await tick();
      await tick();
      if (mode.cdn === "stopped") r.edgeAnswer = broken;
      if (mode.pinned) r.plane.pinnedPointer = { generation: 1 };
      if (mode.promoted) r.promote();
      if (mode.cdn === "split") {
        let answers = 0;
        r.edgeAnswer = async () => ({ status: 200, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0), text: async () => JSON.stringify({ generation: 1 + ((answers += 1) % 2) }) });
      }
      r.manifestStatus = 503;
      if (mode.silent) r.down = ["/heartbeat"];
      for (let i = 0; i < 3; i += 1) await r.ap.syncNow();
      if (mode.unloaded) (r.ap as unknown as { active: null }).active = null;
      const count = (path: string, from: number) => r.requests.slice(from).filter(({ url }) => url.startsWith("https://api.test") && url.endsWith(path)).length;
      let before = r.requests.length;
      for (let i = 0; i < ticks; i += 1) {
        await tick();
        if (i % 10 === 9) await r.heartbeat();
      }
      for (const path of ["/manifest", "/root.json"]) assert.ok(count(path, before) <= mode.bound, `${path}: ${count(path, before)}`);
      assert.ok(r.ap.healthz().reasons.includes("sync_failing"), "the outage shows");
      r.manifestStatus = null;
      r.down = [];
      before = r.requests.length;
      await r.heartbeat();
      for (let i = 0; i < 11 && count("/manifest", before) === 0; i += 1) await tick();
      assert.equal(count("/manifest", before), 1, "within the five minutes of the longest backoff");
      assert.deepEqual(r.ap.healthz().reasons, []);
    });
  }
}
