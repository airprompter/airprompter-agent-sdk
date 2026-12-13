/**
 * AIR-2002: protocol/vectors/no-stranding.json through the TypeScript SDK's source, on the same driver the conformance
 * harness runs on the built dist (conformance/adapters/no-stranding.mjs). A host that verified a release keeps
 * rendering it through every event AirPrompter can cause, and what healthz reports (`degraded`) never comes with a
 * refused render. Parity with `sdk-python/tests/test_no_stranding.py`.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import * as agent from "../packages/sdk/src/agent.js";
import * as core from "../packages/sdk/src/core/index.js";
import * as kit from "../packages/sdk/src/core/testing/index.js";
import * as sync from "../packages/sdk/src/sync/index.js";

interface Case {
  name: string;
  /** Not met yet: `expected` is the answer the SDK should give (see the generator). */
  open?: string;
  pastGrace?: string;
  verified: { text: string; leaseSeconds?: number } | null;
  events: Array<Record<string, unknown>>;
  expected: Record<string, unknown>;
}
type ServeAfter = (input: { slot: string; verified: Case["verified"]; events: Case["events"] }) => Promise<Record<string, unknown>>;

const vector = JSON.parse(readFileSync(new URL("../../protocol/vectors/no-stranding.json", import.meta.url), "utf8")) as { slot: string; cases: Case[] };
// A plain module beside the adapters, typed here at the one place it is used.
const driver = new URL("../../conformance/adapters/no-stranding.mjs", import.meta.url).href;
const { noStrandingOps } = (await import(driver)) as { noStrandingOps: (sdk: { agent: unknown; plane: unknown; core: unknown; sync: unknown }) => { serveAfter: ServeAfter } };
const { serveAfter } = noStrandingOps({ agent, plane: kit, core, sync });

test("the vector has every kind of event the ticket names, the cold start, and combined sequences", () => {
  const kinds = new Set(vector.cases.flatMap((c) => c.events.map((e) => e.kind)));
  for (const kind of ["key_revoked", "control_plane", "payload_missing", "next_manifest_protocol", "next_manifest_capability", "lease_lapsed", "root_rotated", "root_expired", "restart"]) assert.ok(kinds.has(kind), kind);
  assert.ok(vector.cases.length >= 12);
  assert.ok(vector.cases.some((c) => c.verified === null));
  assert.ok(vector.cases.filter((c) => c.events.length >= 3).length >= 3);
});

for (const c of vector.cases) {
  test(`no-stranding: ${c.name}`, async () => {
    const got = await serveAfter({ slot: vector.slot, verified: c.verified, events: c.events });
    if (c.open) {
      // Still missed, as recorded, and only that way (the host started, healthz answered); once met, `open` goes.
      assert.equal(got.started, true);
      assert.ok(got.healthz === "ok" || got.healthz === "degraded");
      assert.notDeepEqual(got, c.expected, "this SDK now gives the expected answer: remove `open` from the case");
      return;
    }
    assert.deepEqual(got, c.expected);
    // The guarantee itself, whatever the vector says: a host that verified a release renders; healthz never refuses. A
    // new host from a forged fleet copy verified nothing (AIR-2673); past D39's grace a host stops serving by design.
    if (c.verified && !c.pastGrace && !c.events.some((e) => String(e.kind).startsWith("fleet_copy_"))) assert.equal(got.renders, true);
    assert.equal(got.started, true);
    assert.ok(got.healthz === "ok" || got.healthz === "degraded");
  });
}
