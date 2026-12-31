/**
 * Rollout holds (protocol 0.4.2, AIR-2251): a hold-gated plan waits at each step until AirPrompter clears it. The
 * protocol's vectors (`live-step.json`, `ramp.json › holds`) are the rule; these cases drive a real agent over the fake
 * control plane with a fake clock: each carrier (edge pointer, `x-agent-holds`, the datastore edge record), the one
 * merge in `agent.ts`, the local switch, and a run in flight keeping its pin across a clear.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AgentStartError, AirPrompterAgent } from "../packages/sdk/src/agent.js";
import { generateX25519KeyPair } from "../packages/sdk/src/core/bundle/hpke.js";
import { SyncClient, holdsHeader } from "../packages/sdk/src/core/control/client.js";
import { datastoreHoldObservation, heldRampStep, liveRampStep, newerHoldObservation, parseRolloutHolds } from "../packages/sdk/src/core/protocol/liveRampStep.js";
import { SUPPORTED_CAPABILITIES } from "../packages/sdk/src/core/protocol/capabilities.js";
import { publicJwkOf, releaseDigest, trustedRootFromPinnedKey } from "../packages/sdk/src/core/protocol/trust.js";
import type { Experiment, HoldObservation, ManifestSlot, RampStep } from "../packages/sdk/src/core/protocol/types.js";
import { FakeControlPlane } from "../packages/sdk/src/core/testing/index.js";
import { MemoryReleaseDatastore } from "../packages/sdk/src/sync/store/releaseDatastore.js";
import { pullToDatastore } from "../packages/sdk/src/sync/sync/pullToDatastore.js";

type Read = { carrier: "pointer" | "header" | "datastore"; readAt: string; holds: Array<{ experimentId: string; atStepIndex: number }> };
const live = JSON.parse(readFileSync(new URL("../../protocol/vectors/live-step.json", import.meta.url), "utf8")) as { cases: Array<{ name: string; plan: Array<{ notBefore: string; weightBps: number }>; at: string; atStepIndex: number | null; expected: { index: number; weightBps: number } }> };
const ramp = JSON.parse(readFileSync(new URL("../../protocol/vectors/ramp.json", import.meta.url), "utf8")) as { holds: Array<{ name: string; now: string; localAutoAdvance: "on" | "off"; leaseSeconds: number; experiments: Experiment[]; reads: Read[]; lastSteps: Record<string, number>; expected: Record<string, { step: number; weightBps: number[] }> }> };

test("live-step.json: liveRampStep agrees on every case", () => {
  assert.ok(live.cases.length >= 12);
  for (const c of live.cases) assert.deepEqual(liveRampStep(c.plan, { at: c.at, atStepIndex: c.atStepIndex }), c.expected, c.name);
});

test("ramp.json › holds: the newest valid read, then heldRampStep, for every experiment", () => {
  for (const c of ramp.holds) {
    const nowMs = Date.parse(c.now);
    // The facade's merge, read by read: each carrier's read at its time; datastore reads past the lease are no read.
    let observation: HoldObservation | null = null;
    for (const read of c.reads) {
      const next = read.carrier === "datastore" ? datastoreHoldObservation({ holds: read.holds, holdsFetchedAt: read.readAt }, { nowMs, leaseSeconds: c.leaseSeconds }) : { holds: parseRolloutHolds(read.holds)!, readAtMs: Date.parse(read.readAt) };
      observation = newerHoldObservation(observation, next, nowMs);
    }
    for (const experiment of c.experiments) {
      const held = heldRampStep({ experiment, nowMs, observation, autoAdvance: c.localAutoAdvance, lastIndex: c.lastSteps[experiment.experimentId] ?? null });
      assert.deepEqual({ step: held.step, weightBps: held.weightBps }, c.expected[experiment.experimentId], `${c.name} (${experiment.experimentId})`);
    }
  }
});

test("holds on the wire: malformed is no read, two entries keep the lower step, rollout_hold is implemented", () => {
  assert.deepEqual(holdsHeader('[{"experimentId":"exp_a","atStepIndex":2}]'), [{ experimentId: "exp_a", atStepIndex: 2 }]);
  assert.equal(holdsHeader(null), null);
  assert.equal(holdsHeader("not json"), null);
  assert.equal(holdsHeader('[{"experimentId":"exp_a","atStepIndex":8}]'), null, "past the eighth step");
  assert.equal(holdsHeader('{"experimentId":"exp_a","atStepIndex":1}'), null);
  assert.deepEqual(parseRolloutHolds([{ experimentId: "exp_a", atStepIndex: 3 }, { experimentId: "exp_a", atStepIndex: 1 }]), [{ experimentId: "exp_a", atStepIndex: 1 }]);
  assert.equal(SUPPORTED_CAPABILITIES.has("rollout_hold"), true);
  assert.deepEqual(newerHoldObservation({ holds: [], readAtMs: 2 }, { holds: [{ experimentId: "x", atStepIndex: 3 }], readAtMs: 1 }, 10), { holds: [], readAtMs: 2 }, "an older read never replaces a newer one");
  assert.deepEqual(newerHoldObservation({ holds: [], readAtMs: 2 }, { holds: [{ experimentId: "x", atStepIndex: 3 }], readAtMs: 11 }, 10), { holds: [], readAtMs: 2 }, "a read stamped after now is not a read yet");
  assert.equal(datastoreHoldObservation({ holds: [], holdsFetchedAt: "2026-11-01" }, { nowMs: Date.parse("2026-11-02T00:00:00Z"), leaseSeconds: 999999 }), null, "holdsFetchedAt is an RFC 3339 instant");
});

const scope = { organizationId: "org_1", agentId: "agt_hold", target: "prod" as const };
const TAG = "support.reply";
const TAG_B = "support.triage";
const H = 3_600_000;
const T0 = 1_789_300_800_000;
const iso = (ms: number) => new Date(ms).toISOString();
/** Steps at +1 h, +2 h, +4 h and +8 h: 10 %, 25 %, 50 %, 100 % on the candidate. */
const PLAN: RampStep[] = [
  { notBefore: iso(T0 + H), weightBps: [9000, 1000] },
  { notBefore: iso(T0 + 2 * H), weightBps: [7500, 2500] },
  { notBefore: iso(T0 + 4 * H), weightBps: [5000, 5000] },
  { notBefore: iso(T0 + 8 * H), weightBps: [0, 10000] },
];

function fixture(options: { autoAdvance?: "on" | "off" } = {}) {
  const plane = new FakeControlPlane(scope);
  const clock = { ms: T0 };
  plane.now = () => clock.ms;
  const net = { up: true };
  const fetch = plane.fetch();
  const start = (extra: Record<string, unknown> = {}) =>
    AirPrompterAgent.start({
      ...scope, apiKey: plane.apiKey, baseUrl: "https://api.test", stateDir: mkdtempSync(join(tmpdir(), "ap-hold-")),
      root: { pinned: publicJwkOf(plane.rootKey) }, sync: { mode: "resident", pollSeconds: 3600, rootUrl: "https://edge.test/roots/prod/root.json" },
      fetch: async (url, init) => {
        if (!net.up) throw new Error("connect ECONNREFUSED");
        return fetch(url, init);
      },
      telemetry: { sink: "memory" }, now: () => clock.ms, ...(options.autoAdvance ? { autoAdvance: options.autoAdvance } : {}), ...extra,
    });
  const slot = (tag: string, text: string, versionId: string) => plane.slot({ tag, text, versionId, variables: [] });
  const experiment = (experimentId: string, control: ManifestSlot, candidate: ManifestSlot, flags: Partial<Experiment> = { autoAdvance: true, holdGated: true }): Experiment => ({
    experimentId, tag: control.tag, salt: "AAECAwQFBgcICQoLDA0ODw", subjectKey: "request",
    arms: [
      { arm: "control", weightBps: 10000, releaseDigest: releaseDigest([control]), overrides: [] },
      { arm: "candidate", weightBps: 0, releaseDigest: releaseDigest([candidate]), overrides: [candidate] },
    ],
    ramp: PLAN, ...flags,
  });
  /** One hold-gated experiment on TAG, promoted with `rollout_hold`, as AirPrompter writes every multi-step plan. */
  const promoteGated = (flags?: Partial<Experiment>) => {
    const a = slot(TAG, "Version A", "ver_a");
    const b = slot(TAG, "Version B", "ver_b");
    plane.promote([a], { requiredCapabilities: ["rollout_hold"], experiments: [experiment("exp_a", a, b, flags)] });
  };
  const step = (ap: AirPrompterAgent, experimentId = "exp_a") => ap.status().ramps.find((entry) => entry.experimentId === experimentId)!.step;
  const share = (ap: AirPrompterAgent) => {
    const subjects = Array.from({ length: 400 }, (_, i) => `user-${i}`);
    return subjects.filter((subject) => ap.prompt(TAG, { subject }).render({}).arm === "candidate").length / subjects.length;
  };
  return { plane, clock, net, start, slot, experiment, promoteGated, step, share };
}

test("with no clear at all, no host on a hold-gated plan ever leaves step 0", async () => {
  const { plane, clock, start, promoteGated, step, share } = fixture();
  promoteGated();
  const ap = await start();
  try {
    for (let hour = 1; hour <= 12; hour += 1) {
      clock.ms = T0 + hour * H + 60_000;
      // The registry serves no holds at first, then a hold the tick never moved off 0.
      if (hour === 6) plane.setHolds([{ experimentId: "exp_a", atStepIndex: 0 }]);
      await ap.syncNow();
      assert.equal(step(ap), 0, `hour ${hour}`);
    }
    const served = share(ap);
    assert.ok(served > 0.04 && served < 0.17, `step 0 is 10 %: ${served}`);
    assert.deepEqual(ap.heartbeatBody().capabilities, ["rollout_hold", "run_split", "scenario_input", "scenario_repeats", "segment_rules", "segments", "variable_details", "variant_rules"]);
  } finally {
    await ap.stop();
  }
});

test("a host moves from step k to k+1 only on a read after k+1's boundary whose hold is at least k+1, and never past the signed plan", async () => {
  const { plane, clock, start, promoteGated, step, share } = fixture();
  promoteGated();
  const ap = await start();
  try {
    clock.ms = T0 + 1.5 * H;
    plane.setHolds([{ experimentId: "exp_a", atStepIndex: 1 }]);
    await ap.syncNow();
    assert.equal(step(ap), 0, "cleared to 1, read before step 1's boundary");
    clock.ms = T0 + 3 * H;
    assert.equal(step(ap), 0, "the boundary passed and nothing was read after it");
    await ap.syncNow(); // the pointer's 304: its holds read again, now
    assert.equal(step(ap), 1);
    const at25 = share(ap);
    assert.ok(at25 > 0.17 && at25 < 0.33, `~25 %: ${at25}`);
    clock.ms = T0 + 5 * H;
    await ap.syncNow();
    assert.equal(step(ap), 1, "two boundaries passed, one cleared: one step up");
    plane.setHolds([{ experimentId: "exp_a", atStepIndex: 7 }]);
    await ap.syncNow();
    assert.equal(step(ap), 2, "cleared past the plan: the clock's step at the read");
    clock.ms = T0 + 9 * H;
    assert.equal(step(ap), 2, "no read after step 3's boundary");
    await ap.syncNow();
    assert.equal(step(ap), 3, "the plan's last step");
    assert.equal(share(ap), 1);
    // A re-hold brings the next run back down.
    plane.setHolds([{ experimentId: "exp_a", atStepIndex: 1 }]);
    await ap.syncNow();
    assert.equal(step(ap), 1);
  } finally {
    await ap.stop();
  }
});

test("a stale or missing read stops the step: an unreachable registry keeps the host where it is", async () => {
  const { plane, clock, net, start, promoteGated, step } = fixture();
  promoteGated();
  const ap = await start();
  try {
    clock.ms = T0 + 2.5 * H;
    plane.setHolds([{ experimentId: "exp_a", atStepIndex: 3 }]);
    await ap.syncNow();
    assert.equal(step(ap), 1);
    net.up = false;
    clock.ms = T0 + 10 * H;
    await ap.syncNow();
    assert.equal(ap.status().lastSyncOutcome, "unavailable");
    assert.equal(step(ap), 1, "the last read was made at step 1; silence moves nothing");
  } finally {
    await ap.stop();
  }
});

test("the local autoAdvance off switch: the arms' own weights, never a walk; anything else is refused at start", async () => {
  const { plane, clock, start, promoteGated, step, share } = fixture({ autoAdvance: "off" });
  promoteGated();
  plane.setHolds([{ experimentId: "exp_a", atStepIndex: 3 }]);
  const ap = await start();
  try {
    for (const hour of [1.5, 3, 9]) {
      clock.ms = T0 + hour * H;
      await ap.syncNow();
      assert.equal(step(ap), -1);
      assert.equal(ap.status().ramps[0]!.nextStepAt, null);
    }
    assert.equal(share(ap), 0, "the arms say 0 % on the candidate");
  } finally {
    await ap.stop();
  }
  await assert.rejects(start({ autoAdvance: "sometimes" }), (error: unknown) => error instanceof AgentStartError && error.code === "invalid_options");
});

test("switching off freezes a host at the step it serves: walked to step 2, off, plan time and a clear pass, it stays at 2", async () => {
  const { plane, clock, start, promoteGated, step } = fixture();
  promoteGated();
  const ap = await start();
  try {
    clock.ms = T0 + 4.5 * H;
    plane.setHolds([{ experimentId: "exp_a", atStepIndex: 3 }]);
    await ap.syncNow();
    assert.equal(step(ap), 2);
    ap.setAutoAdvance("off");
    clock.ms = T0 + 9 * H;
    await ap.syncNow();
    assert.equal(step(ap), 2, "never dropped back, never walked on");
    assert.equal(ap.status().ramps[0]!.nextStepAt, null);
    ap.setAutoAdvance("on");
    await ap.syncNow();
    assert.equal(step(ap), 3, "on again: it walks from there");
    assert.throws(() => ap.setAutoAdvance("sometimes" as "on"), (error: unknown) => error instanceof AgentStartError && error.code === "invalid_options");
  } finally {
    await ap.stop();
  }
});

test("the experiment's autoAdvance false is not walked either, and a plan that is not hold-gated walks on the clock as before", async () => {
  const { clock, start, promoteGated, step } = fixture();
  promoteGated({ autoAdvance: false, holdGated: true });
  const ap = await start();
  clock.ms = T0 + 9 * H;
  await ap.syncNow();
  assert.equal(step(ap), -1);
  await ap.stop();
  const timed = fixture();
  timed.promoteGated({});
  const host = await timed.start();
  timed.clock.ms = T0 + 5 * H;
  assert.equal(timed.step(host), 2, "no holds asked for: the clock");
  await host.stop();
});

test("holds delivered only by the manifest header step the host like the pointer's", async () => {
  const { plane, clock, start, promoteGated, step } = fixture();
  plane.edgePointerUrl = null;
  plane.holdsCarriers = { pointer: false, header: true };
  promoteGated();
  const ap = await start();
  try {
    clock.ms = T0 + 4.5 * H;
    plane.setHolds([{ experimentId: "exp_a", atStepIndex: 2 }]);
    await ap.syncNow(); // the origin's 304 carries x-agent-holds
    assert.equal(ap.status().lastSyncOutcome, "unchanged");
    assert.equal(step(ap), 2);
  } finally {
    await ap.stop();
  }
});

test("two experiments on one target are held independently", async () => {
  const { plane, clock, start, slot, experiment, step } = fixture();
  const a = slot(TAG, "A", "ver_a");
  const b = slot(TAG, "B", "ver_b");
  const c = slot(TAG_B, "C", "ver_c");
  const d = slot(TAG_B, "D", "ver_d");
  // Each control arm is the whole release: both slots.
  const base = releaseDigest([c, a].sort((x, y) => (x.tag < y.tag ? -1 : 1)));
  const withBase = (e: Experiment): Experiment => ({ ...e, arms: [{ ...e.arms[0]!, releaseDigest: base }, e.arms[1]!] });
  plane.promote([a, c], { requiredCapabilities: ["rollout_hold"], experiments: [withBase(experiment("exp_a", a, b)), withBase(experiment("exp_b", c, d))] });
  const ap = await start();
  try {
    clock.ms = T0 + 9 * H;
    plane.setHolds([{ experimentId: "exp_a", atStepIndex: 0 }, { experimentId: "exp_b", atStepIndex: 3 }]);
    await ap.syncNow();
    assert.deepEqual([step(ap, "exp_a"), step(ap, "exp_b")], [0, 3]);
    // A read with no entry for exp_b keeps it on the step it was on.
    plane.setHolds([{ experimentId: "exp_a", atStepIndex: 1 }]);
    await ap.syncNow();
    assert.deepEqual([step(ap, "exp_a"), step(ap, "exp_b")], [1, 3]);
  } finally {
    await ap.stop();
  }
});

test("a run in progress keeps its pin across a clear, and the next run uses the new step", async () => {
  const { plane, clock, start, promoteGated } = fixture();
  promoteGated();
  const ap = await start();
  try {
    clock.ms = T0 + 9 * H;
    plane.setHolds([{ experimentId: "exp_a", atStepIndex: 0 }]);
    await ap.syncNow();
    // A subject on the control at step 0 (10 %) and on the candidate at step 3 (100 %).
    const subject = Array.from({ length: 50 }, (_, i) => `user-${i}`).find((s) => ap.prompt(TAG, { subject: s }).render({}).arm === "control")!;
    const run = ap.openRun({ subject });
    const first = await run.place(TAG);
    assert.equal(first.kind === "approved" && first.instructions, "Version A");
    plane.setHolds([{ experimentId: "exp_a", atStepIndex: 3 }]);
    await ap.syncNow();
    assert.deepEqual(await run.place(TAG), first, "the step is read once per run, at the slot's first place");
    run.end();
    const next = await ap.run({ subject }, (r) => r.place(TAG));
    assert.equal(next.kind === "approved" && next.instructions, "Version B");
  } finally {
    await ap.stop();
  }
});

test("a minRunsPerStep window is reached by 100 runs, not by 100 model calls", async () => {
  const { plane, clock, start, promoteGated } = fixture();
  promoteGated();
  const ap = await start();
  try {
    clock.ms = T0 + 1.5 * H;
    const usage = { input: 1, cachedInput: 0, output: 1, source: "reported" as const };
    for (let i = 0; i < 100; i += 1) {
      await ap.run({ subject: `user-${i}` }, async (run) => {
        await run.place(TAG);
        for (let call = 0; call < 3; call += 1) run.recordModelCall(TAG, { model: "gpt", latencyMs: 1, usage });
      });
    }
    await ap.run({ subject: "busy" }, async (run) => {
      await run.place(TAG);
      for (let call = 0; call < 100; call += 1) run.recordModelCall(TAG, { model: "gpt", latencyMs: 1, usage });
    });
    (ap as unknown as { spool: { closeWindows(nowMs: number): void } }).spool.closeWindows(clock.ms + 120_000);
    const rows = (ap.drainMemorySink() as Array<{ type: string; count: number; modelCalls: number }>).filter((row) => row.type === "window");
    assert.deepEqual([rows.reduce((sum, row) => sum + row.count, 0), rows.reduce((sum, row) => sum + row.modelCalls, 0)], [101, 400]);
  } finally {
    await ap.stop();
  }
});

test("datastore holds count at holdsFetchedAt and expire after leaseSeconds; an older read never replaces a newer one", async () => {
  const { plane, clock, promoteGated } = fixture();
  promoteGated();
  const fleetKey = generateX25519KeyPair();
  const datastore = new MemoryReleaseDatastore();
  const client = new SyncClient({ baseUrl: "https://api.test", agentId: scope.agentId, target: scope.target, apiKey: plane.apiKey, fetch: plane.fetch() });
  const trustedRoot = trustedRootFromPinnedKey({ purpose: "platform", environment: "prod", pinnedRoot: publicJwkOf(plane.rootKey) });
  const fetchRoot = async () => JSON.parse(await (await plane.fetch()("https://edge.test/roots/prod/root.json", {})).text());
  const pull = () => pullToDatastore({ datastore, client, scope, trustedRoot, fetchRoot, now: () => iso(clock.ms), distributionPublicKey: fleetKey.publicRaw });
  const runtime = () => AirPrompterAgent.start({ ...scope, stateDir: mkdtempSync(join(tmpdir(), "ap-hold-ds-")), root: { pinned: publicJwkOf(plane.rootKey) }, fetch: async () => { throw new Error("no network"); }, distributionKey: fleetKey, datastore: { store: datastore }, telemetry: { sink: "memory" }, now: () => clock.ms });
  const stepOf = (ap: AirPrompterAgent) => ap.status().ramps[0]!.step;

  // The puller reads the pointer's holds at 4.5 h: cleared to 3, the plan at step 2 then.
  clock.ms = T0 + 4.5 * H;
  plane.setHolds([{ experimentId: "exp_a", atStepIndex: 3 }]);
  assert.equal((await pull()).status, "ok");
  const edge = await datastore.edge({ ...scope, region: null });
  assert.deepEqual({ holds: edge?.holds, holdsFetchedAt: edge?.holdsFetchedAt }, { holds: [{ experimentId: "exp_a", atStepIndex: 3 }], holdsFetchedAt: iso(T0 + 4.5 * H) });
  clock.ms = T0 + 5 * H;
  const ap = await runtime();
  assert.equal(stepOf(ap), 2, "read at holdsFetchedAt");
  clock.ms = T0 + 9 * H;
  await ap.hydrate();
  assert.equal(stepOf(ap), 2, "fetched before step 3's boundary: stays");
  await ap.stop();

  // Past the lease (3600 s), a host that starts fresh takes no read from them: step 0.
  clock.ms = T0 + 6 * H;
  const fresh = await runtime();
  assert.equal(stepOf(fresh), 0);
  // The puller's next pointer poll is a 304; it re-reads the holds and the edge record moves with no new row.
  assert.equal((await pull()).status, "unchanged");
  assert.equal((await datastore.edge({ ...scope, region: null }))?.holdsFetchedAt, iso(T0 + 6 * H));
  await fresh.hydrate();
  assert.equal(stepOf(fresh), 2);
  await fresh.stop();

  // One host with both carriers: a pointer read at 9.5 h, then the datastore's older read is not taken over it.
  const { start } = { start: (extra: Record<string, unknown>) => AirPrompterAgent.start({ ...scope, apiKey: plane.apiKey, baseUrl: "https://api.test", stateDir: mkdtempSync(join(tmpdir(), "ap-hold-both-")), root: { pinned: publicJwkOf(plane.rootKey) }, sync: { mode: "resident", pollSeconds: 3600, rootUrl: "https://edge.test/roots/prod/root.json" }, fetch: plane.fetch(), distributionKey: fleetKey, telemetry: { sink: "memory" }, now: () => clock.ms, ...extra }) };
  clock.ms = T0 + 9 * H;
  plane.setHolds([{ experimentId: "exp_a", atStepIndex: 0 }]);
  assert.equal((await pull()).status, "unchanged"); // datastore: hold 0, fetched at 9 h
  plane.setHolds([{ experimentId: "exp_a", atStepIndex: 3 }]);
  clock.ms = T0 + 9.5 * H;
  const both = await start({ datastore: { store: datastore } });
  await both.syncNow();
  assert.equal(stepOf(both), 3, "the pointer read at 9.5 h");
  await both.hydrate();
  assert.equal(stepOf(both), 3, "the datastore's read at 9 h is older and never replaces it");
  await both.stop();

  // A pointer that stops carrying holds holds nothing: the record moves to an empty read, never re-reading the old holds.
  clock.ms = T0 + 10 * H;
  plane.setHolds(null);
  assert.equal((await pull()).status, "unchanged");
  const cleared = await datastore.edge({ ...scope, region: null });
  assert.deepEqual({ holds: cleared?.holds, holdsFetchedAt: cleared?.holdsFetchedAt }, { holds: [], holdsFetchedAt: iso(T0 + 10 * H) });
});
