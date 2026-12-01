/**
 * AIR-2002 across protocol minors, with real builds on both sides: the published SDK 1.0.0-rc.6 (protocol 4.5.0,
 * installed as the dev dependency `agent-sdk-protocol-4-5`) and this repository's SDK (protocol 4.6.0).
 *
 * - A 4.5.0 SDK fed by a 4.6.0 service passes the whole no-stranding vector.
 * - This SDK fed by a 4.5.0 service passes it too.
 * - A host upgraded from 4.5.0 to 4.6.0, or rolled back, while AirPrompter is unreachable keeps serving what it
 *   verified from its store. A rollback holds only while the store holds no kept Freeze: 1.0.0-rc.6 refuses a store
 *   with the format 3 record (`store_newer`), fail-closed by design (`protocol/store-format.md` › Format 3).
 *
 * The vector's own minor cases (a later and an earlier minor) hold the same rule in both languages on every SDK; this
 * file proves it once on code that shipped. When the dev dependency moves, keep it one protocol minor behind.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import * as agent from "../packages/sdk/src/agent.js";
import * as core from "../packages/sdk/src/core/index.js";
import { PROTOCOL_VERSION } from "../packages/sdk/src/core/protocol/version.js";
import * as kit from "../packages/sdk/src/core/testing/index.js";

interface Case {
  name: string;
  open?: string;
  sdkSince?: string;
  verified: { text: string; leaseSeconds?: number } | null;
  events: Array<Record<string, unknown>>;
  expected: Record<string, unknown>;
}
type ServeAfter = (input: { slot: string; verified: Case["verified"]; events: Case["events"] }) => Promise<Record<string, unknown>>;
type Ops = (sdk: { agent: unknown; plane: unknown; core: unknown; restartAgent?: unknown }) => { serveAfter: ServeAfter };

const vector = JSON.parse(readFileSync(new URL("../../protocol/vectors/no-stranding.json", import.meta.url), "utf8")) as { slot: string; cases: Case[] };
const { noStrandingOps } = (await import(new URL("../../conformance/adapters/no-stranding.mjs", import.meta.url).href)) as { noStrandingOps: Ops };

// The earlier SDK by its package name, so the type checker never reads its declarations (it is not this program).
const previousName = "agent-sdk-protocol-4-5";
const previous = (await import(previousName)) as { AirPrompterAgent: unknown; PROTOCOL_VERSION: string };
const previousTesting = (await import(`${previousName}/testing`)) as { FakeControlPlane: unknown };

const minorOf = (version: string) => version.split(".").slice(0, 2).join(".");

test("the earlier SDK speaks the protocol minor before this one, on the same major", () => {
  const [major, minor] = PROTOCOL_VERSION.split(".").map(Number);
  assert.equal(minorOf(previous.PROTOCOL_VERSION), `${major}.${minor! - 1}`, `${previousName} is protocol ${previous.PROTOCOL_VERSION}; this SDK is ${PROTOCOL_VERSION}`);
});

// The earlier SDK's agent; this repository's control plane, which seals at this protocol.
const olderReader = noStrandingOps({ agent: previous, plane: kit, core }).serveAfter;
// This SDK's agent; the earlier SDK's control plane, which seals at its own protocol. Root ceremonies use this kit's helpers.
const olderService = noStrandingOps({ agent, plane: { ...kit, FakeControlPlane: previousTesting.FakeControlPlane }, core }).serveAfter;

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
  if (c.sdkSince) {
    // Fixed after the earlier build shipped: it still misses the case, and this SDK meets it (the test below).
    test(`a ${previous.PROTOCOL_VERSION} SDK still misses what ${c.sdkSince} fixed: ${c.name}`, async () => {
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
  const { serveAfter } = noStrandingOps({ agent: previous, plane: kit, core, restartAgent: agent });
  const got = await serveAfter({ slot: vector.slot, verified, events: [...down, { kind: "restart", failures: 1 }] });
  assert.deepEqual({ renders: got.renders, text: got.text, generation: got.generation, healthz: got.healthz }, { renders: true, text: verified.text, generation: 1, healthz: "ok" });
});

test(`a host rolled back from ${PROTOCOL_VERSION} to ${previous.PROTOCOL_VERSION} while AirPrompter is down serves what it verified`, async () => {
  const { serveAfter } = noStrandingOps({ agent, plane: kit, core, restartAgent: previous });
  const got = await serveAfter({ slot: vector.slot, verified, events: [...down, { kind: "restart", failures: 1 }] });
  assert.deepEqual({ renders: got.renders, text: got.text, generation: got.generation, healthz: got.healthz }, { renders: true, text: verified.text, generation: 1, healthz: "ok" });
});
