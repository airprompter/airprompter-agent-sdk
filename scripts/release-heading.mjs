#!/usr/bin/env node
/**
 * @fileoverview Fails a release whose CHANGELOG.md heading does not name the protocol its built SDK speaks (AIR-2668).
 *
 * The hosted service reads the protocol an SDK release speaks from that release's heading alone
 * (`## <version> — <date> (… protocol X.Y.Z …)`), so release.yml's npm and pypi jobs run this before they publish.
 * It takes the release tag's version in either form (npm `1.0.0-rc.8` or PEP 440 `1.0.0rc8`; the heading is always the
 * npm form) and the SDK's built protocol constant file (TypeScript `version.ts` or Python `_version.py`, both written
 * from `protocol/VERSION` by their build), and exits 1 when the heading is missing, names no protocol, names two, or
 * names another. Plain Node, no dependencies:
 *
 *   $ node scripts/release-heading.mjs 1.0.0rc8 sdk-python/packages/agent/src/airprompter_agent/core/protocol/_version.py
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The npm form of a PEP 440 prerelease (1.0.0rc8 → 1.0.0-rc.8); an npm version is returned unchanged. */
export function npmVersion(version) {
  const pep = /^(\d+\.\d+\.\d+)(rc|b|a)(\d+)$/.exec(version);
  if (!pep) return version;
  return `${pep[1]}-${{ rc: "rc", b: "beta", a: "alpha" }[pep[2]]}.${pep[3]}`;
}

/** Every `protocol X.Y.Z` in the heading of `version`, or null when CHANGELOG.md has no such heading. */
export function headingProtocols(changelog, version) {
  const heading = changelog.split("\n").find((line) => line.startsWith(`## ${version} — `));
  if (heading === undefined) return null;
  const parenthetical = /^## \S+ — \d{4}-\d{2}-\d{2}\s*\(([^()]*)\)/.exec(heading)?.[1] ?? "";
  return [...parenthetical.matchAll(/\bprotocol (\d+\.\d+\.\d+)\b/g)].map((match) => match[1]);
}

function main([tagVersion, constantFile]) {
  if (!tagVersion || !constantFile) throw new Error("usage: release-heading.mjs <version> <PROTOCOL_VERSION file>");
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const version = npmVersion(tagVersion);
  const speaks = /^(?:export const )?PROTOCOL_VERSION = "(\d+\.\d+\.\d+)"/m.exec(readFileSync(join(root, constantFile), "utf8"))?.[1];
  if (!speaks) throw new Error(`${constantFile} declares no PROTOCOL_VERSION`);
  const named = headingProtocols(readFileSync(join(root, "CHANGELOG.md"), "utf8"), version);
  if (named === null) throw new Error(`CHANGELOG.md has no '## ${version} — <date>' heading`);
  if (named.length !== 1 || named[0] !== speaks) {
    throw new Error(`CHANGELOG.md's heading for ${version} must name '(protocol ${speaks})', the protocol ${constantFile} speaks; it names ${named.length ? named.join(", ") : "none"}`);
  }
  console.log(`CHANGELOG.md's heading for ${version} names protocol ${speaks}, which the built SDK speaks`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.log(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
