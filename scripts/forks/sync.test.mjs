// sync.mjs end to end against local bare repositories: fast-forward only, new tags added, a moved tag stops the
// repository, ours are never overwritten, compat/* is never touched.  $ node --test scripts/forks/sync.test.mjs
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SYNC = join(dirname(fileURLToPath(import.meta.url)), "sync.mjs");
const COMPAT = join(dirname(fileURLToPath(import.meta.url)), "compat-tags.mjs");
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function world() {
  const root = mkdtempSync(join(tmpdir(), "sync-forks-test-"));
  const base = join(root, "remotes");
  for (const owner of ["up", "airprompter"]) mkdirSync(join(base, owner), { recursive: true });
  const upstream = join(base, "up", "lib.git");
  const ours = join(base, "airprompter", "lib.git");
  git(root, "init", "--quiet", "--bare", upstream);
  const clone = join(root, "work");
  git(root, "clone", "--quiet", upstream, clone);
  const commit = (message) => {
    writeFileSync(join(clone, "file.txt"), `${message}\n`);
    git(clone, "add", "file.txt");
    git(clone, "commit", "--quiet", "-m", message);
    return git(clone, "rev-parse", "HEAD");
  };
  const first = commit("one");
  git(clone, "tag", "v1");
  git(clone, "push", "--quiet", "origin", "main", "v1");
  git(root, "clone", "--quiet", "--bare", upstream, ours);
  const manifest = join(root, "forks.json");
  const writeManifest = (extra = {}) => writeFileSync(manifest, JSON.stringify({ forks: [{ repo: "airprompter/lib", upstream: "up/lib", kind: "fork", branch: "main", ...extra }] }));
  writeManifest();
  // GitHub's answer to GET /repos/<mirror>, for the private-mirror check.
  const githubStub = (answer) => {
    const path = join(root, `github-${Math.random()}.mjs`);
    writeFileSync(path, `globalThis.fetch = async () => new Response(${JSON.stringify(JSON.stringify(answer))}, { status: 200, headers: { "content-type": "application/json" } });\n`);
    return path;
  };
  const run = (stub = null) => {
    const result = spawnSync("node", [...(stub ? ["--import", stub] : []), SYNC], { encoding: "utf8", env: { ...process.env, FORK_SYNC_GIT_BASE: base, FORK_SYNC_MANIFEST: manifest, FORK_SYNC_TOKEN: "test-token", GITHUB_STEP_SUMMARY: "" } });
    return { status: result.status, report: JSON.parse(result.stdout.trim().split("\n").pop()).reports[0], stderr: result.stderr };
  };
  const refs = (repo) => Object.fromEntries(git(root, "ls-remote", repo).split("\n").filter(Boolean).map((line) => line.split("\t").reverse()));
  return { root, clone, upstream, ours, commit, first, run, refs, writeManifest, githubStub };
}

test("fast-forwards the branch and adds new tags; compat/* and ours stay", () => {
  const w = world();
  git(w.root, "--git-dir", w.ours, "tag", "compat/1.0.0", w.first);
  const second = w.commit("two");
  git(w.clone, "tag", "v2");
  git(w.clone, "push", "--quiet", "origin", "main", "v2");
  const { status, report } = w.run();
  assert.equal(status, 0, JSON.stringify(report));
  assert.equal(report.branch.status, "fast-forwarded");
  assert.equal(report.tags.added, 1);
  const ours = w.refs(w.ours);
  assert.equal(ours["refs/heads/main"], second);
  assert.equal(ours["refs/tags/v2"], second);
  assert.equal(ours["refs/tags/compat/1.0.0"], w.first);
  assert.equal(w.run().report.branch.status, "up to date");
});

test("a moved upstream tag stops that repository's tags until that exact move is acknowledged; ours is kept", () => {
  const w = world();
  const second = w.commit("two");
  git(w.clone, "tag", "-f", "v1");
  git(w.clone, "tag", "v2");
  git(w.clone, "push", "--quiet", "--force", "origin", "main", "v1", "v2");
  const stopped = w.run();
  assert.equal(stopped.status, 1);
  assert.deepEqual(stopped.report.tags.unacknowledged, ["v1"]);
  assert.equal(stopped.report.tags.added, 0);
  assert.equal(w.refs(w.ours)["refs/tags/v1"], w.first, "ours is never overwritten");
  assert.equal(w.refs(w.ours)["refs/tags/v2"], undefined, "no new tags while a change is open");
  w.writeManifest({ acknowledgedTagChanges: [{ tag: "v1", upstream: second }] });
  const accepted = w.run();
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(w.refs(w.ours)["refs/tags/v1"], w.first, "acknowledged, still ours");
  assert.equal(w.refs(w.ours)["refs/tags/v2"], second);
});

test("a branch that diverged is refused, never merged or forced", () => {
  const w = world();
  const scratch = join(w.root, "ours-work");
  git(w.root, "clone", "--quiet", w.ours, scratch);
  writeFileSync(join(scratch, "ours.txt"), "ours\n");
  git(scratch, "add", "ours.txt");
  git(scratch, "commit", "--quiet", "-m", "ours");
  git(scratch, "push", "--quiet", "origin", "main");
  const oursHead = git(scratch, "rev-parse", "HEAD");
  w.commit("two");
  git(w.clone, "push", "--quiet", "origin", "main");
  const { status, report } = w.run();
  assert.equal(status, 1);
  assert.equal(report.branch.status, "not a fast-forward");
  assert.equal(w.refs(w.ours)["refs/heads/main"], oursHead);
});

test("a private mirror is pushed to only while GitHub confirms it is private", () => {
  const w = world();
  w.writeManifest({ kind: "private-mirror" });
  const second = w.commit("two");
  git(w.clone, "tag", "v2");
  git(w.clone, "push", "--quiet", "origin", "main", "v2");
  const before = w.refs(w.ours);
  const refused = w.run(w.githubStub({ private: false }));
  assert.equal(refused.status, 1);
  assert.equal(refused.report.branch.status, "refused: the mirror is public");
  assert.deepEqual(w.refs(w.ours), before, "neither the branch nor any tag reached a public mirror");
  const synced = w.run(w.githubStub({ private: true }));
  assert.equal(synced.status, 0, synced.stderr);
  assert.equal(w.refs(w.ours)["refs/heads/main"], second);
  assert.equal(w.refs(w.ours)["refs/tags/v2"], second);
});

test("a push GitHub refuses keeps git's own message, not a false 'not a fast-forward'", () => {
  const w = world();
  writeFileSync(join(w.ours, "hooks", "pre-receive"), "#!/bin/sh\necho 'refusing to allow a token to update .github/workflows/ci.yml without workflow scope' >&2\nexit 1\n", { mode: 0o755 });
  w.commit("two");
  git(w.clone, "push", "--quiet", "origin", "main");
  const { status, report } = w.run();
  assert.equal(status, 1);
  assert.equal(report.branch.status, "failed");
  assert.match(report.branch.message, /declined|workflow scope/);
  assert.match(report.branch.message, /Workflows: read and write/);
});

test("without FORK_SYNC_TOKEN: the scheduled sync is a notice and exit 0; a run started by hand fails", () => {
  const w = world();
  const report = join(w.root, "report.json");
  const env = { ...process.env, FORK_SYNC_GIT_BASE: join(w.root, "remotes"), FORK_SYNC_MANIFEST: join(w.root, "forks.json"), FORK_SYNC_TOKEN: "", GITHUB_STEP_SUMMARY: "" };
  const before = w.refs(w.ours);
  w.commit("two");
  git(w.clone, "push", "--quiet", "origin", "main");
  const scheduled = spawnSync("node", [SYNC, "--skip-without-token", "--report", report], { encoding: "utf8", env });
  assert.equal(scheduled.status, 0, scheduled.stderr);
  assert.match(scheduled.stdout, /^::notice title=Fork sync is waiting on FORK_SYNC_TOKEN::.*Owner setup/m);
  assert.equal(JSON.parse(readFileSync(report, "utf8")).skipped, "FORK_SYNC_TOKEN is not set");
  assert.deepEqual(w.refs(w.ours), before, "nothing is pushed");
  const byHand = spawnSync("node", [SYNC], { encoding: "utf8", env });
  assert.equal(byHand.status, 2);
  assert.match(byHand.stderr, /FORK_SYNC_TOKEN is not set/);
});

test("without FORK_SYNC_TOKEN: the release's compat-tags step is a warning naming every tag still owed and how to create them", () => {
  const w = world();
  // A repository of our own with a release tag whose lockfile installed one package, and a fork that holds its tag.
  const repo = join(w.root, "sdk");
  mkdirSync(join(repo, "sdk-typescript"), { recursive: true });
  git(w.root, "init", "--quiet", repo);
  writeFileSync(join(repo, "sdk-typescript", "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/lib": { version: "1.0.0" } } }));
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "release");
  git(repo, "tag", "sdk-typescript/v9.9.9");
  writeFileSync(join(w.root, "forks.json"), JSON.stringify({ forks: [{ repo: "airprompter/lib", upstream: "up/lib", kind: "fork", branch: "main", packages: [{ registry: "npm", name: "lib", tag: "v{version}", testedVersionFrom: "sdk-typescript/package-lock.json" }] }] }));
  git(w.clone, "tag", "v1.0.0", w.first);
  git(w.clone, "push", "--quiet", "origin", "v1.0.0");
  git(w.root, "--git-dir", w.ours, "fetch", "--quiet", w.upstream, "refs/tags/v1.0.0:refs/tags/v1.0.0");
  const env = { ...process.env, FORK_SYNC_GIT_BASE: join(w.root, "remotes"), FORK_SYNC_MANIFEST: join(w.root, "forks.json"), FORK_SYNC_REPO_ROOT: repo, FORK_SYNC_TOKEN: "", GITHUB_STEP_SUMMARY: "" };
  const skipped = spawnSync("node", [COMPAT, "9.9.9", "--registry", "npm", "--apply", "--skip-without-token"], { encoding: "utf8", env });
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.match(skipped.stdout, /^::warning title=No compat tags for 9\.9\.9::0 of 1 compat tag\(s\) for 9\.9\.9 \(npm\) created: FORK_SYNC_TOKEN is not set\. Still owed: airprompter\/lib compat\/9\.9\.9\..*compat-tags\.mjs 9\.9\.9 --registry npm --apply/m);
  assert.equal(w.refs(w.ours)["refs/tags/compat/9.9.9"], undefined, "nothing is created");
  const strict = spawnSync("node", [COMPAT, "9.9.9", "--registry", "npm", "--apply"], { encoding: "utf8", env });
  assert.equal(strict.status, 2, "without the flag, a missing token with tags to create is an error");
});

test("--only accepts airprompter/<repo> only, so a flag typed into the workflow input cannot change the run", () => {
  const result = spawnSync("node", [SYNC, "--only", "--skip-without-token"], { encoding: "utf8", env: { ...process.env, FORK_SYNC_TOKEN: "" } });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--only must be airprompter\/<repo>/);
});

// A Python release: its tested versions are the fixture pins at sdk-python/v<version>. The GitHub API is stubbed by a
// module that creates the ref in the local bare fork (or, with STUB_CREATES=0, answers 201 and creates nothing).
function pythonRelease() {
  const w = world();
  const repo = join(w.root, "sdk");
  const fixtures = join(repo, "conformance", "frameworks", "fixtures", "openai");
  mkdirSync(fixtures, { recursive: true });
  git(w.root, "init", "--quiet", repo);
  writeFileSync(join(fixtures, "streaming-py.json"), JSON.stringify({ framework: "openai", language: "py", frameworkVersion: "1.0.0" }));
  writeFileSync(join(fixtures, "streaming-ts.json"), JSON.stringify({ framework: "openai", language: "ts", frameworkVersion: "7.0.0" }));
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "release");
  git(repo, "tag", "sdk-python/v9.9.9");
  writeFileSync(join(w.root, "forks.json"), JSON.stringify({ forks: [{ repo: "airprompter/lib", upstream: "up/lib", kind: "fork", branch: "main", packages: [{ registry: "pypi", name: "openai", tag: "v{version}", testedVersionFrom: "conformance/frameworks/pins.mjs" }] }] }));
  git(w.clone, "tag", "v1.0.0", w.first);
  git(w.clone, "tag", "v7.0.0", w.first);
  git(w.clone, "push", "--quiet", "origin", "v1.0.0", "v7.0.0");
  git(w.root, "--git-dir", w.ours, "fetch", "--quiet", w.upstream, "refs/tags/v1.0.0:refs/tags/v1.0.0");
  const stub = join(w.root, "github-refs.mjs");
  writeFileSync(stub, `import { execFileSync } from "node:child_process";
globalThis.fetch = async (url, init) => {
  const { ref, sha } = JSON.parse(init.body);
  if (process.env.STUB_CREATES !== "0") execFileSync("git", ["--git-dir", process.env.STUB_FORK, "update-ref", ref, sha]);
  return new Response(JSON.stringify({ ref }), { status: 201, headers: { "content-type": "application/json" } });
};
`);
  const run = (args, extra = {}) => {
    const result = spawnSync("node", ["--import", stub, COMPAT, "9.9.9", "--registry", "pypi", ...args], { encoding: "utf8", env: { ...process.env, FORK_SYNC_GIT_BASE: join(w.root, "remotes"), FORK_SYNC_MANIFEST: join(w.root, "forks.json"), FORK_SYNC_REPO_ROOT: repo, FORK_SYNC_TOKEN: "test-token", GITHUB_STEP_SUMMARY: "", STUB_FORK: w.ours, ...extra } });
    return { ...result, json: JSON.parse(result.stdout.trim().split("\n").filter((line) => line.startsWith("{")).pop()) };
  };
  return { ...w, repo, run };
}

test("a Python release tags its fork at the pinned version, and a re-run finds it present and passes", () => {
  const w = pythonRelease();
  const plan = w.run([]);
  assert.equal(plan.status, 0, plan.stderr);
  assert.deepEqual(plan.json.plan[0].tags.map((t) => [t.tag, t.state, t.covers[0].upstreamTag]), [["compat/9.9.9", "create", "v1.0.0"]], "the py pin (1.0.0), not the ts one (7.0.0)");
  const applied = w.run(["--apply"]);
  assert.equal(applied.status, 0, applied.stderr);
  assert.deepEqual(applied.json.created, ["airprompter/lib compat/9.9.9"]);
  assert.equal(w.refs(w.ours)["refs/tags/compat/9.9.9"], w.first);
  const again = w.run(["--apply"]);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(again.json.created, []);
  assert.equal(again.json.plan[0].tags[0].state, "present");
});

test("--apply fails when a tag it should have created is not on the fork afterwards", () => {
  const w = pythonRelease();
  const result = w.run(["--apply"], { STUB_CREATES: "0" });
  assert.equal(result.status, 1, "a 201 that created nothing must not pass");
  assert.deepEqual(result.json.missing.map((m) => [m.tag, m.found]), [["compat/9.9.9", null]]);
  assert.match(result.stdout, /^::error title=compat tags for 9\.9\.9::airprompter\/lib compat\/9\.9\.9 is missing after the run/m);
});

test("--apply fails when the tested version has not reached the fork, and when the release certified nothing", () => {
  const w = pythonRelease();
  git(w.root, "--git-dir", w.ours, "tag", "-d", "v1.0.0");
  const unsynced = w.run(["--apply"]);
  assert.equal(unsynced.status, 1);
  assert.match(unsynced.stderr, /has no tag v1\.0\.0: sync the fork first/);
  // The same release with no Python fixture left: a reader that finds nothing must not pass as "nothing to do".
  git(w.repo, "rm", "--quiet", "conformance/frameworks/fixtures/openai/streaming-py.json");
  git(w.repo, "commit", "--quiet", "-m", "no python fixtures");
  git(w.repo, "tag", "-f", "sdk-python/v9.9.9");
  const empty = w.run(["--apply"]);
  assert.equal(empty.status, 1);
  assert.match(empty.stdout, /certifies 1 package\(s\) but none resolved to a tag/);
  // And with the fixtures folder gone altogether, it says the source was not found at the tag.
  git(w.repo, "rm", "--quiet", "-r", "conformance");
  git(w.repo, "commit", "--quiet", "-m", "no fixtures");
  git(w.repo, "tag", "-f", "sdk-python/v9.9.9");
  const gone = w.run(["--apply"]);
  assert.equal(gone.status, 1);
  assert.match(gone.stderr, /conformance\/frameworks\/pins\.mjs not found at sdk-python\/v9\.9\.9/);
});
