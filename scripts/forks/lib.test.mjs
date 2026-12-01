// The fork-tracking rules (AIR-2314): never overwrite or delete a tag, never touch compat/*, compat tags from what a
// release tested.  $ node --test scripts/forks/
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { loadManifest, missingCompatTags, npmLockVersion, parseLsRemote, pinsVersion, planCompatTags, planTagSync, sdkReleaseTag, tagGate, TESTED_VERSION_SOURCES } from "./lib.mjs";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const T = "f".repeat(40);

test("ls-remote: an annotated tag is compared by the commit it names", () => {
  const tags = parseLsRemote(`${T}\trefs/tags/v1.0.0\n${A}\trefs/tags/v1.0.0^{}\n${B}\trefs/tags/v1.1.0\nnot a line\n${C}\trefs/heads/main\n`);
  assert.deepEqual([...tags], [["v1.0.0", A], ["v1.1.0", B]]);
});

test("a sync adds missing tags, reports moved and deleted ones, and leaves compat/* alone", () => {
  const upstream = new Map([["v1", A], ["v2", C], ["v3", B], ["compat/9.9.9", C], ["compat", C]]);
  const ours = new Map([["v1", A], ["v2", B], ["v0", A], ["compat/1.0.0", A]]);
  assert.deepEqual(planTagSync(upstream, ours), { add: ["v3"], moved: [{ tag: "v2", ours: B, upstream: C }], deletedUpstream: ["v0"] });
});

test("an unacknowledged move or deletion upstream stops every new tag for that repository", () => {
  const moved = { add: ["v3"], moved: [{ tag: "v2", ours: A, upstream: B }], deletedUpstream: [] };
  assert.deepEqual(tagGate(moved), { open: ["v2"], push: [] });
  assert.deepEqual(tagGate(moved, [{ tag: "v2", upstream: B }]), { open: [], push: ["v3"] });
  // An acknowledgement accepts that one move: the same tag moved again is reported again.
  assert.deepEqual(tagGate({ ...moved, moved: [{ tag: "v2", ours: A, upstream: C }] }, [{ tag: "v2", upstream: B }]), { open: ["v2"], push: [] });
  assert.deepEqual(tagGate({ add: ["v3"], moved: [], deletedUpstream: ["v0"] }), { open: ["v0"], push: [] });
  assert.deepEqual(tagGate({ add: ["v3"], moved: [], deletedUpstream: ["v0"] }, [{ tag: "v0", upstream: null }]), { open: [], push: ["v3"] });
  assert.deepEqual(tagGate({ add: ["v3"], moved: [], deletedUpstream: [] }), { open: [], push: ["v3"] });
});

test("ignoreTags: a floating pointer is never copied, compared or reported", () => {
  const upstream = new Map([["nightly", C], ["v1", A], ["fresh-float", B]]);
  const ours = new Map([["nightly", A], ["v1", A]]);
  assert.deepEqual(planTagSync(upstream, ours, ["nightly", "fresh-float"]), { add: [], moved: [], deletedUpstream: [] });
});

test("every package in the manifest is certified by a release: TypeScript from the lockfile, Python from the fixture pins", () => {
  for (const fork of loadManifest().forks) {
    for (const pkg of fork.packages) assert.equal(pkg.testedVersionFrom, TESTED_VERSION_SOURCES[pkg.registry], `${fork.repo} ${pkg.name}`);
  }
});

test("the manifest lists the twelve forks and two private mirrors of AIR-2314", () => {
  const manifest = loadManifest();
  const forks = manifest.forks.filter((f) => f.kind === "fork").map((f) => f.repo.split("/")[1]).sort();
  assert.deepEqual(forks, ["anthropic-sdk-python", "anthropic-sdk-typescript", "langchain", "langchainjs", "langgraph", "langgraphjs", "openai-agents-js", "openai-agents-python", "openai-node", "openai-python", "pydantic-ai", "vercel-ai"]);
  assert.deepEqual(manifest.forks.filter((f) => f.kind === "private-mirror").map((f) => f.repo).sort(), ["airprompter/litellm", "airprompter/mastra"]);
});

test("the manifest refuses a repository outside the org, a duplicate, and a tag pattern without {version}", () => {
  const dir = mkdtempSync(join(tmpdir(), "forks-manifest-"));
  const write = (forks) => {
    const path = join(dir, `${Math.random()}.json`);
    writeFileSync(path, JSON.stringify({ forks }));
    return path;
  };
  const ok = { repo: "airprompter/x", upstream: "up/x", kind: "fork", branch: "main" };
  assert.throws(() => loadManifest(write([{ ...ok, repo: "someone/x" }])), /not in the airprompter org/);
  assert.throws(() => loadManifest(write([ok, ok])), /listed twice/);
  assert.throws(() => loadManifest(write([{ ...ok, packages: [{ registry: "npm", name: "x", tag: "v1" }] }])), /without \{version\}/);
  assert.throws(() => loadManifest(write([{ ...ok, kind: "public-mirror" }])), /kind must be/);
  assert.throws(() => loadManifest(write([{ ...ok, packages: [{ registry: "cargo", name: "x", tag: "v{version}" }] }])), /npm or pypi/);
  assert.throws(() => loadManifest(write([{ ...ok, ignoreTags: ["compat/1.0.0"] }])), /never compat/);
  assert.throws(() => loadManifest(write([{ ...ok, acknowledgedTagChanges: ["v1"] }])), /acknowledgedTagChanges entries/);
  assert.throws(() => loadManifest(write([{ ...ok, packages: [{ registry: "pypi", name: "x", tag: "v{version}", testedVersionFrom: "x.txt" }] }])), /testedVersionFrom for pypi must be conformance\/frameworks\/pins\.mjs/);
  assert.throws(() => loadManifest(write([{ ...ok, packages: [{ registry: "npm", name: "x", tag: "v{version}", testedVersionFrom: TESTED_VERSION_SOURCES.pypi }] }])), /testedVersionFrom for npm must be sdk-typescript\/package-lock\.json/);
  assert.doesNotThrow(() => loadManifest(write([{ ...ok, packages: [{ registry: "pypi", name: "x", tag: "v{version}", testedVersionFrom: TESTED_VERSION_SOURCES.pypi }] }])));
});

test("lockfile versions and release tags", () => {
  const lock = JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/openai": { version: "7.50.0" }, "node_modules/@langchain/core": { version: "1.3.4" } } });
  assert.equal(npmLockVersion(lock, "openai"), "7.50.0");
  assert.equal(npmLockVersion(lock, "@langchain/core"), "1.3.4");
  assert.equal(npmLockVersion(lock, "ai"), null);
  assert.equal(sdkReleaseTag("npm", "1.0.0-rc.4"), "sdk-typescript/v1.0.0-rc.4");
  assert.equal(sdkReleaseTag("pypi", "1.0.0-rc.4"), "sdk-python/v1.0.0-rc.4");
});

test("the Python pins line: the version CI installed, names compared as PyPI does", () => {
  const line = "anthropic==2.14.0 langchain==1.4.8 langchain-core==1.7.4 pydantic-ai-slim==2.65.0";
  assert.equal(pinsVersion(line, "langchain"), "1.4.8", "langchain is not langchain-core");
  assert.equal(pinsVersion(line, "langchain_core"), "1.7.4");
  assert.equal(pinsVersion(line, "Pydantic.AI-Slim"), "2.65.0");
  assert.equal(pinsVersion(line, "litellm"), null);
  assert.equal(pinsVersion("", "openai"), null);
});

test("compat tags for Python: read from the pins line at sdk-python/v<version>; an unreadable fork is blocked, not skipped", () => {
  const manifest = {
    forks: [
      { repo: "airprompter/py", packages: [{ registry: "pypi", name: "openai", tag: "v{version}", testedVersionFrom: TESTED_VERSION_SOURCES.pypi }, { registry: "npm", name: "openai", tag: "v{version}", testedVersionFrom: TESTED_VERSION_SOURCES.npm }] },
      { repo: "airprompter/mirror", packages: [{ registry: "pypi", name: "litellm", tag: "v{version}", testedVersionFrom: TESTED_VERSION_SOURCES.pypi }] },
      { repo: "airprompter/unpinned", packages: [{ registry: "pypi", name: "absent", tag: "v{version}", testedVersionFrom: TESTED_VERSION_SOURCES.pypi }] },
    ],
  };
  const reads = [];
  const plan = planCompatTags(manifest, "1.2.3", {
    registry: "pypi",
    readAtTag: (tag, path) => (reads.push(`${tag}:${path}`), "openai==3.60.0 litellm==1.111.0"),
    forkTags: (repo) => (repo === "airprompter/mirror" ? null : new Map([["v3.60.0", A]])),
  });
  const by = Object.fromEntries(plan.map((entry) => [entry.repo.split("/")[1], entry]));
  assert.ok(reads.every((read) => read === `sdk-python/v1.2.3:${TESTED_VERSION_SOURCES.pypi}`), "the npm package is not read in a pypi run");
  assert.deepEqual(by.py.tags.map((t) => [t.tag, t.commit, t.state, t.covers[0].upstreamTag]), [["compat/1.2.3", A, "create", "v3.60.0"]]);
  assert.equal(by.mirror.skipped[0].blocking, true);
  assert.match(by.mirror.skipped[0].reason, /could not be read/);
  assert.match(by.unpinned.skipped[0].reason, /did not test it/);
});

test("after --apply, every certified tag must be on the fork at the tested commit", () => {
  const plan = [
    { repo: "airprompter/a", tags: [{ tag: "compat/1.0.0", commit: A, state: "create" }], skipped: [] },
    { repo: "airprompter/b", tags: [{ tag: "compat/1.0.0", commit: B, state: "present" }], skipped: [] },
    { repo: "airprompter/c", tags: [{ tag: "compat/1.0.0", commit: C, state: "create" }], skipped: [] },
    { repo: "airprompter/d", tags: [], skipped: [] },
  ];
  const now = { "airprompter/a": new Map([["compat/1.0.0", A]]), "airprompter/b": new Map([["compat/1.0.0", A]]), "airprompter/c": new Map() };
  assert.deepEqual(missingCompatTags(plan, (repo) => now[repo] ?? null), [
    { repo: "airprompter/b", tag: "compat/1.0.0", commit: B, found: A },
    { repo: "airprompter/c", tag: "compat/1.0.0", commit: C, found: null },
  ]);
});

test("compat tags: one per fork on the tested commit, per package when a monorepo split, never moved", () => {
  const lock = JSON.stringify({ packages: { "node_modules/one": { version: "1.0.0" }, "node_modules/two": { version: "2.0.0" }, "node_modules/three": { version: "3.0.0" } } });
  const manifest = {
    forks: [
      { repo: "airprompter/same", packages: [{ registry: "npm", name: "one", tag: "one@{version}", testedVersionFrom: "lock" }, { registry: "npm", name: "two", tag: "two@{version}", testedVersionFrom: "lock" }] },
      { repo: "airprompter/split", packages: [{ registry: "npm", name: "one", tag: "one@{version}", testedVersionFrom: "lock" }, { registry: "npm", name: "three", tag: "three@{version}", testedVersionFrom: "lock" }] },
      { repo: "airprompter/tagged", packages: [{ registry: "npm", name: "one", tag: "v{version}", testedVersionFrom: "lock" }] },
      { repo: "airprompter/moved", packages: [{ registry: "npm", name: "one", tag: "v{version}", testedVersionFrom: "lock" }] },
      { repo: "airprompter/untested", packages: [{ registry: "npm", name: "absent", tag: "v{version}", testedVersionFrom: "lock" }, { registry: "pypi", name: "py", tag: "v{version}" }] },
      { repo: "airprompter/unsynced", packages: [{ registry: "npm", name: "one", tag: "v{version}", testedVersionFrom: "lock" }] },
      { repo: "airprompter/folder", packages: [{ registry: "npm", name: "one", tag: "v{version}", testedVersionFrom: "lock" }] },
      { repo: "airprompter/partial", packages: [{ registry: "npm", name: "one", tag: "one@{version}", testedVersionFrom: "lock" }, { registry: "npm", name: "two", tag: "two@{version}", testedVersionFrom: "lock" }] },
    ],
  };
  const tags = {
    "airprompter/same": new Map([["one@1.0.0", A], ["two@2.0.0", A]]),
    "airprompter/split": new Map([["one@1.0.0", A], ["three@3.0.0", B]]),
    "airprompter/tagged": new Map([["v1.0.0", A], ["compat/1.2.3", A]]),
    "airprompter/moved": new Map([["v1.0.0", A], ["compat/1.2.3", C]]),
    "airprompter/untested": new Map(),
    "airprompter/unsynced": new Map(),
    "airprompter/folder": new Map([["v1.0.0", A], ["compat/1.2.3/one", A]]),
    "airprompter/partial": new Map([["one@1.0.0", A]]),
  };
  const reads = [];
  const plan = planCompatTags(manifest, "1.2.3", { readAtTag: (tag, path) => (reads.push(`${tag}:${path}`), lock), forkTags: (repo) => tags[repo] });
  const by = Object.fromEntries(plan.map((entry) => [entry.repo.split("/")[1], entry]));
  assert.ok(reads.every((read) => read === "sdk-typescript/v1.2.3:lock"));
  assert.deepEqual(by.same.tags.map((t) => [t.tag, t.commit, t.state]), [["compat/1.2.3", A, "create"]]);
  assert.deepEqual(by.split.tags.map((t) => [t.tag, t.commit]), [["compat/1.2.3/one", A], ["compat/1.2.3/three", B]]);
  assert.deepEqual(by.tagged.tags.map((t) => t.state), ["present"]);
  assert.deepEqual(by.moved.tags.map((t) => [t.state, t.existing]), [["conflict", C]]);
  assert.deepEqual(by.untested.tags, []);
  assert.match(by.untested.skipped[0].reason, /did not test it/);
  assert.match(by.untested.skipped[1].reason, /nothing certifies it/);
  assert.match(by.unsynced.skipped[0].reason, /sync the fork first/);
  assert.equal(by.unsynced.skipped[0].missingOnFork, true, "compat-tags fails on it rather than skipping quietly");
  assert.deepEqual(by.folder.tags.map((t) => t.state), ["conflict"], "compat/X cannot be created beside compat/X/<package>");
  assert.deepEqual(by.partial.tags, [], "no partial compat/X while one tested package is not on the fork yet");
  assert.equal(by.partial.skipped[0].blocking, true);
});
