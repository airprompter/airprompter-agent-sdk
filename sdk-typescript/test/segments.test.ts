/**
 * 0.4.8 (AIR-2694): sealed segments (`protocol/audiences.md` › Segments). The shared vectors (`vectors/segments.json`),
 * the digest, and a run end to end: the resolver reads the served release's block from the same tag snapshot as the
 * variant, the ids ride `audienceIds` on the reference and the window row, and no tag value or label leaves the process.
 * AIR-2683: the prompt handle's `servedSegments`, `segments` and `bySegment`, read through the slot's pin, and the shared
 * `bySegment` vectors.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { AirPrompterAgent } from "../packages/sdk/src/agent.js";
import { createPlaintextBundle } from "../packages/sdk/src/core/bundle/apbundle.js";
import { measureSegments, readSegments, runAudienceIds, validAudienceManifest, type ManifestSegments } from "../packages/sdk/src/core/protocol/assignment.js";
import { SUPPORTED_CAPABILITIES } from "../packages/sdk/src/core/protocol/capabilities.js";
import { canonicalJson, sha256Prefixed } from "../packages/sdk/src/core/protocol/canonicalJson.js";
import { publicJwkOf, releaseDigest, releaseDigestInput, trustedRootFromPinnedKey } from "../packages/sdk/src/core/protocol/trust.js";
import type { ManifestPayload, ManifestSlot, SlotVariant } from "../packages/sdk/src/core/protocol/types.js";
import { parseRunRef, runRefKeyFrom } from "../packages/sdk/src/core/render/runRef.js";
import { BundleRelease } from "../packages/sdk/src/core/release/bundleRelease.js";
import { bySegment, segmentAttributeIndex, segmentKeyIds, SEGMENT_KEY_INVALID } from "../packages/sdk/src/core/protocol/segments.js";
import { FakeControlPlane } from "../packages/sdk/src/core/testing/index.js";
import { ReleaseResolver } from "../packages/sdk/src/runtime/release/resolver.js";
import { testing } from "../packages/sdk/src/testing.js";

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
  const bundle = createPlaintextBundle({ createdAt: new Date().toISOString(), notAfter: new Date(Date.now() + 90 * 86_400_000).toISOString(), manifest: plane.manifest!, keySet: plane.root, payloads: [...plane.payloads].map(([contentHash, bytes]) => ({ contentHash: contentHash as `sha256:${string}`, byteLength: bytes.length, bytes: bytes.toString("base64url") })) });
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
    const bundle = createPlaintextBundle({ createdAt: new Date().toISOString(), notAfter: new Date(Date.now() + 90 * 86_400_000).toISOString(), manifest: plane.manifest!, keySet: plane.root, payloads: [...plane.payloads].map(([contentHash, bytes]) => ({ contentHash: contentHash as `sha256:${string}`, byteLength: bytes.length, bytes: bytes.toString("base64url") })) });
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

test("the pin a run holds carries the slot's segments, as the resolver measured them (ap.run; AIR-2683's prompt handle reads it)", async () => {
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

// ---------------------------------------------------------------------------
// AIR-2683: the served segments and `bySegment`, from the slot's pin.
// ---------------------------------------------------------------------------

type BySegmentVector = { name: string; block?: unknown; segments?: Record<string, string>; branches: Array<{ ids?: string[]; key: string; value: unknown }>; default: unknown; expected: { value?: unknown; reasons?: string[]; refused?: string } };
const segmentVectors = JSON.parse(readFileSync(protocolPath("vectors/segments.json"), "utf8")) as { bySegment: BySegmentVector[] };
const refusedKey = (error: unknown) => (error as Error).name === "TypeError" && (error as { code?: string }).code === SEGMENT_KEY_INVALID && /^segment_key_invalid: [a-z _]+$/.test((error as Error).message);

test("segments.json › bySegment: every case through readSegments, segmentAttributeIndex and bySegment, in the key form", () => {
  assert.ok(segmentVectors.bySegment.length >= 58);
  for (const c of segmentVectors.bySegment) {
    const branches = c.branches.map(({ key, value }) => ({ ids: segmentKeyIds(key), value }));
    const call = () => bySegment(c.segments, segmentAttributeIndex(readSegments(c.block)), branches, c.default);
    if (c.expected.refused) assert.throws(call, refusedKey, c.name);
    else assert.deepEqual(call(), { value: c.expected.value, reasons: c.expected.reasons ?? [] }, c.name);
  }
});

test("segmentAttributeIndex: null with no block, empty when none of it is readable, else every readable id under its key, Unknown marked", () => {
  assert.equal(segmentAttributeIndex(readSegments(undefined)), null);
  assert.equal(segmentAttributeIndex(readSegments({ attributes: [] })), null);
  assert.deepEqual([...segmentAttributeIndex(readSegments({ attributes: "no" }))!], []);
  assert.deepEqual(new Map(segmentAttributeIndex(readSegments(block))), new Map([[id("Su"), { key: "company_size", unknown: true }], [id("Sa"), { key: "company_size", unknown: false }], [id("Sb"), { key: "company_size", unknown: false }], [id("Pu"), { key: "plan", unknown: true }], [id("Pe"), { key: "plan", unknown: false }], [id("Pp"), { key: "plan", unknown: false }]]));
});

/** The vectors' block: canonical ids, so a `bySegment` key can name them. */
const sealedBlock = segmentVectors.bySegment[0]!.block as ManifestSegments;
const [SIZE, PLAN] = sealedBlock.attributes as ManifestSegments["attributes"];
const SA = SIZE!.buckets[0]!.id, SU = SIZE!.unknownId, PE = PLAN!.buckets[0]!.id, PP = PLAN!.buckets[1]!.id, PU = PLAN!.unknownId;
function handleFixture(options: { segments?: ManifestSegments | null } = {}) {
  const plane = new FakeControlPlane(scope);
  const events: Array<Record<string, unknown>> = [];
  const variables = [{ name: "tone", required: true, trust: "operator" }] as ManifestSlot["variables"];
  const base = plane.slot({ tag: "support.reply", text: "Reply in a {{tone}} tone.", versionId: "ver_1", variables });
  const ent = plane.slot({ tag: "support.reply", text: "Reply as an enterprise manager, {{tone}}.", versionId: "ver_7", variables });
  // The small-enterprise prompt: a segment rule naming its full combination (sorted), `when` the AND of its buckets' leaves.
  const variants: SlotVariant[] = [{ variantId: "small-enterprise", segments: [PE, SA], when: { all: [{ key: "plan", in: ["enterprise"] }, { key: "company_size", range: { gte: 1, lt: 11 } }] }, pin: ent }];
  // Beside a block every rule names its combination; without one, no rule does (the schema's if/then/else).
  const promote = (segments: ManifestSegments | null | undefined = options.segments === undefined ? sealedBlock : options.segments) => plane.promote([{ ...base, variants: segments ? variants : variants.map(({ segments: _segments, ...rule }) => rule) }], { requiredCapabilities: segments ? ["segment_rules", "variant_rules"] : ["variant_rules"], ...(segments ? { segments } : {}) });
  const start = () => AirPrompterAgent.start({
    ...scope, apiKey: plane.apiKey, baseUrl: "https://api.test", stateDir: mkdtempSync(join(tmpdir(), "ap-segments-")),
    root: { pinned: publicJwkOf(plane.rootKey) }, sync: { mode: "resident", pollSeconds: 3600, rootUrl: "https://edge.test/roots/prod/root.json" },
    fetch: plane.fetch(), telemetry: { sink: "memory" }, logger: (event) => void events.push(event),
  });
  return { plane, promote, start, events, base, ent };
}

test("the prompt handle: servedSegments the served rule's combination, segments sorted and frozen, bySegment with AND branches", async () => {
  const { promote, start } = handleFixture();
  promote();
  const ap = await start();
  try {
    const prompt = ap.prompt("support.reply", { tags: { plan: "enterprise", company_size: "7" } });
    assert.deepEqual(prompt.servedSegments, [PE, SA]);
    assert.ok(Object.isFrozen(prompt.servedSegments));
    assert.notEqual(prompt.servedSegments, prompt.servedSegments, "a fresh copy each read: a caller cannot change the pin");
    assert.deepEqual(prompt.segments, [PE, SA].sort());
    assert.ok(Object.isFrozen(prompt.segments));
    assert.equal(prompt.bySegment({ [PE]: "formal", [PP]: "casual" }, { default: "friendly" }), "formal");
    assert.equal(prompt.bySegment({ [`${SA}&${PE}`]: "small enterprise", [`${PP}&${SA}`]: "small pro" }, { default: "friendly" }), "small enterprise", "ids in any order");
    assert.equal(prompt.bySegment(new Map([[PE, null]]), { default: "friendly" }), null, "null is a value");
    assert.equal(prompt.bySegment({ [PE]: 0 }, { default: 1 }), 0);
    assert.equal(prompt.bySegment({ [PP]: "casual" }, { default: "friendly" }), "friendly");
    assert.equal(prompt.bySegment({}, { default: "friendly" }), "friendly", "no branches: the default");
    // A value outside the prompt: the model the call site sends the rendered text to.
    assert.equal(prompt.bySegment({ [PE]: "large-model", [PP]: "medium-model" }, { default: "small-model" }), "large-model");
    const rendered = prompt.render({ tone: "formal" });
    assert.equal(rendered.text, "Reply as an enterprise manager, formal.");
    assert.equal("servedSegments" in rendered, false, "the handle reports the served segments; the render does not");
    assert.equal("segments" in rendered, false);

    const own = ap.prompt("support.reply", { tags: { plan: "pro" } });
    assert.deepEqual(own.servedSegments, [], "the slot's own pin was served by no rule");
    assert.deepEqual(own.segments, [PP, SU].sort(), "but the slot is still in a bucket per attribute");
    assert.equal(own.bySegment({ [`${PP}&${SU}`]: "unknown-size pro" }, { default: "friendly" }), "friendly", "a key naming Unknown never matches: Unknown gets the default");
    const unknownPlan = ap.prompt("support.reply", { tags: { company_size: "7" } });
    assert.deepEqual(unknownPlan.servedSegments, [], "Unknown in one attribute of the combination: no rule, the slot's own pin");
    assert.equal(unknownPlan.render({ tone: "formal" }).text, "Reply in a formal tone.");
  } finally {
    await ap.stop();
  }
});

test("bySegment refuses segment_key_invalid for what the keys show alone, whatever the block", async () => {
  const { promote, start } = handleFixture({ segments: null });
  promote();
  const ap = await start();
  try {
    const prompt = ap.prompt("support.reply", { tags: { plan: "enterprise" } });
    for (const values of [{ enterprise: "x" }, { "": "x" }, { [`${PE}&`]: "x" }, { [`${PE}&&${SA}`]: "x" }, { [` ${PE}`]: "x" }, { [`${PE}&${PE}`]: "x" }, { [PE]: "x", [`${PP}&${SA}`]: "y" }, { [`${PE}&${SA}`]: "x", [`${SA}&${PE}`]: "y" }]) {
      assert.throws(() => prompt.bySegment(values, { default: "d" }), refusedKey, JSON.stringify(values));
      // The message names the rule broken, never the caller's key text.
      assert.throws(() => prompt.bySegment(values, { default: "d" }), (error: Error) => Object.keys(values).every((key) => key.trim() === "" || !error.message.includes(key.trim())), JSON.stringify(values));
    }
    assert.throws(() => prompt.bySegment({ enterprise: "x" }, { default: "d" }), { message: "segment_key_invalid: a part is not a canonical aud_ id" });
    assert.throws(() => prompt.bySegment({ [`${PE}&${SA}`]: "x", [`${SA}&${PE}`]: "y" }, { default: "d" }), { message: "segment_key_invalid: two branches name the same ids" });
    assert.throws(() => prompt.bySegment(new Map([[7 as unknown as string, "x"]]), { default: "d" }), refusedKey, "a key that is not a string");
    for (const values of [null, [[PE, "x"]], "x", new Set([PE]), new Date(), new WeakMap(), Promise.resolve()]) {
      assert.throws(() => prompt.bySegment(values as unknown as Record<string, string>, { default: "d" }), { name: "TypeError", code: SEGMENT_KEY_INVALID, message: "segment_key_invalid: values are not a mapping" }, "not a mapping");
    }
    assert.equal(prompt.bySegment(Object.assign(Object.create(null) as Record<string, string>, { [PE]: "x" }), { default: "d" }), "d", "a null-prototype object is a plain mapping");
    const fakedMap = Object.defineProperty(new Map([[PE, "x"]]), Symbol.toStringTag, { value: "Object" });
    assert.equal(prompt.bySegment(fakedMap as unknown as Map<string, string>, { default: "d" }), "d", "a Map is a Map by its brand, whatever its tag says");
    assert.throws(() => prompt.bySegment({ [Symbol.toStringTag]: "Map", [PE]: "x" } as unknown as Record<string, string>, { default: "d" }), { code: SEGMENT_KEY_INVALID, message: "segment_key_invalid: values are not a mapping" }, "an object faking a Map's tag");
    assert.throws(() => prompt.bySegment({ [Symbol("k")]: "x", [PE]: "y" } as unknown as Record<string, string>, { default: "d" }), { code: SEGMENT_KEY_INVALID, message: "segment_key_invalid: a key is not a string" }, "a symbol key, as in a Map");
    assert.throws(() => prompt.bySegment(Object.defineProperty(new Set([PE]), Symbol.toStringTag, { value: "Object" }) as unknown as Record<string, string>, { default: "d" }), { code: SEGMENT_KEY_INVALID, message: "segment_key_invalid: values are not a mapping" }, "a Set faking an object's tag");
    assert.equal(prompt.bySegment(runInNewContext(`({ "${PE}": "x" })`) as Record<string, string>, { default: "d" }), "d", "another realm's object is a mapping");
    assert.throws(() => prompt.bySegment({ [PE]: "x" }, undefined as unknown as { default: string }), TypeError, "default is required");
    assert.equal(prompt.bySegment({ [PE]: "formal" }, { default: "friendly" }), "friendly", "no block: the default");
    assert.deepEqual(prompt.segments, [], "no block: nothing measured");
  } finally {
    await ap.stop();
  }
});

test("by_segment_ignored: logged once per distinct { generation, tag, keys }, ids only, never a value", async () => {
  const { promote, start, events, plane } = handleFixture();
  promote();
  const ap = await start();
  try {
    const prompt = ap.prompt("support.reply", { tags: { plan: "enterprise", company_size: "7" } });
    const retired = "aud_RRRRRRRRRRRRRRRRRRRRRQ";
    assert.equal(prompt.bySegment({ [PE]: "secret-value", [retired]: "other" }, { default: "friendly" }), "secret-value", "a retired id sets aside its branch only");
    assert.equal(prompt.bySegment({ [retired]: "other", [PE]: "again" }, { default: "friendly" }), "again");
    assert.equal(prompt.bySegment({ [`${PE}&${PP}`]: "x", [`${SA}&${PE}`]: "y" }, { default: "friendly" }), "y", "two ids of one attribute");
    assert.equal(prompt.bySegment({ [PE]: "x", [SA]: "y" }, { default: "friendly" }), "friendly", "different attribute sets: every branch set aside");
    assert.equal(prompt.bySegment({ [PU]: "x", [PE]: "secret-value" }, { default: "friendly" }), "secret-value", "a key naming Unknown is set aside; the rest answer");
    const lines = events.filter((event) => event.event === "by_segment_ignored").map(({ sdk: _sdk, agentId: _agentId, target: _target, ...line }) => line);
    const generation = plane.manifest!.payload.generation;
    assert.deepEqual(lines, [
      { event: "by_segment_ignored", tag: "support.reply", generation, keys: [PE, retired].sort(), reasons: ["id_not_in_block"] },
      { event: "by_segment_ignored", tag: "support.reply", generation, keys: [[PE, PP].sort().join("&"), [PE, SA].sort().join("&")].sort(), reasons: ["attribute_repeated"] },
      { event: "by_segment_ignored", tag: "support.reply", generation, keys: [PE, SA].sort(), reasons: ["attribute_sets_differ"] },
      { event: "by_segment_ignored", tag: "support.reply", generation, keys: [PE, PU].sort(), reasons: ["unknown_segment"] },
    ]);
    assert.equal(JSON.stringify(lines).includes("secret-value"), false);
  } finally {
    await ap.stop();
  }
});

test("the handle's getters are not enumerable: JSON.stringify or a spread places nothing; a read places the slot's pin", async () => {
  const { promote, start } = handleFixture();
  promote();
  const ap = await start();
  try {
    await ap.run({ subject: "ann", tags: { plan: "enterprise", company_size: "7" } }, async (run) => {
      const resolved = (run as unknown as { resolved: Map<string, unknown> }).resolved;
      const prompt = ap.prompt("support.reply");
      JSON.stringify(prompt);
      void { ...prompt };
      assert.equal(Object.keys(prompt).includes("servedSegments"), false);
      assert.equal(Object.keys(prompt).includes("segments"), false);
      assert.equal(resolved.has("support.reply"), false, "nothing placed");
      assert.deepEqual(prompt.segments, [PE, SA].sort());
      assert.equal(resolved.has("support.reply"), true, "a read places the pin");
    });
  } finally {
    await ap.stop();
  }
});

test("inside a run the handle reads the slot's placed pin: tags and a new release never move it", async () => {
  const { promote, start } = handleFixture();
  promote();
  const ap = await start();
  try {
    await ap.run({ subject: "ann", tags: { plan: "enterprise", company_size: "7" } }, async (run) => {
      await run.place("support.reply");
      run.setTags({ plan: "pro" });
      const later = ap.prompt("support.reply", { tags: { plan: "pro", company_size: "5000" } });
      assert.deepEqual(later.servedSegments, [PE, SA], "pinned for the run");
      assert.deepEqual(later.segments, [PE, SA].sort());
      promote(null);
      await ap.syncNow();
      assert.equal(ap.prompt("support.reply").bySegment({ [PE]: "formal" }, { default: "friendly" }), "formal", "the pin answers from the release that placed it");
    });
    const outside = ap.prompt("support.reply", { tags: { plan: "enterprise" } });
    assert.deepEqual(outside.segments, [], "outside the run: the release now served has no block");
    assert.equal(outside.bySegment({ [PE]: "formal" }, { default: "friendly" }), "friendly");
  } finally {
    await ap.stop();
  }
});

test("a forced run's pin has no segments and no served rule: servedSegments empty, bySegment the default; a disabled slot throws from the getters as variables() does", async () => {
  const { plane, promote, start } = handleFixture();
  promote();
  const ap = await start();
  try {
    const seen = await testing(ap).run({ force: { "support.reply": "ver_7" } }, async () => {
      const prompt = ap.prompt("support.reply", { tags: { plan: "enterprise" } });
      return { servedSegments: [...prompt.servedSegments], value: prompt.bySegment({ [PE]: "formal" }, { default: "plain" }), segments: [...prompt.segments] };
    });
    // Forced to the enterprise version, but served by no rule and measured in no segment.
    assert.deepEqual(seen, { servedSegments: [], value: "plain", segments: [] });
    plane.promote([plane.slot({ tag: "support.reply", text: "x", versionId: "ver_1", variables: [] })], { directives: [{ kind: "disable", scope: "slot", tag: "support.reply", issuedAt: new Date().toISOString() }] });
    await ap.syncNow();
    const prompt = ap.prompt("support.reply");
    assert.doesNotThrow(() => JSON.stringify(prompt));
    assert.throws(() => prompt.servedSegments);
    assert.throws(() => prompt.segments);
    assert.throws(() => prompt.bySegment({ [PE]: "x" }, { default: "y" }));
  } finally {
    await ap.stop();
  }
});

test("served segments through `place` match the facade's; overlapping rules serve the slot's own pin with none", async () => {
  const { plane, start, base, ent, promote } = handleFixture();
  promote();
  const ap = await start();
  try {
    const tags = { plan: "enterprise", company_size: "7" };
    const pinned = (run: unknown) => (run as { resolved: Map<string, { servedSegments?: readonly string[] }> }).resolved.get("support.reply")?.servedSegments;
    const viaPlace = await ap.run({ subject: "ann", tags }, async (run) => {
      await run.place("support.reply");
      return { pin: pinned(run), handle: [...ap.prompt("support.reply").servedSegments] };
    });
    const viaFacade = await ap.run({ subject: "ann", tags }, (run) => {
      const handle = [...ap.prompt("support.reply").servedSegments];
      return { pin: pinned(run), handle };
    });
    assert.deepEqual(viaPlace, { pin: [PE, SA], handle: [PE, SA] });
    assert.deepEqual(viaFacade, viaPlace);
    // A writer's bug: two rules a run both matches. No winner: the slot's own pin, served by no rule.
    const overlapping: SlotVariant[] = [
      { variantId: "enterprise", segments: [PE], when: { key: "plan", in: ["enterprise"] }, pin: ent },
      { variantId: "small-enterprise", segments: [PE, SA], when: { all: [{ key: "plan", in: ["enterprise"] }, { key: "company_size", range: { gte: 1, lt: 11 } }] }, pin: ent },
    ];
    plane.promote([{ ...base, variants: overlapping }], { requiredCapabilities: ["segment_rules", "variant_rules"], segments: sealedBlock });
    await ap.syncNow();
    const prompt = ap.prompt("support.reply", { tags });
    assert.deepEqual(prompt.servedSegments, []);
    assert.equal(prompt.render({ tone: "formal" }).text, "Reply in a formal tone.");
  } finally {
    await ap.stop();
  }
});

test("by_segment_ignored is remembered in an OnceLog keyed [generation, tag, keys]: past its cap it forgets, and the line is said again", async () => {
  const { promote, start, events, plane } = handleFixture();
  promote();
  const ap = await start();
  try {
    const prompt = ap.prompt("support.reply", { tags: { plan: "enterprise", company_size: "7" } });
    const ignored = () => events.filter((event) => event.event === "by_segment_ignored").length;
    prompt.bySegment({ [PU]: "x" }, { default: "d" });
    prompt.bySegment({ [PU]: "x" }, { default: "d" });
    assert.equal(ignored(), 1, "once per distinct line");
    const memory = (ap as unknown as { bySegmentLogged: { first(key: readonly unknown[]): boolean } }).bySegmentLogged;
    assert.equal(memory.first([plane.manifest!.payload.generation, "support.reply", [PU]]), false, "keyed [generation, tag, keys]");
    for (let n = 0; n < 1024; n += 1) memory.first([0, "x", [String(n)]]);
    prompt.bySegment({ [PU]: "x" }, { default: "d" });
    assert.equal(ignored(), 2, "the cap cleared the memory: said again");
  } finally {
    await ap.stop();
  }
});
