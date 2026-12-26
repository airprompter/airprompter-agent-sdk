/**
 * The resident poll and the CDN's edge pointer. Parity with `sdk-python/tests/test_edge_poll.py`: the shared vectors
 * (`edge-poll.json`), a fleet's API load when the CDN fails, then a real agent whose heartbeat names the pointer.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { AirPrompterAgent, RenderRefusedError, type StartOptions } from "../packages/sdk/src/agent.js";
import type { FetchLike } from "../packages/sdk/src/core/control/client.js";
import { publicJwkOf } from "../packages/sdk/src/core/protocol/trust.js";
import { FakeControlPlane } from "../packages/sdk/src/core/testing/index.js";
import { EdgePoll, pointerUrlOk, type EdgePlan, type EdgeRead } from "../packages/sdk/src/sync/sync/edgePoll.js";

const EDGE = "https://edge.test/g/token/generation.json";
type Step = { at: number; read: EdgeRead | null; seen: number; plan: EdgePlan; etag?: string | null; after?: { answered: boolean; seen: number } };
const vectors = JSON.parse(readFileSync(new URL("../../protocol/vectors/edge-poll.json", import.meta.url), "utf8")) as {
  cases: Array<{ name: string; pollSeconds: number; leaseSeconds: number; random: number; steps: Step[] }>;
  urls: { accepted: unknown[]; refused: unknown[] };
};

for (const c of vectors.cases) {
  test(`edge-poll vector: ${c.name}`, () => {
    const edge = new EdgePoll(EDGE, c.pollSeconds, () => c.random);
    for (const step of c.steps) {
      assert.equal(edge.reads(step.at), step.read !== null, `${step.at}: reads the pointer`);
      const read = step.read?.status === "ok" ? { ...step.read, holds: null } : step.read;
      assert.equal(edge.plan(step.at, read, { seen: step.seen, leaseSeconds: c.leaseSeconds }), step.plan, String(step.at));
      if (step.etag !== undefined) assert.equal(edge.etag, step.etag, String(step.at));
      if (step.after) edge.done(step.at, { plan: step.plan, ...step.after, leaseSeconds: c.leaseSeconds });
    }
  });
}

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
      const read: EdgeRead = at >= 600_000 ? { status: "unavailable" } : edge.etag ? { status: "not_modified" } : { status: "ok", generation: 1, etag: "a", holds: null };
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
async function rig(t: TestContext, options: { edgeUrl?: string; sync?: StartOptions["sync"] } = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), "ap-edge-"));
  const plane = new FakeControlPlane({ organizationId: "org_1", agentId: "agt_edge", target: "prod" });
  plane.heartbeatEdgePointerUrl = options.edgeUrl ?? EDGE;
  const slot = plane.slot({ tag: "support.reply", text: "Reply to {{name}}", variables: [{ name: "name", required: false, trust: "operator" }] });
  plane.promote([slot]);
  const requests: Array<{ url: string; init: Parameters<FetchLike>[1] }> = [];
  const events: Record<string, unknown>[] = [];
  const inner = plane.fetch();
  const r = {
    plane,
    requests,
    clock: 1_790_000_000_000,
    edgeAnswer: null as FetchLike | null,
    ap: null as unknown as AirPrompterAgent,
    /** The paths each poll asked for, by host. The agent's own timers are off: each tick is made by hand. */
    async poll(times = 1): Promise<string[][]> {
      const seen: string[][] = [];
      for (let i = 0; i < times; i += 1) {
        r.clock += 30_000;
        const before = requests.length;
        await (r.ap as unknown as { poll(): Promise<void> }).poll();
        seen.push(requests.slice(before).map(({ url }) => new URL(url)).filter((url) => !url.pathname.endsWith("/heartbeat")).map((url) => `${url.hostname}:${url.pathname.split("/").at(-1)}`));
      }
      return seen;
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
  r.ap = await AirPrompterAgent.start({
    organizationId: "org_1", agentId: "agt_edge", target: "prod", apiKey: plane.apiKey, baseUrl: "https://api.test", stateDir,
    root: { pinned: publicJwkOf(plane.rootKey) }, sync: { mode: "resident", pollSeconds: 30, rootUrl: "https://api.test/roots/prod/root.json", ...options.sync },
    fetch: async (url, init) => {
      requests.push({ url, init });
      return new URL(url).hostname === "edge.test" && r.edgeAnswer ? r.edgeAnswer(url, init) : inner(url, init);
    },
    now: () => r.clock, random: () => 0.5, telemetry: { sink: "memory" }, logger: (e) => events.push(e),
  });
  await r.heartbeat();
  t.after(async () => {
    await r.ap.stop();
    rmSync(stateDir, { recursive: true, force: true });
  });
  return r;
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

test("an on_invoke host stays on the origin", async (t) => {
  const r = await rig(t, { sync: { mode: "on_invoke" } });
  const before = r.requests.length;
  await r.ap.invoke(async () => undefined);
  assert.ok(!r.requests.slice(before).some(({ url }) => url.includes("edge.test")));
});
