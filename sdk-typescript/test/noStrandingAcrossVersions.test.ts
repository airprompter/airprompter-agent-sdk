/**
 * AIR-2002 across protocol patches, with real builds on both sides: a published SDK on an earlier patch of this
 * SDK's protocol line (installed as the dev dependency named by `PREVIOUS`) and this repository's SDK.
 *
 * - The earlier SDK fed by this SDK's service passes the whole no-stranding vector, except the cases fixed after it
 *   shipped (`sdkSince` later than its own version), which it must still miss.
 * - This SDK fed by the earlier SDK's service passes it too.
 * - A host upgraded from the earlier SDK, or rolled back to it, while AirPrompter is unreachable keeps serving what it
 *   verified from its store.
 *
 * Not run on 0.4.8, the first release of the 0.4 line (the beta renumber; protocol 4.Y.0 is now 0.4.Y): no published
 * SDK reads the 0.4 line before it. The 1.0.0-rc.* builds it supersedes read only the retired 4.x numbering, so they
 * refuse every 0.4 release and cannot stand in. The skip expires on its own: while `PREVIOUS` is null the file asserts
 * that this SDK is 0.4.8, so the first release after it fails here until the dev dependency
 * `"agent-sdk-previous": "npm:@airprompter/agent-sdk@0.4.8"` is added and `PREVIOUS` names it. The earlier SDK must be
 * on this SDK's protocol line at the same or an earlier protocol patch (an SDK-only fix speaks the protocol it shipped
 * with, so equal is allowed).
 *
 * The vector's own patch cases (a later and an earlier patch) hold the same rule in both languages on every SDK.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import * as agent from "../packages/sdk/src/agent.js";
import * as core from "../packages/sdk/src/core/index.js";
import { protocolLine } from "../packages/sdk/src/core/protocol/trust.js";
import { PROTOCOL_VERSION, SDK_VERSION } from "../packages/sdk/src/core/protocol/version.js";
import * as kit from "../packages/sdk/src/core/testing/index.js";
import * as sync from "../packages/sdk/src/sync/index.js";

interface Case {
  name: string;
  open?: string;
  sdkSince?: string;
  verified: { text: string; leaseSeconds?: number } | null;
  events: Array<Record<string, unknown>>;
  expected: Record<string, unknown>;
}
type ServeAfter = (input: { slot: string; verified: Case["verified"]; events: Case["events"] }) => Promise<Record<string, unknown>>;
type Ops = (sdk: { agent: unknown; plane: unknown; core: unknown; sync: unknown; restartAgent?: unknown }) => { serveAfter: ServeAfter };

const vector = JSON.parse(readFileSync(new URL("../../protocol/vectors/no-stranding.json", import.meta.url), "utf8")) as { slot: string; cases: Case[] };
const { noStrandingOps } = (await import(new URL("../../conformance/adapters/no-stranding.mjs", import.meta.url).href)) as { noStrandingOps: Ops };

/** The earlier SDK's dev dependency name, or null while no published SDK speaks an earlier patch of this line. */
const PREVIOUS: string | null = null;

const patchOf = (version: string) => Number(version.split(".")[2]);

/** Semver precedence for the SDK's own versions (`X.Y.Z` and `X.Y.Z-rc.N`): whether `version` is `since` or later. */
function sdkAtLeast(version: string, since: string): boolean {
  const parse = (v: string) => {
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.]+))?$/.exec(v);
    if (!m) throw new Error(`sdkAtLeast: not an SDK version: ${v}`);
    return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] === undefined ? null : m[4].split(".") };
  };
  const a = parse(version);
  const b = parse(since);
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return a.core[i]! > b.core[i]!;
  if (a.pre === null || b.pre === null) return a.pre === null;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === undefined || y === undefined) return x !== undefined;
    if (x === y) continue;
    const nx = /^\d+$/.test(x) ? Number(x) : null;
    const ny = /^\d+$/.test(y) ? Number(y) : null;
    if (nx !== null && ny !== null) return nx > ny;
    if (nx !== null || ny !== null) return ny !== null;
    return x > y;
  }
  return true;
}

test("sdkAtLeast orders the SDK's release versions", () => {
  for (const [v, since, want] of [
    ["0.4.8", "0.4.8", true],
    ["0.4.9", "0.4.8", true],
    ["0.4.10", "0.4.9", true],
    ["0.4.7", "0.4.8", false],
    ["0.7.0-rc.1", "0.7.0-rc.0", true],
    ["0.7.0", "0.7.0-rc.1", true],
    ["0.7.0-rc.1", "0.7.0", false],
    ["0.4.99", "0.7.0-rc.0", false],
  ] as const) assert.equal(sdkAtLeast(v, since), want, `${v} >= ${since}`);
  assert.throws(() => sdkAtLeast("0.7.0rc1", "0.7.0-rc.1"), /not an SDK version/);
});

if (PREVIOUS === null) {
  test("across versions: not run on 0.4.8, the first release of the 0.4 line; the release after it must name 0.4.8 as PREVIOUS", () => {
    assert.equal(SDK_VERSION, "0.4.8", "this SDK is past 0.4.8: add the dev dependency agent-sdk-previous (npm:@airprompter/agent-sdk@0.4.8) and set PREVIOUS to it");
  });
} else {
  await acrossVersions(PREVIOUS);
}

async function acrossVersions(previousName: string): Promise<void> {
// The earlier SDK by its package name, so the type checker never reads its declarations (it is not this program).
const previous = (await import(previousName)) as { AirPrompterAgent: unknown; PROTOCOL_VERSION: string; SDK_VERSION: string };
const previousTesting = (await import(`${previousName}/testing`)) as { FakeControlPlane: unknown };

test("the earlier SDK speaks this SDK's protocol line, at the same or an earlier patch", () => {
  const said = `${previousName} is protocol ${previous.PROTOCOL_VERSION}; this SDK is ${PROTOCOL_VERSION}`;
  assert.equal(protocolLine(previous.PROTOCOL_VERSION), protocolLine(PROTOCOL_VERSION), said);
  assert.ok(patchOf(previous.PROTOCOL_VERSION) <= patchOf(PROTOCOL_VERSION), said);
});

// The earlier SDK's agent; this repository's control plane, which seals at this protocol.
const olderReader = noStrandingOps({ agent: previous, plane: kit, core, sync }).serveAfter;
// This SDK's agent; the earlier SDK's control plane, which seals at its own protocol. Root ceremonies use this kit's helpers.
const olderService = noStrandingOps({ agent, plane: { ...kit, FakeControlPlane: previousTesting.FakeControlPlane }, core, sync }).serveAfter;

/** The vector's rule: an open case is passed while still missed; any other case answers exactly `expected`. */
function judge(c: Case, got: Record<string, unknown>): void {
  if (c.open) {
    assert.equal(got.started, true);
    assert.ok(got.healthz === "ok" || got.healthz === "degraded");
    assert.notDeepEqual(got, c.expected, "this SDK now gives the expected answer: remove `open` from the case");
  }
  else assert.deepEqual(got, c.expected);
}

for (const c of vector.cases) {
  if (c.sdkSince && !sdkAtLeast(previous.SDK_VERSION, c.sdkSince)) {
    // Fixed after the earlier build shipped: it still misses the case, and this SDK meets it (the test below).
    test(`a ${previous.PROTOCOL_VERSION} SDK (${previous.SDK_VERSION}) still misses what ${c.sdkSince} fixed: ${c.name}`, async () => {
      assert.notDeepEqual(await olderReader({ slot: vector.slot, verified: c.verified, events: c.events }), c.expected);
    });
  } else {
    test(`a ${previous.PROTOCOL_VERSION} SDK fed by a ${PROTOCOL_VERSION} service: ${c.name}`, async () => {
      judge(c, await olderReader({ slot: vector.slot, verified: c.verified, events: c.events }));
    });
  }
  test(`this SDK fed by a ${previous.PROTOCOL_VERSION} service: ${c.name}`, async () => {
    judge(c, await olderService({ slot: vector.slot, verified: c.verified, events: c.events }));
  });
}

const verified = { text: "Reply from generation 1", leaseSeconds: 3600 };
const down = [{ kind: "control_plane", status: 503, failures: 1 }];

test(`a host upgraded from ${previous.PROTOCOL_VERSION} to ${PROTOCOL_VERSION} while AirPrompter is down serves what it verified`, async () => {
  const { serveAfter } = noStrandingOps({ agent: previous, plane: kit, core, sync, restartAgent: agent });
  const got = await serveAfter({ slot: vector.slot, verified, events: [...down, { kind: "restart", failures: 1 }] });
  assert.deepEqual({ renders: got.renders, text: got.text, generation: got.generation, healthz: got.healthz }, { renders: true, text: verified.text, generation: 1, healthz: "ok" });
});

test(`a host rolled back from ${PROTOCOL_VERSION} to ${previous.PROTOCOL_VERSION} while AirPrompter is down serves what it verified`, async () => {
  const { serveAfter } = noStrandingOps({ agent, plane: kit, core, sync, restartAgent: previous });
  const got = await serveAfter({ slot: vector.slot, verified, events: [...down, { kind: "restart", failures: 1 }] });
  assert.deepEqual({ renders: got.renders, text: got.text, generation: got.generation, healthz: got.healthz }, { renders: true, text: verified.text, generation: 1, healthz: "ok" });
});
}
