/**
 * AIR-2002 across protocol minors, with real builds on both sides: the published SDK 1.0.0-rc.8 (protocol 4.6.0,
 * installed as the dev dependency `agent-sdk-protocol-4-6`) and this repository's SDK (protocol 4.7.0).
 *
 * - A 4.6.0 SDK fed by a 4.7.0 service passes the whole no-stranding vector, except the cases fixed after it shipped
 *   (`sdkSince` later than its own version), which it must still miss.
 * - This SDK fed by a 4.6.0 service passes it too.
 * - A host upgraded from 4.6.0 to 4.7.0, or rolled back, while AirPrompter is unreachable keeps serving what it
 *   verified from its store (no kept Freeze in the store here; 1.0.0-rc.8 reads store format 3, readers since
 *   1.0.0-rc.7, but no test here rolls back over one).
 *
 * The vector's own minor cases (a later and an earlier minor) hold the same rule in both languages on every SDK; this
 * file proves it once on code that shipped. When the dev dependency moves, keep it one protocol minor behind (1.0.0-rc.8
 * misses what `sdkSince: 1.0.0-rc.9` names: a new host from the fleet's copy after the root expired, healthz `root_expired`,
 * a strict `issuedAt`, a signing key's `notAfter` read when the release was issued, and the 60-day grace at its edge).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import * as agent from "../packages/sdk/src/agent.js";
import * as core from "../packages/sdk/src/core/index.js";
import { PROTOCOL_VERSION } from "../packages/sdk/src/core/protocol/version.js";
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

// The earlier SDK by its package name, so the type checker never reads its declarations (it is not this program).
const previousName = "agent-sdk-protocol-4-6";
const previous = (await import(previousName)) as { AirPrompterAgent: unknown; PROTOCOL_VERSION: string; SDK_VERSION: string };
const previousTesting = (await import(`${previousName}/testing`)) as { FakeControlPlane: unknown };

const minorOf = (version: string) => version.split(".").slice(0, 2).join(".");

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
    ["1.0.0-rc.8", "1.0.0-rc.8", true],
    ["1.0.0-rc.9", "1.0.0-rc.8", true],
    ["1.0.0-rc.10", "1.0.0-rc.9", true],
    ["1.0.0-rc.7", "1.0.0-rc.8", false],
    ["1.0.0", "1.0.0-rc.8", true],
    ["1.0.0-rc.8", "1.0.0", false],
    ["0.9.9", "1.0.0-rc.1", false],
    ["1.1.0-rc.1", "1.0.0", true],
  ] as const) assert.equal(sdkAtLeast(v, since), want, `${v} >= ${since}`);
  assert.throws(() => sdkAtLeast("1.0.0rc8", "1.0.0-rc.8"), /not an SDK version/);
});

test("the earlier SDK speaks the protocol minor before this one, on the same major", () => {
  const [major, minor] = PROTOCOL_VERSION.split(".").map(Number);
  assert.equal(minorOf(previous.PROTOCOL_VERSION), `${major}.${minor! - 1}`, `${previousName} is protocol ${previous.PROTOCOL_VERSION}; this SDK is ${PROTOCOL_VERSION}`);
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
