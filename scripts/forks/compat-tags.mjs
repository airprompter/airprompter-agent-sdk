#!/usr/bin/env node
/**
 * @fileoverview Tags each fork at the version an SDK release tested, as `compat/<sdk version>` (AIR-2314).
 *
 * For every package in `forks/forks.json` with a `testedVersionFrom`, it reads the version the release pinned, at the
 * release tag itself: the lockfile at `sdk-typescript/v<version>` for npm packages, and for PyPI the install line that
 * `conformance/frameworks/pins.mjs py` prints at `sdk-python/v<version>` (what Python CI installs the frameworks
 * from). It finds the upstream's own tag for that version on our fork and plans `compat/<sdk version>` on that commit.
 * A monorepo whose tested packages came from different commits gets `compat/<sdk version>/<package>` per package. An
 * existing compat tag is never moved: the same commit is "present", any other commit is a "conflict".
 *
 * Without `--apply` it only prints the plan (read-only, no token needed for public forks). With `--apply` it creates
 * the planned tags through the GitHub API with `FORK_SYNC_TOKEN` (Contents: write), then reads every fork back and
 * fails unless each tag the release certifies is there on the planned commit. A re-run is safe: tags already made
 * show as "present". Exit 1 when any certified tag is missing, blocked or in conflict. `--skip-without-token` (what
 * release.yml passes) turns a missing token into a warning that lists every tag still owed, instead of an error.
 *
 *   $ node scripts/forks/compat-tags.mjs 1.0.0-rc.7 --registry pypi   # the plan on stderr, JSON on stdout
 *   $ FORK_SYNC_TOKEN=… node scripts/forks/compat-tags.mjs 1.0.0-rc.7 --registry npm --apply   # what release.yml runs
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { github, gitUrl, loadManifest, lsRemoteTags, missingCompatTags, planCompatTags, REPO_ROOT, sdkReleaseTag, TESTED_VERSION_SOURCES } from "./lib.mjs";

const argv = process.argv.slice(2);
const sdkVersion = argv.find((arg, i) => !arg.startsWith("--") && argv[i - 1] !== "--registry");
const apply = argv.includes("--apply");
const registry = argv.includes("--registry") ? argv[argv.indexOf("--registry") + 1] : null;
const skipWithoutToken = argv.includes("--skip-without-token");
// Tests point this at a repository of their own; it is where the release tags are read.
const repoRoot = process.env.FORK_SYNC_REPO_ROOT || REPO_ROOT;
const token = process.env.FORK_SYNC_TOKEN?.trim() || "";
const log = (line) => process.stderr.write(`[compat-tags] ${line}\n`);
// A GitHub annotation: shown on the run's summary page, not only in the log. A newline would end it early.
const annotate = (level, title, message) => process.stdout.write(`::${level} title=${title}::${message.replace(/\r?\n/g, " ")}\n`);

if (!sdkVersion || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(sdkVersion)) {
  log("usage: node scripts/forks/compat-tags.mjs <sdk version, e.g. 1.0.0-rc.4> [--registry npm|pypi] [--apply]");
  process.exit(2);
}
if (registry !== null && registry !== "npm" && registry !== "pypi") {
  log("--registry is npm (the TypeScript SDK's packages) or pypi (the Python SDK's)");
  process.exit(2);
}

const git = (args) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
const tagExists = (tag) => {
  try {
    git(["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`]);
    return true;
  } catch {
    return false;
  }
};
// The tested Python versions are the install line CI runs (`pins.mjs py`), computed from the fixtures as they stood
// at the release tag. The pin rule (pinsOf) is this checkout's; the fixtures, and so the versions, are the tag's.
const pinsAt = async (tag) => {
  // Throws when the tag has no fixtures folder (read as "not found at <tag>"); `git archive | tar` alone would not.
  git(["cat-file", "-e", `refs/tags/${tag}:conformance/frameworks/fixtures`]);
  const dir = mkdtempSync(join(tmpdir(), "compat-pins-"));
  try {
    execFileSync("sh", ["-c", 'git archive --format=tar "$1" conformance/frameworks/fixtures | tar -x -C "$2"', "sh", `refs/tags/${tag}`, dir], { cwd: repoRoot, stdio: ["ignore", "ignore", "pipe"] });
    const { pinsOf } = await import("../../conformance/frameworks/pins.mjs");
    const { loadFixtures } = await import("../../conformance/frameworks/run.mjs");
    return [...pinsOf(loadFixtures(join(dir, "conformance", "frameworks", "fixtures"))).py].map(([pkg, { version }]) => `${pkg}==${version}`).join(" ");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
// A release tag may carry the PEP 440 form (v1.0.0rc4) instead of 1.0.0-rc.4 (release.yml accepts both): try both.
const pep440 = (tag) => tag.replace(/-rc\.(\d+)$/, "rc$1").replace(/-beta\.(\d+)$/, "b$1").replace(/-alpha\.(\d+)$/, "a$1");
const releaseTagOf = (tag) => [tag, pep440(tag)].find(tagExists) ?? null;
const manifest = loadManifest();
// planCompatTags reads synchronously, so the files it may ask for are read up front, once per (tag, source).
const files = new Map();
for (const fork of manifest.forks) {
  for (const pkg of fork.packages ?? []) {
    if (!pkg.testedVersionFrom || (registry && pkg.registry !== registry)) continue;
    const wanted = sdkReleaseTag(pkg.registry, sdkVersion);
    const key = `${wanted}\u0000${pkg.testedVersionFrom}`;
    if (files.has(key)) continue;
    const tag = releaseTagOf(wanted);
    let text = null;
    try {
      if (tag) text = pkg.testedVersionFrom === TESTED_VERSION_SOURCES.pypi ? await pinsAt(tag) : git(["show", `refs/tags/${tag}:${pkg.testedVersionFrom}`]);
    } catch (error) {
      log(`${pkg.testedVersionFrom} at ${tag}: ${String(error.stderr || error.message).trim().split("\n").pop()}`);
    }
    files.set(key, text);
  }
}
const readAtTag = (tag, path) => files.get(`${tag}\u0000${path}`) ?? null;
const forkTagsCache = new Map();
const readForkTags = (repo) => {
  try {
    return lsRemoteTags(gitUrl(repo, token));
  } catch (error) {
    // Without the token a private mirror cannot be read: plan it as blocked (it says why) rather than crash.
    if (token) throw error;
    log(`${repo}: ${error.message}`);
    return null;
  }
};
const forkTags = (repo) => {
  if (!forkTagsCache.has(repo)) forkTagsCache.set(repo, readForkTags(repo));
  return forkTagsCache.get(repo);
};

const plan = planCompatTags(manifest, sdkVersion, { readAtTag, forkTags, registry });
const withRepo = (entry, item) => ({ repo: entry.repo, ...item });
const conflicts = plan.flatMap((entry) => entry.tags.filter((tag) => tag.state === "conflict").map((tag) => withRepo(entry, tag)));
const blocked = plan.flatMap((entry) => entry.skipped.filter((skip) => skip.blocking).map((skip) => withRepo(entry, skip)));
const toCreate = plan.flatMap((entry) => entry.tags.filter((tag) => tag.state === "create").map((tag) => withRepo(entry, tag)));
const present = plan.flatMap((entry) => entry.tags.filter((tag) => tag.state === "present").map((tag) => withRepo(entry, tag)));
// A release that certifies packages must tag at least one: an empty plan means a reader found nothing (an empty pins
// line, a lockfile that moved), which would otherwise pass as "nothing to do".
const certified = manifest.forks.flatMap((fork) => (fork.packages ?? []).filter((pkg) => pkg.testedVersionFrom && (!registry || pkg.registry === registry)).map((pkg) => `${fork.repo} ${pkg.name}`));
const certifiedNothing = certified.length > 0 && toCreate.length + present.length + conflicts.length + blocked.length === 0;

for (const entry of plan) {
  for (const tag of entry.tags) log(`${entry.repo}  ${tag.tag} → ${tag.commit.slice(0, 12)}  [${tag.state}]  (${tag.covers.map((c) => `${c.package} ${c.version} = ${c.upstreamTag}`).join("; ")})`);
  for (const skip of entry.skipped) log(`${entry.repo}  not tagged: ${skip.package}${skip.version ? ` ${skip.version}` : ""}: ${skip.reason}`);
}

const command = `node scripts/forks/compat-tags.mjs ${sdkVersion}${registry ? ` --registry ${registry}` : ""} --apply`;
const blockedText = (skip) => `${skip.repo} (${skip.package}${skip.version ? ` ${skip.version}` : ""}: ${skip.reason})`;
const summary = (heading, lines) => {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  const rows = plan.flatMap((entry) => [
    ...entry.tags.map((tag) => `| ${entry.repo} | \`${tag.tag}\` | ${tag.covers.map((c) => `${c.package} ${c.version} (\`${c.upstreamTag}\`)`).join(", ")} | \`${tag.commit.slice(0, 12)}\` | ${tag.state} |`),
    ...entry.skipped.map((skip) => `| ${entry.repo} | — | ${skip.package}${skip.version ? ` ${skip.version}` : ""} | — | ${skip.blocking ? "**blocked**: " : ""}${skip.reason} |`),
  ]);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, [`## ${heading}`, "", ...lines, "", "| Fork | Tag | Tested | Commit | State |", "|---|---|---|---|---|", ...rows, ""].join("\n"));
};

if (apply && !token && skipWithoutToken && conflicts.length === 0) {
  // Before the owner adds the token, a good release must not look broken, and it must not look tagged either: a
  // warning names every tag still owed and every tested package that could not be planned. Only the secret's
  // absence is tested, never its value. The plan above is read-only. A conflict is never a token problem: it fails.
  const owed = toCreate.map((tag) => `${tag.repo} ${tag.tag}`);
  const line = `0 of ${owed.length + present.length} compat tag(s) for ${sdkVersion}${registry ? ` (${registry})` : ""} created: FORK_SYNC_TOKEN is not set.${owed.length ? ` Still owed: ${owed.join(", ")}.` : ""}${present.length ? ` Already present: ${present.length}.` : ""}${blocked.length ? ` ${blocked.length} tested package(s) could not be planned (warnings below).` : ""}${certifiedNothing ? " No certified package resolved to a tag." : ""} Once the token exists (forks/README.md › Owner setup), re-run this job, or run: git fetch --tags && FORK_SYNC_TOKEN=… ${command}`;
  annotate("warning", `No compat tags for ${sdkVersion}`, line);
  for (const skip of blocked) annotate("warning", `compat tag blocked on ${skip.repo}`, blockedText(skip));
  summary(`compat tags for SDK ${sdkVersion}: none created (FORK_SYNC_TOKEN is not set)`, [`> ${line}`]);
  process.stdout.write(`${JSON.stringify({ sdkVersion, apply, skipped: "FORK_SYNC_TOKEN is not set", owed: owed.length, present: present.length, blocked: blocked.length, plan })}\n`);
  process.exit(0);
}
if (apply && toCreate.length > 0 && !token) {
  log(`--apply has ${toCreate.length} tag(s) to create and needs FORK_SYNC_TOKEN (Contents: write on those forks).`);
  process.exit(2);
}

const created = [];
let failure = null;
let missing = [];
if (apply && conflicts.length === 0) {
  try {
    for (const tag of toCreate) {
      try {
        await github("POST", `/repos/${tag.repo}/git/refs`, token, { ref: `refs/tags/${tag.tag}`, sha: tag.commit });
        created.push(`${tag.repo} ${tag.tag}`);
        log(`created ${tag.repo} ${tag.tag}`);
      } catch (error) {
        // 422 "Reference already exists": another run made it after this one planned. The read-back below decides
        // whether it names the tested commit or is a conflict.
        if (error.status !== 422) throw error;
        log(`${tag.repo} ${tag.tag}: ${error.message}; checked below`);
      }
    }
  } catch (error) {
    // Report what was created before the failure; a re-run shows those as "present".
    failure = error.message;
    log(`stopped: ${failure}`);
  }
  // Read every fork back: the run passes only if each certified tag is there, on the commit the release tested.
  forkTagsCache.clear();
  missing = missingCompatTags(plan, forkTags);
}

const failures = [
  ...conflicts.map((tag) => `${tag.repo} ${tag.tag} already names ${tag.existing}, not ${tag.commit}: compat tags are never moved, so nothing was created`),
  ...blocked.map(blockedText),
  ...missing.map((tag) => `${tag.repo} ${tag.tag} is ${tag.found ? `on ${tag.found}` : "missing"} after the run; the release tested ${tag.commit}`),
  ...(certifiedNothing ? [`the release certifies ${certified.length} package(s) but none resolved to a tag: check ${registry ? TESTED_VERSION_SOURCES[registry] : "each testedVersionFrom"} at the release tag`] : []),
  ...(failure ? [`stopped: ${failure}`] : []),
];
const counts = `${apply ? `${created.length} created, ` : `${toCreate.length} to create, `}${present.length} already present, ${blocked.length} blocked, ${conflicts.length} in conflict${apply ? `, ${missing.length} missing after the run` : ""}`;
summary(`compat tags for SDK ${sdkVersion}${registry ? ` (${registry})` : ""}${apply ? "" : " (plan)"}: ${failures.length ? "FAILED" : "ok"}`, [`${counts}.`]);
process.stdout.write(`${JSON.stringify({ sdkVersion, apply, conflicts, created, missing, blocked: blocked.length, failure, plan })}\n`);
log(counts);
if (failures.length > 0) {
  for (const text of failures) annotate("error", `compat tags for ${sdkVersion}`, text);
  log(`${failures.length} problem(s): ${failures.join("; ")}.`);
  if (blocked.some((skip) => skip.missingOnFork)) log(`For "sync the fork first", run "Sync the agent SDK forks" with only=<repo> (forks/README.md › When the sync fails), then re-run this. Tags already created show as "present".`);
}
process.exitCode = failures.length > 0 ? 1 : 0;
