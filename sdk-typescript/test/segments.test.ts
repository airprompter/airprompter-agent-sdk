/**
 * 4.8.0 (AIR-2694): sealed segments (`protocol/audiences.md` › Segments). The shared vectors (`vectors/segments.json`),
 * the digest, and a run end to end: the resolver reads the served release's block from the same tag snapshot as the
 * variant, the ids ride `audienceIds` on the reference and the window row, and no tag value or label leaves the process.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AirPrompterAgent } from "../packages/sdk/src/agent.js";
import { createPlaintextBundle } from "../packages/sdk/src/core/bundle/apbundle.js";
import { measureSegments, readSegments, runAudienceIds, validAudienceManifest, type ManifestSegments } from "../packages/sdk/src/core/protocol/assignment.js";
import { SUPPORTED_CAPABILITIES } from "../packages/sdk/src/core/protocol/capabilities.js";
import { canonicalJson, sha256Prefixed } from "../packages/sdk/src/core/protocol/canonicalJson.js";
import { publicJwkOf, releaseDigest, releaseDigestInput, trustedRootFromPinnedKey } from "../packages/sdk/src/core/protocol/trust.js";
import type { ManifestPayload } from "../packages/sdk/src/core/protocol/types.js";
import { parseRunRef, runRefKeyFrom } from "../packages/sdk/src/core/render/runRef.js";
import { BundleRelease } from "../packages/sdk/src/core/release/bundleRelease.js";
import { FakeControlPlane } from "../packages/sdk/src/core/testing/index.js";
import { ReleaseResolver } from "../packages/sdk/src/runtime/release/resolver.js";

const protocolPath = (path: string) => new URL(`../../protocol/${path}`, import.meta.url);
const vectors = JSON.parse(readFileSync(protocolPath("vectors/segments.json"), "utf8")) as {
  cases: Array<{ name: string; segments?: ManifestSegments; tags: Record<string, string>; observationIds?: string[]; expected: { readable: boolean; segments: Record<string, { id: string; unknown: boolean }>; audienceIds: string[] } }>;
};
const scope = { organizationId: "org_1", agentId: "agt_segments", target: "prod" as const };
const id = (label: string) => `aud_${label.padEnd(22, "0")}`;
const block: ManifestSegments = {
  attributes: [
    { key: "company_size", match: "range", unknownId: id("Su"), buckets: [{ id: id("Sa"), range: { gte: 1, lt: 11 } }, { id: id("Sb"), range: { gte: 11 } }] },
    { key: "plan", match: "values", unknownId: id("Pu"), buckets: [{ id: id("Pe"), values: ["business", "enterprise"] }, { id: id("Pp"), values: ["pro", "team"] }] },
  ],
};

test("segments.json: each run's bucket per attribute and its audienceIds, by hand", () => {
  assert.ok(vectors.cases.length >= 60);
  for (const c of vectors.cases) {
    const sealed = readSegments(c.segments);
    assert.equal(sealed === null || sealed.whole, c.expected.readable, `${c.name}: readable`);
    const memberships = measureSegments(sealed, c.tags);
    assert.deepEqual({ ...memberships }, c.expected.segments, `${c.name}: segments`);
    assert.deepEqual(runAudienceIds(Object.values(memberships).map((m) => m.id), c.observationIds ?? []), c.expected.audienceIds, `${c.name}: audienceIds`);
  }
});

test("the digest input is { segments, slots } with the block as carried; without a block the bare pins, as before", () => {
  const plane = new FakeControlPlane(scope);
  const slot = plane.slot({ tag: "support.reply", text: "Hello", versionId: "ver_1", variables: [] });
  assert.ok(Array.isArray(releaseDigestInput([slot])));
  assert.equal(releaseDigest([slot], undefined), releaseDigest([slot]));
  assert.equal(releaseDigest([slot], null), releaseDigest([slot]));
  assert.deepEqual(releaseDigestInput([slot], block), { segments: block, slots: releaseDigestInput([slot]) });
  assert.equal(releaseDigest([slot], block), sha256Prefixed(Buffer.from(canonicalJson({ segments: block, slots: releaseDigestInput([slot]) }), "utf8")));
  assert.notEqual(releaseDigest([slot], block), releaseDigest([slot]), "a segment-only change is a new release");
});

test("validAudienceManifest never reads the block: segments a reader cannot read are not measured, never refused", () => {
  const plane = new FakeControlPlane(scope);
  const payload = plane.promote([plane.slot({ tag: "support.reply", text: "Hello", versionId: "ver_1", variables: [] })], { segments: block }).payload;
  assert.equal(validAudienceManifest(payload), true);
  assert.equal(validAudienceManifest({ ...payload, segments: { attributes: [] } } as ManifestPayload), true, "an empty list is no block");
  assert.equal(validAudienceManifest({ ...payload, segments: null } as unknown as ManifestPayload), true, "null is no block");
  assert.equal(validAudienceManifest({ ...payload, segments: { attributes: [{ ...block.attributes[1]!, buckets: [{ id: id("Pe"), values: ["pro"] }, { id: id("Pp"), values: ["pro"] }] }] } } as ManifestPayload), true, "an overlap is not measured, never refused");
  assert.equal(validAudienceManifest({ ...payload, segments: "plan" } as unknown as ManifestPayload), true, "nor is a block of the wrong shape");
  assert.equal(validAudienceManifest({ ...payload, segments: { attributes: [{ key: "plan", match: "later_match", unknownId: id("Pu"), buckets: [{ id: id("Pp"), later_match: "p" }] }] } } as unknown as ManifestPayload), true);
  assert.ok(SUPPORTED_CAPABILITIES.has("segments"), "advisory: reported on the heartbeat, never asked for");
});

test("the resolver exposes ids per attribute from the served release's block, and audienceIds join the observations (segment ids first)", () => {
  const plane = new FakeControlPlane(scope);
  const slot = plane.slot({ tag: "support.reply", text: "Reply", versionId: "ver_1", variables: [] });
  const observed = { audienceId: id("oa"), selector: { mode: "when" as const, when: { key: "region", is: "eu" } }, tag: slot.tag, observeFrom: "2026-01-01T00:00:00Z" };
  plane.promote([slot], { segments: block, observations: [observed] });
  const bundle = createPlaintextBundle({ createdAt: new Date().toISOString(), notAfter: "2027-12-01T00:00:00Z", manifest: plane.manifest!, keySet: plane.root, payloads: [...plane.payloads].map(([contentHash, bytes]) => ({ contentHash: contentHash as `sha256:${string}`, byteLength: bytes.length, bytes: bytes.toString("base64url") })) });
  const loaded = BundleRelease.load({ bundle, root: trustedRootFromPinnedKey({ purpose: "platform", environment: "prod", pinnedRoot: publicJwkOf(plane.rootKey) }), scope, now: new Date().toISOString() });
  assert.ok(loaded.ok, JSON.stringify(loaded));
  let tags: Record<string, string> = { plan: "team", company_size: "250", region: "eu" };
  const resolver = new ReleaseResolver({ release: loaded.release.current(), tags: () => tags, runRefKey: Buffer.alloc(32, 7), agentId: scope.agentId, target: scope.target, instanceId: "host-1", nowMs: () => Date.now() });
  const outcome = resolver.resolve(slot.tag);
  assert.ok(outcome.ok);
  assert.deepEqual(outcome.segments, { company_size: { id: id("Sb"), unknown: false }, plan: { id: id("Pp"), unknown: false } });
  assert.deepEqual(outcome.audienceIds, [id("Pp"), id("Sb"), id("oa")]);
  assert.ok(Object.isFrozen(outcome.segments) && Object.isFrozen(outcome.segments!.plan), "a caller cannot edit what the run holds");
  assert.equal(JSON.stringify(outcome.segments).includes("team"), false, "ids only: no tag value");
  tags = { plan: "free" };
  const unknown = resolver.resolve(slot.tag);
  assert.ok(unknown.ok);
  assert.deepEqual(unknown.segments, { company_size: { id: id("Su"), unknown: true }, plan: { id: id("Pu"), unknown: true } });
  assert.deepEqual(unknown.audienceIds, [id("Pu"), id("Su")]);
  // The tags a call passes are the snapshot the variant reads, so they are the one the segments read too.
  const passed = resolver.resolve(slot.tag, undefined, { plan: "enterprise", company_size: "3" });
  assert.ok(passed.ok);
  assert.deepEqual(passed.audienceIds, [id("Pe"), id("Sa")]);
  const rendered = resolver.render(passed);
  assert.deepEqual(parseRunRef(rendered.runRef, Buffer.alloc(32, 7))?.entries[0]?.audienceIds, [id("Pe"), id("Sa")], "the reference carries the ids");
});

const nothingMeasured = [
  ["no block", undefined],
  ["an empty attributes list", { attributes: [] }],
  ["a block unreadable as a whole", { attributes: [block.attributes[1]!, { key: "tier", match: "values", unknownId: id("Tu"), buckets: [{ id: id("Pe"), values: ["gold"] }] }] }],
  ["a block whose every attribute is skipped", { attributes: [{ ...block.attributes[1]!, match: "later_match" }] }],
] as const;
for (const [label, segments] of nothingMeasured) {
  test(`a release with ${label} measures nothing: no segments and no audienceIds`, () => {
    const plane = new FakeControlPlane(scope);
    const slot = plane.slot({ tag: "support.reply", text: "Reply", versionId: "ver_1", variables: [] });
    plane.promote([slot], segments ? { segments: segments as ManifestSegments } : {});
    const bundle = createPlaintextBundle({ createdAt: new Date().toISOString(), notAfter: "2027-12-01T00:00:00Z", manifest: plane.manifest!, keySet: plane.root, payloads: [...plane.payloads].map(([contentHash, bytes]) => ({ contentHash: contentHash as `sha256:${string}`, byteLength: bytes.length, bytes: bytes.toString("base64url") })) });
    const loaded = BundleRelease.load({ bundle, root: trustedRootFromPinnedKey({ purpose: "platform", environment: "prod", pinnedRoot: publicJwkOf(plane.rootKey) }), scope, now: new Date().toISOString() });
    assert.ok(loaded.ok);
    const outcome = new ReleaseResolver({ release: loaded.release.current(), runRefKey: Buffer.alloc(32, 7), agentId: scope.agentId, target: scope.target, instanceId: "host-1", nowMs: () => Date.now() }).resolve(slot.tag, undefined, { plan: "team" });
    assert.ok(outcome.ok);
    assert.equal("segments" in outcome, false);
    assert.equal("audienceIds" in outcome, false);
  });
}

test("an agent on a sealed block: the run's ids ride the reference and the window row; the heartbeat lists segments and no tag value", async () => {
  const plane = new FakeControlPlane(scope);
  const slot = plane.slot({ tag: "support.reply", text: "Reply", versionId: "ver_1", variables: [] });
  plane.promote([slot], { segments: block });
  const ap = await AirPrompterAgent.start({
    ...scope, apiKey: plane.apiKey, baseUrl: "https://api.test", stateDir: mkdtempSync(join(tmpdir(), "ap-segments-")),
    root: { pinned: publicJwkOf(plane.rootKey) }, sync: { mode: "resident", pollSeconds: 3600, rootUrl: "https://edge.test/roots/prod/root.json" },
    fetch: plane.fetch(), telemetry: { sink: "memory" }, tags: { plan: "enterprise", company_size: "7" },
  });
  try {
    const rendered = ap.prompt(slot.tag).render({});
    assert.deepEqual(rendered.audienceIds, [id("Pe"), id("Sa")]);
    assert.deepEqual(ap.prompt(slot.tag, { tags: { company_size: "many" } }).render({}).audienceIds, [id("Pe"), id("Su")], "call tags override process tags");
    const key = runRefKeyFrom(plane.apiKey, scope.agentId, scope.target);
    assert.deepEqual(parseRunRef(rendered.runRef, key)?.entries[0]?.audienceIds, [id("Pe"), id("Sa")]);
    await ap.run({ subject: "ann" }, async (run) => {
      await run.place(slot.tag);
      run.recordModelCall(slot.tag, { model: slot.model, latencyMs: 1, usage: { input: 1, cachedInput: 0, output: 1, source: "reported" } });
    });
    (ap as unknown as { spool: { closeWindows(nowMs: number): void } }).spool.closeWindows(Date.now() + 120_000);
    const rows = (ap.drainMemorySink() as Array<{ type?: string; v?: number; tag?: string; count?: number; audienceIds?: string[] }>).filter((row) => row.type === "window" && row.tag === slot.tag && (row.count ?? 0) > 0);
    assert.deepEqual(rows.map((row) => [row.v, row.audienceIds]), [[5, [id("Pe"), id("Sa")]]], "telemetry reuses audienceIds; the row stays v5");
    const heartbeat = ap.heartbeatBody();
    assert.ok((heartbeat.capabilities as string[]).includes("segments"));
    const text = JSON.stringify(heartbeat);
    for (const value of ["enterprise", "\"7\""]) assert.equal(text.includes(value), false, `no tag value: ${value}`);
  } finally {
    await ap.stop();
  }
});

test("a block this host cannot read is served: the readable part is measured, and segments_unreadable is logged once per activation", async () => {
  const plane = new FakeControlPlane(scope);
  const slot = plane.slot({ tag: "support.reply", text: "Reply", versionId: "ver_1", variables: [] });
  // `plan` carries a bucket with both members, so it goes unread; `company_size` is still measured.
  const partly = { attributes: [block.attributes[0]!, { ...block.attributes[1]!, buckets: [{ id: id("Pe"), values: ["enterprise"], range: { gte: 1 } }] }] } as ManifestSegments;
  plane.promote([slot], { segments: partly });
  const events: Array<Record<string, unknown>> = [];
  const ap = await AirPrompterAgent.start({
    ...scope, apiKey: plane.apiKey, baseUrl: "https://api.test", stateDir: mkdtempSync(join(tmpdir(), "ap-segments-")),
    root: { pinned: publicJwkOf(plane.rootKey) }, sync: { mode: "resident", pollSeconds: 3600, rootUrl: "https://edge.test/roots/prod/root.json" },
    fetch: plane.fetch(), telemetry: { sink: "memory" }, tags: { plan: "enterprise", company_size: "7" }, logger: (event) => void events.push(event),
  });
  try {
    assert.deepEqual(ap.prompt(slot.tag).render({}).audienceIds, [id("Sa")]);
    assert.deepEqual(ap.prompt(slot.tag).render({}).audienceIds, [id("Sa")]);
    // The line says nothing but the release (the host's own fields aside): no `unreadable` member.
    assert.deepEqual(events.filter((event) => event.event === "segments_unreadable").map(({ sdk: _sdk, agentId: _agentId, target: _target, ...line }) => line), [{ event: "segments_unreadable", generation: plane.manifest!.payload.generation }]);
  } finally {
    await ap.stop();
  }
});

test("the pin a run holds carries the slot's segments, as the resolver measured them (ap.run, AIR-2683 reads run.segment from it)", async () => {
  const plane = new FakeControlPlane(scope);
  const slot = plane.slot({ tag: "support.reply", text: "Reply", versionId: "ver_1", variables: [] });
  plane.promote([slot], { segments: block });
  const ap = await AirPrompterAgent.start({
    ...scope, apiKey: plane.apiKey, baseUrl: "https://api.test", stateDir: mkdtempSync(join(tmpdir(), "ap-segments-")),
    root: { pinned: publicJwkOf(plane.rootKey) }, sync: { mode: "resident", pollSeconds: 3600, rootUrl: "https://edge.test/roots/prod/root.json" },
    fetch: plane.fetch(), telemetry: { sink: "memory" }, tags: { plan: "enterprise", company_size: "7" },
  });
  try {
    const pinOf = (run: unknown) => (run as { resolved: Map<string, { segments?: unknown }> }).resolved.get(slot.tag)?.segments;
    // The facade's path (a render inside the run resolves through the facade) and the runtime's (`place`) pin the same.
    const viaFacade = await ap.run({ subject: "ann", tags: { company_size: "many" } }, (run) => {
      ap.prompt(slot.tag).render({});
      return pinOf(run);
    });
    const viaPlace = await ap.run({ subject: "ann", tags: { company_size: "many" } }, async (run) => {
      await run.place(slot.tag);
      return pinOf(run);
    });
    const expected = { company_size: { id: id("Su"), unknown: true }, plan: { id: id("Pe"), unknown: false } };
    assert.deepEqual(viaFacade, expected, "the run's merged tags, read once at the first place");
    assert.deepEqual(viaPlace, expected);
  } finally {
    await ap.stop();
  }
});

/**
 * The agent's clock: wall time moved forward to the start of the next minute, so a test's runs land in one spool minute.
 * Window rows are per minute (spool-format.md): on wall time, runs either side of a boundary split one row in two.
 */
function minuteAlignedClock(): () => number {
  const shift = 60_000 - (Date.now() % 60_000);
  return () => Date.now() + shift;
}

test("every run is collected: with no block, or a block none of which is readable, its window row still goes out, with no audienceIds; segments attach only when measured", async () => {
  const wholeUnreadable = { attributes: [block.attributes[0]!, { ...block.attributes[1]!, unknownId: block.attributes[0]!.unknownId }] } as ManifestSegments;
  for (const [label, segments, expected] of [["no block", undefined, undefined], ["a block none of which is readable", wholeUnreadable, undefined], ["a block", block, [id("Pe"), id("Sa")]]] as const) {
    const plane = new FakeControlPlane(scope);
    const clock = minuteAlignedClock();
    const slot = plane.slot({ tag: "support.reply", text: "Reply", versionId: "ver_1", variables: [] });
    plane.promote([slot], segments ? { segments } : {});
    const ap = await AirPrompterAgent.start({
      ...scope, apiKey: plane.apiKey, baseUrl: "https://api.test", stateDir: mkdtempSync(join(tmpdir(), "ap-segments-")),
      root: { pinned: publicJwkOf(plane.rootKey) }, sync: { mode: "resident", pollSeconds: 3600, rootUrl: "https://edge.test/roots/prod/root.json" },
      fetch: plane.fetch(), telemetry: { sink: "memory" }, tags: { plan: "enterprise", company_size: "7" }, now: clock,
    });
    try {
      for (const subject of ["ann", "bob"]) {
        await ap.run({ subject }, async (run) => {
          await run.place(slot.tag);
          run.recordModelCall(slot.tag, { model: slot.model, latencyMs: 1, usage: { input: 1, cachedInput: 0, output: 1, source: "reported" } });
        });
      }
      (ap as unknown as { spool: { closeWindows(nowMs: number): void } }).spool.closeWindows(clock() + 120_000);
      const rows = (ap.drainMemorySink() as Array<{ type?: string; tag?: string; count?: number; audienceIds?: string[] }>).filter((row) => row.type === "window" && row.tag === slot.tag && (row.count ?? 0) > 0);
      assert.equal(rows.reduce((sum, row) => sum + (row.count ?? 0), 0), 2, `${label}: both runs counted`);
      assert.deepEqual(rows.map((row) => row.audienceIds), [expected], `${label}: audienceIds only when measured`);
    } finally {
      await ap.stop();
    }
  }
});
